import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { normalizeKeyCombo } from './index.mjs';

const execFileAsync = promisify(execFile);

const X11_PUNCTUATION_KEYSYMS = {
  '-': 'minus',
  '+': 'plus',
  '=': 'equal',
  '.': 'period',
  ',': 'comma',
  '/': 'slash',
  '\\': 'backslash',
  ';': 'semicolon',
  ':': 'colon',
  "'": 'apostrophe',
  '"': 'quotedbl',
  '[': 'bracketleft',
  ']': 'bracketright',
  '(': 'parenleft',
  ')': 'parenright',
  '`': 'grave',
  '~': 'asciitilde',
  '!': 'exclam',
  '@': 'at',
  '#': 'numbersign',
  '$': 'dollar',
  '%': 'percent',
  '^': 'asciicircum',
  '&': 'ampersand',
  '*': 'asterisk',
  '_': 'underscore',
  '?': 'question',
  '<': 'less',
  '>': 'greater',
  '|': 'bar',
};

function toCanonicalHexHwnd(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const n = s.toLowerCase().startsWith('0x') ? Number.parseInt(s, 16) : Number.parseInt(s, 10);
  if (!Number.isFinite(n) || n <= 0) return s.toLowerCase();
  return `0x${n.toString(16)}`;
}

function readProcComm(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return '';
  try {
    return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * Linux desktop automation backend (X11 via xdotool/wmctrl/scrot/xclip,
 * with Wayland fallback hints for grim/ydotool/wl-clipboard).
 */
export class LinuxBackend {
  constructor() {
    this.platform = 'linux';
    this.isWayland = Boolean(process.env.WAYLAND_DISPLAY);
    this.userStopped = false;
    this.stopReason = null;
  }

  async init() {
    return { platform: 'linux', wayland: this.isWayland, ready: true };
  }

  async close() {}

  #assertNotStopped() {
    if (this.userStopped) {
      const err = new Error(`USER_STOPPED: ${this.stopReason || 'Automation stopped by user.'}`);
      err.code = 'USER_STOPPED';
      throw err;
    }
  }

  async #which(cmd) {
    try {
      const { stdout } = await execFileAsync('which', [cmd]);
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  async #requireCmd(cmd, installHint) {
    const found = await this.#which(cmd);
    if (!found) {
      throw new Error(`Required Linux tool "${cmd}" is not installed. ${installHint}`);
    }
    return found;
  }

  async getStatus() {
    const tools = {};
    for (const c of ['xdotool', 'wmctrl', 'scrot', 'import', 'grim', 'xclip', 'wl-copy', 'xrandr']) {
      tools[c] = Boolean(await this.#which(c));
    }
    const [displays, cursor, foreground] = await Promise.all([
      this.listDisplays().catch(() => ({ displays: [], virtualBounds: { x: 0, y: 0, width: 1920, height: 1080 } })),
      this.getCursor().catch(() => null),
      this.getForegroundWindow().catch(() => null),
    ]);
    return {
      platform: 'linux',
      sessionType: this.isWayland ? 'wayland' : 'x11',
      availableTools: tools,
      displayCount: displays.displays.length,
      virtualBounds: displays.virtualBounds,
      cursor,
      foregroundWindow: foreground,
      overlay: { enabled: false, visible: false, userStopped: this.userStopped, stopReason: this.stopReason },
      capabilities: {
        overlay: false,
        visualVerification: false,
        inspectPoint: true,
        commandBar: false,
        confirmHud: false,
      },
    };
  }

  async listDisplays() {
    const xrandr = await this.#which('xrandr');
    if (!xrandr) {
      return {
        displays: [{ index: 0, name: 'default', primary: true, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }],
        virtualBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      };
    }
    const { stdout } = await execFileAsync('xrandr', ['--query']);
    const displays = [];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const regex = /^(\S+)\s+connected\s+(primary\s+)?(\d+)x(\d+)\+(-?\d+)\+(-?\d+)/gm;
    let m;
    while ((m = regex.exec(stdout)) !== null) {
      const [, name, primary, wStr, hStr, xStr, yStr] = m;
      const x = Number(xStr), y = Number(yStr), width = Number(wStr), height = Number(hStr);
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + width);
      maxY = Math.max(maxY, y + height);
      displays.push({
        index: displays.length,
        name,
        primary: Boolean(primary),
        scaleFactor: 1,
        bounds: { x, y, width, height },
      });
    }
    if (displays.length === 0) {
      return {
        displays: [{ index: 0, name: 'default', primary: true, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }],
        virtualBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      };
    }
    return {
      displays,
      virtualBounds: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
    };
  }

  async getCursor() {
    await this.#requireCmd('xdotool', 'Install with: sudo apt install xdotool');
    const { stdout } = await execFileAsync('xdotool', ['getmouselocation', '--shell']);
    const x = Number(stdout.match(/X=(-?\d+)/)?.[1] ?? 0);
    const y = Number(stdout.match(/Y=(-?\d+)/)?.[1] ?? 0);
    return { x, y };
  }

  async getForegroundWindow() {
    const xdotool = await this.#which('xdotool');
    if (!xdotool) return null;
    const { stdout: idOut } = await execFileAsync('xdotool', ['getactivewindow']);
    const decId = idOut.trim();
    const hwnd = toCanonicalHexHwnd(decId);
    const { stdout: titleOut } = await execFileAsync('xdotool', ['getwindowname', decId]).catch(() => ({ stdout: '' }));
    const { stdout: pidOut } = await execFileAsync('xdotool', ['getwindowpid', decId]).catch(() => ({ stdout: '0' }));
    const pid = Number(pidOut.trim()) || 0;
    let processName = readProcComm(pid);
    if (!processName) {
      const { stdout: clsOut } = await execFileAsync('xdotool', ['getwindowclassname', decId]).catch(() => ({ stdout: '' }));
      processName = clsOut.trim();
    }
    let bounds = null;
    try {
      const { stdout: geomOut } = await execFileAsync('xdotool', ['getwindowgeometry', '--shell', decId]);
      const gx = Number(geomOut.match(/X=(-?\d+)/)?.[1]);
      const gy = Number(geomOut.match(/Y=(-?\d+)/)?.[1]);
      const gw = Number(geomOut.match(/WIDTH=(\d+)/)?.[1]);
      const gh = Number(geomOut.match(/HEIGHT=(\d+)/)?.[1]);
      if (Number.isFinite(gx) && Number.isFinite(gy) && gw > 0 && gh > 0) {
        bounds = { x: gx, y: gy, width: gw, height: gh };
      }
    } catch {}
    return { hwnd, pid, title: titleOut.trim(), processName, bounds, isForeground: true };
  }

  async listWindows({ query = '' } = {}) {
    await this.#requireCmd('wmctrl', 'Install with: sudo apt install wmctrl');
    const { stdout } = await execFileAsync('wmctrl', ['-lpGx']);
    const active = await this.getForegroundWindow().catch(() => null);
    let windows = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const parts = line.split(/\s+/);
        const hwnd = toCanonicalHexHwnd(parts[0]);
        const pid = Number(parts[2]) || 0;
        const x = Number(parts[3]) || 0;
        const y = Number(parts[4]) || 0;
        const width = Number(parts[5]) || 0;
        const height = Number(parts[6]) || 0;
        const wmClass = parts[7] || '';
        const title = parts.slice(9).join(' ');
        const proc = readProcComm(pid) || wmClass;
        return {
          hwnd,
          pid,
          processName: proc,
          title,
          bounds: { x, y, width, height },
          isForeground: active ? hwnd === active.hwnd : false,
          isMinimized: false,
          isMaximized: false,
          isElevated: false,
        };
      });
    if (query) {
      const q = query.toLowerCase();
      windows = windows.filter((w) => w.title.toLowerCase().includes(q) || w.processName.toLowerCase().includes(q));
    }
    return { windows };
  }

  async focusWindow({ hwnd, titleContains, processName } = {}) {
    this.#assertNotStopped();
    await this.#requireCmd('wmctrl', 'Install with: sudo apt install wmctrl');
    const { windows } = await this.listWindows();
    const targetHex = hwnd ? toCanonicalHexHwnd(hwnd) : '';
    const pq = processName ? processName.toLowerCase() : '';
    const tq = titleContains ? titleContains.toLowerCase() : '';
    const target = windows.find((w) => {
      if (targetHex) return w.hwnd === targetHex;
      if (!pq && !tq) return false;
      const pOk = !pq || w.processName.toLowerCase().includes(pq);
      const tOk = !tq || w.title.toLowerCase().includes(tq);
      return pOk && tOk;
    });
    if (!target) throw new Error('No matching window found.');
    await execFileAsync('wmctrl', ['-ia', target.hwnd]);
    return { ok: true, window: target };
  }

  async manageWindow({ hwnd, action, x, y, width, height }) {
    this.#assertNotStopped();
    await this.#requireCmd('wmctrl', 'Install with: sudo apt install wmctrl');
    let targetHwnd = hwnd ? toCanonicalHexHwnd(hwnd) : '';
    if (!targetHwnd) {
      const fg = await this.getForegroundWindow().catch(() => null);
      targetHwnd = fg?.hwnd || '';
    }
    if (!targetHwnd) {
      throw new Error('No target window found for manageWindow.');
    }
    if (action === 'close') {
      await execFileAsync('wmctrl', ['-ic', targetHwnd]);
    } else if (action === 'maximize') {
      await execFileAsync('wmctrl', ['-ir', targetHwnd, '-b', 'add,maximized_vert,maximized_horz']);
    } else if (action === 'restore') {
      await execFileAsync('wmctrl', ['-ir', targetHwnd, '-b', 'remove,maximized_vert,maximized_horz']);
    } else if (action === 'move_resize') {
      await execFileAsync('wmctrl', ['-ir', targetHwnd, '-e', `0,${x ?? -1},${y ?? -1},${width ?? -1},${height ?? -1}`]);
    } else if (action === 'minimize') {
      await this.#requireCmd('xdotool', 'Install with: sudo apt install xdotool');
      await execFileAsync('xdotool', ['windowminimize', targetHwnd]);
    } else {
      throw new Error(`Unsupported window action "${action}".`);
    }
    return { ok: true, action, hwnd: targetHwnd };
  }

  async screenshot({ scope = 'screen', displayIndex = 0, hwnd = null, region = null, format = 'png' } = {}) {
    const ext = format === 'jpeg' ? 'jpg' : 'png';
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cu-'));
    const tmpFile = path.join(tmpDir, `shot.${ext}`);
    try {
      const disp = await this.listDisplays();
      let capRect = disp.virtualBounds;
      let winMeta = null;

      if (scope === 'display') {
        const d = disp.displays[displayIndex] || disp.displays[0];
        if (d?.bounds) capRect = d.bounds;
      } else if (scope === 'active_window' || scope === 'window') {
        if (hwnd) {
          const hex = toCanonicalHexHwnd(hwnd);
          winMeta = (await this.listWindows().catch(() => ({ windows: [] }))).windows.find((w) => w.hwnd === hex) || null;
        } else {
          winMeta = await this.getForegroundWindow().catch(() => null);
        }
        if (winMeta?.bounds) capRect = winMeta.bounds;
      } else if (scope === 'region' && region) {
        capRect = {
          x: Math.round(region.x),
          y: Math.round(region.y),
          width: Math.round(region.width),
          height: Math.round(region.height),
        };
      }

      const cropArea = scope !== 'screen' && capRect && capRect.width > 0 && capRect.height > 0;
      if (this.isWayland && (await this.#which('grim'))) {
        const args = cropArea
          ? ['-g', `${capRect.x},${capRect.y} ${capRect.width}x${capRect.height}`, tmpFile]
          : [tmpFile];
        await execFileAsync('grim', args, { timeout: 15000 });
      } else if (await this.#which('scrot')) {
        const args = cropArea
          ? ['-a', `${capRect.x},${capRect.y},${capRect.width},${capRect.height}`, '-o', tmpFile]
          : ['-o', tmpFile];
        await execFileAsync('scrot', args, { timeout: 15000 });
      } else if (await this.#which('import')) {
        const args = cropArea
          ? ['-window', 'root', '-crop', `${capRect.width}x${capRect.height}+${capRect.x}+${capRect.y}`, tmpFile]
          : ['-window', 'root', tmpFile];
        await execFileAsync('import', args, { timeout: 15000 });
      } else {
        throw new Error('No screenshot utility found. Install scrot (X11) or grim (Wayland).');
      }
      const buffer = fs.readFileSync(tmpFile);
      return {
        buffer,
        mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
        ext,
        scope,
        originX: capRect.x,
        originY: capRect.y,
        captureWidth: capRect.width,
        captureHeight: capRect.height,
        imageWidth: capRect.width,
        imageHeight: capRect.height,
        windowHandle: winMeta?.hwnd ?? null,
        windowTitle: winMeta?.title ?? null,
        processName: winMeta?.processName ?? null,
        elements: [],
      };
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  }

  async inspectUi() {
    const fg = await this.getForegroundWindow().catch(() => null);
    return {
      windowHandle: fg?.hwnd ?? null,
      windowTitle: fg?.title || '',
      processName: fg?.processName || '',
      elements: [],
      note: 'UI Automation tree inspection requires AT-SPI bindings on Linux; use screenshot with coordinateSpace: "normalized" or "screenshot".',
    };
  }

  async inspectPoint({ x = null, y = null } = {}) {
    const cur = x !== null && x !== undefined && y !== null && y !== undefined
      ? { x: Math.round(Number(x)), y: Math.round(Number(y)) }
      : await this.getCursor();
    let win = await this.getForegroundWindow().catch(() => null);
    try {
      const { windows } = await this.listWindows();
      const under = windows.find((w) => {
        const b = w?.bounds;
        return b && b.width > 0 && b.height > 0 && cur.x >= b.x && cur.x < b.x + b.width && cur.y >= b.y && cur.y < b.y + b.height;
      });
      if (under) win = under;
    } catch {}

    let relativePos = null;
    if (win?.bounds && win.bounds.width > 0 && win.bounds.height > 0) {
      relativePos = {
        rx: Number(((cur.x - win.bounds.x) / win.bounds.width).toFixed(4)),
        ry: Number(((cur.y - win.bounds.y) / win.bounds.height).toFixed(4)),
      };
    }

    return {
      ok: true,
      cursor: cur,
      window: win || null,
      relativePos,
      element: null,
    };
  }

  async moveMouse({ x, y }) {
    this.#assertNotStopped();
    await this.#requireCmd('xdotool', 'Install with: sudo apt install xdotool');
    await execFileAsync('xdotool', ['mousemove', '--sync', '--', String(Math.round(x)), String(Math.round(y))]);
    return { ok: true, x, y };
  }

  async click({ x, y, button = 'left', clicks = 1, modifiers = [] }) {
    this.#assertNotStopped();
    await this.#requireCmd('xdotool', 'Install with: sudo apt install xdotool');
    const btnNum = button === 'right' ? '3' : button === 'middle' ? '2' : '1';
    const modMap = { ctrl: 'Control_L', shift: 'Shift_L', alt: 'Alt_L', meta: 'Super_L' };
    const mods = (modifiers || []).map((m) => modMap[String(m).toLowerCase()]).filter(Boolean);
    const args = ['mousemove', '--sync', '--', String(Math.round(x)), String(Math.round(y))];
    for (const m of mods) args.push('keydown', m);
    args.push('click', '--repeat', String(clicks), btnNum);
    for (const m of [...mods].reverse()) args.push('keyup', m);
    await execFileAsync('xdotool', args);
    return { ok: true, x, y, button, clicks };
  }

  async mouseButton({ x, y, button = 'left', action = 'down' }) {
    this.#assertNotStopped();
    await this.#requireCmd('xdotool', 'Install with: sudo apt install xdotool');
    const btnNum = button === 'right' ? '3' : button === 'middle' ? '2' : '1';
    await execFileAsync('xdotool', [
      'mousemove', '--sync', '--', String(Math.round(x)), String(Math.round(y)),
      action === 'down' ? 'mousedown' : 'mouseup', btnNum,
    ]);
    return { ok: true, x, y, button, action };
  }

  async drag({ startX, startY, endX, endY, button = 'left' }) {
    this.#assertNotStopped();
    await this.#requireCmd('xdotool', 'Install with: sudo apt install xdotool');
    const btnNum = button === 'right' ? '3' : button === 'middle' ? '2' : '1';
    await execFileAsync('xdotool', [
      'mousemove', '--sync', '--', String(Math.round(startX)), String(Math.round(startY)),
      'mousedown', btnNum,
      'mousemove', '--sync', '--', String(Math.round(endX)), String(Math.round(endY)),
      'mouseup', btnNum,
    ]);
    return { ok: true, startX, startY, endX, endY, button };
  }

  async scroll({ x, y, deltaY = 0, deltaX = 0 }) {
    this.#assertNotStopped();
    await this.#requireCmd('xdotool', 'Install with: sudo apt install xdotool');
    if (x !== undefined && y !== undefined) {
      await this.moveMouse({ x, y });
    }
    const dy = Math.round(Number(deltaY) || 0);
    const dx = Math.round(Number(deltaX) || 0);
    if (dy !== 0) {
      await execFileAsync('xdotool', ['click', '--repeat', String(Math.abs(dy)), dy > 0 ? '4' : '5']);
    }
    if (dx !== 0) {
      await execFileAsync('xdotool', ['click', '--repeat', String(Math.abs(dx)), dx > 0 ? '7' : '6']);
    }
    return { ok: true, deltaY: dy, deltaX: dx };
  }

  async typeText({ text, clearFirst = false, pressEnter = false, delayMs = 10 }) {
    this.#assertNotStopped();
    await this.#requireCmd('xdotool', 'Install with: sudo apt install xdotool');
    if (clearFirst) {
      await this.pressKeys({ keys: ['ctrl', 'a'] });
      await this.pressKeys({ keys: ['backspace'] });
    }
    await execFileAsync('xdotool', ['type', '--delay', String(delayMs), '--clearmodifiers', '--', text]);
    if (pressEnter) {
      await this.pressKeys({ keys: ['enter'] });
    }
    return { ok: true, length: text.length };
  }

  async pressKeys({ keys, repeat = 1 }) {
    this.#assertNotStopped();
    await this.#requireCmd('xdotool', 'Install with: sudo apt install xdotool');
    const combo = normalizeKeyCombo(keys);
    const map = {
      meta: 'Super_L', ctrl: 'ctrl', alt: 'alt', shift: 'shift',
      enter: 'Return', escape: 'Escape', tab: 'Tab', space: 'space',
      backspace: 'BackSpace', delete: 'Delete',
      arrowup: 'Up', arrowdown: 'Down', arrowleft: 'Left', arrowright: 'Right',
      home: 'Home', end: 'End', pageup: 'Page_Up', pagedown: 'Page_Down',
    };
    const expr = combo
      .map((k) => {
        if (map[k]) return map[k];
        if (/^f([1-9]|1[0-9]|20)$/.test(k)) return k.toUpperCase();
        if (X11_PUNCTUATION_KEYSYMS[k]) return X11_PUNCTUATION_KEYSYMS[k];
        return k;
      })
      .join('+');
    await execFileAsync('xdotool', ['key', '--repeat', String(Math.max(1, repeat)), '--', expr]);
    return { ok: true, keys: combo, repeat };
  }

  async clickElement({ element, button = 'left', clicks = 1 }) {
    return this.click({ x: element.center.x, y: element.center.y, button, clicks });
  }

  async setElementValue({ element, value, clearFirst = true, pressEnter = false }) {
    await this.click({ x: element.center.x, y: element.center.y, button: 'left', clicks: 1 });
    return this.typeText({ text: value, clearFirst, pressEnter });
  }

  async clipboardGet({ maxLength = 20000 } = {}) {
    if (this.isWayland && (await this.#which('wl-paste'))) {
      const { stdout } = await execFileAsync('wl-paste', ['--no-newline']);
      return { text: stdout.slice(0, maxLength), truncated: stdout.length > maxLength, totalLength: stdout.length };
    }
    await this.#requireCmd('xclip', 'Install with: sudo apt install xclip');
    const { stdout } = await execFileAsync('xclip', ['-selection', 'clipboard', '-o']);
    return { text: stdout.slice(0, maxLength), truncated: stdout.length > maxLength, totalLength: stdout.length };
  }

  #writeStdinIgnoringOutput(cmd, cmdArgs, text, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      // Ignore stdout/stderr so background clipboard owners (xclip/wl-copy) never block exit waiting on open pipes!
      const child = spawn(cmd, cmdArgs, { stdio: ['pipe', 'ignore', 'ignore'] });
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          try { child.kill(); } catch {}
          reject(new Error(`${cmd} timed out after ${timeoutMs}ms.`));
        }
      }, timeoutMs);
      child.stdin.on('error', () => {});
      child.on('error', (err) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          reject(err);
        }
      });
      child.on('close', (code) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          if (code === 0 || code === null) resolve();
          else reject(new Error(`${cmd} exited with code ${code}.`));
        }
      });
      child.stdin.end(text, 'utf8');
    });
  }

  async clipboardSet({ text }) {
    this.#assertNotStopped();
    if (this.isWayland && (await this.#which('wl-copy'))) {
      await this.#writeStdinIgnoringOutput('wl-copy', [], text);
      return { ok: true, length: text.length };
    }
    await this.#requireCmd('xclip', 'Install with: sudo apt install xclip');
    await this.#writeStdinIgnoringOutput('xclip', ['-selection', 'clipboard', '-in'], text);
    return { ok: true, length: text.length };
  }

  async launchApp({ target, args = [] }) {
    this.#assertNotStopped();
    const cleanTarget = String(target || '').trim();
    if (!cleanTarget || cleanTarget.startsWith('-')) {
      throw new Error(`Invalid launch target "${cleanTarget}".`);
    }
    const argList = Array.isArray(args) ? args.map((a) => String(a)) : [];
    const isUriOrFile = /^[a-z][a-z0-9+.-]*:/i.test(cleanTarget) || (fs.existsSync(cleanTarget) && !fs.statSync(cleanTarget).isDirectory() && argList.length === 0);
    if (isUriOrFile && argList.length === 0) {
      await execFileAsync('xdg-open', ['--', cleanTarget], { timeout: 15000 });
    } else {
      const child = spawn(cleanTarget, argList, { detached: true, stdio: 'ignore' });
      child.unref();
    }
    return { ok: true, target: cleanTarget };
  }

  async overlayControl({ action = 'status', message = '' } = {}) {
    const act = String(action || 'status').toLowerCase();
    if (act === 'stop' || act === 'end') {
      this.userStopped = true;
      this.stopReason = message || 'Stopped via overlay control';
    } else if (act === 'resume') {
      this.userStopped = false;
      this.stopReason = null;
    }
    return {
      ok: true,
      overlay: {
        enabled: false,
        visible: false,
        userStopped: this.userStopped,
        stopReason: this.stopReason,
        note: 'Visual desktop overlay is currently Windows-only; stop/resume state is enforced.',
      },
      action: act,
    };
  }
}
