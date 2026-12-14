import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { normalizeKeyCombo } from './index.mjs';

const execFileAsync = promisify(execFile);

/**
 * Linux desktop automation backend (X11 via xdotool/wmctrl/scrot/xclip,
 * with Wayland fallback hints for grim/ydotool/wl-clipboard).
 */
export class LinuxBackend {
  constructor() {
    this.platform = 'linux';
    this.isWayland = Boolean(process.env.WAYLAND_DISPLAY);
  }

  async init() {
    return { platform: 'linux', wayland: this.isWayland, ready: true };
  }

  async close() {}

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
    const [displays, cursor] = await Promise.all([
      this.listDisplays().catch(() => ({ displays: [], virtualBounds: { x: 0, y: 0, width: 1920, height: 1080 } })),
      this.getCursor().catch(() => null),
    ]);
    return {
      platform: 'linux',
      sessionType: this.isWayland ? 'wayland' : 'x11',
      availableTools: tools,
      displayCount: displays.displays.length,
      virtualBounds: displays.virtualBounds,
      cursor,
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
    const hwnd = idOut.trim();
    const { stdout: titleOut } = await execFileAsync('xdotool', ['getwindowname', hwnd]).catch(() => ({ stdout: '' }));
    const { stdout: pidOut } = await execFileAsync('xdotool', ['getwindowpid', hwnd]).catch(() => ({ stdout: '0' }));
    return { hwnd, pid: Number(pidOut.trim()) || 0, title: titleOut.trim(), processName: '', isForeground: true };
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
        const hwnd = parts[0];
        const pid = Number(parts[2]) || 0;
        const x = Number(parts[3]) || 0;
        const y = Number(parts[4]) || 0;
        const width = Number(parts[5]) || 0;
        const height = Number(parts[6]) || 0;
        const wmClass = parts[7] || '';
        const title = parts.slice(9).join(' ');
        return {
          hwnd,
          pid,
          processName: wmClass,
          title,
          bounds: { x, y, width, height },
          isForeground: active ? parseInt(hwnd, 16) === Number(active.hwnd) : false,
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
    await this.#requireCmd('wmctrl', 'Install with: sudo apt install wmctrl');
    const { windows } = await this.listWindows();
    const target = windows.find((w) => {
      if (hwnd && String(w.hwnd).toLowerCase() === String(hwnd).toLowerCase()) return true;
      if (processName && w.processName.toLowerCase().includes(processName.toLowerCase())) return true;
      if (titleContains && w.title.toLowerCase().includes(titleContains.toLowerCase())) return true;
      return false;
    });
    if (!target) throw new Error('No matching window found.');
    await execFileAsync('wmctrl', ['-ia', target.hwnd]);
    return { ok: true, window: target };
  }

  async manageWindow({ hwnd, action, x, y, width, height }) {
    await this.#requireCmd('wmctrl', 'Install with: sudo apt install wmctrl');
    if (action === 'close') {
      await execFileAsync('wmctrl', ['-ic', String(hwnd)]);
    } else if (action === 'maximize') {
      await execFileAsync('wmctrl', ['-ir', String(hwnd), '-b', 'add,maximized_vert,maximized_horz']);
    } else if (action === 'restore') {
      await execFileAsync('wmctrl', ['-ir', String(hwnd), '-b', 'remove,maximized_vert,maximized_horz']);
    } else if (action === 'move_resize') {
      await execFileAsync('wmctrl', ['-ir', String(hwnd), '-e', `0,${x ?? -1},${y ?? -1},${width ?? -1},${height ?? -1}`]);
    } else if (action === 'minimize') {
      await this.#requireCmd('xdotool', 'Install with: sudo apt install xdotool');
      await execFileAsync('xdotool', ['windowminimize', String(hwnd)]);
    }
    return { ok: true, action, hwnd };
  }

  async screenshot({ scope = 'screen', region = null, format = 'png' } = {}) {
    const ext = format === 'jpeg' ? 'jpg' : 'png';
    const tmpFile = path.join(os.tmpdir(), `agy_cu_${Date.now()}.${ext}`);
    try {
      const disp = await this.listDisplays();
      const capRect = scope === 'region' && region ? region : disp.virtualBounds;
      if (this.isWayland && (await this.#which('grim'))) {
        const args = scope === 'region' && region
          ? ['-g', `${region.x},${region.y} ${region.width}x${region.height}`, tmpFile]
          : [tmpFile];
        await execFileAsync('grim', args, { timeout: 15000 });
      } else if (await this.#which('scrot')) {
        const args = scope === 'region' && region
          ? ['-a', `${region.x},${region.y},${region.width},${region.height}`, '-o', tmpFile]
          : ['-o', tmpFile];
        await execFileAsync('scrot', args, { timeout: 15000 });
      } else if (await this.#which('import')) {
        await execFileAsync('import', ['-window', 'root', tmpFile], { timeout: 15000 });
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
        elements: [],
      };
    } finally {
      try { fs.unlinkSync(tmpFile); } catch {}
    }
  }

  async inspectUi() {
    return {
      windowTitle: (await this.getForegroundWindow().catch(() => null))?.title || '',
      elements: [],
      note: 'UI Automation tree inspection requires AT-SPI bindings on Linux; use screenshot with coordinateSpace: "normalized" or "screenshot".',
    };
  }

  async moveMouse({ x, y }) {
    await this.#requireCmd('xdotool', 'Install with: sudo apt install xdotool');
    await execFileAsync('xdotool', ['mousemove', '--sync', String(Math.round(x)), String(Math.round(y))]);
    return { ok: true, x, y };
  }

  async click({ x, y, button = 'left', clicks = 1 }) {
    await this.#requireCmd('xdotool', 'Install with: sudo apt install xdotool');
    const btnNum = button === 'right' ? '3' : button === 'middle' ? '2' : '1';
    await execFileAsync('xdotool', [
      'mousemove', '--sync', String(Math.round(x)), String(Math.round(y)),
      'click', '--repeat', String(clicks), btnNum,
    ]);
    return { ok: true, x, y, button, clicks };
  }

  async mouseButton({ x, y, button = 'left', action = 'down' }) {
    await this.#requireCmd('xdotool', 'Install with: sudo apt install xdotool');
    const btnNum = button === 'right' ? '3' : button === 'middle' ? '2' : '1';
    await execFileAsync('xdotool', [
      'mousemove', '--sync', String(Math.round(x)), String(Math.round(y)),
      action === 'down' ? 'mousedown' : 'mouseup', btnNum,
    ]);
    return { ok: true, x, y, button, action };
  }

  async drag({ startX, startY, endX, endY, button = 'left' }) {
    await this.#requireCmd('xdotool', 'Install with: sudo apt install xdotool');
    const btnNum = button === 'right' ? '3' : button === 'middle' ? '2' : '1';
    await execFileAsync('xdotool', [
      'mousemove', '--sync', String(Math.round(startX)), String(Math.round(startY)),
      'mousedown', btnNum,
      'mousemove', '--sync', String(Math.round(endX)), String(Math.round(endY)),
      'mouseup', btnNum,
    ]);
    return { ok: true, startX, startY, endX, endY, button };
  }

  async scroll({ x, y, deltaY = 0 }) {
    await this.#requireCmd('xdotool', 'Install with: sudo apt install xdotool');
    if (x !== undefined && y !== undefined) {
      await this.moveMouse({ x, y });
    }
    const clicks = Math.max(1, Math.round(Math.abs(deltaY)));
    const btn = deltaY >= 0 ? '4' : '5';
    await execFileAsync('xdotool', ['click', '--repeat', String(clicks), btn]);
    return { ok: true, deltaY };
  }

  async typeText({ text, clearFirst = false, pressEnter = false, delayMs = 10 }) {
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
    await this.#requireCmd('xdotool', 'Install with: sudo apt install xdotool');
    const combo = normalizeKeyCombo(keys);
    const map = {
      meta: 'Super_L', ctrl: 'ctrl', alt: 'alt', shift: 'shift',
      enter: 'Return', escape: 'Escape', tab: 'Tab', space: 'space',
      backspace: 'BackSpace', delete: 'Delete',
      arrowup: 'Up', arrowdown: 'Down', arrowleft: 'Left', arrowright: 'Right',
      home: 'Home', end: 'End', pageup: 'Page_Up', pagedown: 'Page_Down',
    };
    const expr = combo.map((k) => map[k] ?? k).join('+');
    await execFileAsync('xdotool', ['key', '--repeat', String(Math.max(1, repeat)), expr]);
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

  async clipboardSet({ text }) {
    if (this.isWayland && (await this.#which('wl-copy'))) {
      await new Promise((resolve, reject) => {
        const child = execFile('wl-copy', (err) => (err ? reject(err) : resolve()));
        child.stdin.end(text, 'utf8');
      });
      return { ok: true, length: text.length };
    }
    await this.#requireCmd('xclip', 'Install with: sudo apt install xclip');
    await new Promise((resolve, reject) => {
      const child = execFile('xclip', ['-selection', 'clipboard'], (err) => (err ? reject(err) : resolve()));
      child.stdin.end(text, 'utf8');
    });
    return { ok: true, length: text.length };
  }

  async launchApp({ target, args = [] }) {
    await execFileAsync('xdg-open', [target, ...args], { timeout: 15000 });
    return { ok: true, target };
  }

  async overlayControl({ action = 'status' } = {}) {
    return {
      ok: true,
      overlay: { enabled: false, visible: false, userStopped: false, note: 'Visual desktop overlay is currently Windows-only.' },
      action,
    };
  }
}
