import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CaptureRegistry,
  ElementRegistry,
  computeScaledDimensions,
  findBestUiElement,
  resolvePoint,
  toWin32VirtualAbsolute,
} from '../scripts/lib/coordinates.mjs';
import { SafetyError, SafetyManager, sanitizeForAudit } from '../scripts/lib/safety.mjs';
import { normalizeKeyCombo } from '../scripts/backends/index.mjs';
import { createComputerUseServer } from '../scripts/mcp-server.mjs';
import { validatePluginDirectory } from './validate-plugin.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

// =============================================================================
// 1. Marketplace & Plugin Manifest Validation
// =============================================================================
test('plugin passes strict Antigravity Marketplace validation with zero errors and warnings', () => {
  const report = validatePluginDirectory(PLUGIN_ROOT);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);
  assert.equal(report.ok, true);
});

// =============================================================================
// 2. Coordinate Mapping & Multi-Monitor DPI Math
// =============================================================================
test('resolvePoint maps screen, screenshot, and normalized coordinates accurately on ultrawide & cropped captures', () => {
  const registry = new CaptureRegistry(4);
  // Simulate 3840x1080 ultrawide full screen scaled to 1600x450
  const cap1 = registry.register({
    scope: 'screen',
    originX: 0,
    originY: 0,
    captureWidth: 3840,
    captureHeight: 1080,
    imageWidth: 1600,
    imageHeight: 450,
  });

  const midScreen = resolvePoint({ x: 800, y: 225, coordinateSpace: 'screenshot', captureRegistry: registry });
  assert.equal(midScreen.x, 1920);
  assert.equal(midScreen.y, 540);
  assert.equal(midScreen.captureId, cap1.captureId);

  // Simulate cropped window on a secondary left monitor with negative X origin (-1920)
  const cap2 = registry.register({
    scope: 'window',
    originX: -1500,
    originY: 200,
    captureWidth: 1000,
    captureHeight: 800,
    imageWidth: 500,
    imageHeight: 400,
  });

  // Latest capture is cap2
  const winPt = resolvePoint({ x: 250, y: 200, coordinateSpace: 'screenshot', captureRegistry: registry });
  assert.equal(winPt.x, -1000);
  assert.equal(winPt.y, 600);
  assert.equal(winPt.captureId, cap2.captureId);

  // Normalized 0..1000 on cap2
  const normPt = resolvePoint({ x: 500, y: 500, coordinateSpace: 'normalized', captureRegistry: registry });
  assert.equal(normPt.x, -1000);
  assert.equal(normPt.y, 600);

  // Explicit earlier captureId still resolves accurately
  const oldPt = resolvePoint({
    x: 1000,
    y: 1000,
    coordinateSpace: 'normalized',
    captureId: cap1.captureId,
    captureRegistry: registry,
  });
  assert.equal(oldPt.x, 3839);
  assert.equal(oldPt.y, 1079);

  // Physical screen pass-through
  const direct = resolvePoint({ x: -120.4, y: 450.6, coordinateSpace: 'screen' });
  assert.equal(direct.x, -120);
  assert.equal(direct.y, 451);
});

test('toWin32VirtualAbsolute handles negative-origin multi-monitor setups cleanly', () => {
  const vb = { x: -1920, y: 0, width: 3840, height: 1080 };
  assert.deepEqual(toWin32VirtualAbsolute(-1920, 0, vb), { dx: 0, dy: 0 });
  assert.deepEqual(toWin32VirtualAbsolute(1919, 1079, vb), { dx: 65535, dy: 65535 });
  const center = toWin32VirtualAbsolute(0, 540, vb);
  assert.ok(Math.abs(center.dx - 32776) <= 10);
  assert.ok(Math.abs(center.dy - 32798) <= 35);
});

test('computeScaledDimensions preserves aspect ratio without upscaling', () => {
  assert.deepEqual(computeScaledDimensions(3840, 1080, 1600, 1080), {
    width: 1600,
    height: 450,
    scale: 1600 / 3840,
  });
  assert.deepEqual(computeScaledDimensions(800, 600, 1600, 1080), {
    width: 800,
    height: 600,
    scale: 1,
  });
});

test('ElementRegistry stores and replaces semantic UI refs with owning window metadata', () => {
  const reg = new ElementRegistry();
  reg.replace(
    [{ ref: 'e1', name: 'OK' }, { ref: 'e2', name: 'Cancel' }],
    '0x1234',
    { windowTitle: '1Password Vault', processName: '1Password' },
  );
  assert.equal(reg.count(), 2);
  assert.equal(reg.get('e1').name, 'OK');
  assert.equal(reg.get('e1').windowHandle, '0x1234');
  assert.equal(reg.get('e1').windowTitle, '1Password Vault');
  assert.equal(reg.get('e1').processName, '1Password');
  reg.replace([{ ref: 'e1', name: 'Save' }], '0x5678');
  assert.equal(reg.count(), 1);
  assert.equal(reg.get('e2'), null);
  assert.equal(reg.get('e1').windowHandle, '0x5678');
  assert.equal(reg.get('e1').processName, undefined);
});

// =============================================================================
// 3. Key Normalization
// =============================================================================
test('normalizeKeyCombo normalizes modifiers, aliases, and literal plus', () => {
  assert.deepEqual(normalizeKeyCombo('Ctrl+Shift+S'), ['ctrl', 'shift', 's']);
  assert.deepEqual(normalizeKeyCombo('Win+R'), ['meta', 'r']);
  assert.deepEqual(normalizeKeyCombo('Cmd+Option+Esc'), ['meta', 'alt', 'escape']);
  assert.deepEqual(normalizeKeyCombo(['Control', 'Return']), ['ctrl', 'enter']);
  assert.deepEqual(normalizeKeyCombo('+'), ['+']);
  assert.deepEqual(normalizeKeyCombo('ctrl++'), ['ctrl', '+']);
  assert.deepEqual(normalizeKeyCombo('ctrl+shift++'), ['ctrl', 'shift', '+']);
});

