import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { normalizeKeyCombo } from './index.mjs';

const execFileAsync = promisify(execFile);

/**
 * macOS native desktop automation backend using built-in OS tools:
 *  - screencapture + sips for screenshots
 *  - osascript (JXA + ObjC CoreGraphics / AppKit / System Events) for displays,
 *    mouse/keyboard input, window management, and accessibility tree inspection
 *  - pbcopy / pbpaste for clipboard
 *
 * Requires macOS Accessibility and Screen Recording permissions granted to the
 * host terminal / Antigravity app.
 */
export class MacOSBackend {
  constructor() {
    this.platform = 'darwin';
  }

  async init() {
    return { platform: 'darwin', ready: true };
  }

  async close() {
    // Stateless CLI invocations.
  }

  async #runJxa(script, args = []) {
    try {
      const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', script, ...args], {
        maxBuffer: 16 * 1024 * 1024,
        timeout: 30000,
      });
      return stdout.trim();
    } catch (err) {
      const stderr = err?.stderr || err?.message || String(err);
      if (/not allowed assistive access|1002|accessibility/i.test(stderr)) {
        throw new Error(
          'macOS Accessibility permission is required. Open System Settings > Privacy & Security > Accessibility and enable Antigravity (or your terminal).',
        );
      }
      throw new Error(`macOS JXA error: ${stderr.trim()}`);
    }
  }

  async getStatus() {
    const [displays, cursor, foreground] = await Promise.all([
      this.listDisplays(),
      this.getCursor(),
      this.getForegroundWindow().catch(() => null),
    ]);
    return {
      platform: 'darwin',
      backend: 'macos-native-jxa-coregraphics',
      dpiAware: true,
      displayCount: displays.displays.length,
      virtualBounds: displays.virtualBounds,
      cursor,
      foregroundWindow: foreground,
      notes: 'Requires Screen Recording & Accessibility permissions in macOS System Settings.',
    };
  }

  async listDisplays() {
    const raw = await this.#runJxa(`
      ObjC.import('AppKit');
      const screens = $.NSScreen.screens;
      const count = screens.count;
      const displays = [];
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      const primaryFrame = screens.objectAtIndex(0).frame;
      const primaryH = primaryFrame.size.height;
      for (let i = 0; i < count; i++) {
        const s = screens.objectAtIndex(i);
        const f = s.frame;
        const vf = s.visibleFrame;
        const scale = s.backingScaleFactor;
        const x = Math.round(f.origin.x);
        const y = Math.round(primaryH - f.origin.y - f.size.height);
        const w = Math.round(f.size.width);
        const h = Math.round(f.size.height);
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x + w);
        maxY = Math.max(maxY, y + h);
        displays.push({
          index: i,
          name: ObjC.unwrap(s.localizedName),
          primary: i === 0,
          scaleFactor: scale,
          bounds: { x, y, width: w, height: h },
          workArea: {
            x: Math.round(vf.origin.x),
            y: Math.round(primaryH - vf.origin.y - vf.size.height),
            width: Math.round(vf.size.width),
            height: Math.round(vf.size.height),
          }
        });
      }
      JSON.stringify({
        displays,
        virtualBounds: { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
      });
    `);
    return JSON.parse(raw);
  }

  async getCursor() {
    const raw = await this.#runJxa(`
      ObjC.import('CoreGraphics');
      const ev = $.CGEventCreate(null);
      const pt = $.CGEventGetLocation(ev);
      JSON.stringify({ x: Math.round(pt.x), y: Math.round(pt.y) });
    `);
    return JSON.parse(raw);
  }

  async getForegroundWindow() {
    const raw = await this.#runJxa(`
      const se = Application('System Events');
      const front = se.applicationProcesses.whose({ frontmost: true })[0];
      const procName = front.name();
      const pid = front.unixId();
      let title = procName;
      let bounds = null;
      try {
        const w = front.windows[0];
        title = w.name() || procName;
        const pos = w.position();
        const sz = w.size();
        bounds = { x: pos[0], y: pos[1], width: sz[0], height: sz[1] };
      } catch (e) {}
      JSON.stringify({ hwnd: String(pid), pid, processName: procName, title, bounds, isForeground: true, isElevated: false });
    `);
    return JSON.parse(raw);
  }

  async listWindows({ query = '' } = {}) {
    const raw = await this.#runJxa(`
      const se = Application('System Events');
      const procs = se.applicationProcesses.whose({ visible: true })();
      const out = [];
      for (const p of procs) {
        try {
          const procName = p.name();
          const pid = p.unixId();
          const isFront = p.frontmost();
          const wins = p.windows();
          for (let i = 0; i < wins.length; i++) {
            const w = wins[i];
            const pos = w.position();
            const sz = w.size();
            if (!sz || sz[0] <= 0 || sz[1] <= 0) continue;
            out.push({
              hwnd: pid + ':' + i,
              pid,
              processName: procName,
              title: w.name() || procName,
              bounds: { x: pos[0], y: pos[1], width: sz[0], height: sz[1] },
              isForeground: isFront && i === 0,
              isMinimized: false,
              isMaximized: false,
              isElevated: false
            });
          }
        } catch (e) {}
      }
      JSON.stringify(out);
    `);
    let windows = JSON.parse(raw);
    if (query) {
      const q = query.toLowerCase();
      windows = windows.filter(
        (w) => w.title.toLowerCase().includes(q) || w.processName.toLowerCase().includes(q),
      );
    }
    return { windows };
  }

  async focusWindow({ hwnd, titleContains, processName } = {}) {
    const { windows } = await this.listWindows();
    const target = windows.find((w) => {
      if (hwnd && String(w.hwnd) === String(hwnd)) return true;
      if (processName && w.processName.toLowerCase().includes(processName.toLowerCase())) return true;
      if (titleContains && w.title.toLowerCase().includes(titleContains.toLowerCase())) return true;
      return false;
    });
    if (!target) {
      throw new Error('No matching window found to focus.');
    }
    await this.#runJxa(`
      function run(argv) {
        Application(argv[0]).activate();
      }
    `, [target.processName]);
    return { ok: true, window: target };
  }

  async manageWindow({ hwnd, action, x, y, width, height }) {
    const { windows } = await this.listWindows();
    const target = windows.find((w) => String(w.hwnd) === String(hwnd)) || windows.find((w) => w.isForeground);
    if (!target) throw new Error('Target window not found.');
    const winIdx = Number(String(target.hwnd).split(':')[1] || 0);

    if (action === 'move_resize') {
      await this.#runJxa(`
        function run(argv) {
          const se = Application('System Events');
          const p = se.applicationProcesses.byName(argv[0]);
          const w = p.windows[Number(argv[1])];
          if (argv[2] !== '') w.position = [Number(argv[2]), Number(argv[3])];
          if (argv[4] !== '') w.size = [Number(argv[4]), Number(argv[5])];
        }
      `, [target.processName, String(winIdx), x ?? '', y ?? '', width ?? '', height ?? '']);
    } else if (action === 'close') {
      await this.#runJxa(`
        function run(argv) { Application(argv[0]).quit(); }
      `, [target.processName]);
    } else {
      throw new Error(`Window action "${action}" is limited on macOS; use "move_resize" or "close".`);
    }
    return { ok: true, action, hwnd: target.hwnd };
  }

  async screenshot({
    scope = 'screen',
    displayIndex = 0,
    hwnd = null,
    region = null,
    maxWidth = 1600,
    format = 'png',
  } = {}) {
    const tmpFile = path.join(os.tmpdir(), `agy_cu_${Date.now()}_${Math.random().toString(36).slice(2)}.${format === 'jpeg' ? 'jpg' : 'png'}`);
    try {
      const disp = await this.listDisplays();
      let capRect = disp.virtualBounds;

      if (scope === 'display') {
        const d = disp.displays[displayIndex] || disp.displays[0];
        capRect = d.bounds;
      } else if (scope === 'active_window' || scope === 'window') {
        const win = hwnd
          ? (await this.listWindows()).windows.find((w) => String(w.hwnd) === String(hwnd))
          : await this.getForegroundWindow();
        if (win?.bounds) capRect = win.bounds;
      } else if (scope === 'region' && region) {
        capRect = {
          x: Math.round(region.x),
          y: Math.round(region.y),
          width: Math.round(region.width),
          height: Math.round(region.height),
        };
      }

      const fmtFlag = format === 'jpeg' ? 'jpg' : 'png';
      const args = ['-x', '-t', fmtFlag, '-R', `${capRect.x},${capRect.y},${capRect.width},${capRect.height}`, tmpFile];
      await execFileAsync('screencapture', args, { timeout: 15000 });

      if (maxWidth > 0) {
        await execFileAsync('sips', ['--resampleWidth', String(maxWidth), tmpFile], { timeout: 15000 }).catch(() => {});
      }

      const { stdout: dimOut } = await execFileAsync('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', tmpFile]);
      const imgW = Number(dimOut.match(/pixelWidth:\s*(\d+)/)?.[1] || capRect.width);
      const imgH = Number(dimOut.match(/pixelHeight:\s*(\d+)/)?.[1] || capRect.height);
      const buffer = fs.readFileSync(tmpFile);

      return {
        buffer,
        mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
        ext: format === 'jpeg' ? 'jpg' : 'png',
        scope,
        originX: capRect.x,
        originY: capRect.y,
        captureWidth: capRect.width,
        captureHeight: capRect.height,
        imageWidth: imgW,
        imageHeight: imgH,
        elements: [],
      };
    } finally {
      try { fs.unlinkSync(tmpFile); } catch {}
    }
  }

  async inspectUi({ maxElements = 80, query = '' } = {}) {
    const raw = await this.#runJxa(`
      function run(argv) {
        const maxEl = Number(argv[0]);
        const q = (argv[1] || '').toLowerCase();
        const se = Application('System Events');
        const front = se.applicationProcesses.whose({ frontmost: true })[0];
        const win = front.windows[0];
        const elems = win.entireContents();
        const out = [];
        for (let i = 0; i < elems.length && out.length < maxEl; i++) {
          try {
            const el = elems[i];
            const role = el.role();
            const title = String(el.title() || el.description() || el.name() || '');
            if (q && !title.toLowerCase().includes(q) && !role.toLowerCase().includes(q)) continue;
            const pos = el.position();
            const sz = el.size();
            if (!sz || sz[0] <= 0 || sz[1] <= 0) continue;
            out.push({
              ref: 'e' + (out.length + 1),
              controlType: role,
              name: title,
              enabled: Boolean(el.enabled()),
              focused: Boolean(el.focused()),
              bounds: { x: pos[0], y: pos[1], width: sz[0], height: sz[1] },
              center: { x: Math.round(pos[0] + sz[0] / 2), y: Math.round(pos[1] + sz[1] / 2) },
              patterns: []
            });
          } catch (e) {}
        }
        return JSON.stringify({ windowTitle: win.name(), processName: front.name(), elements: out });
      }
    `, [String(maxElements), query]);
    return JSON.parse(raw);
  }

  async moveMouse({ x, y }) {
    await this.#runJxa(`
      ObjC.import('CoreGraphics');
      function run(argv) {
        const pt = { x: Number(argv[0]), y: Number(argv[1]) };
        const ev = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, $.kCGMouseButtonLeft);
        $.CGEventPost($.kCGHIDEventTap, ev);
      }
    `, [String(x), String(y)]);
    return { ok: true, x, y };
  }

  async click({ x, y, button = 'left', clicks = 1 }) {
    await this.#runJxa(`
      ObjC.import('CoreGraphics');
      function run(argv) {
        const pt = { x: Number(argv[0]), y: Number(argv[1]) };
        const btn = argv[2];
        const count = Number(argv[3]);
        const downType = btn === 'right' ? $.kCGEventRightMouseDown : btn === 'middle' ? $.kCGEventOtherMouseDown : $.kCGEventLeftMouseDown;
        const upType = btn === 'right' ? $.kCGEventRightMouseUp : btn === 'middle' ? $.kCGEventOtherMouseUp : $.kCGEventLeftMouseUp;
        const cgBtn = btn === 'right' ? $.kCGMouseButtonRight : btn === 'middle' ? $.kCGMouseButtonCenter : $.kCGMouseButtonLeft;
        for (let i = 1; i <= count; i++) {
          const down = $.CGEventCreateMouseEvent(null, downType, pt, cgBtn);
          const up = $.CGEventCreateMouseEvent(null, upType, pt, cgBtn);
          $.CGEventSetIntegerValueField(down, $.kCGMouseEventClickState, i);
          $.CGEventSetIntegerValueField(up, $.kCGMouseEventClickState, i);
          $.CGEventPost($.kCGHIDEventTap, down);
          $.CGEventPost($.kCGHIDEventTap, up);
        }
      }
    `, [String(x), String(y), button, String(clicks)]);
    return { ok: true, x, y, button, clicks };
  }

  async mouseButton({ x, y, button = 'left', action = 'down' }) {
    await this.#runJxa(`
      ObjC.import('CoreGraphics');
      function run(argv) {
        const pt = { x: Number(argv[0]), y: Number(argv[1]) };
        const btn = argv[2];
        const isDown = argv[3] === 'down';
        const evType = btn === 'right'
          ? (isDown ? $.kCGEventRightMouseDown : $.kCGEventRightMouseUp)
          : btn === 'middle'
            ? (isDown ? $.kCGEventOtherMouseDown : $.kCGEventOtherMouseUp)
            : (isDown ? $.kCGEventLeftMouseDown : $.kCGEventLeftMouseUp);
        const cgBtn = btn === 'right' ? $.kCGMouseButtonRight : btn === 'middle' ? $.kCGMouseButtonCenter : $.kCGMouseButtonLeft;
        const ev = $.CGEventCreateMouseEvent(null, evType, pt, cgBtn);
        $.CGEventPost($.kCGHIDEventTap, ev);
      }
    `, [String(x), String(y), button, action]);
    return { ok: true, x, y, button, action };
  }

  async drag({ startX, startY, endX, endY, button = 'left', steps = 12, durationMs = 250 }) {
    await this.mouseButton({ x: startX, y: startY, button, action: 'down' });
    const stepDelay = Math.max(5, Math.round(durationMs / Math.max(1, steps)));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const cx = Math.round(startX + (endX - startX) * t);
      const cy = Math.round(startY + (endY - startY) * t);
      await this.moveMouse({ x: cx, y: cy });
      await new Promise((r) => setTimeout(r, stepDelay));
    }
    await this.mouseButton({ x: endX, y: endY, button, action: 'up' });
    return { ok: true, startX, startY, endX, endY, button };
  }

  async scroll({ x, y, deltaY = 0, deltaX = 0 }) {
    if (x !== undefined && y !== undefined) {
      await this.moveMouse({ x, y });
    }
    await this.#runJxa(`
      ObjC.import('CoreGraphics');
      function run(argv) {
        const dy = Number(argv[0]);
        const dx = Number(argv[1]);
        const ev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 2, dy, dx);
        $.CGEventPost($.kCGHIDEventTap, ev);
      }
    `, [String(Math.round(deltaY)), String(Math.round(deltaX))]);
    return { ok: true, deltaY, deltaX };
  }

  async typeText({ text, clearFirst = false, pressEnter = false }) {
    if (clearFirst) {
      await this.pressKeys({ keys: ['meta', 'a'] });
      await this.pressKeys({ keys: ['backspace'] });
    }
    await this.#runJxa(`
      function run(argv) {
        const se = Application('System Events');
        se.keystroke(argv[0]);
      }
    `, [text]);
    if (pressEnter) {
      await this.pressKeys({ keys: ['enter'] });
    }
    return { ok: true, length: text.length };
  }

  async pressKeys({ keys, repeat = 1 }) {
    const combo = normalizeKeyCombo(keys);
    const modifiers = [];
    const mainKeys = [];
    for (const k of combo) {
      if (k === 'meta') modifiers.push('command down');
      else if (k === 'ctrl') modifiers.push('control down');
      else if (k === 'alt') modifiers.push('option down');
      else if (k === 'shift') modifiers.push('shift down');
      else mainKeys.push(k);
    }
    const keyCodes = {
      enter: 36, tab: 48, space: 49, backspace: 51, escape: 53, delete: 117,
      arrowleft: 123, arrowright: 124, arrowdown: 125, arrowup: 126,
      home: 115, end: 119, pageup: 116, pagedown: 121,
      f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
    };
    const key = mainKeys[0] || '';
    for (let i = 0; i < Math.max(1, repeat); i++) {
      const usingClause = modifiers.length > 0 ? `{ using: [${modifiers.map((m) => `'${m}'`).join(', ')}] }` : '{}';
      if (keyCodes[key] !== undefined) {
        await this.#runJxa(`Application('System Events').keyCode(${keyCodes[key]}, ${usingClause});`);
      } else if (key.length === 1) {
        await this.#runJxa(`function run(argv){ Application('System Events').keystroke(argv[0], ${usingClause}); }`, [key]);
      } else {
        throw new Error(`Unsupported key "${key}" on macOS backend.`);
      }
    }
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
    const { stdout } = await execFileAsync('pbpaste', [], { maxBuffer: 4 * 1024 * 1024 });
    return { text: stdout.slice(0, maxLength), truncated: stdout.length > maxLength, totalLength: stdout.length };
  }

  async clipboardSet({ text }) {
    await new Promise((resolve, reject) => {
      const child = execFile('pbcopy', (err) => (err ? reject(err) : resolve()));
      child.stdin.end(text, 'utf8');
    });
    return { ok: true, length: text.length };
  }

  async launchApp({ target, args = [] }) {
    await execFileAsync('open', ['-a', target, ...args], { timeout: 15000 });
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
