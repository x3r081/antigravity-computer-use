import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeKeyCombo } from './index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.join(__dirname, 'windows_worker.py');
const REQUIRED_PY_PACKAGES = ['mss>=9.0.1', 'pillow>=10.0.0', 'uiautomation>=2.0.20', 'pynput>=1.7.7', 'pyperclip>=1.9.0', 'psutil>=5.9.0'];

/**
 * Resolve the best zero-friction Python launcher on Windows:
 *  1. `uv run --quiet --no-project --script` (auto-caches isolated PEP 723 dependencies)
 *  2. System Python 3 if required libraries are already installed
 *  3. Isolated virtualenv bootstrapped automatically under PLUGIN_DATA/venv
 */
function resolveWindowsWorkerLauncher() {
  // 1. Prefer uv (fast, cached, isolated PEP 723 script execution).
  const uvCheck = spawnSync('uv', ['--version'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
  if (uvCheck.status === 0) {
    return {
      cmd: 'uv',
      args: ['run', '--quiet', '--no-project', '--script', WORKER_SCRIPT],
    };
  }

  // 2. Locate a real Python 3 interpreter (ignoring the broken Microsoft Store stub).
  const candidates = [
    { cmd: 'python', args: [] },
    { cmd: 'py', args: ['-3'] },
    { cmd: 'python3', args: [] },
  ];
  let py = null;
  for (const c of candidates) {
    const res = spawnSync(c.cmd, [...c.args, '-c', 'import sys; print(sys.version_info.major)'], {
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true,
    });
    if (res.status === 0 && (res.stdout || '').trim() === '3') {
      py = c;
      break;
    }
  }

  if (!py) {
    throw new Error(
      'Neither `uv` nor Python 3 was found on PATH. Install `uv` (https://docs.astral.sh/uv/) or Python 3.10+ (https://www.python.org/downloads/).',
    );
  }

  // Check if system Python already has the libraries available.
  const depCheck = spawnSync(
    py.cmd,
    [...py.args, '-c', 'import mss, PIL, uiautomation, pynput, pyperclip, psutil; print("OK")'],
    { encoding: 'utf8', timeout: 6000, windowsHide: true },
  );
  if (depCheck.status === 0 && (depCheck.stdout || '').includes('OK')) {
    return { cmd: py.cmd, args: [...py.args, '-u', WORKER_SCRIPT] };
  }

  // 3. Auto-bootstrap an isolated virtualenv inside PLUGIN_DATA/venv.
  const dataDir = process.env.PLUGIN_DATA || path.join(os.tmpdir(), 'antigravity-computer-use');
  const venvDir = path.join(dataDir, 'venv');
  const venvPython = path.join(venvDir, 'Scripts', 'python.exe');

  if (!fs.existsSync(venvPython)) {
    fs.mkdirSync(dataDir, { recursive: true });
    const mk = spawnSync(py.cmd, [...py.args, '-m', 'venv', venvDir], {
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
    });
    if (mk.status !== 0) {
      throw new Error(`Failed to create isolated Python venv: ${mk.stderr || mk.stdout}`);
    }
  }

  const venvCheck = spawnSync(
    venvPython,
    ['-c', 'import mss, PIL, uiautomation, pynput, pyperclip, psutil; print("OK")'],
    { encoding: 'utf8', timeout: 6000, windowsHide: true },
  );
  if (venvCheck.status !== 0) {
    const pip = spawnSync(
      venvPython,
      ['-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', ...REQUIRED_PY_PACKAGES],
      { encoding: 'utf8', timeout: 120000, windowsHide: true },
    );
    if (pip.status !== 0) {
      throw new Error(`Failed to install Windows backend libraries in isolated venv: ${pip.stderr || pip.stdout}`);
    }
  }

  return { cmd: venvPython, args: ['-u', WORKER_SCRIPT] };
}

/**
 * Windows native backend powered by a persistent Python worker built on
 * mss, Pillow, uiautomation, pynput, pyperclip, and psutil.
 */
export class WindowsBackend {
  constructor() {
    this.platform = 'win32';
    this.proc = null;
    this.startPromise = null;
    this.pending = new Map();
    this.seq = 0;
    this.closed = false;
    this.launcher = null;
    this.overlayListeners = new Set();
    this.runtimeConfig = null;
  }

  #killProcessTree(child) {
    if (!child) return;
    const pid = child.pid;
    try {
      if (process.platform === 'win32' && pid) {
        const tk = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        tk.on('error', () => {});
        tk.unref?.();
      }
    } catch {}
    try { child.kill('SIGKILL'); } catch {}
  }

  #recycleWorker(child, err) {
    if (this.proc === child) {
      this.proc = null;
      this.startPromise = null;
    }
    this.#killProcessTree(child);
    this.#failAllPending(err);
  }

  onOverlayEvent(listener) {
    if (typeof listener !== 'function') return () => {};
    this.overlayListeners.add(listener);
    return () => this.overlayListeners.delete(listener);
  }

  async #ensureStarted() {
    if (this.closed) {
      throw new Error('WindowsBackend has been closed.');
    }
    if (this.proc && !this.proc.killed && this.proc.exitCode === null && this.startPromise) {
      return this.startPromise;
    }

    if (!this.launcher) {
      if (!fs.existsSync(WORKER_SCRIPT)) {
        throw new Error(
          `WORKER_SCRIPT_MISSING: Windows automation worker "${WORKER_SCRIPT}" is missing (commonly caused by antivirus quarantine such as Emsisoft Behavior Blocker or Windows Security). Restore it from quarantine or add an exclusion for the plugin folder, then re-sync/reinstall the plugin.`,
        );
      }
      this.launcher = resolveWindowsWorkerLauncher();
    }

    this.startPromise = new Promise((resolve, reject) => {
      const child = spawn(this.launcher.cmd, this.launcher.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      });

      this.proc = child;
      let stdoutBuf = '';
      let ready = false;
      let stderrLog = '';

      // Prevent unhandled EPIPE errors if worker dies mid-write.
      child.stdin.on('error', () => {});

      const startTimer = setTimeout(() => {
        if (!ready) {
          const err = new Error(`Windows automation worker timed out starting. stderr: ${stderrLog.trim()}`);
          if (this.proc === child) {
            this.proc = null;
            this.startPromise = null;
          }
          reject(err);
          this.#killProcessTree(child);
        }
      }, 60000);

      child.stderr.on('data', (chunk) => {
        const txt = chunk.toString('utf8');
        stderrLog += txt;
        if (stderrLog.length > 8192) stderrLog = stderrLog.slice(-8192);
      });

      child.stdout.on('data', (chunk) => {
        if (this.proc !== child && ready) return;
        stdoutBuf += chunk.toString('utf8');
        let nl;
        while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;

          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }

          if (!ready && msg.ready) {
            ready = true;
            clearTimeout(startTimer);
            if (this.runtimeConfig && child.stdin && !child.stdin.destroyed && child.stdin.writable) {
              try {
                child.stdin.write(
                  `${JSON.stringify({ id: ++this.seq, cmd: 'configure', params: this.runtimeConfig })}\n`,
                  'utf8',
                );
              } catch {}
            }
            resolve(msg);
            continue;
          }

          if (msg.notification === 'overlay_event') {
            for (const listener of this.overlayListeners) {
              try {
                listener(msg);
              } catch {}
            }
            continue;
          }

          if (msg.id !== undefined && msg.id !== null) {
            const waiter = this.pending.get(msg.id);
            if (waiter) {
              this.pending.delete(msg.id);
              clearTimeout(waiter.timer);
              if (msg.ok) waiter.resolve(msg.result);
              else {
                const rawMsg = msg.error || 'Windows worker error';
                const err = new Error(rawMsg);
                const codeMatch = rawMsg.match(/^(USER_STOPPED|USER_ACTIVE|WINDOW_FOCUS_CHANGED):/);
                if (codeMatch) err.code = codeMatch[1];
                waiter.reject(err);
              }
            }
          }
        }
      });

      child.on('error', (err) => {
        clearTimeout(startTimer);
        if (this.proc === child) {
          this.proc = null;
          this.startPromise = null;
          this.#failAllPending(err);
        }
        if (!ready) reject(err);
      });

      child.on('exit', (code, signal) => {
        clearTimeout(startTimer);
        const trimmedErr = stderrLog.trim();
        const looksQuarantined =
          !fs.existsSync(WORKER_SCRIPT) ||
          (/windows_worker\.py/i.test(trimmedErr) && /(No such file or directory|Errno 2)/i.test(trimmedErr));
        const hint = looksQuarantined
          ? ' Hint: windows_worker.py appears missing — check antivirus quarantine (e.g., Emsisoft / Windows Security) and add an exclusion for the plugin folder.'
          : '';
        const err = new Error(
          `Windows automation worker exited unexpectedly (code=${code}, signal=${signal}). ${trimmedErr}${hint}`,
        );
        if (this.proc === child) {
          this.proc = null;
          this.startPromise = null;
          this.#failAllPending(err);
        }
        if (!ready) reject(err);
      });
    });

    return this.startPromise;
  }

  #failAllPending(err) {
    for (const [id, waiter] of this.pending.entries()) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
      this.pending.delete(id);
    }
  }

  async #call(cmd, params = {}, timeoutMs = 25000) {
    await this.#ensureStarted();
    const child = this.proc;
    if (!child || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      throw new Error('Windows automation worker stdin is not writable.');
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const err = new Error(`Windows worker command "${cmd}" timed out after ${timeoutMs}ms.`);
        // Recycle wedged worker so subsequent commands don't queue behind a hung COM/UIA call.
        this.#recycleWorker(child, err);
        reject(err);
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify({ id, cmd, params })}\n`, 'utf8');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async close() {
    this.closed = true;
    const child = this.proc;
    this.proc = null;
    this.startPromise = null;
    if (child && !child.killed) {
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.write(`${JSON.stringify({ id: ++this.seq, cmd: 'quit', params: {} })}\n`, 'utf8');
          child.stdin.end();
        }
      } catch {}
      setTimeout(() => {
        try {
          if (child.exitCode === null) this.#killProcessTree(child);
        } catch {}
      }, 600).unref();
    }
    this.#failAllPending(new Error('WindowsBackend closed.'));
  }

  async getStatus() {
    return this.#call('status');
  }

  async listDisplays() {
    return this.#call('list_displays');
  }

  async getCursor() {
    return this.#call('get_cursor');
  }

  async getForegroundWindow() {
    return this.#call('get_foreground_window');
  }

  async describeWindow({ hwnd }) {
    return this.#call('describe_window', { hwnd });
  }

  async getWindowAtPoint({ x, y }) {
    return this.#call('window_at_point', { x, y });
  }

  async preflight({ points = [], hwnd = '' } = {}) {
    return this.#call('preflight', { points, hwnd });
  }

  async annotateScreen({ annotations = [], durationMs = 4000, clear = false } = {}) {
    return this.#call('annotate_screen', { annotations, durationMs, clear });
  }

  async listWindows({ query = '' } = {}) {
    return this.#call('list_windows', { query });
  }

  async focusWindow({ hwnd = null, titleContains = null, processName = null } = {}) {
    return this.#call('focus_window', { hwnd, titleContains, processName });
  }

  async manageWindow({ hwnd = null, action, x, y, width, height }) {
    return this.#call('manage_window', { hwnd, action, x, y, width, height });
  }

  async screenshot(opts = {}) {
    const raw = await this.#call('screenshot', opts, 30000);
    const buffer = raw.base64 ? Buffer.from(raw.base64, 'base64') : null;
    return {
      buffer,
      mimeType: raw.mimeType,
      ext: raw.ext,
      scope: raw.scope,
      originX: raw.originX,
      originY: raw.originY,
      captureWidth: raw.captureWidth,
      captureHeight: raw.captureHeight,
      imageWidth: raw.imageWidth,
      imageHeight: raw.imageHeight,
      windowTitle: raw.windowTitle,
      windowHandle: raw.windowHandle,
      processName: raw.processName ?? null,
      cursor: raw.cursor,
      elements: raw.elements || [],
    };
  }

  async inspectUi(opts = {}) {
    return this.#call('inspect_ui', opts, 20000);
  }

  async inspectPoint({ x = null, y = null } = {}) {
    return this.#call('inspect_point', { x, y }, 10000);
  }

  async moveMouse({ x, y, durationMs = 0 }) {
    return this.#call('move_mouse', { x, y, durationMs });
  }

  async click({ x, y, button = 'left', clicks = 1, modifiers = [] }) {
    return this.#call('click', { x, y, button, clicks, modifiers });
  }

  async clickElement({ element, method = 'auto', button = 'left', clicks = 1 }) {
    return this.#call('click_element', {
      ref: element.ref,
      method,
      button,
      clicks,
      fallbackX: element.center?.x ?? null,
      fallbackY: element.center?.y ?? null,
      expectedHwnd: element.windowHandle ?? '',
    });
  }

  async setElementValue({ element, value, clearFirst = true, pressEnter = false }) {
    return this.#call('set_element_value', {
      ref: element.ref,
      value,
      clearFirst,
      pressEnter,
      fallbackX: element.center?.x ?? null,
      fallbackY: element.center?.y ?? null,
      expectedHwnd: element.windowHandle ?? '',
    });
  }

  async mouseButton({ x, y, button = 'left', action = 'down' }) {
    return this.#call('mouse_button', { x, y, button, action });
  }

  async drag({ startX, startY, endX, endY, button = 'left', durationMs = 300, steps = 16 }) {
    return this.#call('drag', { startX, startY, endX, endY, button, durationMs, steps });
  }

  async scroll({ x, y, deltaY = 0, deltaX = 0 }) {
    return this.#call('scroll', { x, y, deltaY, deltaX });
  }

  async typeText({ text, clearFirst = false, pressEnter = false, delayMs = 0 }) {
    return this.#call('type_text', { text, clearFirst, pressEnter, delayMs });
  }

  async pressKeys({ keys, repeat = 1 }) {
    const combo = normalizeKeyCombo(keys);
    return this.#call('press_keys', { keys: combo, repeat });
  }

  async clipboardGet({ maxLength = 20000 } = {}) {
    return this.#call('clipboard_get', { maxLength });
  }

  async clipboardSet({ text }) {
    return this.#call('clipboard_set', { text });
  }

  async launchApp({ target, args = [] }) {
    return this.#call('launch_app', { target, args });
  }

  async overlayControl({ action = 'status', message = '' } = {}) {
    return this.#call('overlay', { action, message });
  }

  async configure(opts = {}) {
    this.runtimeConfig = { ...(this.runtimeConfig || {}), ...opts };
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.#call('configure', this.runtimeConfig, 10000);
    }
    return { ok: true, deferred: true };
  }

  async setSummonHotkey({ label, fsModifiers, vk }) {
    this.runtimeConfig = {
      ...(this.runtimeConfig || {}),
      summonHotkey: { label, fsModifiers, vk },
    };
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.#call('set_summon_hotkey', { label, fsModifiers, vk }, 10000);
    }
    return { ok: true, deferred: true };
  }

  async confirmAction({ id, summary, reason = '', timeoutMs = 15000 } = {}) {
    const safeTimeout = Math.max(3000, Math.min(60000, Number(timeoutMs) || 15000));
    return this.#call(
      'confirm_action',
      { id, summary, reason, timeoutMs: safeTimeout },
      safeTimeout + 5000,
    );
  }

  async startUserRecording() {
    return this.#call('start_user_recording', {});
  }

  async stopUserRecording() {
    return this.#call('stop_user_recording', {});
  }
}