// =============================================================================
// 4. Safety Guardrails & Audit Privacy
// =============================================================================
test('SafetyManager enforces fail-safe corner, read-only mode, protected apps, and rate limiting', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-safety-test-'));
  try {
    const vb = { x: -1920, y: 0, width: 3840, height: 1080 };

    // Read-only mode
    const ro = new SafetyManager({ COMPUTER_USE_READ_ONLY: 'true', PLUGIN_DATA: tmpDir });
    assert.throws(
      () => ro.assertInputAllowed({ tool: 'click', cursor: { x: 500, y: 500 }, virtualBounds: vb }),
      (e) => e instanceof SafetyError && e.code === 'READ_ONLY_MODE',
    );

    // Corner fail-safe on negative-origin virtual desktop
    const sm = new SafetyManager({ COMPUTER_USE_MAX_ACTIONS_PER_SEC: '3', PLUGIN_DATA: tmpDir });
    assert.throws(
      () => sm.assertInputAllowed({ tool: 'click', cursor: { x: -1919, y: 1 }, virtualBounds: vb }),
      (e) => e instanceof SafetyError && e.code === 'FAILSAFE_TRIGGERED',
    );

    // Protected password manager guard (foreground AND non-foreground target / launch target)
    assert.throws(
      () =>
        sm.assertInputAllowed({
          tool: 'type_text',
          cursor: { x: 400, y: 400 },
          virtualBounds: vb,
          foregroundWindow: { processName: '1Password', title: '1Password Vault' },
          allowProtected: false,
        }),
      (e) => e instanceof SafetyError && e.code === 'PROTECTED_WINDOW',
    );

    assert.throws(
      () =>
        sm.assertInputAllowed({
          tool: 'click_element',
          cursor: { x: 400, y: 400 },
          virtualBounds: vb,
          foregroundWindow: { processName: 'notepad', title: 'Untitled - Notepad' },
          targetWindows: [{ role: 'target UI element window', processName: 'Bitwarden', title: 'Bitwarden' }],
          allowProtected: false,
        }),
      (e) => e instanceof SafetyError && e.code === 'PROTECTED_WINDOW' && e.details.role === 'target UI element window',
    );

    assert.throws(
      () =>
        sm.assertInputAllowed({
          tool: 'launch_app',
          cursor: { x: 400, y: 400 },
          virtualBounds: vb,
          foregroundWindow: { processName: 'notepad', title: 'Untitled - Notepad' },
          targetWindows: [{ role: 'launch target', target: 'C:\\Program Files\\KeePassXC\\KeePassXC.exe' }],
          allowProtected: false,
        }),
      (e) => e instanceof SafetyError && e.code === 'PROTECTED_WINDOW' && e.details.matchedRule === 'keepass',
    );

    // Explicit allowProtected override succeeds
    sm.assertInputAllowed({
      tool: 'type_text',
      cursor: { x: 400, y: 400 },
      virtualBounds: vb,
      foregroundWindow: { processName: '1Password', title: '1Password Vault' },
      allowProtected: true,
    });

    // Rate limit enforcement
    const rl = new SafetyManager({ COMPUTER_USE_MAX_ACTIONS_PER_SEC: '2', PLUGIN_DATA: tmpDir });
    const t0 = 100000;
    rl.assertInputAllowed({ tool: 'click', cursor: { x: 200, y: 200 }, virtualBounds: vb, now: t0 });
    rl.assertInputAllowed({ tool: 'click', cursor: { x: 200, y: 200 }, virtualBounds: vb, now: t0 + 10 });
    assert.throws(
      () => rl.assertInputAllowed({ tool: 'click', cursor: { x: 200, y: 200 }, virtualBounds: vb, now: t0 + 20 }),
      (e) => e instanceof SafetyError && e.code === 'RATE_LIMITED',
    );

    // Audit privacy redaction (including nested objects and arrays inside batch steps)
    const sanitized = sanitizeForAudit({
      text: 'super-secret-password',
      x: 100,
      nested: { value: 'token123' },
      steps: [{ action: 'type_text', text: 'batch-secret' }, { action: 'set_element_value', value: 'pw99' }],
    });
    assert.equal(sanitized.text, '<redacted length=21>');
    assert.equal(sanitized.nested.value, '<redacted length=8>');
    assert.equal(sanitized.steps[0].text, '<redacted length=12>');
    assert.equal(sanitized.steps[1].value, '<redacted length=4>');
    assert.equal(sanitized.x, 100);

    sm.writeAudit({ tool: 'type_text', params: { text: 'DO_NOT_LOG_THIS' }, ok: true });
    const logContent = fs.readFileSync(path.join(tmpDir, 'audit.jsonl'), 'utf8');
    assert.ok(!logContent.includes('DO_NOT_LOG_THIS'));
    assert.ok(logContent.includes('<redacted length=15>'));

    // Screenshot rotation
    const rot = new SafetyManager({ COMPUTER_USE_MAX_SAVED_SCREENSHOTS: '3', PLUGIN_DATA: tmpDir });
    for (let i = 0; i < 5; i++) {
      rot.saveScreenshotBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, i]), 'png');
    }
    const saved = fs.readdirSync(path.join(tmpDir, 'screenshots'));
    assert.equal(saved.length, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =============================================================================
// 5. Live MCP Stdio Protocol Tests (NDJSON & Content-Length)
// =============================================================================
async function runMcpSession(envOverrides = {}) {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-mcp-test-'));
  const serverPath = path.join(PLUGIN_ROOT, 'scripts', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PLUGIN_DATA: tmpData, ...envOverrides },
  });

  let buf = '';
  const waiters = new Map();
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const w = waiters.get(msg.id);
      if (w) {
        waiters.delete(msg.id);
        w(msg);
      }
    }
  });

  let nextId = 1;
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`RPC timeout for ${method}`));
      }, 10000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const close = async () => {
    child.stdin.end();
    await new Promise((r) => child.once('exit', r));
    fs.rmSync(tmpData, { recursive: true, force: true });
  };

  return { rpc, close, child };
}

test('MCP stdio server handles initialize, ping, tools/list, eager config parity, read-only guard, and errors', async () => {
  const session = await runMcpSession({ COMPUTER_USE_READ_ONLY: 'true' });
  try {
    const init = await session.rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'unit-test', version: '1.0.0' },
    });
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.equal(init.result.serverInfo.name, 'computer-use-desktop');
    assert.ok(init.result.instructions.includes('FAILSAFE_TRIGGERED'));

    const ping = await session.rpc('ping');
    assert.deepEqual(ping.result, {});

    const list = await session.rpc('tools/list');
    const toolNames = new Set(list.result.tools.map((t) => t.name));
    assert.equal(list.result.tools.length, 27);

    // Every eager tool declared in mcp_config.json must exist on the server.
    const mcpCfg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'mcp_config.json'), 'utf8'));
    for (const configuredTool of Object.keys(mcpCfg.mcpServers.desktop.tools || {})) {
      assert.ok(toolNames.has(configuredTool), `Configured eager tool "${configuredTool}" missing from tools/list`);
    }

    // Read-only wait tool succeeds
    const w = await session.rpc('tools/call', { name: 'wait', arguments: { ms: 60 } });
    assert.ok(!w.result.isError);
    assert.equal(JSON.parse(w.result.content[0].text).waitedMs, 60);

    // Mutating click tool is rejected in READ_ONLY_MODE
    const blocked = await session.rpc('tools/call', { name: 'click', arguments: { x: 100, y: 100 } });
    assert.equal(blocked.result.isError, true);
    assert.equal(JSON.parse(blocked.result.content[0].text).error, 'READ_ONLY_MODE');

    // Unknown tool returns JSON-RPC -32602
    const unk = await session.rpc('tools/call', { name: 'does_not_exist', arguments: {} });
    assert.equal(unk.error.code, -32602);

    // Unknown method returns JSON-RPC -32601
    const unkM = await session.rpc('nonexistent/method', {});
    assert.equal(unkM.error.code, -32601);
  } finally {
    await session.close();
  }
});

