import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LIVE_MODEL,
  GeminiLiveSocket,
  buildLiveSetupMessage,
  hasDeicticPointerCue,
  normalizeInteractionMode,
  normalizeTalkbackMode,
} from './gemini-live-ws.mjs';
import {
  DEFAULT_WAKE_WORD,
  IntentGatekeeper,
  VoiceActivitySegmenter,
  computePcm16Rms,
  detectOllamaStatus,
  normalizeListenMode,
} from './intent-gatekeeper.mjs';
import { sanitizeForAudit } from './safety.mjs';

function redactKey(str) {
  return String(str || '').replace(/([?&]key=)[^&\s]+/gi, '$1<redacted>');
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PCM_AUDIO_SCRIPT = path.resolve(__dirname, '..', 'live', 'pcm_audio_io.py');
const DEFAULT_MCP_CONFIG_PATH = path.resolve(__dirname, '..', '..', 'mcp_config.json');
const MIC_CHUNK_BYTES = 3200; // 100ms of 16kHz 16-bit mono PCM

export const GUIDANCE_READONLY_TOOLS = new Set([
  'inspect_ui',
  'inspect_cursor',
  'list_windows',
  'annotate_screen',
  'show_number_badges',
  'list_ui_landmarks',
  'set_view',
  'set_talkback',
  'set_mode',
  'list_automations',
]);

function resolveApiKey(env, configPath = DEFAULT_MCP_CONFIG_PATH) {
  if (env?.GEMINI_API_KEY) return { name: 'GEMINI_API_KEY', value: env.GEMINI_API_KEY };
  if (env?.GOOGLE_API_KEY) return { name: 'GOOGLE_API_KEY', value: env.GOOGLE_API_KEY };
  if (configPath) {
    try {
      if (fs.existsSync(configPath)) {
        const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        const cfgEnv = cfg?.mcpServers?.desktop?.env || {};
        if (cfgEnv.GEMINI_API_KEY) return { name: 'GEMINI_API_KEY', value: cfgEnv.GEMINI_API_KEY };
        if (cfgEnv.GOOGLE_API_KEY) return { name: 'GOOGLE_API_KEY', value: cfgEnv.GOOGLE_API_KEY };
      }
    } catch {}
  }
  return null;
}

function makeAudioPacket(tagChar, payloadBuf = null) {
  const len = payloadBuf ? payloadBuf.length : 0;
  const hdr = Buffer.allocUnsafe(5);
  hdr.writeUInt8(tagChar.charCodeAt(0), 0);
  hdr.writeUInt32LE(len, 1);
  return len > 0 ? Buffer.concat([hdr, payloadBuf]) : hdr;
}

export function resolveAudioBridgeLauncher() {
  const uvCheck = spawnSync('uv', ['--version'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
  if (uvCheck.status === 0) {
    return {
      cmd: 'uv',
      args: ['run', '--quiet', '--no-project', '--script', PCM_AUDIO_SCRIPT],
    };
  }
  for (const c of [{ cmd: 'python', args: [] }, { cmd: 'py', args: ['-3'] }, { cmd: 'python3', args: [] }]) {
    const res = spawnSync(c.cmd, [...c.args, '-c', 'import sounddevice; print("OK")'], {
      encoding: 'utf8',
      timeout: 6000,
      windowsHide: true,
    });
    if (res.status === 0 && (res.stdout || '').includes('OK')) {
      return { cmd: c.cmd, args: [...c.args, '-u', PCM_AUDIO_SCRIPT] };
    }
  }
  throw new Error(
    'Live voice audio requires `uv` (https://docs.astral.sh/uv/, recommended) or Python 3.10+ with `sounddevice` installed. You can still run text+video Live Mode with `--no-audio`.',
  );
}

// Backwards-compatible alias
export const resolveLiveClientLauncher = resolveAudioBridgeLauncher;

function probeAudioDevices(launcher, env) {
  const res = spawnSync(launcher.cmd, [...launcher.args, '--probe'], {
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
    env: { ...env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    return { ok: false, inputCount: 0, outputCount: 0, warning: detail || `exit code ${res.status}` };
  }
  try {
    const line = (res.stdout || '').trim().split(/\r?\n/).pop() || '{}';
    const parsed = JSON.parse(line);
    return {
      ok: Boolean(parsed.ok),
      inputCount: Number(parsed.inputCount ?? 0),
      outputCount: Number(parsed.outputCount ?? 0),
    };
  } catch (err) {
    return { ok: false, inputCount: 0, outputCount: 0, warning: err?.message || String(err) };
  }
}

export function advanceAudioPlaybackWindow({ currentEndMs = 0, nowMs = Date.now(), pcmBytes = 0, tailMs = 180 } = {}) {
  const chunkMs = Math.ceil(Math.max(0, pcmBytes) / 48); // 24kHz 16-bit mono = 48 bytes/ms
  const audioEndMs = Math.max(currentEndMs, nowMs) + chunkMs;
  return { audioEndMs, speakingUntilMs: audioEndMs + tailMs };
}

/**
 * Pure, fast frame-diff gate: skips transmitting identical static desktop frames
 * while always transmitting on visual change, post-action refresh, or heartbeat.
 */
export class AdaptiveFrameGate {
  constructor({ heartbeatMs = 12000 } = {}) {
    this.heartbeatMs = heartbeatMs;
    this.lastHash = null;
    this.lastSentMs = 0;
  }

  shouldSend(buffer, { force = false, now = Date.now() } = {}) {
    if (!buffer || buffer.length === 0) return { send: false, reason: 'empty' };
    const hash = crypto.createHash('sha256').update(buffer).digest('hex');
    if (this.lastHash === null) {
      this.lastHash = hash;
      this.lastSentMs = now;
      return { send: true, reason: 'initial' };
    }
    if (force) {
      this.lastHash = hash;
      this.lastSentMs = now;
      return { send: true, reason: 'forced' };
    }
    if (hash !== this.lastHash) {
      this.lastHash = hash;
      this.lastSentMs = now;
      return { send: true, reason: 'changed' };
    }
    if (now - this.lastSentMs >= this.heartbeatMs) {
      this.lastSentMs = now;
      return { send: true, reason: 'heartbeat' };
    }
    return { send: false, reason: 'unchanged' };
  }
}

/**
 * Orchestrates a real-time Gemini 4 Live voice + live-video desktop session.
 *
 * Clean separation of concerns:
 *  - `scripts/lib/gemini-live-ws.mjs` handles Gemini 4 Live `v1beta` WebSocket directly in Node.js 22+.
 *  - `scripts/live/pcm_audio_io.py` handles ONLY local PortAudio 16kHz/24kHz PCM I/O (zero network/desktop APIs).
 *  - `LiveSessionManager` feeds adaptive JPEG desktop frames from `backend.screenshot` and routes
 *    every NON_BLOCKING tool call strictly sequentially through our guarded MCP tool handlers (`SafetyManager`).
 */
export class LiveSessionManager {
  constructor({ env = process.env, backend = null, captures = null, invokeTool = null, hasActiveBadges = null, onEvent = null, configPath = DEFAULT_MCP_CONFIG_PATH } = {}) {
    this.env = env;
    this.configPath = configPath;
    this.backend = backend;
    this.captures = captures;
    this.invokeTool = invokeTool;
    this.hasActiveBadges = typeof hasActiveBadges === 'function' ? hasActiveBadges : null;
    this.onEvent = onEvent;

    this.active = false;
    this.starting = false;
    this.startEpoch = 0;
    this.useSmartListener = false;
    this.socket = null;
    this.audioProc = null;
    this.audioStopping = false;
    this.micPending = Buffer.alloc(0);
    this.unsubOverlay = null;

    this.config = null;
    this.startedAt = null;
    this.state = 'idle';
    this.muted = false;
    this.talkbackMode = normalizeTalkbackMode(env.COMPUTER_USE_TALKBACK_MODE || 'full');
    this.interactionMode = normalizeInteractionMode(env.COMPUTER_USE_INTERACTION_MODE || 'action');
    this.customInstructions = String(env.COMPUTER_USE_CUSTOM_INSTRUCTIONS || '').trim().slice(0, 4000);
    this.listenMode = normalizeListenMode(env.COMPUTER_USE_LISTEN_MODE || 'always_on');
    this.wakeWord = String(env.COMPUTER_USE_WAKE_WORD ?? DEFAULT_WAKE_WORD).trim();
    this.language = String(env.COMPUTER_USE_LANGUAGE || 'auto').trim() || 'auto';
    this.gatekeeper = null;
    this.vad = null;
    this.gateQueue = Promise.resolve();
    this.savedResumptionHandle = null;
    this.socketConnectPromise = null;
    this.idleSleepTimer = null;
    this.lastError = null;
    this.recentEvents = [];
    this.frameTimer = null;
    this.frameBaseIntervalMs = 1000;
    this.motionBurstUntilMs = 0;
    this.burstFrameIntervalMs = 350;
    this.frameBusy = false;
    this.frameInFlight = null;
    this.aiAudioEndMs = 0;
    this.aiSpeakingUntilMs = 0;
    this.frameGate = new AdaptiveFrameGate();
    this.latestStreamCaptureId = null;
    this.latestStreamView = { scope: 'display', windowTitle: null, width: 1920, height: 1080 };
    this.viewMode = 'auto';
    this.lastClick = null;
    this.toolQueue = Promise.resolve();
    this.cancelledCallIds = new Set();
    this.framesSent = 0;
  }

  #emit(ev) {
    this.recentEvents.push(ev);
    if (this.recentEvents.length > 40) {
      this.recentEvents.splice(0, this.recentEvents.length - 40);
    }
    if (typeof this.onEvent === 'function') {
      try {
        this.onEvent(ev);
      } catch {}
    }
  }

  isRunning() {
    return Boolean(this.active);
  }

  getStatus() {
    const hasApiKey = Boolean(resolveApiKey(this.env, this.configPath));
    return {
      ok: true,
      running: this.isRunning(),
      state: this.isRunning() ? this.state : 'idle',
      pid: this.isRunning() ? (this.audioProc?.pid || process.pid) : null,
      muted: this.muted,
      talkbackMode: this.talkbackMode,
      interactionMode: this.interactionMode,
      customInstructions: this.customInstructions,
      inMotionBurst: Date.now() < this.motionBurstUntilMs,
      listenMode: this.listenMode,
      wakeWord: this.wakeWord,
      language: this.language,
      cloudConnected: Boolean(this.socket?.isOpen()),
      gatekeeper: this.gatekeeper ? this.gatekeeper.getStatus() : null,
      hasApiKey,
      startedAt: this.startedAt,
      framesSent: this.framesSent,
      config: this.config,
      lastError: this.lastError,
      recentEvents: this.recentEvents.slice(-15),
    };
  }

  async #resolveDisplaySize(displayIndex) {
    if (!this.backend || typeof this.backend.listDisplays !== 'function') {
      return { width: 1920, height: 1080 };
    }
    try {
      const disp = await this.backend.listDisplays();
      const displays = disp?.displays || [];
      if (displays.length > 0) {
        const idx = Math.max(0, Math.min(displayIndex, displays.length - 1));
        return {
          width: displays[idx].bounds?.width || 1920,
          height: displays[idx].bounds?.height || 1080,
        };
      }
      if (disp?.virtualBounds) {
        return { width: disp.virtualBounds.width || 1920, height: disp.virtualBounds.height || 1080 };
      }
    } catch {}
    return { width: 1920, height: 1080 };
  }

  async #resolveStreamScope() {
    const mode = this.viewMode || 'auto';
    if (mode === 'display') return 'display';
    if (mode === 'active_window') return 'active_window';

    // In "auto" mode: on ultrawide monitors (aspect > 2.2, e.g. 3840x1080),
    // automatically zoom the live stream onto the active app window so small
    // buttons and menus stay razor-sharp instead of crushed into a 1280x360 strip.
    const ds = this.config?.displaySize || { width: 1920, height: 1080 };
    const isUltrawide = ds.width > 0 && ds.height > 0 && ds.width / ds.height > 2.2;
    if (!isUltrawide) return 'display';

    try {
      const fg = await this.backend?.getForegroundWindow?.();
      const b = fg?.bounds;
      const proc = String(fg?.processName || '').toLowerCase();
      const title = String(fg?.title || '').toLowerCase();
      const isDesktopShell = !fg?.hwnd || title === 'program manager' || (proc === 'explorer' && !title);
      if (!isDesktopShell && b && b.width >= 200 && b.height >= 150) {
        return 'active_window';
      }
    } catch {}
    return 'display';
  }

  async #captureAndStreamFrame(force = false, { drawCursor = false } = {}) {
    if (!this.isRunning() || !this.socket?.isOpen() || !this.backend || typeof this.backend.screenshot !== 'function') {
      return;
    }
    while (this.frameBusy) {
      if (!force) return;
      // Wait for the in-flight frame capture to finish so forced post-wake / post-action frames are never skipped!
      const inflight = this.frameInFlight;
      if (!inflight) break;
      try { await inflight; } catch {}
      if (!this.isRunning() || !this.socket?.isOpen()) return;
    }
    this.frameBusy = true;
    const runCapture = (async () => {
      try {
        const scope = await this.#resolveStreamScope();
        const activeLastClick =
          this.lastClick && Date.now() - this.lastClick.ts < 4500
            ? { x: this.lastClick.x, y: this.lastClick.y }
            : null;

        const shot = await this.backend.screenshot({
          scope,
          displayIndex: this.config?.displayIndex ?? 0,
          maxWidth: 1280,
          maxHeight: 720,
          format: 'jpeg',
          quality: 68,
          annotate: this.config?.showGrid === false ? 'none' : 'grid',
          drawCursor: Boolean(drawCursor),
          lastClick: activeLastClick,
        });
        if (!shot?.buffer || !this.isRunning() || !this.socket?.isOpen()) return;

        const prevViewKey = `${this.latestStreamView.scope}:${this.latestStreamView.windowTitle || ''}`;
        const nextViewKey = `${shot.scope}:${shot.windowTitle || ''}`;
        const viewChanged = prevViewKey !== nextViewKey;

        if (this.captures) {
          const rec = this.captures.register({
            scope: shot.scope,
            originX: shot.originX,
            originY: shot.originY,
            captureWidth: shot.captureWidth,
            captureHeight: shot.captureHeight,
            imageWidth: shot.imageWidth,
            imageHeight: shot.imageHeight,
            windowHandle: shot.windowHandle ?? null,
            windowTitle: shot.windowTitle ?? null,
            processName: shot.processName ?? null,
            filePath: null,
          });
          this.latestStreamCaptureId = rec.captureId;
        }

        this.latestStreamView = {
          scope: shot.scope,
          windowHandle: shot.windowHandle ?? null,
          windowTitle: shot.windowTitle ?? null,
          width: shot.captureWidth,
          height: shot.captureHeight,
        };

        const decision = this.frameGate.shouldSend(shot.buffer, { force: force || viewChanged });
        if (decision.send && this.isRunning() && this.socket?.isOpen()) {
          if (this.socket.sendVideoJpeg(shot.buffer)) {
            this.framesSent++;
          }
        }
      } catch {
        // Best-effort frame tick; never crash session on transient capture glitch.
      } finally {
        if (this.frameInFlight === runCapture) {
          this.frameBusy = false;
          this.frameInFlight = null;
        }
      }
    })();
    this.frameInFlight = runCapture;
    return runCapture;
  }

  triggerMotionBurst(durationMs = 2500) {
    const dur = Math.max(500, Math.min(8000, Number(durationMs) || 2500));
    const until = Date.now() + dur;
    if (until > this.motionBurstUntilMs) {
      this.motionBurstUntilMs = until;
    }
    return this.motionBurstUntilMs;
  }

  #nextFrameIntervalMs() {
    if (Date.now() < this.motionBurstUntilMs) {
      return Math.min(this.frameBaseIntervalMs, this.burstFrameIntervalMs);
    }
    return this.frameBaseIntervalMs;
  }

  #scheduleNextFrameTick() {
    if (this.frameTimer) {
      clearTimeout(this.frameTimer);
      this.frameTimer = null;
    }
    if (!this.isRunning() || !this.socket?.isOpen()) return;
    const delay = this.#nextFrameIntervalMs();
    this.frameTimer = setTimeout(() => {
      this.frameTimer = null;
      if (!this.isRunning() || !this.socket?.isOpen()) {
        this.#stopFrameLoop();
        return;
      }
      this.#captureAndStreamFrame(false)
        .catch(() => {})
        .finally(() => {
          if (this.isRunning() && this.socket?.isOpen()) {
            this.#scheduleNextFrameTick();
          }
        });
    }, delay);
    this.frameTimer.unref?.();
  }

  #startFrameLoop(fps, { skipInitial = false } = {}) {
    this.#stopFrameLoop();
    this.frameBaseIntervalMs = Math.max(1000, Math.round(1000 / Math.max(0.2, Math.min(1.0, fps))));
    if (!skipInitial) {
      this.#captureAndStreamFrame(true).catch(() => {});
    }
    this.#scheduleNextFrameTick();
  }

  #stopFrameLoop() {
    if (this.frameTimer) {
      clearTimeout(this.frameTimer);
      this.frameTimer = null;
    }
  }

  #writeAudioPacket(tagChar, payloadBuf = null) {
    const proc = this.audioProc;
    if (!proc || proc.killed || proc.exitCode !== null || !proc.stdin || proc.stdin.destroyed) {
      return;
    }
    try {
      proc.stdin.write(makeAudioPacket(tagChar, payloadBuf));
    } catch {}
  }

  #playAudioOut(pcmBuf) {
    if (!pcmBuf || pcmBuf.length === 0) return;
    if (this.talkbackMode === 'off') return;
    // Track actual queued audio playback end (24kHz 16-bit mono = 48 bytes/ms)
    // and add a SINGLE 180ms echo tail — never accumulate tail per chunk!
    const next = advanceAudioPlaybackWindow({
      currentEndMs: this.aiAudioEndMs,
      nowMs: Date.now(),
      pcmBytes: pcmBuf.length,
      tailMs: 180,
    });
    this.aiAudioEndMs = next.audioEndMs;
    this.aiSpeakingUntilMs = next.speakingUntilMs;
    this.#writeAudioPacket('A', pcmBuf);
  }

  #clearAudioOut() {
    this.aiAudioEndMs = 0;
    this.aiSpeakingUntilMs = 0;
    this.#writeAudioPacket('C');
  }

  async #startAudioBridge() {
    if (!fs.existsSync(PCM_AUDIO_SCRIPT)) {
      const err = new Error(
        `Missing local PCM audio helper at "${PCM_AUDIO_SCRIPT}". Re-sync or reinstall the plugin (or run with --no-audio).`,
      );
      err.code = 'MISSING_AUDIO_BRIDGE';
      throw err;
    }

    const launcher = resolveAudioBridgeLauncher();
    const childEnv = { ...this.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
    this.audioStopping = false;
    this.micPending = Buffer.alloc(0);

    const proc = spawn(launcher.cmd, launcher.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: childEnv,
    });
    this.audioProc = proc;

    let stderrLog = '';
    proc.stdout.on('data', (chunk) => {
      if (!this.active || this.muted) {
        if (this.micPending.length > 0) this.micPending = Buffer.alloc(0);
        return;
      }
      this.micPending = this.micPending.length > 0 ? Buffer.concat([this.micPending, chunk]) : chunk;
      while (this.micPending.length >= MIC_CHUNK_BYTES) {
        const frame = this.micPending.subarray(0, MIC_CHUNK_BYTES);
        this.micPending = this.micPending.subarray(MIC_CHUNK_BYTES);
        if (this.useSmartListener && this.vad) {
          // Suppress low-level echo while AI is speaking, but allow loud direct user barge-in!
          if (Date.now() < this.aiSpeakingUntilMs) {
            const rms = computePcm16Rms(frame);
            if (rms < 1900) {
              if (this.vad.inSpeech) this.vad.reset();
              continue;
            }
            // Loud barge-in: immediately suppress the rest of the AI turn AND clear playback buffer!
            if (this.socket?.interruptLocalTurn) {
              this.socket.interruptLocalTurn();
            } else {
              this.#clearAudioOut();
            }
          }
          this.vad.push(frame);
        } else if (this.socket?.isOpen()) {
          this.socket.sendAudioPcm(frame);
        }
      }
    });

    proc.stdin.on('error', () => {});

    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`Local audio bridge timed out starting. ${stderrLog.trim()}`));
          this.#stopAudioBridge().catch(() => {});
        }
      }, 30000);

      proc.stderr.on('data', (chunk) => {
        const txt = chunk.toString('utf8');
        stderrLog += txt;
        if (stderrLog.length > 4096) stderrLog = stderrLog.slice(-4096);
        if (!settled && stderrLog.includes('AUDIO_READY')) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      });

      proc.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      proc.on('exit', (code) => {
        if (this.audioProc === proc) {
          this.audioProc = null;
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const cleanErr = stderrLog.replace(/AUDIO_READY\s*/g, '').trim();
          reject(new Error(`Local audio bridge exited early (code=${code}). ${cleanErr}`));
        } else if (this.active && !this.audioStopping) {
          const cleanErr = stderrLog.replace(/AUDIO_READY\s*/g, '').trim();
          const msg = cleanErr
            ? `Local audio bridge exited unexpectedly (code=${code}): ${cleanErr}`
            : `Local audio bridge exited unexpectedly (code=${code}).`;
          this.lastError = msg;
          this.#emit({ event: 'error', code: 'AUDIO_BRIDGE_EXITED', message: msg });
          this.stop().then(() => {
            this.#emit({ event: 'ended', code, message: msg });
          }).catch(() => {});
        }
      });
    });
  }

  async #stopAudioBridge() {
    const proc = this.audioProc;
    this.audioStopping = true;
    this.micPending = Buffer.alloc(0);
    if (!proc || proc.exitCode !== null) {
      this.audioProc = null;
      return;
    }
    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.write(makeAudioPacket('C'));
        proc.stdin.write(makeAudioPacket('Q'));
        proc.stdin.end();
      }
    } catch {}

    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try { if (proc.exitCode === null) proc.kill(); } catch {}
        resolve();
      }, 1500);
      proc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    if (this.audioProc === proc) {
      this.audioProc = null;
    }
  }

  #prepareToolArgs(name, rawArgs) {
    const args = { ...(rawArgs || {}) };
    const capId = this.latestStreamCaptureId;
    if (name === 'click' || name === 'drag' || name === 'move_mouse') {
      if (!args.coordinateSpace) args.coordinateSpace = 'normalized';
      if (capId && !args.captureId) args.captureId = capId;
    } else if (name === 'scroll' && args.x !== undefined && args.y !== undefined) {
      if (!args.coordinateSpace) args.coordinateSpace = 'normalized';
      if (capId && !args.captureId) args.captureId = capId;
    } else if (name === 'annotate_screen' && Array.isArray(args.annotations)) {
      args.annotations = args.annotations.map((item) => {
        if (!item || typeof item !== 'object' || item.ref) return item;
        return {
          ...item,
          coordinateSpace: item.coordinateSpace || 'normalized',
          ...(capId && !item.captureId ? { captureId: capId } : {}),
        };
      });
    } else if (name === 'batch' && Array.isArray(args.steps)) {
      args.steps = args.steps.map((st) => {
        if (!st || typeof st !== 'object' || !st.action) return st;
        const { action, ...rest } = st;
        return { action, ...this.#prepareToolArgs(action, rest) };
      });
    }
    return args;
  }

  #recordLastClick(name, response) {
    if (!response || response.ok === false) return;
    if (name === 'batch' && Array.isArray(response.results)) {
      for (let i = response.results.length - 1; i >= 0; i--) {
        const step = response.results[i];
        if (step && step.ok !== false) {
          const prev = this.lastClick;
          this.#recordLastClick(step.action || '', step);
          if (this.lastClick !== prev) return;
        }
      }
      return;
    }
    if (response.resolved && typeof response.resolved.x === 'number' && typeof response.resolved.y === 'number') {
      this.lastClick = { x: response.resolved.x, y: response.resolved.y, ts: Date.now() };
    } else if (response.matched?.center && typeof response.matched.center.x === 'number') {
      this.lastClick = { x: response.matched.center.x, y: response.matched.center.y, ts: Date.now() };
    } else if ((name === 'click' || name === 'click_element') && typeof response.x === 'number' && typeof response.y === 'number') {
      this.lastClick = { x: response.x, y: response.y, ts: Date.now() };
    }
  }

  #enqueueLiveToolBatch(calls) {
    // Execute every call in a toolCall batch strictly sequentially (FIFO), then
    // capture the post-action video frame BEFORE sending ONE combined toolResponse
    // with scheduling="WHEN_IDLE" so Gemini sees the actual updated pixels and
    // never repeats itself across burst tool responses!
    this.toolQueue = this.toolQueue
      .then(() => this.#handleLiveToolBatch(calls))
      .catch(() => {});
  }

  async #executeSingleLiveTool(call) {
    const callId = call.id;
    const name = call.name;
    const rawArgs = call.args || {};
    const started = Date.now();

    if (this.cancelledCallIds.has(callId)) {
      this.cancelledCallIds.delete(callId);
      return null;
    }

    this.#emit({ event: 'tool_call', id: callId, name, args: sanitizeForAudit(rawArgs) });

    const consumeIfCancelled = () => {
      if (this.cancelledCallIds.has(callId)) {
        this.cancelledCallIds.delete(callId);
        return true;
      }
      return false;
    };

    if (name === 'set_view') {
      const requested = String(rawArgs.scope || 'auto').toLowerCase();
      if (!['auto', 'active_window', 'display'].includes(requested)) {
        const resp = { ok: false, error: 'INVALID_VIEW', message: 'Use scope "auto", "active_window", or "display".' };
        this.#emit({ event: 'tool_result', id: callId, name, ok: false, error: 'INVALID_VIEW', durationMs: Date.now() - started });
        return consumeIfCancelled() ? null : { id: callId, name, response: resp, mutated: false };
      }
      this.viewMode = requested;
      await this.#captureAndStreamFrame(true);
      const resp = { ok: true, viewMode: this.viewMode, activeView: this.latestStreamView };
      this.#emit({ event: 'tool_result', id: callId, name, ok: true, error: null, durationMs: Date.now() - started });
      return consumeIfCancelled() ? null : { id: callId, name, response: resp, mutated: false };
    }

    if (name === 'set_talkback') {
      const mode = normalizeTalkbackMode(rawArgs.mode || 'full');
      this.setTalkbackMode(mode);
      const resp = { ok: true, talkbackMode: mode };
      this.#emit({ event: 'tool_result', id: callId, name, ok: true, error: null, durationMs: Date.now() - started });
      return consumeIfCancelled() ? null : { id: callId, name, response: resp, mutated: false };
    }

    if (name === 'set_mode') {
      const mode = normalizeInteractionMode(rawArgs.mode || 'action');
      this.setInteractionMode(mode);
      const resp = { ok: true, interactionMode: mode };
      this.#emit({ event: 'tool_result', id: callId, name, ok: true, error: null, durationMs: Date.now() - started });
      return consumeIfCancelled() ? null : { id: callId, name, response: resp, mutated: false };
    }

    // Strict Guidance Mode read-only boundary: block any mutating desktop/automation tool!
    if (this.interactionMode === 'guidance' && !GUIDANCE_READONLY_TOOLS.has(name)) {
      const resp = {
        ok: false,
        error: 'GUIDANCE_MODE_READ_ONLY',
        interactionMode: 'guidance',
        message:
          `Blocked "${name}" because Guidance Mode (read-only coaching) is active. Highlight the next UI control visually with annotate_screen and coach the user instead, or call set_mode(mode="action") if the user explicitly asks you to take over.`,
      };
      this.#emit({
        event: 'tool_result',
        id: callId,
        name,
        ok: false,
        error: 'GUIDANCE_MODE_READ_ONLY',
        durationMs: Date.now() - started,
      });
      return consumeIfCancelled() ? null : { id: callId, name, response: resp, mutated: false };
    }

    if (name === 'create_automation' || name === 'list_automations' || name === 'run_automation') {
      if (typeof this.invokeTool !== 'function') {
        const resp = { ok: false, error: 'NO_TOOL_EXECUTOR', message: 'Automation engine is not attached.' };
        this.#emit({ event: 'tool_result', id: callId, name, ok: false, error: 'NO_TOOL_EXECUTOR', durationMs: Date.now() - started });
        return consumeIfCancelled() ? null : { id: callId, name, response: resp, mutated: false };
      }
      const mappedArgs =
        name === 'create_automation'
          ? {
              action: 'create',
              name: rawArgs.name || '',
              instructions: rawArgs.instructions || '',
              trigger: {
                type: rawArgs.triggerType || (rawArgs.processName ? 'app_opened' : 'manual'),
                processName: rawArgs.processName || '',
                titleContains: rawArgs.titleContains || '',
              },
              useRecentTrace: rawArgs.useRecentTrace !== false,
            }
          : name === 'list_automations'
            ? { action: 'list' }
            : { action: 'run', id: rawArgs.idOrName || '' };

      let resp;
      try {
        const mcpRes = await this.invokeTool('manage_automations', mappedArgs);
        resp = mcpRes?.content?.[0]?.text ? JSON.parse(mcpRes.content[0].text) : { ok: !mcpRes?.isError };
        if (mcpRes?.isError && resp && resp.ok !== false) resp.ok = false;
      } catch (err) {
        resp = { ok: false, error: err?.code || 'AUTOMATION_ERROR', message: redactKey(err?.message || err) };
      }
      this.#emit({
        event: 'tool_result',
        id: callId,
        name,
        ok: resp?.ok !== false,
        error: resp?.error || null,
        durationMs: Date.now() - started,
      });
      return consumeIfCancelled() ? null : { id: callId, name, response: resp, mutated: name === 'run_automation' };
    }

    if (name === 'remember_ui_element' || name === 'list_ui_landmarks') {
      if (typeof this.invokeTool !== 'function') {
        const resp = { ok: false, error: 'NO_TOOL_EXECUTOR', message: 'Landmark store is not attached.' };
        this.#emit({ event: 'tool_result', id: callId, name, ok: false, error: 'NO_TOOL_EXECUTOR', durationMs: Date.now() - started });
        return consumeIfCancelled() ? null : { id: callId, name, response: resp, mutated: false };
      }
      const mappedArgs =
        name === 'remember_ui_element'
          ? {
              action: 'save',
              nickname: rawArgs.nickname || '',
              aliases: rawArgs.aliases || [],
              source: rawArgs.source || (rawArgs.badgeNumber ? 'badge' : rawArgs.ref ? 'ref' : 'cursor'),
              badgeNumber: rawArgs.badgeNumber,
              ref: rawArgs.ref,
            }
          : {
              action: 'list',
              processName: rawArgs.processName || '',
            };
      let resp;
      try {
        const mcpRes = await this.invokeTool('manage_landmarks', mappedArgs);
        resp = mcpRes?.content?.[0]?.text ? JSON.parse(mcpRes.content[0].text) : { ok: !mcpRes?.isError };
        if (mcpRes?.isError && resp && resp.ok !== false) resp.ok = false;
      } catch (err) {
        resp = { ok: false, error: err?.code || 'LANDMARK_ERROR', message: redactKey(err?.message || err) };
      }
      this.#emit({
        event: 'tool_result',
        id: callId,
        name,
        ok: resp?.ok !== false,
        error: resp?.error || null,
        durationMs: Date.now() - started,
      });
      return consumeIfCancelled() ? null : { id: callId, name, response: resp, mutated: false };
    }

    if (typeof this.invokeTool !== 'function') {
      const resp = { ok: false, error: 'NO_TOOL_EXECUTOR', message: 'Desktop tool executor is not attached.' };
      this.#emit({ event: 'tool_result', id: callId, name, ok: false, error: 'NO_TOOL_EXECUTOR', durationMs: Date.now() - started });
      return consumeIfCancelled() ? null : { id: callId, name, response: resp, mutated: false };
    }

    let response;
    try {
      const prepared = this.#prepareToolArgs(name, rawArgs);
      const mcpRes = await this.invokeTool(name, prepared);
      let parsed = null;
      try {
        parsed = mcpRes?.content?.[0]?.text ? JSON.parse(mcpRes.content[0].text) : mcpRes;
      } catch {
        parsed = { ok: !mcpRes?.isError, raw: mcpRes?.content?.[0]?.text || '' };
      }
      if (mcpRes?.isError && parsed && parsed.ok !== false) {
        parsed.ok = false;
      }
      response = parsed || { ok: !mcpRes?.isError };
    } catch (err) {
      response = {
        ok: false,
        error: err?.code || err?.name || 'TOOL_ERROR',
        message: redactKey(err?.message || err),
      };
    }

    this.#recordLastClick(name, response);

    const hasNoVisual =
      response?.verification?.warning === 'NO_VISUAL_CHANGE' ||
      (name === 'batch' &&
        Array.isArray(response?.results) &&
        response.results.some((s) => s?.verification?.warning === 'NO_VISUAL_CHANGE'));
    const noVisualWarn = hasNoVisual ? 'NO_VISUAL_CHANGE' : null;
    this.#emit({
      event: 'tool_result',
      id: callId,
      name,
      ok: response?.ok !== false && !noVisualWarn,
      error: response?.error || noVisualWarn || null,
      durationMs: Date.now() - started,
    });

    if (consumeIfCancelled()) {
      return null;
    }

    const mutated = !['list_windows', 'inspect_ui', 'inspect_cursor', 'show_number_badges', 'list_ui_landmarks', 'remember_ui_element'].includes(name);
    const hasSlowBatchStep =
      name === 'batch' &&
      Array.isArray(rawArgs?.steps) &&
      rawArgs.steps.some((st) => st && (st.action === 'launch_app' || st.action === 'focus_window'));
    return { id: callId, name, response, mutated, hasSlowBatchStep };
  }

  async #handleLiveToolBatch(calls) {
    const list = Array.isArray(calls) ? calls : [];
    if (list.length === 0) return;

    const batchSock = this.socket;
    const batchTurnSeq = batchSock?.userTurnSeq ?? 0;

    const results = [];
    let anyMutated = false;
    let needsSlowFollowup = false;

    for (const call of list) {
      if (!this.isRunning()) return;
      const item = await this.#executeSingleLiveTool(call);
      if (item) {
        results.push(item);
        if (item.mutated) anyMutated = true;
        if (item.name === 'launch_app' || item.name === 'focus_window' || item.hasSlowBatchStep) {
          needsSlowFollowup = true;
        }
      }
    }

    if (!this.isRunning() || results.length === 0) return;

    // Capture & send the fresh post-action video frame BEFORE sending toolResponse so Gemini
    // actually sees the updated canvas/window pixels instead of guessing before the frame arrives!
    // (windows_worker already performs a 30-45ms repaint settle inside each tool, so only 10ms needed here.)
    if (anyMutated) {
      this.triggerMotionBurst(2500);
      await new Promise((r) => setTimeout(r, 10));
      if (this.isRunning()) {
        await this.#captureAndStreamFrame(true).catch(() => {});
      }
    } else if (this.interactionMode === 'guidance' && results.some((r) => r.name === 'annotate_screen')) {
      // In Guidance Mode, boost FPS briefly right after drawing highlights so Nova sees the user's click immediately!
      this.triggerMotionBurst(3500);
    }

    if (!this.isRunning()) return;

    // Drop any calls cancelled while awaiting the post-action frame capture.
    const activeResults = results.filter((item) => {
      if (this.cancelledCallIds.has(item.id)) {
        this.cancelledCallIds.delete(item.id);
        return false;
      }
      return true;
    });
    if (activeResults.length === 0) return;

    const payload = activeResults.map((item) => {
      const r = item.response;
      if (!r || typeof r !== 'object') {
        return { id: item.id, name: item.name, response: r };
      }
      const noVisual =
        r.verification?.warning === 'NO_VISUAL_CHANGE' ||
        (item.name === 'batch' &&
          Array.isArray(r.results) &&
          r.results.some((s) => s?.verification?.warning === 'NO_VISUAL_CHANGE'));
      return {
        id: item.id,
        name: item.name,
        response: noVisual
          ? {
              ...r,
              ok: false,
              verified: false,
              error: 'NO_VISUAL_CHANGE',
              warning: 'NO_VISUAL_CHANGE: Nothing visibly changed on screen. Do NOT claim success — diagnose why and retry or tell the user.',
              activeView: this.latestStreamView,
            }
          : { ...r, activeView: this.latestStreamView },
      };
    });

    const anyFailed = payload.some((p) => p?.response?.ok === false || p?.response?.error === 'NO_VISUAL_CHANGE');
    if (this.socket === batchSock && batchSock && batchSock.userTurnSeq === batchTurnSeq) {
      batchSock.markTurnToolActivity({ usedTools: anyMutated, hasFailure: anyFailed });
    }
    if (anyMutated && !anyFailed && this.talkbackMode !== 'full') {
      this.backend?.overlayControl?.({ action: 'show', message: 'Live • ✓ Done' }).catch(() => {});
    }

    if (this.socket === batchSock && batchSock?.isOpen()) {
      batchSock.sendToolResponses(payload);
    }

    if (needsSlowFollowup) {
      setTimeout(() => this.#captureAndStreamFrame(true).catch(() => {}), 650).unref?.();
    }
  }

  #handleOverlayEvent(ev) {
    if (!this.isRunning()) return;
    if (ev?.event === 'end_session') {
      const reason = ev.reason || 'Stopped completely via top control bar.';
      this.stop()
        .then(() => this.#emit({ event: 'ended', message: reason }))
        .catch(() => {});
      return;
    }
    if (ev?.event === 'mute_toggled') {
      try {
        this.setMuted(Boolean(ev.muted), { fromOverlay: true });
      } catch {}
      return;
    }
    if (ev?.event === 'talkback_changed') {
      try {
        this.setTalkbackMode(ev.mode || 'full', { fromOverlay: true });
      } catch {}
      return;
    }
    if (ev?.event === 'mode_toggled') {
      try {
        this.setInteractionMode(ev.mode || 'action', { fromOverlay: true });
      } catch {}
    }
  }

  #handleSocketEvent(ev) {
    if (ev.event === 'connected') {
      this.state = 'connected';
      if (!this.useSmartListener) {
        this.#startFrameLoop(this.config?.fps ?? 1.0);
        const startLbl = this.interactionMode === 'guidance' ? 'Live • Guidance Mode' : 'Live • Listening...';
        this.backend?.overlayControl?.({ action: 'live_on', message: startLbl }).catch(() => {});
        this.backend?.overlayControl?.({ action: 'mode', message: this.interactionMode }).catch(() => {});
        this.backend?.overlayControl?.({ action: 'talkback', message: this.talkbackMode }).catch(() => {});
      } else {
        // In Smart Listener modes, #processGatedUtterance sends the crisp first frame cleanly
        // BEFORE sending the command text, then starts the frame loop & idle sleep timer.
        this.#scheduleCloudSleep();
      }
      this.#emit(ev);
      return;
    }
    if (ev.event === 'idle') {
      if (this.useSmartListener) {
        this.gatekeeper?.touchAiActivity();
        this.#scheduleCloudSleep();
        this.backend?.overlayControl?.({ action: 'show', message: 'Live • Listening' }).catch(() => {});
      }
      this.#emit(ev);
      return;
    }
    if (ev.event === 'tool_call_batch') {
      this.#clearCloudSleep();
      this.#enqueueLiveToolBatch(ev.calls || []);
      return;
    }
    if (ev.event === 'tool_call') {
      this.#clearCloudSleep();
      this.#enqueueLiveToolBatch([ev]);
      return;
    }
    if (ev.event === 'tool_call_cancellation') {
      for (const cid of ev.ids || []) {
        this.cancelledCallIds.add(cid);
      }
      this.#emit(ev);
      return;
    }
    if (ev.event === 'transcript') {
      if (ev.role === 'user') {
        this.triggerMotionBurst(2500);
      } else if (ev.role === 'model' && ev.text) {
        this.gatekeeper?.recordHistory('ai', ev.text);
      }
      const prefix = ev.role === 'user' ? 'You: ' : 'AI: ';
      const text = String(ev.text || '').slice(0, 44);
      if (text) {
        this.backend?.overlayControl?.({ action: 'show', message: `${prefix}${text}` }).catch(() => {});
      }
      this.#emit(ev);
      return;
    }
    if (ev.event === 'error') {
      const safeMsg = redactKey(ev.message || ev.code || 'LIVE_ERROR');
      this.lastError = safeMsg;
      this.#emit({ ...ev, message: safeMsg });
      return;
    }
    if (ev.event === 'ended') {
      // In Smart Listener mode, a cloud WebSocket drop (or intentional sleep) returns cleanly
      // to local $0 standby while keeping local VAD + gatekeeper running!
      if (this.useSmartListener && this.active) {
        if (this.state !== 'standby') {
          this.#enterStandby().catch(() => {});
        }
        return;
      }
      this.active = false;
      this.state = 'idle';
      this.#clearCloudSleep();
      this.#stopFrameLoop();
      this.unsubOverlay?.();
      this.unsubOverlay = null;
      this.#stopAudioBridge().catch(() => {});
      this.gatekeeper?.close().catch(() => {});
      this.gatekeeper = null;
      this.vad = null;
      this.backend?.overlayControl?.({ action: 'live_off' }).catch(() => {});
      this.#emit(ev);
      return;
    }
    this.#emit(ev);
  }

  #clearCloudSleep() {
    if (this.idleSleepTimer) {
      clearTimeout(this.idleSleepTimer);
      this.idleSleepTimer = null;
    }
  }

  #scheduleCloudSleep() {
    this.#clearCloudSleep();
    if (!this.useSmartListener || !this.active) return;
    const sleepMs = Math.max(20000, Number(this.config?.cloudIdleSleepMs) || 65000);
    this.idleSleepTimer = setTimeout(() => {
      this.#enterStandby().catch(() => {});
    }, sleepMs);
    this.idleSleepTimer.unref?.();
  }

  async #enterStandby() {
    if (!this.active || !this.useSmartListener) return;
    this.#clearCloudSleep();
    this.#stopFrameLoop();
    this.state = 'standby';
    this.socketConnectPromise = null;
    if (this.socket) {
      const oldSock = this.socket;
      this.socket = null;
      if (oldSock.resumptionHandle) {
        this.savedResumptionHandle = oldSock.resumptionHandle;
      }
      try { oldSock.close(); } catch {}
    }
    const label =
      this.gatekeeper?.effectiveProvider === 'smart_local'
        ? `Live • Standby (Local ${this.gatekeeper?.ollamaModel || 'Ollama'})`
        : 'Live • Standby (Cloud Lite)';
    this.backend?.overlayControl?.({ action: 'show', message: label }).catch(() => {});
    this.#emit({ event: 'standby', message: 'Entered $0 idle standby — listening locally for commands.' });
  }

  #createLiveSocket(resolvedKey, { useResumption = true } = {}) {
    const cfg = this.config || {};
    const sock = new GeminiLiveSocket({
      apiKey: resolvedKey.value,
      model: cfg.model || DEFAULT_LIVE_MODEL,
      width: cfg.displaySize?.width || 1920,
      height: cfg.displaySize?.height || 1080,
      voice: cfg.voice === 'default' ? '' : (cfg.voice || ''),
      thinkingLevel: cfg.thinkingLevel || 'minimal',
      proactiveVideo: Boolean(cfg.proactiveVideo),
      talkbackMode: this.talkbackMode,
      language: this.language,
      interactionMode: this.interactionMode,
      customInstructions: this.customInstructions,
      onAudioOut: (pcm) => {
        if (this.socket !== sock) return;
        this.#playAudioOut(pcm);
      },
      onInterrupted: () => {
        if (this.socket !== sock) return;
        this.#clearAudioOut();
      },
      onEvent: (ev) => {
        if (this.socket !== sock) return;
        this.#handleSocketEvent(ev);
      },
    });
    if (useResumption && this.savedResumptionHandle) {
      sock.resumptionHandle = this.savedResumptionHandle;
    }
    return sock;
  }

  async #ensureLiveSocketConnected() {
    if (this.socket?.isOpen()) return this.socket;
    if (this.socketConnectPromise) return this.socketConnectPromise;

    const resolvedKey = resolveApiKey(this.env, this.configPath);
    if (!resolvedKey) {
      const err = new Error('GEMINI_API_KEY is required to execute commands in Gemini 4 Live.');
      err.code = 'MISSING_API_KEY';
      throw err;
    }

    const connectAttempt = (async () => {
      const hadHandle = Boolean(this.savedResumptionHandle);
      const sock = this.#createLiveSocket(resolvedKey, { useResumption: true });
      this.socket = sock;
      try {
        await sock.connect(15000);
        return sock;
      } catch (err) {
        if (this.socket === sock) this.socket = null;
        try { sock.close(); } catch {}
        // If resuming from standby failed because the saved handle expired, clear it and retry fresh once!
        if (hadHandle && this.active) {
          this.savedResumptionHandle = null;
          const freshSock = this.#createLiveSocket(resolvedKey, { useResumption: false });
          this.socket = freshSock;
          try {
            await freshSock.connect(15000);
            return freshSock;
          } catch (retryErr) {
            if (this.socket === freshSock) this.socket = null;
            try { freshSock.close(); } catch {}
            throw retryErr;
          }
        }
        throw err;
      }
    })();

    this.socketConnectPromise = connectAttempt;
    connectAttempt.finally(() => {
      if (this.socketConnectPromise === connectAttempt) {
        this.socketConnectPromise = null;
      }
    });
    return connectAttempt;
  }

  async #resolveDeicticCursorHint(text) {
    if (!hasDeicticPointerCue(text) || typeof this.invokeTool !== 'function') {
      return { isDeictic: false, cursorHint: '' };
    }
    let cursorHint = '';
    try {
      const curRes = await this.invokeTool('inspect_cursor', {});
      const parsedCur = curRes?.content?.[0]?.text ? JSON.parse(curRes.content[0].text) : null;
      if (parsedCur?.ok) {
        const el = parsedCur.element;
        const pt = parsedCur.cursor;
        if (el) {
          const desc = el.name || el.helpText || (el.nearbyLabel ? `near "${el.nearbyLabel}"` : 'unlabeled');
          cursorHint = `[Cursor target: ${el.controlType} "${desc}" ref=${el.ref} at screen (${pt?.x},${pt?.y}) — click via click_element(ref="${el.ref}") or save via remember_ui_element(source="cursor", ...)]`;
        } else if (pt) {
          cursorHint = `[User cursor is at screen (${pt.x},${pt.y}) — call inspect_cursor() or click near the visible cursor marker]`;
        }
      }
    } catch {}
    return { isDeictic: true, cursorHint };
  }

  #enqueueGatedUtterance(utt) {
    if (!this.active || !this.gatekeeper) return;
    this.gateQueue = this.gateQueue
      .then(() => this.#processGatedUtterance(utt))
      .catch((err) => {
        this.#emit({ event: 'error', code: 'GATEKEEPER_ERROR', message: redactKey(err?.message || err) });
      });
  }

  async #processGatedUtterance(utt) {
    if (!this.active || !this.gatekeeper) return;
    let activeWindow = null;
    try {
      activeWindow = await this.backend?.getForegroundWindow?.();
    } catch {}

    const decision = await this.gatekeeper.evaluateAudioUtterance(utt.pcm, {
      activeWindow,
      speechMs: utt.speechMs,
      peakRms: utt.peakRms,
      hasActiveBadges: Boolean(this.hasActiveBadges?.()),
    });
    if (!this.active) return;

    if (decision.wakeArmed) {
      // Standalone wake word ("Nova") armed for the next 15s!
      // Pre-warm the Gemini Live WebSocket in background so the upcoming command fires with 0ms wake lag!
      this.#clearCloudSleep();
      const wName = decision.wakeWord || this.wakeWord || DEFAULT_WAKE_WORD;
      this.#emit({
        event: 'wake_armed',
        wakeWord: wName,
        transcript: decision.transcript,
        message: `${wName} armed — speak your command or question now!`,
      });
      this.backend?.overlayControl?.({ action: 'show', message: `⚡ ${wName} • Speak now...` }).catch(() => {});
      this.#ensureLiveSocketConnected().catch(() => {});
      this.#scheduleCloudSleep();
      return;
    }

    if (!decision.addressed_to_ai) {
      if (decision.transcript) {
        this.#emit({
          event: 'ignored',
          transcript: decision.transcript,
          reason: decision.reason || 'Side conversation ignored',
          confidence: decision.confidence,
          provider: decision.provider,
          totalMs: decision.totalMs,
        });
        this.backend?.overlayControl?.({ action: 'show', message: 'Standby • Ignored side chat' }).catch(() => {});
      }
      return;
    }

    this.#clearCloudSleep();
    this.#emit({
      event: 'intent_accepted',
      transcript: decision.transcript,
      intent: decision.intent,
      language: decision.language || null,
      languageName: decision.languageName || null,
      confidence: decision.confidence,
      reason: decision.reason,
      provider: decision.provider,
      totalMs: decision.totalMs,
    });
    this.#emit({ event: 'transcript', role: 'user', text: decision.transcript });
    this.backend?.overlayControl?.({ action: 'show', message: `You: ${decision.transcript.slice(0, 42)}` }).catch(() => {});

    const { isDeictic, cursorHint } = await this.#resolveDeicticCursorHint(decision.transcript);
    if (!this.active) return;

    const sock = await this.#ensureLiveSocketConnected();
    if (!this.active || !sock?.isOpen()) return;
    this.triggerMotionBurst(2500);
    await this.#captureAndStreamFrame(true, { drawCursor: isDeictic }).catch(() => {});
    if (!this.active || !sock?.isOpen()) return;
    if (!this.frameTimer) {
      this.#startFrameLoop(this.config?.fps ?? 1.0, { skipInitial: true });
    }
    sock.sendText(decision.transcript, {
      intent: decision.intent,
      language: decision.language
        ? { code: decision.language, name: decision.languageName, prob: decision.languageProb }
        : null,
      cursorHint,
    });
    this.#scheduleCloudSleep();
  }

  async start(opts = {}) {
    if (this.isRunning() || this.starting) {
      return {
        ...this.getStatus(),
        alreadyRunning: true,
        message: this.starting
          ? 'A Gemini 4 Live session is already starting.'
          : 'A Gemini 4 Live session is already active.',
      };
    }

    const dryRun = Boolean(opts.dryRun);
    const resolvedKey = resolveApiKey(this.env, this.configPath);
    if (!dryRun && !resolvedKey) {
      const err = new Error(
        'GEMINI_API_KEY environment variable is not set. Set GEMINI_API_KEY in your shell or mcp_config.json env to launch Gemini 4 Live voice + video mode.',
      );
      err.code = 'MISSING_API_KEY';
      throw err;
    }

    this.starting = true;
    const myEpoch = ++this.startEpoch;
    const assertNotAborted = async () => {
      if (this.startEpoch !== myEpoch) {
        const err = new Error('Live session startup was cancelled.');
        err.code = 'LIVE_START_CANCELLED';
        throw err;
      }
    };

    try {
      const displayIndex = Math.max(0, Number.parseInt(opts.displayIndex ?? 0, 10) || 0);
      const displaySize = await this.#resolveDisplaySize(displayIndex);
      await assertNotAborted();

      const model = opts.model || this.env.COMPUTER_USE_LIVE_MODEL || DEFAULT_LIVE_MODEL;
      const thinkingLevel = opts.thinkingLevel || 'minimal';
      const voice = opts.voice || this.env.COMPUTER_USE_LIVE_VOICE || '';
      const rawFps = Number(opts.fps ?? 1.0);
      const fps = Math.max(0.2, Math.min(1.0, Number.isFinite(rawFps) ? rawFps : 1.0));
      const enableAudio = opts.enableAudio !== false;
      const talkbackMode = normalizeTalkbackMode(opts.talkbackMode ?? this.talkbackMode ?? 'full');
      const interactionMode = normalizeInteractionMode(opts.interactionMode ?? this.interactionMode ?? 'action');
      const customInstructions =
        opts.customInstructions !== undefined
          ? String(opts.customInstructions || '').trim().slice(0, 4000)
          : this.customInstructions;
      const listenMode = normalizeListenMode(opts.listenMode ?? this.env.COMPUTER_USE_LISTEN_MODE ?? 'always_on');
      const wakeWord =
        opts.wakeWord !== undefined && opts.wakeWord !== null
          ? String(opts.wakeWord).trim()
          : String(this.wakeWord ?? this.env.COMPUTER_USE_WAKE_WORD ?? DEFAULT_WAKE_WORD).trim();
      const language = String(opts.language ?? this.env.COMPUTER_USE_LANGUAGE ?? 'auto').trim() || 'auto';
      const useSmartListener = listenMode !== 'always_on' && enableAudio;

      this.recentEvents = [];
      this.lastError = null;
      this.muted = false;
      this.talkbackMode = talkbackMode;
      this.interactionMode = interactionMode;
      this.customInstructions = customInstructions;
      this.motionBurstUntilMs = 0;
      this.listenMode = listenMode;
      this.useSmartListener = useSmartListener;
      this.wakeWord = wakeWord;
      this.language = language;
      this.framesSent = 0;
      this.aiAudioEndMs = 0;
      this.aiSpeakingUntilMs = 0;
      this.viewMode = opts.viewScope || 'auto';
      this.lastClick = null;
      this.toolQueue = Promise.resolve();
      this.gateQueue = Promise.resolve();
      this.savedResumptionHandle = null;
      this.socketConnectPromise = null;
      this.frameGate = new AdaptiveFrameGate();
      this.cancelledCallIds.clear();
      this.startedAt = new Date().toISOString();
      this.state = 'starting';
      this.config = {
        model,
        thinkingLevel,
        voice: voice || 'default',
        fps,
        displayIndex,
        displaySize,
        enableAudio,
        proactiveVideo: Boolean(opts.proactiveVideo),
        talkbackMode,
        interactionMode,
        listenMode,
        wakeWord,
        language,
        ollamaModel: opts.ollamaModel || this.env.COMPUTER_USE_OLLAMA_MODEL || '',
        whisperModel: opts.whisperModel || this.env.COMPUTER_USE_WHISPER_MODEL || 'base',
        activeLatchMs: Number(opts.activeLatchMs || this.env.COMPUTER_USE_ACTIVE_LATCH_MS || 20000),
        cloudIdleSleepMs: Number(opts.cloudIdleSleepMs || this.env.COMPUTER_USE_CLOUD_SLEEP_MS || 65000),
        viewScope: this.viewMode,
        showGrid: opts.showGrid !== false,
        dryRun,
      };

      const setupPreview = buildLiveSetupMessage({
        model,
        width: displaySize.width,
        height: displaySize.height,
        voice,
        thinkingLevel,
        proactiveVideo: Boolean(opts.proactiveVideo),
        talkbackMode,
        language,
        interactionMode,
        customInstructions,
      });
      const toolCount = setupPreview.setup.tools[0].functionDeclarations.length;

      if (dryRun) {
        let audioDevices = { ok: true, inputCount: 0, outputCount: 0, disabled: true };
        if (enableAudio) {
          if (!fs.existsSync(PCM_AUDIO_SCRIPT)) {
            const err = new Error(
              `Missing local PCM audio helper at "${PCM_AUDIO_SCRIPT}". Re-sync or reinstall the plugin.`,
            );
            err.code = 'MISSING_AUDIO_BRIDGE';
            throw err;
          }
          const launcher = resolveAudioBridgeLauncher();
          audioDevices = probeAudioDevices(launcher, this.env);
        }

        const ollamaCheck = await detectOllamaStatus({
          host: this.env.COMPUTER_USE_OLLAMA_HOST,
          preferredModel: this.config.ollamaModel,
        }).catch(() => ({ available: false, models: [], selectedModel: '' }));

        const readyPayload = {
          event: 'ready',
          dryRun: true,
          transport: 'node-websocket',
          model,
          thinkingLevel,
          voice: voice || 'default',
          toolCount,
          proactiveVideo: Boolean(opts.proactiveVideo),
          talkbackMode,
          listenMode,
          wakeWord,
          language,
          ollama: ollamaCheck,
          audioEnabled: enableAudio,
          audioDevices,
        };
        this.state = 'idle';
        this.#emit(readyPayload);

        let dryRunFrameCheck = null;
        if (this.backend && typeof this.backend.screenshot === 'function') {
          try {
            const shot = await this.backend.screenshot({
              scope: 'display',
              displayIndex,
              maxWidth: 1280,
              maxHeight: 720,
              format: 'jpeg',
              quality: 68,
              annotate: 'none',
              drawCursor: false,
            });
            if (shot?.buffer) {
              const g = new AdaptiveFrameGate();
              const d1 = g.shouldSend(shot.buffer, { now: 1000 });
              const d2 = g.shouldSend(shot.buffer, { now: 2000 });
              dryRunFrameCheck = {
                frameBytes: shot.buffer.length,
                firstSent: d1.send,
                duplicateSkipped: !d2.send,
              };
            }
          } catch (err) {
            dryRunFrameCheck = { warning: err?.message || String(err) };
          }
        }

        return {
          ...this.getStatus(),
          ready: readyPayload,
          ...(dryRunFrameCheck ? { frameCheck: dryRunFrameCheck } : {}),
          message: 'Gemini 4 Live dry-run check succeeded.',
        };
      }

      // Live session: initialize optional Smart Listener gatekeeper + local PCM audio bridge
      let gatekeeperStatus = null;
      if (useSmartListener) {
        this.gatekeeper = new IntentGatekeeper({
          mode: listenMode,
          ollamaHost: this.env.COMPUTER_USE_OLLAMA_HOST,
          ollamaModel: this.config.ollamaModel,
          whisperModel: this.config.whisperModel,
          wakeWord,
          language,
          apiKey: resolvedKey.value,
          activeLatchMs: this.config.activeLatchMs,
          env: this.env,
          onEvent: (ev) => this.#emit(ev),
        });
        gatekeeperStatus = await this.gatekeeper.initialize();
        await assertNotAborted();
        this.vad = new VoiceActivitySegmenter({
          speechProgressMs: 600,
          onUtterance: (utt) => this.#enqueueGatedUtterance(utt),
          onSpeechProgress: () => {
            if (!this.active || !this.gatekeeper) return;
            if (this.socket?.isOpen()) {
              this.triggerMotionBurst(2500);
              return;
            }
            // Speculative pre-wake: if wake word is armed or user is inside active conversation latch,
            // pre-warm the Gemini Live WebSocket while they finish speaking so wake latency drops toward 0ms!
            if (this.gatekeeper.isWakeArmed() || this.gatekeeper.isInActiveLatch()) {
              this.#ensureLiveSocketConnected().catch(() => {});
            }
          },
        });
      }

      if (enableAudio) {
        await this.#startAudioBridge();
        await assertNotAborted();
      }

      const readyPayload = {
        event: 'ready',
        transport: 'node-websocket',
        model,
        thinkingLevel,
        voice: voice || 'default',
        toolCount,
        proactiveVideo: Boolean(opts.proactiveVideo),
        talkbackMode,
        interactionMode,
        listenMode,
        wakeWord,
        language,
        gatekeeper: gatekeeperStatus,
        audioEnabled: enableAudio,
      };
      this.state = useSmartListener ? 'standby' : 'ready';
      this.#emit(readyPayload);

      this.active = true;
      this.unsubOverlay?.();
      this.unsubOverlay = this.backend?.onOverlayEvent?.((ev) => this.#handleOverlayEvent(ev)) || null;

      if (useSmartListener) {
        // Smart Standby: keep Gemini Live disconnected ($0 idle cloud tokens) until an utterance passes the gatekeeper!
        const standbyMsg =
          this.gatekeeper?.effectiveProvider === 'smart_local'
            ? `Live • Standby (Local ${this.gatekeeper?.ollamaModel || 'Ollama'})`
            : 'Live • Standby (Cloud Lite)';
        this.backend?.overlayControl?.({ action: 'live_on', message: standbyMsg }).catch(() => {});
        this.backend?.overlayControl?.({ action: 'mode', message: this.interactionMode }).catch(() => {});
        this.backend?.overlayControl?.({ action: 'talkback', message: this.talkbackMode }).catch(() => {});
        this.#emit({ event: 'standby', message: `${standbyMsg} — side conversations ignored locally at $0 cloud cost.` });

        if (opts.initialPrompt) {
          await this.sendText(String(opts.initialPrompt));
          await assertNotAborted();
        }

        return {
          ...this.getStatus(),
          ready: readyPayload,
          message: `Smart Listener active (${this.gatekeeper?.effectiveProvider || listenMode}). Talk naturally — side chatter is ignored locally and Gemini wakes on demand.`,
        };
      }

      await this.#ensureLiveSocketConnected();
      await assertNotAborted();

      if (opts.initialPrompt) {
        // Ensure the model receives at least one live frame before acting on initialPrompt!
        const { isDeictic, cursorHint } = await this.#resolveDeicticCursorHint(String(opts.initialPrompt));
        await this.#captureAndStreamFrame(true, { drawCursor: isDeictic }).catch(() => {});
        await assertNotAborted();
        this.socket?.sendText(String(opts.initialPrompt), { cursorHint });
      }

      return {
        ...this.getStatus(),
        ready: readyPayload,
        message:
          'Gemini 4 Live voice + video session started. Speak naturally, click Stop or press Ctrl+Alt+Esc to halt, or call live_session(action="stop") to end.',
      };
    } catch (err) {
      this.lastError = redactKey(err?.message || err);
      await this.stop().catch(() => {});
      throw err;
    } finally {
      this.starting = false;
    }
  }

  async sendText(text) {
    if (!this.isRunning()) {
      const err = new Error('No Gemini 4 Live session is currently running.');
      err.code = 'LIVE_NOT_RUNNING';
      throw err;
    }
    const str = String(text || '');
    this.#clearCloudSleep();
    const { isDeictic, cursorHint } = await this.#resolveDeicticCursorHint(str);
    if (!this.isRunning()) {
      const err = new Error('Gemini 4 Live session stopped before message could be sent.');
      err.code = 'LIVE_NOT_RUNNING';
      throw err;
    }
    if (!this.socket?.isOpen()) {
      if (this.useSmartListener) {
        await this.#ensureLiveSocketConnected();
        if (!this.isRunning() || !this.socket?.isOpen()) {
          const err = new Error('Gemini 4 Live WebSocket closed before message could be sent.');
          err.code = 'LIVE_NOT_RUNNING';
          throw err;
        }
        await this.#captureAndStreamFrame(true, { drawCursor: isDeictic }).catch(() => {});
        if (!this.frameTimer && this.isRunning()) {
          this.#startFrameLoop(this.config?.fps ?? 1.0, { skipInitial: true });
        }
      } else {
        const err = new Error('Gemini 4 Live WebSocket is not connected.');
        err.code = 'LIVE_NOT_RUNNING';
        throw err;
      }
    } else if (isDeictic) {
      await this.#captureAndStreamFrame(true, { drawCursor: true }).catch(() => {});
    }
    if (!this.isRunning() || !this.socket?.isOpen()) {
      const err = new Error('Gemini 4 Live WebSocket is not connected.');
      err.code = 'LIVE_NOT_RUNNING';
      throw err;
    }
    this.triggerMotionBurst(2500);
    this.socket.sendText(str, { cursorHint });
    this.gatekeeper?.recordHistory('user', str, 'action');
    if (this.useSmartListener) {
      this.#scheduleCloudSleep();
    }
    return { ok: true, sent: true, length: str.length };
  }

  setMuted(muted, { fromOverlay = false } = {}) {
    if (!this.isRunning()) {
      const err = new Error('No Gemini 4 Live session is currently running.');
      err.code = 'LIVE_NOT_RUNNING';
      throw err;
    }
    this.muted = Boolean(muted);
    this.micPending = Buffer.alloc(0);
    this.#writeAudioPacket('M', Buffer.from([this.muted ? 1 : 0]));
    if (this.muted) {
      this.vad?.reset();
      this.socket?.sendAudioStreamEnd();
    }
    if (!fromOverlay) {
      this.backend?.overlayControl?.({ action: this.muted ? 'mute' : 'unmute' }).catch(() => {});
    }
    this.#emit({ event: 'status', message: this.muted ? 'Microphone muted.' : 'Microphone unmuted.' });
    return { ok: true, muted: this.muted };
  }

  setTalkbackMode(mode, { fromOverlay = false } = {}) {
    const normalized = normalizeTalkbackMode(mode);
    this.talkbackMode = normalized;
    if (this.config) {
      this.config.talkbackMode = normalized;
    }
    if (normalized === 'off') {
      this.#clearAudioOut();
    }
    this.socket?.setTalkbackMode(normalized);
    if (!fromOverlay) {
      this.backend?.overlayControl?.({ action: 'talkback', message: normalized }).catch(() => {});
    }
    const label =
      normalized === 'off'
        ? 'Talkback OFF (silent execution).'
        : normalized === 'questions_only'
          ? 'Talkback: Questions Only (silent on actions, speaks answers).'
          : 'Talkback: Full voice enabled.';
    this.#emit({ event: 'status', talkbackMode: normalized, message: label });
    return { ok: true, talkbackMode: normalized };
  }

  setInteractionMode(mode, { fromOverlay = false } = {}) {
    const normalized = normalizeInteractionMode(mode);
    this.interactionMode = normalized;
    if (this.config) {
      this.config.interactionMode = normalized;
    }
    this.socket?.setInteractionMode(normalized);
    if (!fromOverlay) {
      this.backend?.overlayControl?.({ action: 'mode', message: normalized }).catch(() => {});
    }
    const label =
      normalized === 'guidance'
        ? 'Guidance Mode active (read-only coaching with visual highlights).'
        : 'Action Mode active (direct desktop control enabled).';
    this.#emit({ event: 'status', interactionMode: normalized, message: label });
    return { ok: true, interactionMode: normalized };
  }

  setCustomInstructions(text) {
    const clean = String(text || '').trim().slice(0, 4000);
    this.customInstructions = clean;
    this.socket?.setCustomInstructions(clean);
    this.#emit({
      event: 'status',
      message: clean ? `Custom instructions updated (${clean.length} chars).` : 'Custom instructions cleared.',
    });
    return { ok: true, customInstructions: clean };
  }

  async resetMemory() {
    this.savedResumptionHandle = null;
    this.recentEvents = [];
    this.lastClick = null;
    this.gatekeeper?.clearHistory();
    const hadOpenSocket = Boolean(this.socket?.isOpen());
    if (this.socket) {
      const oldSock = this.socket;
      this.socket = null;
      oldSock.resumptionHandle = null;
      try { oldSock.close(); } catch {}
    }
    this.socketConnectPromise = null;
    this.#stopFrameLoop();

    if (this.isRunning() && (!this.useSmartListener || hadOpenSocket)) {
      if (this.useSmartListener) {
        await this.#enterStandby();
      } else {
        await this.#ensureLiveSocketConnected();
      }
    }
    this.#emit({ event: 'memory_reset', message: 'Live session memory cleared — fresh context active.' });
    return { ok: true, reset: true };
  }

  async stop() {
    this.startEpoch++;
    this.#clearCloudSleep();
    this.#stopFrameLoop();
    this.unsubOverlay?.();
    this.unsubOverlay = null;
    const wasRunning = this.active || Boolean(this.socket) || Boolean(this.audioProc) || Boolean(this.gatekeeper);
    this.active = false;
    this.useSmartListener = false;
    this.state = 'idle';
    this.aiAudioEndMs = 0;
    this.aiSpeakingUntilMs = 0;
    this.vad?.reset();
    this.vad = null;

    if (this.socket) {
      const sock = this.socket;
      this.socket = null;
      try { sock.close(); } catch {}
    }
    this.savedResumptionHandle = null;
    this.socketConnectPromise = null;

    await this.gatekeeper?.close().catch(() => {});
    this.gatekeeper = null;

    await this.#stopAudioBridge().catch(() => {});

    if (wasRunning) {
      await this.backend?.overlayControl?.({ action: 'live_off' }).catch(() => {});
    }
    return { ok: true, stopped: true, wasRunning };
  }

  async close() {
    await this.stop().catch(() => {});
  }
}
