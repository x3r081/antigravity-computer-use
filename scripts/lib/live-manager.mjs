import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LIVE_CLIENT_SCRIPT = path.resolve(__dirname, '..', 'live', 'live_client.py');
const DEFAULT_MCP_CONFIG_PATH = path.resolve(__dirname, '..', '..', 'mcp_config.json');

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

export function resolveLiveClientLauncher() {
  const uvCheck = spawnSync('uv', ['--version'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
  if (uvCheck.status === 0) {
    return {
      cmd: 'uv',
      args: ['run', '--quiet', '--no-project', '--script', LIVE_CLIENT_SCRIPT],
    };
  }
  for (const c of [{ cmd: 'python', args: [] }, { cmd: 'py', args: ['-3'] }, { cmd: 'python3', args: [] }]) {
    const res = spawnSync(c.cmd, [...c.args, '-c', 'import google.genai, sounddevice; print("OK")'], {
      encoding: 'utf8',
      timeout: 6000,
      windowsHide: true,
    });
    if (res.status === 0 && (res.stdout || '').includes('OK')) {
      return { cmd: c.cmd, args: [...c.args, '-u', LIVE_CLIENT_SCRIPT] };
    }
  }
  throw new Error(
    'Live Mode requires `uv` (https://docs.astral.sh/uv/, recommended for automatic dependency caching) or Python 3.10+ with google-genai>=3.2.0 and sounddevice installed.',
  );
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
 *  - `scripts/live/live_client.py` handles ONLY Gemini 4 Live WebSocket + 16kHz/24kHz PCM audio.
 *  - `LiveSessionManager` feeds adaptive JPEG desktop frames from `backend.screenshot` and routes
 *    every NON_BLOCKING tool call directly through our guarded MCP tool handlers (`SafetyManager`).
 */
export class LiveSessionManager {
  constructor({ env = process.env, backend = null, captures = null, invokeTool = null, onEvent = null, configPath = DEFAULT_MCP_CONFIG_PATH } = {}) {
    this.env = env;
    this.configPath = configPath;
    this.backend = backend;
    this.captures = captures;
    this.invokeTool = invokeTool;
    this.onEvent = onEvent;
    this.onExit = null;

    this.proc = null;
    this.config = null;
    this.startedAt = null;
    this.state = 'idle';
    this.muted = false;
    this.lastError = null;
    this.recentEvents = [];
    this.stdoutBuf = '';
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
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null);
  }

  getStatus() {
    const hasApiKey = Boolean(resolveApiKey(this.env, this.configPath));
    return {
      ok: true,
      running: this.isRunning(),
      state: this.isRunning() ? this.state : 'idle',
      pid: this.isRunning() ? this.proc.pid : null,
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
    if (!this.isRunning() || this.frameBusy || !this.backend || typeof this.backend.screenshot !== 'function') {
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
        quality: 74,
        annotate: this.config?.showGrid === false ? 'none' : 'grid',
        drawCursor: false,
        lastClick: activeLastClick,
      });
      if (!shot?.buffer || !this.isRunning()) return;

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
      if (decision.send && this.isRunning()) {
        this.#sendCommand({ cmd: 'video_frame', jpegBase64: shot.buffer.toString('base64') });
        this.framesSent++;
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
    // Send initial frame right away, then poll adaptively at configured FPS (<= 1.0 FPS).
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

  #enqueueLiveToolCall(ev) {
    // Execute desktop tool calls strictly sequentially (FIFO) so bursts of NON_BLOCKING
    // calls (e.g. click "2", click "×", click "2", click "=") never race on the OS cursor!
    this.toolQueue = this.toolQueue
      .then(() => this.#handleLiveToolCall(ev))
      .catch(() => {});
  }

  async #handleLiveToolCall(ev) {
    const callId = ev.id;
    const name = ev.name;
    const rawArgs = ev.args || {};
    const started = Date.now();

    if (this.cancelledCallIds.has(callId)) {
      this.cancelledCallIds.delete(callId);
      return;
    }

    if (name === 'set_view') {
      const requested = String(rawArgs.scope || 'auto').toLowerCase();
      if (!['auto', 'active_window', 'display'].includes(requested)) {
        this.#sendCommand({
          cmd: 'tool_response',
          id: callId,
          name,
          response: { ok: false, error: 'INVALID_VIEW', message: 'Use scope "auto", "active_window", or "display".' },
        });
        return;
      }
      this.viewMode = requested;
      await this.#captureAndStreamFrame(true);
      const resp = { ok: true, viewMode: this.viewMode, activeView: this.latestStreamView };
      this.#emit({ event: 'tool_result', id: callId, name, ok: true, error: null, durationMs: Date.now() - started });
      if (this.isRunning()) {
        this.#sendCommand({ cmd: 'tool_response', id: callId, name, response: resp });
      }
      return;
    }

    if (typeof this.invokeTool !== 'function') {
      this.#sendCommand({
        cmd: 'tool_response',
        id: callId,
        name,
        response: { ok: false, error: 'NO_TOOL_EXECUTOR', message: 'Desktop tool executor is not attached.' },
      });
      return;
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

    this.#emit({
      event: 'tool_result',
      id: callId,
      name,
      ok: response?.ok !== false,
      error: response?.error || null,
      durationMs: Date.now() - started,
    });

    if (this.cancelledCallIds.has(callId)) {
      this.cancelledCallIds.delete(callId);
      return;
    }

    if (this.isRunning()) {
      const enriched =
        response && typeof response === 'object'
          ? { ...response, activeView: this.latestStreamView }
          : response;
      this.#sendCommand({ cmd: 'tool_response', id: callId, name, response: enriched });
      if (name !== 'list_windows' && name !== 'inspect_ui') {
        // Trigger an immediate fresh desktop frame (with lastClick crosshair) so Gemini sees the result right away.
        setTimeout(() => this.#captureAndStreamFrame(true).catch(() => {}), 60).unref?.();
        if (name === 'launch_app' || name === 'focus_window') {
          setTimeout(() => this.#captureAndStreamFrame(true).catch(() => {}), 650).unref?.();
        }
      }
    }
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
    const launcher = resolveLiveClientLauncher();
    if (!fs.existsSync(LIVE_CLIENT_SCRIPT)) {
      const err = new Error(
        `Missing Live client script at "${LIVE_CLIENT_SCRIPT}". Re-sync or reinstall the plugin (or check Windows Security quarantine).`,
      );
      err.code = 'MISSING_LIVE_CLIENT';
      throw err;
    }

    const model = opts.model || this.env.COMPUTER_USE_LIVE_MODEL || 'gemini-4-live';
    const thinkingLevel = opts.thinkingLevel || 'minimal';
    const voice = opts.voice || this.env.COMPUTER_USE_LIVE_VOICE || '';
    const fps = Math.max(0.2, Math.min(1.0, Number(opts.fps ?? 1.0)));
    const enableAudio = opts.enableAudio !== false;

    const cliArgs = [
      ...launcher.args,
      '--model', model,
      '--thinking', thinkingLevel,
      '--width', String(displaySize.width),
      '--height', String(displaySize.height),
    ];
    if (voice) cliArgs.push('--voice', voice);
    if (opts.proactiveVideo) cliArgs.push('--proactive-video');
    if (!enableAudio) cliArgs.push('--no-audio');
    if (opts.initialPrompt) cliArgs.push('--initial-prompt', String(opts.initialPrompt));
    if (dryRun) cliArgs.push('--dry-run');

    this.recentEvents = [];
    this.lastError = null;
    this.stdoutBuf = '';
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

    const childEnv = { ...this.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
    if (resolvedKey && !childEnv[resolvedKey.name]) {
      childEnv[resolvedKey.name] = resolvedKey.value;
    }

    const child = spawn(launcher.cmd, cliArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: childEnv,
    });
    this.proc = child;

    let stderrLog = '';
    child.stderr.on('data', (chunk) => {
      stderrLog += chunk.toString('utf8');
      if (stderrLog.length > 4096) stderrLog = stderrLog.slice(-4096);
    });

    const readyPayload = await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`Gemini 4 Live client timed out starting. ${stderrLog.trim()}`));
          this.stop().catch(() => {});
        }
      }, 45000);

      child.stdout.on('data', (chunk) => {
        this.stdoutBuf += chunk.toString('utf8');
        let nl;
        while ((nl = this.stdoutBuf.indexOf('\n')) !== -1) {
          const line = this.stdoutBuf.slice(0, nl).trim();
          this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
          if (!line) continue;
          let ev;
          try {
            ev = JSON.parse(line);
          } catch {
            continue;
          }
          this.#emit(ev);

          if (ev.event === 'ready') {
            this.state = dryRun ? 'dry_run_ok' : 'ready';
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve(ev);
            }
          } else if (ev.event === 'connected') {
            this.state = 'connected';
            this.#startFrameLoop(fps);
            this.backend?.overlayControl?.({ action: 'show', message: 'Live • Listening...' }).catch(() => {});
          } else if (ev.event === 'tool_call') {
            this.#enqueueLiveToolCall(ev);
          } else if (ev.event === 'tool_call_cancellation') {
            for (const cid of ev.ids || []) {
              this.cancelledCallIds.add(cid);
            }
          } else if (ev.event === 'transcript') {
            const prefix = ev.role === 'user' ? 'You: ' : 'AI: ';
            const text = String(ev.text || '').slice(0, 44);
            if (text) {
              this.backend?.overlayControl?.({ action: 'show', message: `${prefix}${text}` }).catch(() => {});
            }
          } else if (ev.event === 'error') {
            this.lastError = ev.message || ev.code || 'LIVE_ERROR';
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              const err = new Error(ev.message || 'Live session failed to start.');
              err.code = ev.code || 'LIVE_ERROR';
              reject(err);
            }
          } else if (ev.event === 'ended') {
            this.state = 'idle';
            this.#stopFrameLoop();
          }
        }
      });

      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      child.on('exit', (code) => {
        this.#stopFrameLoop();
        this.proc = null;
        this.state = 'idle';
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (dryRun && code === 0) {
            resolve({ event: 'ready', dryRun: true });
          } else {
            reject(new Error(`Gemini 4 Live client exited early (code=${code}). ${stderrLog.trim()}`));
          }
        } else if (!dryRun) {
          this.#emit({
            event: 'ended',
            code,
            message: stderrLog.trim()
              ? `Live client exited (code=${code}): ${stderrLog.trim()}`
              : `Live client exited (code=${code}).`,
          });
        }
      });
    });

    // In dry-run mode, also verify one adaptive frame capture & diff gate without hitting the network.
    let dryRunFrameCheck = null;
    if (dryRun && this.backend && typeof this.backend.screenshot === 'function') {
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
      message: dryRun
        ? 'Gemini 4 Live dry-run check succeeded.'
        : 'Gemini 4 Live voice + video session started. Speak naturally, click Stop or press Ctrl+Alt+Esc to halt, or call live_session(action="stop") to end.',
    };
  }

  #sendCommand(obj) {
    if (!this.isRunning() || !this.proc.stdin) {
      const err = new Error('No Gemini 4 Live session is currently running.');
      err.code = 'LIVE_NOT_RUNNING';
      throw err;
    }
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`, 'utf8');
  }

  sendText(text) {
    this.#sendCommand({ cmd: 'send_text', text: String(text || '') });
    return { ok: true, sent: true, length: String(text || '').length };
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    this.#sendCommand({ cmd: 'mute', muted: this.muted });
    return { ok: true, muted: this.muted };
  }

  async stop() {
    this.#stopFrameLoop();
    const child = this.proc;
    if (!child || child.exitCode !== null) {
      this.proc = null;
      this.state = 'idle';
      return { ok: true, stopped: true, wasRunning: false };
    }
    try {
      child.stdin.write(`${JSON.stringify({ cmd: 'quit' })}\n`, 'utf8');
      child.stdin.end();
    } catch {}

    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try { if (child.exitCode === null) child.kill(); } catch {}
        resolve();
      }, 2000);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });

    this.proc = null;
    this.state = 'idle';
    await this.backend?.overlayControl?.({ action: 'hide' }).catch(() => {});
    return { ok: true, stopped: true, wasRunning: true };
  }

  async close() {
    await this.stop().catch(() => {});
  }
}