// =============================================================================
// 6. Full 21-Tool Dispatch + Content-Length Framing + Protected Guard Tests
// =============================================================================
test('all 21 MCP tools dispatch cleanly over Content-Length framing and enforce protected-window guard', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-mock-20-'));
  const calls = [];
  let fgWindow = { hwnd: '0x10', processName: 'notepad', title: 'Untitled - Notepad' };
  let clipboardText = 'initial';

  const mockBackend = {
    async close() {},
    async getStatus() {
      return { platform: 'win32', backend: 'mock', dpiAware: true, displayCount: 1, virtualBounds: { x: 0, y: 0, width: 3840, height: 1080 }, cursor: { x: 400, y: 300 }, foregroundWindow: fgWindow };
    },
    async listDisplays() {
      return { displays: [{ index: 0, name: 'DISPLAY1', primary: true, scaleFactor: 1, bounds: { x: 0, y: 0, width: 3840, height: 1080 } }], virtualBounds: { x: 0, y: 0, width: 3840, height: 1080 } };
    },
    async getCursor() {
      return { x: 400, y: 300 };
    },
    async getForegroundWindow() {
      return fgWindow;
    },
    async listWindows({ query = '' } = {}) {
      const all = [{ hwnd: '0x10', pid: 100, processName: 'notepad', title: 'Untitled - Notepad', bounds: { x: 100, y: 100, width: 800, height: 600 }, isForeground: true, isMinimized: false, isMaximized: false, isElevated: false }];
      const q = query.toLowerCase();
      return { windows: q ? all.filter((w) => w.title.toLowerCase().includes(q) || w.processName.includes(q)) : all };
    },
    async focusWindow(p) { calls.push(['focusWindow', p]); return { ok: true, focused: true }; },
    async manageWindow(p) { calls.push(['manageWindow', p]); return { ok: true, action: p.action }; },
    async screenshot(p) {
      calls.push(['screenshot', p]);
      return {
        buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        mimeType: 'image/png',
        ext: 'png',
        scope: p.scope,
        originX: 100,
        originY: 100,
        captureWidth: 800,
        captureHeight: 600,
        imageWidth: 400,
        imageHeight: 300,
        windowTitle: 'Untitled - Notepad',
        windowHandle: '0x10',
        cursor: { x: 400, y: 300 },
        elements: [{ ref: 'e1', controlType: 'Button', name: 'Save', bounds: { x: 200, y: 200, width: 80, height: 30 }, center: { x: 240, y: 215 }, patterns: ['Invoke'] }],
      };
    },
    async inspectUi(p) {
      calls.push(['inspectUi', p]);
      return {
        windowHandle: '0x10',
        windowTitle: 'Untitled - Notepad',
        processName: 'notepad',
        isElevated: false,
        elements: [{ ref: 'e1', controlType: 'Edit', name: 'Editor', bounds: { x: 120, y: 150, width: 600, height: 400 }, center: { x: 420, y: 350 }, patterns: ['Value'] }],
      };
    },
    async moveMouse(p) { calls.push(['moveMouse', p]); return { ok: true, ...p }; },
    async click(p) { calls.push(['click', p]); return { ok: true, ...p }; },
    async clickElement(p) { calls.push(['clickElement', p]); return { ok: true, ref: p.element.ref }; },
    async setElementValue(p) { calls.push(['setElementValue', p]); return { ok: true, ref: p.element.ref, length: p.value.length }; },
    async mouseButton(p) { calls.push(['mouseButton', p]); return { ok: true, ...p }; },
    async drag(p) { calls.push(['drag', p]); return { ok: true, ...p }; },
    async scroll(p) { calls.push(['scroll', p]); return { ok: true, ...p }; },
    async typeText(p) { calls.push(['typeText', p]); return { ok: true, length: p.text.length }; },
    async pressKeys(p) { calls.push(['pressKeys', p]); return { ok: true, keys: p.keys }; },
    async clipboardGet() { return { text: clipboardText, truncated: false, totalLength: clipboardText.length }; },
    async clipboardSet({ text }) { clipboardText = text; return { ok: true, length: text.length }; },
    async launchApp(p) { calls.push(['launchApp', p]); return { ok: true, target: p.target, pid: 123 }; },
    async overlayControl(p) { calls.push(['overlayControl', p]); return { ok: true, overlay: { enabled: true, visible: p.action !== 'hide', userStopped: p.action === 'stop' } }; },
  };

  const inp = new PassThrough();
  const out = new PassThrough();
  const safety = new SafetyManager({ PLUGIN_DATA: tmpData, COMPUTER_USE_MAX_ACTIONS_PER_SEC: '100' });
  const { server } = createComputerUseServer({ backend: mockBackend, safety });
  server.start(inp, out);

  // Content-Length framed RPC helper
  let outBuf = Buffer.alloc(0);
  const waiters = new Map();
  out.on('data', (chunk) => {
    outBuf = Buffer.concat([outBuf, chunk]);
    while (true) {
      const sep = outBuf.indexOf('\r\n\r\n');
      if (sep === -1) break;
      const hdr = outBuf.subarray(0, sep).toString('ascii');
      const len = Number(hdr.match(/Content-Length:\s*(\d+)/i)[1]);
      if (outBuf.length < sep + 4 + len) break;
      const body = outBuf.subarray(sep + 4, sep + 4 + len).toString('utf8');
      outBuf = outBuf.subarray(sep + 4 + len);
      const msg = JSON.parse(body);
      const w = waiters.get(msg.id);
      if (w) { waiters.delete(msg.id); w(msg); }
    }
  });

  let seq = 1;
  const rpc = (method, params = {}) => new Promise((resolve) => {
    const id = seq++;
    waiters.set(id, resolve);
    const json = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    inp.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
  });
  const call = async (name, args = {}) => {
    const r = await rpc('tools/call', { name, arguments: args });
    assert.ok(!r.error, `Unexpected RPC error on ${name}: ${JSON.stringify(r.error)}`);
    return { isError: Boolean(r.result.isError), meta: JSON.parse(r.result.content[0].text), content: r.result.content };
  };

  try {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.result.protocolVersion, '2025-06-18');

    assert.equal((await call('status')).meta.ok, true);
    assert.equal((await call('list_displays')).meta.displays.length, 1);
    assert.equal((await call('list_windows', { query: 'notepad' })).meta.count, 1);
    assert.equal((await call('focus_window', { processName: 'notepad' })).meta.ok, true);
    assert.equal((await call('manage_window', { hwnd: '0x10', action: 'restore' })).meta.ok, true);

    const shot = await call('screenshot', { scope: 'active_window', annotate: 'ui' });
    assert.equal(shot.content.length, 2);
    assert.equal(shot.content[1].type, 'image');

    // Click in screenshot space -> maps (200, 150) on 400x300 image with origin (100,100) scale 2x -> (500, 400)
    const clk = await call('click', { x: 200, y: 150, coordinateSpace: 'screenshot', settleMs: 0 });
    assert.equal(clk.meta.resolved.x, 500);
    assert.equal(clk.meta.resolved.y, 400);

    // If the user switches to a different app, a window-scoped click must abort with WINDOW_FOCUS_CHANGED!
    fgWindow = { hwnd: '0x22', processName: 'chrome', title: 'Google Chrome' };
    const focusBlocked = await call('click', { x: 200, y: 150, coordinateSpace: 'screenshot', settleMs: 0 });
    assert.equal(focusBlocked.isError, true);
    assert.equal(focusBlocked.meta.error, 'WINDOW_FOCUS_CHANGED');
    // Restore foreground to target window
    fgWindow = { hwnd: '0x10', processName: 'notepad', title: 'Untitled - Notepad' };

    // Background-first UIA click_element(method="auto") on an Invoke-capable control does NOT steal focus!
    const focusBeforeBg = calls.filter(([n]) => n === 'focusWindow').length;
    assert.equal((await call('click_element', { ref: 'e1', settleMs: 0 })).meta.ok, true);
    assert.equal(
      calls.filter(([n]) => n === 'focusWindow').length,
      focusBeforeBg,
      'UIA-capable click_element(auto) should not steal focus',
    );

    // Explicit method="click" DOES auto-refocus the owning window first!
    assert.equal((await call('click_element', { ref: 'e1', method: 'click', settleMs: 0 })).meta.ok, true);
    assert.equal(
      calls.filter(([n]) => n === 'focusWindow').length,
      focusBeforeBg + 1,
      'click_element(method="click") should auto-refocus the owning window before clicking',
    );
    assert.equal((await call('inspect_ui')).meta.elementCount, 1);
    assert.equal((await call('set_element_value', { ref: 'e1', value: 'hello', settleMs: 0 })).meta.ok, true);
    assert.equal((await call('type_text', { text: 'world', targetRef: 'e1', settleMs: 0 })).meta.ok, true);
    assert.equal((await call('press_keys', { keys: 'ctrl++', settleMs: 0 })).meta.ok, true);
    assert.equal((await call('move_mouse', { x: 500, y: 500, coordinateSpace: 'normalized' })).meta.ok, true);
    assert.equal((await call('drag', { startX: 100, startY: 100, endX: 300, endY: 300, settleMs: 0 })).meta.ok, true);
    assert.equal((await call('scroll', { x: 500, y: 500, deltaY: -3, settleMs: 0 })).meta.ok, true);
    assert.equal((await call('mouse_button', { action: 'down', button: 'left' })).meta.ok, true);
    assert.equal((await call('clipboard_set', { text: 'copied-secret' })).meta.ok, true);
    assert.equal((await call('clipboard_get')).meta.text, 'copied-secret');
    assert.equal((await call('launch_app', { target: 'notepad', waitMs: 0 })).meta.ok, true);
    assert.equal((await call('wait', { windowTitleContains: 'Notepad', ms: 1000 })).meta.found, true);
    assert.equal((await call('overlay', { action: 'status' })).meta.ok, true);
    assert.equal((await call('overlay', { action: 'hide' })).meta.overlay.visible, false);

    // Verify protected window blocks input unless allowProtected: true
    fgWindow = { hwnd: '0x99', processName: '1Password', title: '1Password' };
    const blocked = await call('type_text', { text: 'pw', settleMs: 0 });
    assert.equal(blocked.isError, true);
    assert.equal(blocked.meta.error, 'PROTECTED_WINDOW');
    const allowed = await call('type_text', { text: 'pw', allowProtected: true, settleMs: 0 });
    assert.equal(allowed.isError, false);

    // Ensure clipboard secret was redacted in audit.jsonl
    const audit = fs.readFileSync(path.join(tmpData, 'audit.jsonl'), 'utf8');
    assert.ok(!audit.includes('copied-secret'));
  } finally {
    inp.end();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// =============================================================================
// 7. Non-Foreground Protected-App & Window-Switch Hardening Regression Tests
// =============================================================================
test('non-foreground protected targets and window-scoped focus guards are enforced across all mutating tools', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-hardening-'));
  const mutations = [];
  const notepadWin = {
    hwnd: '0x10',
    pid: 100,
    processName: 'notepad',
    title: 'Untitled - Notepad',
    bounds: { x: 100, y: 100, width: 800, height: 600 },
    isForeground: true,
    isMinimized: false,
    isMaximized: false,
    isElevated: false,
  };
  const vaultWin = {
    hwnd: '0x99',
    pid: 999,
    processName: '1Password',
    title: 'Personal Vault',
    bounds: { x: 1200, y: 100, width: 700, height: 600 },
    isForeground: false,
    isMinimized: false,
    isMaximized: false,
    isElevated: false,
  };
  let fgWindow = notepadWin;
  let cursorPos = { x: 300, y: 300 };

  const mockBackend = {
    async close() {},
    async listDisplays() {
      return {
        displays: [{ index: 0, name: 'DISPLAY1', primary: true, scaleFactor: 1, bounds: { x: 0, y: 0, width: 3840, height: 1080 } }],
        virtualBounds: { x: 0, y: 0, width: 3840, height: 1080 },
      };
    },
    async getCursor() { return cursorPos; },
    async getForegroundWindow() { return fgWindow; },
    async listWindows() { return { windows: [notepadWin, vaultWin] }; },
    async inspectUi({ hwnd }) {
      const target = String(hwnd || '').toLowerCase() === '0x99' ? vaultWin : notepadWin;
      return {
        windowHandle: target.hwnd,
        windowTitle: target.title,
        processName: target.processName,
        isElevated: false,
        elements: [
          {
            ref: 'e1',
            controlType: 'Button',
            name: 'Unlock',
            bounds: { x: target.bounds.x + 40, y: target.bounds.y + 40, width: 100, height: 32 },
            center: { x: target.bounds.x + 90, y: target.bounds.y + 56 },
            patterns: ['Invoke', 'Value'],
          },
        ],
      };
    },
    async screenshot(p) {
      return {
        buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        mimeType: 'image/png',
        ext: 'png',
        scope: p.scope,
        originX: notepadWin.bounds.x,
        originY: notepadWin.bounds.y,
        captureWidth: notepadWin.bounds.width,
        captureHeight: notepadWin.bounds.height,
        imageWidth: 400,
        imageHeight: 300,
        windowTitle: notepadWin.title,
        windowHandle: notepadWin.hwnd,
        processName: notepadWin.processName,
        cursor: cursorPos,
        elements: [],
      };
    },
    async focusWindow(p) { mutations.push(['focusWindow', p]); return { ok: true }; },
    async manageWindow(p) { mutations.push(['manageWindow', p]); return { ok: true }; },
    async click(p) { mutations.push(['click', p]); return { ok: true }; },
    async clickElement(p) { mutations.push(['clickElement', p]); return { ok: true }; },
    async setElementValue(p) { mutations.push(['setElementValue', p]); return { ok: true }; },
    async typeText(p) { mutations.push(['typeText', p]); return { ok: true }; },
    async moveMouse(p) { mutations.push(['moveMouse', p]); return { ok: true }; },
    async drag(p) { mutations.push(['drag', p]); return { ok: true }; },
    async scroll(p) { mutations.push(['scroll', p]); return { ok: true }; },
    async mouseButton(p) { mutations.push(['mouseButton', p]); return { ok: true }; },
    async launchApp(p) { mutations.push(['launchApp', p]); return { ok: true }; },
  };

  const inp = new PassThrough();
  const out = new PassThrough();
  const safety = new SafetyManager({ PLUGIN_DATA: tmpData, COMPUTER_USE_MAX_ACTIONS_PER_SEC: '100' });
  const { server } = createComputerUseServer({ backend: mockBackend, safety });
  server.start(inp, out);

  let buf = '';
  const waiters = new Map();
  out.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const w = waiters.get(msg.id);
      if (w) { waiters.delete(msg.id); w(msg); }
    }
  });
  let seq = 1;
  const call = async (name, args = {}) => {
    const id = seq++;
    const res = await new Promise((resolve) => {
      waiters.set(id, resolve);
      inp.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
    });
    assert.ok(!res.error, `Unexpected RPC error on ${name}: ${JSON.stringify(res.error)}`);
    return { isError: Boolean(res.result.isError), meta: JSON.parse(res.result.content[0].text) };
  };

  try {
    // 1. Inspect non-foreground protected 1Password window while Notepad stays foreground
    const ui = await call('inspect_ui', { hwnd: '0x99' });
    assert.equal(ui.isError, false);

    // Every target-element path against the non-foreground protected window MUST abort with PROTECTED_WINDOW
    for (const [toolName, args] of [
      ['click_element', { ref: 'e1', method: 'auto', settleMs: 0 }],
      ['click_element', { ref: 'e1', method: 'invoke', settleMs: 0 }],
      ['click_element', { ref: 'e1', method: 'click', settleMs: 0 }],
      ['set_element_value', { ref: 'e1', value: 'secret', settleMs: 0 }],
      ['type_text', { text: 'secret', targetRef: 'e1', settleMs: 0 }],
      ['focus_window', { processName: '1password', settleMs: 0 }],
      ['focus_window', { titleContains: 'Personal Vault', settleMs: 0 }],
      ['focus_window', { hwnd: '0x99', settleMs: 0 }],
      ['manage_window', { hwnd: '0x99', action: 'close' }],
      ['click', { x: 1500, y: 300, coordinateSpace: 'screen', settleMs: 0 }],
      ['move_mouse', { x: 1500, y: 300, coordinateSpace: 'screen' }],
      ['drag', { startX: 250, startY: 250, endX: 1500, endY: 300, coordinateSpace: 'screen', settleMs: 0 }],
      ['scroll', { x: 1500, y: 300, deltaY: -3, coordinateSpace: 'screen', settleMs: 0 }],
      ['mouse_button', { action: 'down', x: 1500, y: 300, coordinateSpace: 'screen' }],
      ['launch_app', { target: 'C:\\Program Files\\KeePassXC\\KeePassXC.exe', waitMs: 0 }],
    ]) {
      const res = await call(toolName, args);
      assert.equal(res.isError, true, `${toolName}(${JSON.stringify(args)}) should be blocked`);
      assert.equal(res.meta.error, 'PROTECTED_WINDOW', `${toolName} returned ${res.meta.error} instead of PROTECTED_WINDOW`);
    }

    // Hovering cursor over side-by-side protected window and scrolling without explicit (x, y) MUST also block!
    cursorPos = { x: 1500, y: 300 };
    const hoverScroll = await call('scroll', { deltaY: -3, settleMs: 0 });
    assert.equal(hoverScroll.isError, true);
    assert.equal(hoverScroll.meta.error, 'PROTECTED_WINDOW');
    cursorPos = { x: 300, y: 300 };

    // ZERO mutating backend calls may have leaked through before blocking!
    assert.equal(mutations.length, 0, `Blocked calls leaked mutations: ${JSON.stringify(mutations)}`);

    // Explicit allowProtected: true permits confirmed actions
    assert.equal((await call('click_element', { ref: 'e1', allowProtected: true, settleMs: 0 })).isError, false);
    assert.equal((await call('focus_window', { hwnd: '0x99', allowProtected: true, settleMs: 0 })).isError, false);

    // 2. Window-scoped WINDOW_FOCUS_CHANGED protection across click, move_mouse, drag, scroll, mouse_button
    assert.equal((await call('screenshot', { scope: 'active_window', saveToDisk: false, includeImage: false })).isError, false);
    fgWindow = { hwnd: '0x22', processName: 'chrome', title: 'Google Chrome' };

    for (const [toolName, args] of [
      ['click', { x: 500, y: 500, coordinateSpace: 'normalized', settleMs: 0 }],
      ['move_mouse', { x: 500, y: 500, coordinateSpace: 'normalized' }],
      ['drag', { startX: 200, startY: 200, endX: 600, endY: 600, coordinateSpace: 'normalized', settleMs: 0 }],
      ['scroll', { x: 500, y: 500, deltaY: -2, coordinateSpace: 'normalized', settleMs: 0 }],
      ['mouse_button', { action: 'down', x: 500, y: 500, coordinateSpace: 'normalized' }],
    ]) {
      const res = await call(toolName, args);
      assert.equal(res.isError, true, `${toolName} should abort when foreground window changed`);
      assert.equal(res.meta.error, 'WINDOW_FOCUS_CHANGED', `${toolName} returned ${res.meta.error}`);
    }

    // ignoreFocusChange: true explicitly overrides window-switch guard
    const overrideDrag = await call('drag', {
      startX: 200,
      startY: 200,
      endX: 600,
      endY: 600,
      coordinateSpace: 'normalized',
      ignoreFocusChange: true,
      settleMs: 0,
    });
    assert.equal(overrideDrag.isError, false);
  } finally {
    inp.end();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// =============================================================================
// 8. Tier 1 Turbo: batch, observeAfter, single-IPC preflight, annotate_screen
// =============================================================================
test('batch, inline observeAfter, single-IPC preflight, and annotate_screen work cleanly and fail fast on safety blocks', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-turbo-'));
  const log = [];
  let preflightCalls = 0;
  let redundantCursorCalls = 0;
  let lastAnnotations = null;

  const notepadWin = {
    hwnd: '0x10',
    pid: 100,
    processName: 'notepad',
    title: 'Untitled - Notepad',
    bounds: { x: 100, y: 100, width: 800, height: 600 },
    isForeground: true,
    isMinimized: false,
    isMaximized: false,
    isElevated: false,
  };
  const vaultWin = {
    hwnd: '0x99',
    pid: 999,
    processName: '1Password',
    title: '1Password Vault',
    bounds: { x: 1200, y: 100, width: 600, height: 500 },
    isForeground: false,
    isMinimized: false,
    isMaximized: false,
    isElevated: false,
  };
  const vb = { x: 0, y: 0, width: 3840, height: 1080 };

  const mockBackend = {
    async close() {},
    async listDisplays() {
      return { displays: [{ index: 0, name: 'DISPLAY1', primary: true, scaleFactor: 1, bounds: vb }], virtualBounds: vb };
    },
    async preflight({ points = [], hwnd = '' } = {}) {
      preflightCalls++;
      const pointWindows = points
        .map((p) => {
          const hit = [notepadWin, vaultWin].find(
            (w) => p.x >= w.bounds.x && p.x < w.bounds.x + w.bounds.width && p.y >= w.bounds.y && p.y < w.bounds.y + w.bounds.height,
          );
          return hit ? { x: p.x, y: p.y, window: hit } : null;
        })
        .filter(Boolean);
      const targetWindow = hwnd
        ? [notepadWin, vaultWin].find((w) => w.hwnd.toLowerCase() === hwnd.toLowerCase()) || null
        : null;
      return { cursor: { x: 300, y: 300 }, virtualBounds: vb, foregroundWindow: notepadWin, targetWindow, pointWindows };
    },
    async getCursor() { redundantCursorCalls++; return { x: 300, y: 300 }; },
    async getForegroundWindow() { return notepadWin; },
    async listWindows() { return { windows: [notepadWin, vaultWin] }; },
    async inspectUi() {
      log.push('inspectUi');
      return {
        windowHandle: notepadWin.hwnd,
        windowTitle: notepadWin.title,
        processName: notepadWin.processName,
        isElevated: false,
        elements: [
          { ref: 'e1', controlType: 'Edit', name: 'Editor', bounds: { x: 120, y: 150, width: 500, height: 300 }, center: { x: 370, y: 300 }, patterns: ['Value'] },
          { ref: 'e2', controlType: 'Button', name: 'Save', bounds: { x: 120, y: 470, width: 90, height: 32 }, center: { x: 165, y: 486 }, patterns: ['Invoke'] },
        ],
      };
    },
    async screenshot(p) {
      log.push(`screenshot:${p.format}:${p.annotate}`);
      return {
        buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
        mimeType: p.format === 'jpeg' ? 'image/jpeg' : 'image/png',
        ext: p.format === 'jpeg' ? 'jpg' : 'png',
        scope: p.scope,
        originX: notepadWin.bounds.x,
        originY: notepadWin.bounds.y,
        captureWidth: notepadWin.bounds.width,
        captureHeight: notepadWin.bounds.height,
        imageWidth: 800,
        imageHeight: 600,
        windowTitle: notepadWin.title,
        windowHandle: notepadWin.hwnd,
        processName: notepadWin.processName,
        cursor: { x: 300, y: 300 },
        elements: p.annotate === 'ui'
          ? [{ ref: 'e2', controlType: 'Button', name: 'Save', bounds: { x: 120, y: 470, width: 90, height: 32 }, center: { x: 165, y: 486 }, patterns: ['Invoke'] }]
          : [],
      };
    },
    async focusWindow() { log.push('focusWindow'); return { ok: true }; },
    async setElementValue(p) { log.push(`setElementValue:${p.element.ref}`); return { ok: true }; },
    async clickElement(p) { log.push(`clickElement:${p.element.ref}`); return { ok: true }; },
    async click(p) { log.push(`click:${p.x},${p.y}`); return { ok: true }; },
    async pressKeys(p) { log.push(`pressKeys:${p.keys}`); return { ok: true }; },
    async typeText() { log.push('typeText'); return { ok: true }; },
    async annotateScreen(p) { lastAnnotations = p; log.push(`annotateScreen:${p.clear ? 'clear' : p.annotations.length}`); return { ok: true, count: p.annotations.length, cleared: p.clear }; },
  };

  const inp = new PassThrough();
  const out = new PassThrough();
  const safety = new SafetyManager({ PLUGIN_DATA: tmpData, COMPUTER_USE_MAX_ACTIONS_PER_SEC: '100' });
  const { server } = createComputerUseServer({ backend: mockBackend, safety });
  server.start(inp, out);

  let buf = '';
  const waiters = new Map();
  out.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const w = waiters.get(msg.id);
      if (w) { waiters.delete(msg.id); w(msg); }
    }
  });
  let seq = 1;
  const call = async (name, args = {}) => {
    const id = seq++;
    const res = await new Promise((resolve) => {
      waiters.set(id, resolve);
      inp.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
    });
    assert.ok(!res.error, `Unexpected RPC error on ${name}: ${JSON.stringify(res.error)}`);
    return { isError: Boolean(res.result.isError), meta: JSON.parse(res.result.content[0].text), content: res.result.content };
  };

  try {
    // Seed UI elements
    assert.equal((await call('inspect_ui')).isError, false);

    // 1. Single-turn batch with inline observeAfter="screenshot_ui"
    const batchRes = await call('batch', {
      stepDelayMs: 0,
      observeAfter: 'screenshot_ui',
      steps: [
        { action: 'focus_window', hwnd: '0x10' },
        { action: 'set_element_value', ref: 'e1', value: 'TOP_SECRET_BATCH_VALUE' },
        { action: 'click_element', ref: 'e2' },
        { action: 'press_keys', keys: 'ctrl+s' },
      ],
    });
    assert.equal(batchRes.isError, false);
    assert.equal(batchRes.meta.ok, true);
    assert.equal(batchRes.meta.completedSteps, 4);
    assert.equal(batchRes.meta.observation.mode, 'screenshot_ui');
    assert.ok(batchRes.meta.observation.captureId);
    assert.equal(batchRes.content.length, 2);
    assert.equal(batchRes.content[1].type, 'image');
    assert.equal(batchRes.content[1].mimeType, 'image/jpeg');

    // Verify single-IPC preflight was used instead of separate getCursor calls!
    assert.ok(preflightCalls >= 4, `Expected preflight calls, got ${preflightCalls}`);
    assert.equal(redundantCursorCalls, 0, 'getCursor should not be called when backend.preflight is available');

    // 2. Inline observeAfter="ui" on a single click_element call
    const clickObs = await call('click_element', { ref: 'e2', settleMs: 0, observeAfter: 'ui' });
    assert.equal(clickObs.isError, false);
    assert.equal(clickObs.meta.observation.mode, 'ui');
    assert.equal(clickObs.meta.observation.elementCount, 2);

    // 3. Batch fail-fast on PROTECTED_WINDOW — step 2 MUST NOT execute!
    const lenBeforeBlocked = log.length;
    const blockedBatch = await call('batch', {
      stepDelayMs: 0,
      steps: [
        { action: 'click', x: 250, y: 250, coordinateSpace: 'screen' },
        { action: 'click', x: 1400, y: 250, coordinateSpace: 'screen' }, // inside 1Password!
        { action: 'press_keys', keys: 'enter' },
      ],
    });
    assert.equal(blockedBatch.isError, true);
    assert.equal(blockedBatch.meta.error, 'PROTECTED_WINDOW');
    assert.equal(blockedBatch.meta.completedSteps, 1);
    assert.equal(blockedBatch.meta.failedStepIndex, 1);
    assert.equal(blockedBatch.meta.failedAction, 'click');
    assert.deepEqual(log.slice(lenBeforeBlocked), ['click:250,250']);

    // 4. annotate_screen resolves UIA ref bounds + normalized coordinates cleanly
    const annRes = await call('annotate_screen', {
      durationMs: 2500,
      annotations: [
        { ref: 'e2', label: 'Click Save', color: 'green' },
        { type: 'arrow', x: 100, y: 100, toX: 500, toY: 500, coordinateSpace: 'normalized', label: 'Look here' },
      ],
    });
    assert.equal(annRes.isError, false);
    assert.equal(lastAnnotations.annotations.length, 2);
    assert.equal(lastAnnotations.annotations[0].type, 'box');
    assert.equal(lastAnnotations.annotations[0].x, 120);
    assert.equal(lastAnnotations.annotations[0].width, 90);
    assert.equal(lastAnnotations.annotations[1].type, 'arrow');

    const clearAnn = await call('annotate_screen', { clear: true });
    assert.equal(clearAnn.isError, false);
    assert.equal(lastAnnotations.clear, true);

    // 5. Verify batch secrets were redacted in audit.jsonl
    const audit = fs.readFileSync(path.join(tmpData, 'audit.jsonl'), 'utf8');
    assert.ok(!audit.includes('TOP_SECRET_BATCH_VALUE'), 'Batch secret leaked into audit.jsonl!');
  } finally {
    inp.end();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// =============================================================================
// 9. Tier 2 Live Session MCP Tool Dispatch & Missing-Key Guard
// =============================================================================
test('live_session MCP tool manages lifecycle cleanly and enforces MISSING_API_KEY guard', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-live-tool-'));
  const events = [];
  let running = false;
  let muted = false;

  const mockLiveManager = {
    getStatus() {
      return { ok: true, running, state: running ? 'connected' : 'idle', muted, hasApiKey: true, recentEvents: events };
    },
    async start(opts) {
      running = true;
      events.push({ event: 'start', opts });
      return { ...this.getStatus(), message: 'started' };
    },
    sendText(text) {
      events.push({ event: 'send_text', text });
      return { ok: true, sent: true, length: text.length };
    },
    setMuted(m) {
      muted = m;
      events.push({ event: 'mute', muted: m });
      return { ok: true, muted: m };
    },
    async stop() {
      running = false;
      events.push({ event: 'stop' });
      return { ok: true, stopped: true, wasRunning: true };
    },
    async close() {
      running = false;
    },
  };

  const mockBackend = { async close() {} };
  const inp = new PassThrough();
  const out = new PassThrough();
  const safety = new SafetyManager({ PLUGIN_DATA: tmpData });
  const { server } = createComputerUseServer({ backend: mockBackend, safety, liveManager: mockLiveManager });
  server.start(inp, out);

  let buf = '';
  const waiters = new Map();
  out.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const w = waiters.get(msg.id);
      if (w) { waiters.delete(msg.id); w(msg); }
    }
  });
  let seq = 1;
  const call = async (name, args = {}) => {
    const id = seq++;
    const res = await new Promise((resolve) => {
      waiters.set(id, resolve);
      inp.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
    });
    assert.ok(!res.error);
    return { isError: Boolean(res.result.isError), meta: JSON.parse(res.result.content[0].text) };
  };

  try {
    assert.equal((await call('live_session', { action: 'status' })).meta.running, false);
    const st = await call('live_session', { action: 'start', voice: 'Aoede', thinkingLevel: 'minimal' });
    assert.equal(st.isError, false);
    assert.equal(st.meta.running, true);
    assert.equal((await call('live_session', { action: 'send_text', text: 'Open Notepad' })).meta.sent, true);
    assert.equal((await call('live_session', { action: 'mute' })).meta.muted, true);
    assert.equal((await call('live_session', { action: 'unmute' })).meta.muted, false);
    assert.equal((await call('live_session', { action: 'stop' })).meta.stopped, true);
    assert.equal((await call('live_session', { action: 'status' })).meta.running, false);

    // Real LiveSessionManager rejects start cleanly with MISSING_API_KEY when no key is set in env
    const { LiveSessionManager, AdaptiveFrameGate } = await import('../scripts/lib/live-manager.mjs');
    const noKeyMgr = new LiveSessionManager({ env: {} });
    assert.equal(noKeyMgr.getStatus().hasApiKey, false);
    await assert.rejects(() => noKeyMgr.start({}), (e) => e.code === 'MISSING_API_KEY');

    // AdaptiveFrameGate skips identical frames, sends on visual change, force, or heartbeat
    const gate = new AdaptiveFrameGate({ heartbeatMs: 10000 });
    const frameA = Buffer.from([1, 2, 3, 4]);
    const frameB = Buffer.from([1, 2, 3, 5]);
    assert.equal(gate.shouldSend(frameA, { now: 1000 }).send, true);
    assert.equal(gate.shouldSend(frameA, { now: 2000 }).send, false);
    assert.equal(gate.shouldSend(frameA, { force: true, now: 2500 }).send, true);
    assert.equal(gate.shouldSend(frameA, { now: 13000 }).send, true);
    assert.equal(gate.shouldSend(frameB, { now: 13500 }).send, true);

    // Pure Node.js Gemini 4 Live WebSocket setup payload & 16 NON_BLOCKING tool declarations
    const {
      buildLiveSetupMessage,
      buildLiveToolDeclarations,
      TranscriptDeduplicator,
      GeminiLiveSocket,
    } = await import('../scripts/lib/gemini-live-ws.mjs');
    const decls = buildLiveToolDeclarations();
    assert.equal(decls.length, 16);
    assert.equal(decls[0].name, 'click_by_name');
    assert.ok(decls.every((d) => d.behavior === 'BLOCKING'));

    const nonBlockDecls = buildLiveToolDeclarations({ behavior: 'NON_BLOCKING' });
    assert.equal(nonBlockDecls.length, 16);
    assert.ok(nonBlockDecls.every((d) => d.behavior === 'NON_BLOCKING'));

    // TranscriptDeduplicator coalesces streaming fragments & blocks repeated talk-back messages
    const dedup = new TranscriptDeduplicator({ dedupWindowMs: 10000 });
    dedup.push('model', 'I ');
    dedup.push('model', 'drew ');
    dedup.push('model', 'a circle.');
    assert.equal(dedup.flush('model', 1000), 'I drew a circle.');
    // Immediate repeat (even without punctuation) is suppressed
    dedup.push('model', 'I drew a circle');
    assert.equal(dedup.flush('model', 3000), null);
    // Cumulative / tail-duplicate fragments within one turn don't double up
    dedup.push('model', 'Opening Paint.');
    dedup.push('model', 'Opening Paint.');
    assert.equal(dedup.flush('model', 4000), 'Opening Paint.');
    // After dedup window expires, same phrase is allowed again
    dedup.push('model', 'Opening Paint.');
    assert.equal(dedup.flush('model', 20000), 'Opening Paint.');

    // GeminiLiveSocket batches multi-call toolResponses cleanly (omitting scheduling) and
    // mutes unprompted duplicate audio turns when no new user input occurred in between!
    const sentFrames = [];
    const playedAudio = [];
    let interruptFlushes = 0;
    const origOpen = WebSocket.OPEN;
    const minSock = new GeminiLiveSocket({
      apiKey: 'test',
      thinkingLevel: 'minimal',
      onAudioOut: (buf) => playedAudio.push(buf.length),
      onInterrupted: () => { interruptFlushes++; },
    });
    minSock.ws = { readyState: origOpen, send: (s) => sentFrames.push(JSON.parse(s)) };
    minSock.setupDone = true;
    minSock.sendToolResponses([
      { id: 'c1', name: 'click_by_name', response: { ok: true } },
      { id: 'c2', name: 'drag', response: { ok: true, verification: { visualChanged: false, warning: 'NO_VISUAL_CHANGE' } } },
    ]);
    assert.equal(sentFrames.length, 1);
    assert.equal(sentFrames[0].toolResponse.functionResponses.length, 2);
    assert.equal(sentFrames[0].toolResponse.functionResponses[0].scheduling, undefined);

    // Turn 1 speaks "Nine times eight is 72." -> plays audio normally
    const pcmSample = Buffer.from([1, 2, 3, 4]).toString('base64');
    minSock.handleServerMessage({
      serverContent: {
        outputTranscription: { text: 'Nine times eight is 72.' },
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcmSample } }] },
        turnComplete: true,
      },
    }, 1000);
    assert.equal(playedAudio.length, 1);
    assert.equal(interruptFlushes, 0);

    // Unprompted Turn 2 repeats "Nine times eight is 72." 2s later with NO user input -> flushes & mutes!
    minSock.handleServerMessage({
      serverContent: {
        outputTranscription: { text: 'Nine times eight is 72.' },
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcmSample } }] },
        turnComplete: true,
      },
    }, 3000);
    assert.equal(playedAudio.length, 1, 'Duplicate unprompted turn audio must be suppressed');
    assert.equal(interruptFlushes, 1, 'Duplicate unprompted turn must flush speaker buffer');

    // Once user speaks again, model is allowed to answer normally!
    minSock.handleServerMessage({ serverContent: { inputTranscription: { text: 'Say it again' } } }, 4000);
    minSock.handleServerMessage({
      serverContent: {
        outputTranscription: { text: 'It is 72!' },
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcmSample } }] },
        turnComplete: true,
      },
    }, 4500);
    assert.equal(playedAudio.length, 2);

    const minSetup = buildLiveSetupMessage({ model: 'gemini-4-live', width: 3840, height: 1080, voice: 'Aoede', thinkingLevel: 'minimal' });
    assert.equal(minSetup.setup.model, 'models/gemini-4-live');
    assert.deepEqual(minSetup.setup.generationConfig.responseModalities, ['AUDIO']);
    assert.equal(minSetup.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Aoede');
    assert.equal(minSetup.setup.generationConfig.thinkingConfig, undefined);
    assert.equal(minSetup.setup.tools[0].functionDeclarations.length, 16);
    assert.ok(minSetup.setup.tools[0].functionDeclarations.every((d) => d.behavior === 'BLOCKING'));
    assert.equal(minSetup.setup.proactivity, undefined);

    const lowSetup = buildLiveSetupMessage({
      model: 'gemini-4-live',
      thinkingLevel: 'low',
      proactiveVideo: true,
      resumptionHandle: 'tok_123',
    });
    assert.deepEqual(lowSetup.setup.generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });
    assert.ok(lowSetup.setup.tools[0].functionDeclarations.every((d) => d.behavior === 'NON_BLOCKING'));
    assert.deepEqual(lowSetup.setup.proactivity, { proactiveVideo: true });
    assert.deepEqual(lowSetup.setup.sessionResumption, { handle: 'tok_123' });

    // LiveSessionManager picks up GEMINI_API_KEY fallback from sibling mcp_config.json
    const tmpCfg = path.join(tmpData, 'mcp_config.json');
    fs.writeFileSync(tmpCfg, JSON.stringify({ mcpServers: { desktop: { env: { GEMINI_API_KEY: 'dummy-test-key' } } } }), 'utf8');
    const cfgKeyMgr = new LiveSessionManager({ env: {}, configPath: tmpCfg });
    assert.equal(cfgKeyMgr.getStatus().hasApiKey, true);
  } finally {
    inp.end();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// =============================================================================
// 10. Semantic click_by_name Matcher (Localized Calculator, Word, Protection)
// =============================================================================
test('findBestUiElement and click_by_name match localized buttons/filenames accurately and enforce protected-app guard', async () => {
  const calcControls = [
    { ref: 'e1', controlType: 'Button', name: 'Noll', automationId: 'num0Button', enabled: true, center: { x: 100, y: 400 }, patterns: ['Invoke'] },
    { ref: 'e2', controlType: 'Button', name: 'Två', automationId: 'num2Button', enabled: true, center: { x: 100, y: 340 }, patterns: ['Invoke'] },
    { ref: 'e3', controlType: 'Button', name: 'Multiplicera med', automationId: 'multiplyButton', enabled: true, center: { x: 220, y: 260 }, patterns: ['Invoke'] },
    { ref: 'e4', controlType: 'Button', name: 'Lika med', automationId: 'equalButton', enabled: true, center: { x: 220, y: 400 }, patterns: ['Invoke'] },
    { ref: 'e5', controlType: 'ListItem', name: 'Q3_Budget_Report_2026.docx', enabled: true, center: { x: 300, y: 220 }, patterns: ['SelectionItem'] },
  ];

  // English / symbol queries match Swedish Windows Calculator & multi-word Word filenames cleanly!
  assert.equal(findBestUiElement(calcControls, '2')?.ref, 'e2');
  assert.equal(findBestUiElement(calcControls, 'Two')?.ref, 'e2');
  assert.equal(findBestUiElement(calcControls, '×')?.ref, 'e3');
  assert.equal(findBestUiElement(calcControls, 'Multiply')?.ref, 'e3');
  assert.equal(findBestUiElement(calcControls, '=')?.ref, 'e4');
  assert.equal(findBestUiElement(calcControls, 'Q3 budget')?.ref, 'e5');
  assert.equal(findBestUiElement(calcControls, 'NonExistent'), null);

  // Swedish Paint controls: "Red" MUST select "Röd" (NOT "Redigera"), "Circle" -> "Oval" (NOT "Oval pratbubbla")!
  const paintControls = [
    { ref: 'p1', controlType: 'MenuItem', name: 'Redigera', enabled: true },
    { ref: 'p2', controlType: 'ListItem', name: 'Mörkröd', enabled: true },
    { ref: 'p3', controlType: 'ListItem', name: 'Röd', enabled: true },
    { ref: 'p4', controlType: 'ListItem', name: 'Oval', enabled: true },
    { ref: 'p5', controlType: 'ListItem', name: 'Oval pratbubbla', enabled: true },
    { ref: 'p6', controlType: 'Button', name: 'Spara', enabled: true },
    { ref: 'p7', controlType: 'Button', name: 'Ångra', enabled: true },
  ];
  assert.equal(findBestUiElement(paintControls, 'Red')?.ref, 'p3');
  assert.equal(findBestUiElement(paintControls, 'Circle')?.ref, 'p4');
  assert.equal(findBestUiElement(paintControls, 'Oval')?.ref, 'p4');
  assert.equal(findBestUiElement(paintControls, 'Save')?.ref, 'p6');
  assert.equal(findBestUiElement(paintControls, 'Undo')?.ref, 'p7');

  // Word Ribbon controls (both English & Swedish): "Font Size" / "Teckenstorlek"
  const wordControls = [
    { ref: 'w1', controlType: 'ComboBox', name: 'Teckensnitt', automationId: 'Font', enabled: true },
    { ref: 'w2', controlType: 'ComboBox', name: 'Teckenstorlek', automationId: 'FontSize', enabled: true },
    { ref: 'w3', controlType: 'Button', name: 'Öka teckenstorlek', automationId: 'FontSizeIncreaseWord', enabled: true },
    { ref: 'w4', controlType: 'Button', name: 'Fet', enabled: true },
  ];
  assert.equal(findBestUiElement(wordControls, 'Font Size')?.ref, 'w2');
  assert.equal(findBestUiElement(wordControls, 'Font')?.ref, 'w1');
  assert.equal(findBestUiElement(wordControls, 'Grow Font')?.ref, 'w3');
  assert.equal(findBestUiElement(wordControls, 'Bold')?.ref, 'w4');

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-click-name-'));
  let activeWin = { hwnd: '0x10', processName: 'ApplicationFrameHost', title: 'Kalkylatorn' };
  const clicked = [];
  let inspectCalls = 0;
  const mockBackend = {
    async close() {},
    async listDisplays() { return { displays: [{ index: 0, bounds: { x: 0, y: 0, width: 3840, height: 1080 } }], virtualBounds: { x: 0, y: 0, width: 3840, height: 1080 } }; },
    async getCursor() { return { x: 400, y: 400 }; },
    async getForegroundWindow() { return activeWin; },
    async listWindows() { return { windows: [activeWin] }; },
    async inspectUi() {
      inspectCalls++;
      return { windowHandle: activeWin.hwnd, windowTitle: activeWin.title, processName: activeWin.processName, isElevated: false, elements: calcControls };
    },
    async focusWindow() { return { ok: true }; },
    async clickElement(p) { clicked.push(p.element.ref); return { ok: true, ref: p.element.ref, method: 'uia_invoke' }; },
    async setElementValue(p) { clicked.push(`set:${p.element.ref}=${p.value}:${p.pressEnter}`); return { ok: true, ref: p.element.ref, method: 'click_and_type' }; },
  };

  const inp = new PassThrough();
  const out = new PassThrough();
  const safety = new SafetyManager({ PLUGIN_DATA: tmpData, COMPUTER_USE_MAX_ACTIONS_PER_SEC: '100' });
  const { server } = createComputerUseServer({ backend: mockBackend, safety });
  server.start(inp, out);

  let buf = '';
  const waiters = new Map();
  out.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const w = waiters.get(msg.id);
      if (w) { waiters.delete(msg.id); w(msg); }
    }
  });
  let seq = 1;
  const call = async (name, args = {}) => {
    const id = seq++;
    const res = await new Promise((resolve) => {
      waiters.set(id, resolve);
      inp.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
    });
    assert.ok(!res.error);
    return { isError: Boolean(res.result.isError), meta: JSON.parse(res.result.content[0].text) };
  };

  try {
    const r1 = await call('click_by_name', { name: '2', settleMs: 0 });
    assert.equal(r1.isError, false);
    assert.equal(r1.meta.matched.ref, 'e2');
    assert.equal(r1.meta.cacheHit, false);
    assert.equal(inspectCalls, 1);

    // Consecutive Calculator clicks in the same window MUST hit the UIA element cache (ZERO extra inspectUi calls!)
    const r2 = await call('click_by_name', { name: '×', settleMs: 0 });
    const r3 = await call('click_by_name', { name: '2', settleMs: 0 });
    const r4 = await call('click_by_name', { name: '=', settleMs: 0 });
    assert.equal(r2.meta.cacheHit, true);
    assert.equal(r3.meta.cacheHit, true);
    assert.equal(r4.meta.cacheHit, true);
    assert.equal(inspectCalls, 1, 'Consecutive clicks in the same window must reuse cached UIA tree');
    assert.deepEqual(clicked, ['e2', 'e3', 'e2', 'e4']);

    // click_by_name with value routes through focus-verified setElementValue (also using cache!)
    const rVal = await call('click_by_name', { name: '2', value: '16', pressEnter: true, settleMs: 0 });
    assert.equal(rVal.isError, false);
    assert.equal(rVal.meta.method, 'click_and_type');
    assert.equal(inspectCalls, 1);
    assert.deepEqual(clicked, ['e2', 'e3', 'e2', 'e4', 'set:e2=16:true']);

    const miss = await call('click_by_name', { name: 'Missing Button', settleMs: 0 });
    assert.equal(miss.meta.ok, false);
    assert.equal(miss.meta.error, 'ELEMENT_NOT_FOUND');
    assert.ok(Array.isArray(miss.meta.availableControls) && miss.meta.availableControls.length >= 4);

    // Protected app blocks click_by_name cleanly
    activeWin = { hwnd: '0x99', processName: '1Password', title: '1Password Vault' };
    const prot = await call('click_by_name', { name: '2', settleMs: 0 });
    assert.equal(prot.isError, true);
    assert.equal(prot.meta.error, 'PROTECTED_WINDOW');
  } finally {
    inp.end();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// =============================================================================
// 11. Antigravity MCP App Control Center (Resources, Entrypoints, Stop Completely)
// =============================================================================
test('MCP App Control Center exposes sidebar/aux_pane entrypoints, ui:// resource, and stop_completely control', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-mcp-app-'));
  let liveRunning = false;
  let muted = false;
  let overlayState = { enabled: true, visible: false, userStopped: false, endRequested: false };
  const overlayCalls = [];

  const mockLiveManager = {
    getStatus() {
      return {
        ok: true,
        running: liveRunning,
        state: liveRunning ? 'connected' : 'idle',
        muted,
        hasApiKey: true,
        framesSent: liveRunning ? 5 : 0,
        recentEvents: [],
      };
    },
    async start(opts) {
      if (opts?.dryRun) {
        return {
          ok: true,
          ready: { dryRun: true, model: 'gemini-4-live', toolCount: 16, audioDevices: { ok: true, inputCount: 1, outputCount: 1 } },
        };
      }
      liveRunning = true;
      return this.getStatus();
    },
    sendText(text) {
      return { ok: true, sent: true, length: text.length };
    },
    setMuted(m) {
      muted = Boolean(m);
      return { ok: true, muted };
    },
    async stop() {
      const was = liveRunning;
      liveRunning = false;
      return { ok: true, stopped: true, wasRunning: was };
    },
    async close() {
      liveRunning = false;
    },
  };

  const mockBackend = {
    async close() {},
    async getStatus() {
      return {
        platform: 'win32',
        backend: 'mock',
        dpiMode: 'per_monitor',
        displayCount: 1,
        virtualBounds: { x: 0, y: 0, width: 3840, height: 1080 },
        foregroundWindow: { hwnd: '0x10', processName: 'notepad', title: 'Notes' },
        overlay: overlayState,
      };
    },
    async overlayControl({ action }) {
      overlayCalls.push(action);
      if (action === 'show') overlayState = { ...overlayState, visible: true };
      else if (action === 'hide') overlayState = { ...overlayState, visible: false };
      else if (action === 'stop') overlayState = { ...overlayState, userStopped: true };
      else if (action === 'resume') overlayState = { ...overlayState, userStopped: false, endRequested: false };
      else if (action === 'end') overlayState = { ...overlayState, userStopped: true, endRequested: true, visible: false };
      return { ok: true, overlay: overlayState };
    },
  };

  const inp = new PassThrough();
  const out = new PassThrough();
  const safety = new SafetyManager({ PLUGIN_DATA: tmpData });
  const { server } = createComputerUseServer({ backend: mockBackend, safety, liveManager: mockLiveManager });
  server.start(inp, out);

  let buf = '';
  const waiters = new Map();
  out.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const w = waiters.get(msg.id);
      if (w) { waiters.delete(msg.id); w(msg); }
    }
  });
  let seq = 1;
  const rpc = (method, params = {}) =>
    new Promise((resolve) => {
      const id = seq++;
      waiters.set(id, resolve);
      inp.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    // 1. Server declares resources capability
    const init = await rpc('initialize', { protocolVersion: '2025-03-26' });
    assert.ok(init.result.capabilities.resources, 'MCP server must declare resources capability for MCP Apps');

    // 2. tools/list exposes open_control_center with aux_pane + global entrypoints and app-only control_center_action
    const toolsList = await rpc('tools/list');
    const openTool = toolsList.result.tools.find((t) => t.name === 'open_control_center');
    const actionTool = toolsList.result.tools.find((t) => t.name === 'control_center_action');
    assert.ok(openTool, 'open_control_center missing from tools/list');
    assert.equal(openTool._meta?.ui?.resourceUri, 'ui://computer-use/control-center.html');
    const eps = openTool._meta?.['com.google.antigravity/ui']?.entrypoints || [];
    assert.deepEqual(eps.map((e) => e.type).sort(), ['aux_pane', 'global']);
    assert.ok(actionTool, 'control_center_action missing from tools/list');
    assert.deepEqual(actionTool._meta?.ui?.visibility, ['app']);

    // 3. resources/list and resources/read serve valid bundled MCP App HTML
    const resList = await rpc('resources/list');
    assert.equal(resList.result.resources.length, 1);
    assert.equal(resList.result.resources[0].uri, 'ui://computer-use/control-center.html');
    assert.equal(resList.result.resources[0].mimeType, 'text/html;profile=mcp-app');

    const resRead = await rpc('resources/read', { uri: 'ui://computer-use/control-center.html' });
    assert.ok(!resRead.error);
    assert.equal(resRead.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    const html = resRead.result.contents[0].text;
    assert.ok(html.includes('<!doctype html>') && html.includes('Stop Completely'));
    assert.ok(Buffer.byteLength(html, 'utf8') < 10 * 1024 * 1024);

    // 4. Entrypoint launch with empty {} returns structuredContent snapshot
    const opened = await rpc('tools/call', { name: 'open_control_center', arguments: {} });
    assert.ok(!opened.result.isError);
    assert.equal(opened.result.structuredContent.ok, true);
    assert.equal(opened.result.structuredContent.live.running, false);

    // 5. App actions: start_live -> mute -> stop_completely halts Live & ends overlay
    const started = await rpc('tools/call', {
      name: 'control_center_action',
      arguments: { action: 'start_live', voice: 'Aoede' },
    });
    assert.equal(started.result.structuredContent.live.running, true);

    const mutedRes = await rpc('tools/call', {
      name: 'control_center_action',
      arguments: { action: 'mute' },
    });
    assert.equal(mutedRes.result.structuredContent.live.muted, true);

    const ended = await rpc('tools/call', {
      name: 'control_center_action',
      arguments: { action: 'stop_completely' },
    });
    assert.equal(ended.result.structuredContent.live.running, false);
    assert.equal(ended.result.structuredContent.overlay.userStopped, true);
    assert.equal(ended.result.structuredContent.overlay.endRequested, true);
    assert.equal(ended.result.structuredContent.overlay.visible, false);
    assert.ok(overlayCalls.includes('end'));

    // 6. Direct overlay(action="end") also stops any running Live session
    liveRunning = true;
    const ovEnd = await rpc('tools/call', { name: 'overlay', arguments: { action: 'end' } });
    assert.ok(!ovEnd.result.isError);
    assert.equal(liveRunning, false);
  } finally {
    inp.end();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
