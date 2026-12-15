import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LIVE_MODEL,
  GeminiLiveSocket,
  buildLiveSetupMessage,
} from './gemini-live-ws.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PCM_AUDIO_SCRIPT = path.resolve(__dirname, '..', 'live', 'pcm_audio_io.py');
const DEFAULT_MCP_CONFIG_PATH = path.resolve(__dirname, '..', '..', 'mcp_config.json');
const MIC_CHUNK_BYTES = 3200; // 100ms of 16kHz 16-bit mono PCM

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
  constructor({ env = process.env, backend = null, captures = null, invokeTool = null, onEvent = null, configPath = DEFAULT_MCP_CONFIG_PATH } = {}) {
    this.env = env;
    this.configPath = configPath;
    this.backend = backend;
    this.captures = captures;
    this.invokeTool = invokeTool;
    this.onEvent = onEvent;

    this.active = false;
    this.socket = null;
    this.audioProc = null;
    this.audioStopping = false;
    this.micPending = Buffer.alloc(0);
    this.unsubOverlay = null;

    this.config = null;
    this.startedAt = null;
    this.state = 'idle';
    this.muted = false;
    this.lastError = null;
    this.recentEvents = [];
    this.frameTimer = null;
    this.frameBusy = false;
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

  async #captureAndStreamFrame(force = false) {
    if (!this.isRunning() || !this.socket?.isOpen() || this.frameBusy || !this.backend || typeof this.backend.screenshot !== 'function') {
      return;
    }
    this.frameBusy = true;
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
        drawCursor: false,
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
      this.frameBusy = false;
    }
  }

  #startFrameLoop(fps) {
    this.#stopFrameLoop();
    const intervalMs = Math.max(1000, Math.round(1000 / Math.max(0.2, Math.min(1.0, fps))));
    this.#captureAndStreamFrame(true).catch(() => {});
    this.frameTimer = setInterval(() => {
      if (!this.isRunning()) {
        this.#stopFrameLoop();
        return;
      }
      this.#captureAndStreamFrame(false).catch(() => {});
    }, intervalMs);
    this.frameTimer.unref?.();
  }

  #stopFrameLoop() {
    if (this.frameTimer) {
      clearInterval(this.frameTimer);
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
    this.#writeAudioPacket('A', pcmBuf);
  }

  #clearAudioOut() {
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
      if (!this.active || this.muted || !this.socket?.isOpen()) return;
      this.micPending = this.micPending.length > 0 ? Buffer.concat([this.micPending, chunk]) : chunk;
      while (this.micPending.length >= MIC_CHUNK_BYTES) {
        const frame = this.micPending.subarray(0, MIC_CHUNK_BYTES);
        this.micPending = this.micPending.subarray(MIC_CHUNK_BYTES);
        this.socket?.sendAudioPcm(frame);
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

    this.#emit({ event: 'tool_call', id: callId, name, args: rawArgs });

    if (name === 'set_view') {
      const requested = String(rawArgs.scope || 'auto').toLowerCase();
      if (!['auto', 'active_window', 'display'].includes(requested)) {
        const resp = { ok: false, error: 'INVALID_VIEW', message: 'Use scope "auto", "active_window", or "display".' };
        this.#emit({ event: 'tool_result', id: callId, name, ok: false, error: 'INVALID_VIEW', durationMs: Date.now() - started });
        return { id: callId, name, response: resp, mutated: false };
      }
      this.viewMode = requested;
      await this.#captureAndStreamFrame(true);
      const resp = { ok: true, viewMode: this.viewMode, activeView: this.latestStreamView };
      this.#emit({ event: 'tool_result', id: callId, name, ok: true, error: null, durationMs: Date.now() - started });
      return { id: callId, name, response: resp, mutated: false };
    }

    if (typeof this.invokeTool !== 'function') {
      const resp = { ok: false, error: 'NO_TOOL_EXECUTOR', message: 'Desktop tool executor is not attached.' };
      this.#emit({ event: 'tool_result', id: callId, name, ok: false, error: 'NO_TOOL_EXECUTOR', durationMs: Date.now() - started });
      return { id: callId, name, response: resp, mutated: false };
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
        message: err?.message || String(err),
      };
    }

    this.#recordLastClick(name, response);

    const noVisualWarn = response?.verification?.warning === 'NO_VISUAL_CHANGE' ? 'NO_VISUAL_CHANGE' : null;
    this.#emit({
      event: 'tool_result',
      id: callId,
      name,
      ok: response?.ok !== false,
      error: response?.error || noVisualWarn || null,
      durationMs: Date.now() - started,
    });

    if (this.cancelledCallIds.has(callId)) {
      this.cancelledCallIds.delete(callId);
      return null;
    }

    const mutated = name !== 'list_windows' && name !== 'inspect_ui';
    return { id: callId, name, response, mutated };
  }

  async #handleLiveToolBatch(calls) {
    const list = Array.isArray(calls) ? calls : [];
    if (list.length === 0) return;

    const results = [];
    let anyMutated = false;
    let needsSlowFollowup = false;

    for (const call of list) {
      if (!this.isRunning()) return;
      const item = await this.#executeSingleLiveTool(call);
      if (item) {
        results.push(item);
        if (item.mutated) anyMutated = true;
        if (item.name === 'launch_app' || item.name === 'focus_window') {
          needsSlowFollowup = true;
        }
      }
    }

    if (!this.isRunning() || results.length === 0) return;

    // Capture & send the fresh post-action video frame BEFORE sending toolResponse so Gemini
    // actually sees the updated canvas/window pixels instead of guessing before the frame arrives!
    // (windows_worker already performs a 30-45ms repaint settle inside each tool, so only 10ms needed here.)
    if (anyMutated) {
      await new Promise((r) => setTimeout(r, 10));
      if (this.isRunning()) {
        await this.#captureAndStreamFrame(true).catch(() => {});
      }
    }

    if (!this.isRunning()) return;

    const payload = results.map((item) => {
      const r = item.response;
      if (!r || typeof r !== 'object') {
        return { id: item.id, name: item.name, response: r };
      }
      const noVisual = r.verification?.warning === 'NO_VISUAL_CHANGE';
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

    this.socket?.sendToolResponses(payload);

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
    }
  }

  #handleSocketEvent(ev) {
    if (ev.event === 'connected') {
      this.state = 'connected';
      this.#startFrameLoop(this.config?.fps ?? 1.0);
      this.backend?.overlayControl?.({ action: 'live_on', message: 'Live • Listening...' }).catch(() => {});
      this.#emit(ev);
      return;
    }
    if (ev.event === 'tool_call_batch') {
      this.#enqueueLiveToolBatch(ev.calls || []);
      return;
    }
    if (ev.event === 'tool_call') {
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
      const prefix = ev.role === 'user' ? 'You: ' : 'AI: ';
      const text = String(ev.text || '').slice(0, 44);
      if (text) {
        this.backend?.overlayControl?.({ action: 'show', message: `${prefix}${text}` }).catch(() => {});
      }
      this.#emit(ev);
      return;
    }
    if (ev.event === 'error') {
      this.lastError = ev.message || ev.code || 'LIVE_ERROR';
      this.#emit(ev);
      return;
    }
    if (ev.event === 'ended') {
      this.active = false;
      this.state = 'idle';
      this.#stopFrameLoop();
      this.unsubOverlay?.();
      this.unsubOverlay = null;
      this.#stopAudioBridge().catch(() => {});
      this.backend?.overlayControl?.({ action: 'live_off' }).catch(() => {});
      this.#emit(ev);
      return;
    }
    this.#emit(ev);
  }

  async start(opts = {}) {
    if (this.isRunning()) {
      return {
        ...this.getStatus(),
        alreadyRunning: true,
        message: 'A Gemini 4 Live session is already active.',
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

    const displayIndex = Math.max(0, Number.parseInt(opts.displayIndex ?? 0, 10) || 0);
    const displaySize = await this.#resolveDisplaySize(displayIndex);
    const model = opts.model || this.env.COMPUTER_USE_LIVE_MODEL || DEFAULT_LIVE_MODEL;
    const thinkingLevel = opts.thinkingLevel || 'minimal';
    const voice = opts.voice || this.env.COMPUTER_USE_LIVE_VOICE || '';
    const fps = Math.max(0.2, Math.min(1.0, Number(opts.fps ?? 1.0)));
    const enableAudio = opts.enableAudio !== false;

    this.recentEvents = [];
    this.lastError = null;
    this.muted = false;
    this.framesSent = 0;
    this.viewMode = opts.viewScope || 'auto';
    this.lastClick = null;
    this.toolQueue = Promise.resolve();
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

      const readyPayload = {
        event: 'ready',
        dryRun: true,
        transport: 'node-websocket',
        model,
        thinkingLevel,
        voice: voice || 'default',
        toolCount,
        proactiveVideo: Boolean(opts.proactiveVideo),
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

    // Live session: start optional local PCM audio bridge, then connect pure Node WebSocket
    if (enableAudio) {
      await this.#startAudioBridge();
    }

    const readyPayload = {
      event: 'ready',
      transport: 'node-websocket',
      model,
      thinkingLevel,
      voice: voice || 'default',
      toolCount,
      proactiveVideo: Boolean(opts.proactiveVideo),
      audioEnabled: enableAudio,
    };
    this.state = 'ready';
    this.#emit(readyPayload);

    this.socket = new GeminiLiveSocket({
      apiKey: resolvedKey.value,
      model,
      width: displaySize.width,
      height: displaySize.height,
      voice,
      thinkingLevel,
      proactiveVideo: Boolean(opts.proactiveVideo),
      onAudioOut: (pcm) => this.#playAudioOut(pcm),
      onInterrupted: () => this.#clearAudioOut(),
      onEvent: (ev) => this.#handleSocketEvent(ev),
    });

    this.active = true;
    this.unsubOverlay?.();
    this.unsubOverlay = this.backend?.onOverlayEvent?.((ev) => this.#handleOverlayEvent(ev)) || null;
    try {
      await this.socket.connect(15000);
    } catch (err) {
      this.active = false;
      this.state = 'idle';
      this.lastError = err?.message || String(err);
      this.unsubOverlay?.();
      this.unsubOverlay = null;
      this.socket?.close();
      this.socket = null;
      await this.#stopAudioBridge().catch(() => {});
      throw err;
    }

    if (opts.initialPrompt) {
      this.socket.sendText(String(opts.initialPrompt));
    }

    return {
      ...this.getStatus(),
      ready: readyPayload,
      message:
        'Gemini 4 Live voice + video session started. Speak naturally, click Stop or press Ctrl+Alt+Esc to halt, or call live_session(action="stop") to end.',
    };
  }

  sendText(text) {
    if (!this.isRunning() || !this.socket?.isOpen()) {
      const err = new Error('No Gemini 4 Live session is currently running.');
      err.code = 'LIVE_NOT_RUNNING';
      throw err;
    }
    const str = String(text || '');
    this.socket.sendText(str);
    return { ok: true, sent: true, length: str.length };
  }

  setMuted(muted, { fromOverlay = false } = {}) {
    if (!this.isRunning()) {
      const err = new Error('No Gemini 4 Live session is currently running.');
      err.code = 'LIVE_NOT_RUNNING';
      throw err;
    }
    this.muted = Boolean(muted);
    this.#writeAudioPacket('M', Buffer.from([this.muted ? 1 : 0]));
    if (this.muted) {
      this.socket?.sendAudioStreamEnd();
    }
    if (!fromOverlay) {
      this.backend?.overlayControl?.({ action: this.muted ? 'mute' : 'unmute' }).catch(() => {});
    }
    this.#emit({ event: 'status', message: this.muted ? 'Microphone muted.' : 'Microphone unmuted.' });
    return { ok: true, muted: this.muted };
  }

  async stop() {
    this.#stopFrameLoop();
    this.unsubOverlay?.();
    this.unsubOverlay = null;
    const wasRunning = this.active || Boolean(this.socket) || Boolean(this.audioProc);
    this.active = false;
    this.state = 'idle';

    if (this.socket) {
      try { this.socket.close(); } catch {}
      this.socket = null;
    }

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
