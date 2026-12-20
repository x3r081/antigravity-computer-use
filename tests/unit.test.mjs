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
  buildNumberBadgeTargets,
  computeScaledDimensions,
  findBestUiElement,
  resolveEditableTargetForLabel,
  resolvePoint,
  resolveSpatialOrIconTarget,
  toWin32VirtualAbsolute,
} from '../scripts/lib/coordinates.mjs';
import { LandmarkStore } from '../scripts/lib/landmarks.mjs';
import { DEFAULT_SUMMON_HOTKEY, PreferencesStore, validateShortcut } from '../scripts/lib/preferences.mjs';
import { SafetyError, SafetyManager, sanitizeForAudit } from '../scripts/lib/safety.mjs';
import { normalizeKeyCombo } from '../scripts/backends/index.mjs';
import {
  GeminiLiveSocket,
  buildLiveSetupMessage,
  classifyUtteranceIntent,
  detectReplyLanguage,
  hasDeicticPointerCue,
  normalizeTalkbackMode,
  resolveLanguageMeta,
} from '../scripts/lib/gemini-live-ws.mjs';
import {
  IntentGatekeeper,
  VoiceActivitySegmenter,
  matchWakeWord,
  pcm16ToWav,
  pickBestOllamaClassifierModel,
} from '../scripts/lib/intent-gatekeeper.mjs';
import { GUIDANCE_READONLY_TOOLS, LiveSessionManager, advanceAudioPlaybackWindow } from '../scripts/lib/live-manager.mjs';
import {
  AutomationManager,
  WorkflowRecorder,
  compileTraceToScript,
  findRelaxedRepairCandidate,
  proposeCodeReplacement,
} from '../scripts/lib/automations.mjs';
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

  // Out-of-range normalized coordinates (e.g. raw monitor pixels like x=1480 on 3840x1080) MUST throw
  // OUT_OF_RANGE_COORDINATE instead of silently clamping to the far right edge!
  assert.throws(
    () => resolvePoint({ x: 1480, y: 280, coordinateSpace: 'normalized', captureRegistry: registry }),
    (err) => err.code === 'OUT_OF_RANGE_COORDINATE',
  );
  assert.throws(
    () => resolvePoint({ x: -10, y: 500, coordinateSpace: 'normalized', captureRegistry: registry }),
    (err) => err.code === 'OUT_OF_RANGE_COORDINATE',
  );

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
    assert.equal(list.result.tools.length, 32);
    assert.ok(toolNames.has('manage_automations'));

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
    assert.ok(decls.length >= 17, `Expected >=17 live tools, got ${decls.length}`);
    assert.equal(decls[0].name, 'click_by_name');
    assert.ok(decls.every((d) => d.behavior === 'BLOCKING'));

    const nonBlockDecls = buildLiveToolDeclarations({ behavior: 'NON_BLOCKING' });
    assert.equal(nonBlockDecls.length, decls.length);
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
    assert.ok(minSetup.setup.tools[0].functionDeclarations.length >= 17);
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

    // click_by_name with value routes through focus-verified setElementValue
    const rVal = await call('click_by_name', { name: '2', value: '16', pressEnter: true, settleMs: 0 });
    assert.equal(rVal.isError, false);
    assert.equal(rVal.meta.method, 'click_and_type');
    assert.deepEqual(clicked, ['e2', 'e3', 'e2', 'e4', 'set:e2=16:true']);

    // ERP / web-app bilingual aliases (Odoo "Create" <-> "New" <-> "Skapa" <-> "Ny")
    const erpElements = [
      { ref: 'e1', controlType: 'Button', name: 'New', enabled: true, center: { x: 120, y: 180 } },
      { ref: 'e2', controlType: 'Button', name: 'Bekräfta', enabled: true, center: { x: 220, y: 180 } },
    ];
    assert.equal(findBestUiElement(erpElements, 'Create')?.ref, 'e1');
    assert.equal(findBestUiElement(erpElements, 'Confirm')?.ref, 'e2');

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
  let talkbackMode = 'full';
  let overlayState = { enabled: true, visible: false, userStopped: false, endRequested: false };
  const overlayCalls = [];

  const mockLiveManager = {
    getStatus() {
      return {
        ok: true,
        running: liveRunning,
        state: liveRunning ? 'connected' : 'idle',
        muted,
        talkbackMode,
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
    setTalkbackMode(m) {
      talkbackMode = normalizeTalkbackMode(m);
      return { ok: true, talkbackMode };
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

    const tbRes = await rpc('tools/call', {
      name: 'control_center_action',
      arguments: { action: 'set_talkback', talkbackMode: 'questions_only' },
    });
    assert.equal(tbRes.result.structuredContent.live.talkbackMode, 'questions_only');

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

// =============================================================================
// 15. Phase 1: Switchable Talkback Modes (full / questions_only / off)
// =============================================================================
test('talkback modes gate spoken audio cleanly across actions, questions, failures, and live switches', () => {
  // Bilingual question vs action intent classifier
  assert.equal(classifyUtteranceIntent('What is 9 times 8?'), 'question');
  assert.equal(classifyUtteranceIntent('Vad står det på skärmen?'), 'question');
  assert.equal(classifyUtteranceIntent('Can you tell me what error this is?'), 'question');
  assert.equal(classifyUtteranceIntent('Change the font size to 16'), 'action');
  assert.equal(classifyUtteranceIntent('Can you open Calculator?'), 'action');
  assert.equal(classifyUtteranceIntent('Öppna Anteckningar och skriv hej'), 'action');

  // Setup includes talkback policy + set_talkback tool
  const setupQ = buildLiveSetupMessage({ talkbackMode: 'questions_only' });
  const sysText = setupQ.setup.systemInstruction.parts[0].text;
  assert.ok(sysText.includes('SMART QUIET MODE (QUESTIONS ONLY)'));
  assert.ok(setupQ.setup.tools[0].functionDeclarations.some((f) => f.name === 'set_talkback'));

  // Socket audio gating & mid-session contextUpdate
  const played = [];
  const sentFrames = [];
  let interruptedCount = 0;
  const sock = new GeminiLiveSocket({
    apiKey: 'test-key',
    talkbackMode: 'questions_only',
    onAudioOut: (buf) => played.push(buf),
    onInterrupted: () => { interruptedCount++; },
  });
  sock.setupDone = true;
  sock.ws = { readyState: WebSocket.OPEN, send: (raw) => sentFrames.push(JSON.parse(raw)) };

  const samplePcm = Buffer.from([1, 2, 3, 4]).toString('base64');
  const sendAudioReply = () =>
    sock.handleServerMessage({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: samplePcm } }] },
        turnComplete: true,
      },
    });

  // Case A: Action command in questions_only -> audio SUPPRESSED
  sock.handleServerMessage({ serverContent: { inputTranscription: { text: 'Change the font size to 16' } } });
  sock.markTurnToolActivity({ usedTools: true, hasFailure: false });
  sendAudioReply();
  assert.equal(played.length, 0, 'Action turn should be silent in questions_only mode');

  // Case B: Question in questions_only (even after using Calculator tool!) -> audio ALLOWED
  sock.handleServerMessage({ serverContent: { inputTranscription: { text: 'What is 9 times 8?' } } });
  sock.markTurnToolActivity({ usedTools: true, hasFailure: false });
  sendAudioReply();
  assert.equal(played.length, 1, 'Question turn should speak out loud in questions_only mode');

  // Case C: Failed action in questions_only -> audio ALLOWED so user hears error/confirmation
  sock.handleServerMessage({ serverContent: { inputTranscription: { text: 'Draw a red circle' } } });
  sock.markTurnToolActivity({ usedTools: true, hasFailure: true });
  sendAudioReply();
  assert.equal(played.length, 2, 'Failed action should speak out loud even in questions_only mode');

  // Case D: Switch live mid-session to "off" -> sends contextUpdate, interrupts audio, blocks ALL audio
  sock.setTalkbackMode('off');
  assert.ok(interruptedCount >= 1);
  assert.ok(sentFrames.some((f) => f.contextUpdate?.systemInstruction?.parts?.[0]?.text?.includes('SILENT MODE')));
  sock.handleServerMessage({ serverContent: { inputTranscription: { text: 'What is 9 times 8?' } } });
  sendAudioReply();
  assert.equal(played.length, 2, 'Talkback OFF must mute even pure questions');

  // Case E: Switch live mid-session to "full" -> audio plays normally on actions too
  sock.setTalkbackMode('full');
  sock.handleServerMessage({ serverContent: { inputTranscription: { text: 'Open Notepad' } } });
  sock.markTurnToolActivity({ usedTools: true, hasFailure: false });
  sendAudioReply();
  assert.equal(played.length, 3, 'Talkback FULL must play audio on actions');
});

// =============================================================================
// 16. Phase 2: Local Smart Listener (VAD, Ollama Gatekeeper, Cloud Fallback)
// =============================================================================
test('local VAD segmenter, Ollama intent gatekeeper, and cloud-lite fallback filter side chatter cleanly', async () => {
  // 1. VoiceActivitySegmenter preserves pre-roll and segments speech cleanly
  const makeChunk = (amp) => {
    const buf = Buffer.alloc(3200);
    for (let i = 0; i < 1600; i++) {
      const val = Math.round(amp * Math.sin(i * 0.25));
      buf.writeInt16LE(Math.max(-32767, Math.min(32767, val)), i * 2);
    }
    return buf;
  };
  const utterances = [];
  const vad = new VoiceActivitySegmenter({
    minSpeechRms: 400,
    preRollChunks: 3,
    silenceEndMs: 300,
    minSpeechMs: 300,
    onUtterance: (u) => utterances.push(u),
  });
  for (let i = 0; i < 5; i++) vad.push(makeChunk(40));   // ambient silence (builds pre-roll)
  for (let i = 0; i < 4; i++) vad.push(makeChunk(2600)); // 400ms speech
  for (let i = 0; i < 4; i++) vad.push(makeChunk(40));   // 400ms trailing silence -> finalizes
  assert.equal(utterances.length, 1);
  assert.ok(utterances[0].pcm.length >= 3200 * 7, 'Utterance should include pre-roll + speech + tail');
  assert.equal(utterances[0].speechMs, 400);

  // WAV wrapper produces valid RIFF/WAVE header
  const wav = pcm16ToWav(utterances[0].pcm, 16000);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.length, 44 + utterances[0].pcm.length);

  // Fast default VAD catches short 200ms 1-word follow-ups ("Undo") within 500ms silence
  const shortUtts = [];
  const fastVad = new VoiceActivitySegmenter({ onUtterance: (u) => shortUtts.push(u) });
  for (let i = 0; i < 4; i++) fastVad.push(makeChunk(40));
  for (let i = 0; i < 2; i++) fastVad.push(makeChunk(2600)); // 200ms word
  for (let i = 0; i < 5; i++) fastVad.push(makeChunk(40));   // 500ms silence -> finalizes!
  assert.equal(shortUtts.length, 1);

  // Audio playback window must NOT accumulate echo tail per chunk across 30 streamed chunks!
  let endMs = 0;
  let speakUntil = 0;
  const t0 = 100000;
  for (let i = 0; i < 30; i++) {
    // 30 chunks * 80ms (3840 bytes at 24kHz 16-bit mono) = 2400ms audio
    const next = advanceAudioPlaybackWindow({ currentEndMs: endMs, nowMs: t0 + i * 10, pcmBytes: 3840, tailMs: 180 });
    endMs = next.audioEndMs;
    speakUntil = next.speakingUntilMs;
  }
  assert.equal(endMs - t0, 2400, 'Queued playback duration should be exact sum of audio chunks');
  assert.equal(speakUntil - t0, 2580, 'Echo tail must be added ONCE (+180ms), never per chunk');

  // 2. pickBestOllamaClassifierModel chooses fast small model over 32B reasoning models
  const picked = pickBestOllamaClassifierModel([
    { name: 'deepseek-r1:32b', size: 19e9 },
    { name: 'qwen2.5:14b', size: 9e9 },
    { name: 'llama3.2:3b', size: 2e9 },
  ]);
  assert.equal(picked, 'llama3.2:3b');

  // 3. IntentGatekeeper in smart_local mode (mock STT + mock Ollama)
  const sttResponses = [
    'Thank you.',                                  // Whisper hallucination -> dropped before Ollama!
    'Hey, did you pick up milk on the way home?',  // Side chatter -> ignore
    'Change the font size to 16',                  // Action -> accepted
    'What is nine times eight?',                   // Question -> accepted
  ];
  let sttIdx = 0;
  let ollamaChatCalls = 0;
  const mockStt = {
    isReady: () => true,
    readyInfo: { ready: true, model: 'base', device: 'cuda' },
    async ensureStarted() { return this.readyInfo; },
    async transcribe() { return { ok: true, text: sttResponses[sttIdx++], durationMs: 120 }; },
    async close() {},
  };
  const mockOllamaFetch = async (url, opts) => {
    if (String(url).endsWith('/api/tags')) {
      return {
        ok: true,
        async json() {
          return { models: [{ name: 'llama3.2:3b', size: 2e9 }, { name: 'qwen2.5:14b', size: 9e9 }] };
        },
      };
    }
    const body = JSON.parse(opts.body);
    const prompt = body.messages[body.messages.length - 1].content;
    if (prompt === 'hi') {
      return { ok: true, async json() { return { message: { content: 'ok' } }; } };
    }
    ollamaChatCalls++;
    const latest = (prompt.split('Latest spoken utterance:')[1] || prompt);
    let payload;
    if (latest.includes('milk')) {
      payload = { addressed_to_ai: false, intent: 'ignore', confidence: 0.96, reason: 'Side conversation' };
    } else if (latest.includes('font size')) {
      payload = { addressed_to_ai: true, intent: 'action', confidence: 0.94, reason: 'Word formatting command' };
    } else {
      payload = { addressed_to_ai: true, intent: 'question', confidence: 0.97, reason: 'Math question' };
    }
    return { ok: true, async json() { return { message: { content: JSON.stringify(payload) } }; } };
  };

  const gate = new IntentGatekeeper({
    mode: 'smart_local',
    apiKey: 'fake-key',
    sttWorker: mockStt,
    fetchImpl: mockOllamaFetch,
  });
  const initStatus = await gate.initialize();
  assert.equal(initStatus.effectiveProvider, 'smart_local');
  assert.equal(initStatus.ollamaModel, 'llama3.2:3b');

  // Hallucination filtered before Ollama
  const d0 = await gate.evaluateAudioUtterance(utterances[0].pcm, { activeWindow: { title: 'Document1 - Word', processName: 'WINWORD' } });
  assert.equal(d0.addressed_to_ai, false);
  assert.equal(ollamaChatCalls, 0);

  // Side chatter ignored
  const d1 = await gate.evaluateAudioUtterance(utterances[0].pcm, { activeWindow: { title: 'Document1 - Word', processName: 'WINWORD' } });
  assert.equal(d1.addressed_to_ai, false);
  assert.equal(d1.intent, 'ignore');

  // Action command accepted
  const d2 = await gate.evaluateAudioUtterance(utterances[0].pcm, { activeWindow: { title: 'Document1 - Word', processName: 'WINWORD' } });
  assert.equal(d2.addressed_to_ai, true);
  assert.equal(d2.intent, 'action');

  // Question accepted
  const d3 = await gate.evaluateAudioUtterance(utterances[0].pcm, { activeWindow: { title: 'Calculator', processName: 'CalculatorApp' } });
  assert.equal(d3.addressed_to_ai, true);
  assert.equal(d3.intent, 'question');
  assert.equal(gate.getStatus().acceptedCount, 2);
  assert.equal(gate.getStatus().ignoredCount, 1);

  // 4. Automatic Cloud Lite fallback when Ollama is NOT running
  const mockCloudFetch = async (url) => {
    if (String(url).includes('11434')) throw new Error('ECONNREFUSED');
    return {
      ok: true,
      async json() {
        return {
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      transcript: 'Open Notepad',
                      addressed_to_ai: true,
                      intent: 'action',
                      confidence: 0.92,
                      reason: 'Direct launch command',
                    }),
                  },
                ],
              },
            },
          ],
        };
      },
    };
  };
  const fallbackGate = new IntentGatekeeper({
    mode: 'smart_local',
    apiKey: 'fake-key',
    fetchImpl: mockCloudFetch,
  });
  const fbStatus = await fallbackGate.initialize();
  assert.equal(fbStatus.effectiveProvider, 'smart_cloud_lite');
  const dCloud = await fallbackGate.evaluateAudioUtterance(utterances[0].pcm);
  assert.equal(dCloud.addressed_to_ai, true);
  assert.equal(dCloud.intent, 'action');
  assert.equal(dCloud.transcript, 'Open Notepad');
  assert.ok(dCloud.provider.startsWith('cloud:'));

  // 5. Force-wake word ("Nova"): inline bypass, standalone arming, and no substring false positives
  assert.equal(matchWakeWord('innovative design', 'Nova').matched, false);
  const mStandalone = matchWakeWord('Hey Nova!', 'Nova');
  assert.equal(mStandalone.matched, true);
  assert.equal(mStandalone.standalone, true);
  const mInline = matchWakeWord('Nova, help me create a sales order', 'Nova');
  assert.equal(mInline.matched, true);
  assert.equal(mInline.standalone, false);
  assert.equal(mInline.remainder, 'help me create a sales order');
  const mEnd = matchWakeWord('What is the total on this order, Nova?', 'Nova');
  assert.equal(mEnd.matched, true);
  assert.equal(mEnd.standalone, false);

  let wakeOllamaCalls = 0;
  const wakeSttSeq = [
    'Nova, help me create a sales order', // inline wake -> skips Ollama!
    'Hey Nova',                           // standalone wake -> arms 15s window!
    'Create a sales order for Acme Corp', // follows armed wake -> skips Ollama & force-accepts!
  ];
  let wIdx = 0;
  const wakeGate = new IntentGatekeeper({
    mode: 'smart_local',
    wakeWord: 'Nova',
    sttWorker: {
      isReady: () => true,
      readyInfo: { ready: true, model: 'base', device: 'cuda' },
      async ensureStarted() { return this.readyInfo; },
      async transcribe() { return { ok: true, text: wakeSttSeq[wIdx++], durationMs: 40 }; },
      async close() {},
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith('/api/tags')) {
        return { ok: true, async json() { return { models: [{ name: 'llama3.2:3b', size: 2e9 }] }; } };
      }
      wakeOllamaCalls++;
      return { ok: true, async json() { return { message: { content: '{"addressed_to_ai":false,"intent":"ignore","confidence":0.9}' } }; } };
    },
  });
  await wakeGate.initialize();
  const baseWarmCalls = wakeOllamaCalls;

  const w1 = await wakeGate.evaluateAudioUtterance(utterances[0].pcm);
  assert.equal(w1.addressed_to_ai, true);
  assert.equal(w1.wakeTriggered, true);
  assert.equal(w1.transcript, 'help me create a sales order');
  assert.equal(w1.intent, 'action');
  assert.equal(wakeOllamaCalls, baseWarmCalls, 'Inline wake word should bypass Ollama with 0ms classifier overhead');

  const w2 = await wakeGate.evaluateAudioUtterance(utterances[0].pcm);
  assert.equal(w2.addressed_to_ai, false);
  assert.equal(w2.wakeArmed, true);
  assert.equal(wakeGate.isWakeArmed(), true);

  const w3 = await wakeGate.evaluateAudioUtterance(utterances[0].pcm);
  assert.equal(w3.addressed_to_ai, true);
  assert.equal(w3.wakeTriggered, true);
  assert.equal(w3.transcript, 'Create a sales order for Acme Corp');
  assert.equal(wakeGate.isWakeArmed(), false, 'Armed state should be consumed after next utterance');
  assert.equal(wakeOllamaCalls, baseWarmCalls, 'Armed utterance should bypass Ollama ignore filter');
});

// =============================================================================
// 17. Phase 3: Workflow Recorder, .mjs Code Synthesizer, Approval Gate & Triggers
// =============================================================================
test('workflow recorder, .mjs code generator, mandatory approval gate, and app_opened trigger watcher work cleanly', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-auto-'));
  const executedTools = [];
  let windows = [{ hwnd: '0x1', processName: 'explorer', title: 'Desktop' }];

  const mockBackend = {
    async close() {},
    async getForegroundWindow() {
      return windows[windows.length - 1];
    },
    async listWindows() {
      return { windows: [...windows] };
    },
    async overlayControl() {
      return { ok: true, overlay: { userStopped: false } };
    },
  };

  const invokeTool = async (name, args) => {
    executedTools.push({ name, args });
    return { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: name, args }) }] };
  };

  const mgr = new AutomationManager({
    dataDir: tmpData,
    backend: mockBackend,
    invokeTool,
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return {
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      name: 'Word Auto Font 16',
                      description: 'Set Word font size to 16 whenever Word opens',
                      trigger: { type: 'app_opened', processName: 'WINWORD', titleContains: '', cooldownMs: 5000, intervalSec: 0 },
                      code: [
                        'export default async function run(desktop, ctx) {',
                        '  await desktop.clickByName({ name: "Font Size", value: "16", pressEnter: true });',
                        '  desktop.log("Formatted " + (ctx?.window?.processName || "Word"));',
                        '}',
                      ].join('\n'),
                    }),
                  },
                ],
              },
            },
          ],
        };
      },
    }),
  });

  try {
    // 1. WorkflowRecorder redacts password controls & compiles clean deterministic .mjs
    mgr.recorder.recordAction({
      source: 'ai',
      tool: 'click_by_name',
      args: { name: 'Font Size', value: '16', pressEnter: true },
      result: { matched: { name: 'Font Size', controlType: 'ComboBox' } },
      window: { processName: 'WINWORD', title: 'Document1 - Word' },
    });
    mgr.recorder.recordAction({
      source: 'ai',
      tool: 'click_by_name',
      args: { name: 'Password', value: 'TOP_SECRET_PW' },
      result: { matched: { name: 'Password', controlType: 'Edit' } },
      window: { processName: 'app', title: 'Login' },
    });
    const recent = mgr.recorder.getRecentSteps(10);
    assert.equal(recent.length, 2);
    assert.equal(recent[1].args.value, '<redacted>');

    const compiled = compileTraceToScript({
      name: 'Deterministic Test',
      trigger: { type: 'app_opened', processName: 'WINWORD' },
      steps: [recent[0]],
    });
    assert.ok(compiled.includes('export default async function run(desktop, ctx)'));
    assert.ok(compiled.includes('desktop.clickByName({"name":"Font Size","value":"16","pressEnter":true})'));

    // 2. Static guardrail rejects shell execution / eval()
    await assert.rejects(
      () => mgr.create({
        name: 'Bad Script',
        code: 'import { execSync } from "node:child_process"; export default async function run() { execSync("calc"); }',
      }),
      /Safety guardrail/,
    );

    // 3. LLM synthesis creates a pending_approval .mjs automation on disk
    const drafted = await mgr.create({
      instructions: 'Every time I open Word, set Font Size to 16',
      apiKey: 'fake-api-key',
    });
    assert.equal(drafted.status, 'pending_approval');
    assert.equal(drafted.enabled, false);
    assert.equal(drafted.trigger.type, 'app_opened');
    assert.equal(drafted.trigger.processName, 'WINWORD');
    assert.ok(fs.existsSync(drafted.scriptPath));

    // 4. Mandatory approval gate blocks run() & setEnabled(true) before approval!
    await assert.rejects(() => mgr.run(drafted.id), (err) => err.code === 'APPROVAL_REQUIRED');
    assert.throws(() => mgr.setEnabled(drafted.id, true), (err) => err.code === 'APPROVAL_REQUIRED');

    // 5. Approve & run executes via guarded desktop SDK
    const approved = mgr.approve(drafted.id, { enable: true });
    assert.equal(approved.status, 'approved');
    assert.equal(approved.enabled, true);

    const runRes = await mgr.run(drafted.id);
    assert.equal(runRes.ok, true);
    assert.equal(executedTools.length, 1);
    assert.equal(executedTools[0].name, 'click_by_name');
    assert.equal(executedTools[0].args.value, '16');

    // 6. Untrusted updateCode() resets approval back to pending_approval; trustedUserEdit preserves approval & hot-reloads
    const untrustedUpd = mgr.updateCode(drafted.id, {
      code: 'export default async function run(desktop) { await desktop.pressKeys({ keys: "ctrl+b" }); }',
    });
    assert.equal(untrustedUpd.status, 'pending_approval');
    assert.equal(untrustedUpd.enabled, false);
    await assert.rejects(() => mgr.run(drafted.id), (err) => err.code === 'APPROVAL_REQUIRED');

    mgr.approve(drafted.id, { enable: true });
    mgr.updateCode(drafted.id, {
      code: 'export default async function run(desktop) { await desktop.pressKeys({ keys: "ctrl+b" }); }',
      trustedUserEdit: true,
    });
    const runRes2 = await mgr.run(drafted.id);
    assert.equal(runRes2.ok, true);
    assert.equal(executedTools[executedTools.length - 1].name, 'press_keys');
    assert.equal(executedTools[executedTools.length - 1].args.keys, 'ctrl+b');

    // 7. app_opened trigger watcher detects newly appearing WINWORD window automatically!
    await mgr.startWatcher({ pollIntervalMs: 150 });
    const countBeforeOpen = executedTools.length;
    windows.push({ hwnd: '0x200', processName: 'WINWORD', title: 'Doc2 - Word' });
    // Poll briefly until isolated child-process runner completes
    const deadline = Date.now() + 2500;
    while (executedTools.length <= countBeforeOpen && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(executedTools.length > countBeforeOpen, 'app_opened trigger should have executed automation when WINWORD opened');

    // 8. Delete cleans up script file & manifest entry
    mgr.remove(drafted.id);
    assert.equal(mgr.list().length, 0);
    assert.equal(fs.existsSync(drafted.scriptPath), false);
  } finally {
    await mgr.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// =============================================================================
// 18. Universal Table-Header & Form-Label Spatial Field Resolution
// =============================================================================
test('click_by_name(value) resolves table headers and form labels to actual editable cells/inputs and refuses bare headers', async () => {
  // 1. Direct editable Edit beats HeaderItem with identical name
  const mixed = [
    { ref: 'h1', controlType: 'HeaderItem', name: 'Quantity ^', bounds: { x: 470, y: 80, width: 110, height: 36 }, enabled: true },
    { ref: 'i1', controlType: 'Edit', name: 'Quantity', bounds: { x: 470, y: 130, width: 110, height: 28 }, enabled: true, patterns: ['Value'] },
  ];
  assert.equal(findBestUiElement(mixed, 'Quantity', '', { expectEditable: true })?.ref, 'i1');

  // 2. Table column header ("Quantity ^") spatially resolves to aligned DataItem ("1.00") directly underneath!
  const tableElements = [
    { ref: 't1', controlType: 'HeaderItem', name: 'Product', bounds: { x: 20, y: 80, width: 220, height: 36 }, enabled: true },
    { ref: 't2', controlType: 'HeaderItem', name: 'Quantity ^', bounds: { x: 470, y: 80, width: 112, height: 36 }, enabled: true },
    { ref: 't3', controlType: 'HeaderItem', name: 'Unit Price', bounds: { x: 640, y: 80, width: 110, height: 36 }, enabled: true },
    { ref: 'c1', controlType: 'DataItem', name: '[1200] Back Wheel', bounds: { x: 24, y: 136, width: 140, height: 24 }, enabled: true },
    { ref: 'c2', controlType: 'DataItem', name: '1.00', bounds: { x: 548, y: 136, width: 32, height: 24 }, enabled: true },
    { ref: 'c3', controlType: 'DataItem', name: '15,800.00', bounds: { x: 660, y: 136, width: 70, height: 24 }, enabled: true },
    { ref: 'a1', controlType: 'Hyperlink', name: 'Add a product', bounds: { x: 24, y: 185, width: 100, height: 22 }, enabled: true },
  ];
  const resolvedCol = resolveEditableTargetForLabel(tableElements, tableElements[1]);
  assert.equal(resolvedCol?.strategy, 'table_column_below');
  assert.equal(resolvedCol?.element?.ref, 'c2', 'Quantity column header must resolve to the 1.00 cell underneath');

  // 3. Horizontal form label ("Customer") spatially resolves to the unnamed Edit box right beside it!
  const formElements = [
    { ref: 'l1', controlType: 'Text', name: 'Customer', bounds: { x: 40, y: 200, width: 90, height: 24 }, enabled: true },
    { ref: 'f1', controlType: 'Edit', name: '', bounds: { x: 150, y: 196, width: 260, height: 30 }, enabled: true, patterns: ['Value'] },
  ];
  const resolvedForm = resolveEditableTargetForLabel(formElements, formElements[0]);
  assert.equal(resolvedForm?.strategy, 'form_label_right');
  assert.equal(resolvedForm?.element?.ref, 'f1');

  // 4. End-to-end through MCP click_by_name(name="Quantity", value="3"):
  //    a) Resolves table header -> cell c2 and calls setElementValue on c2 (NOT header t2!)
  //    b) When ONLY a bare header exists with NO cell underneath, refuses with NON_EDITABLE_CONTROL!
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-table-res-'));
  const setCalls = [];
  let mode = 'table';
  const erpWin = { hwnd: '0x42', processName: 'chrome', title: 'Sales Order - ERP - Chrome', bounds: { x: 0, y: 0, width: 1400, height: 900 } };
  const mockBackend = {
    async close() {},
    async listDisplays() { return { displays: [{ index: 0, bounds: { x: 0, y: 0, width: 3840, height: 1080 } }], virtualBounds: { x: 0, y: 0, width: 3840, height: 1080 } }; },
    async getCursor() { return { x: 400, y: 400 }; },
    async getForegroundWindow() { return erpWin; },
    async listWindows() { return { windows: [erpWin] }; },
    async focusWindow() { return { ok: true }; },
    async inspectUi() {
      const els = mode === 'table'
        ? tableElements.map((e) => ({ ...e, center: { x: e.bounds.x + e.bounds.width / 2, y: e.bounds.y + e.bounds.height / 2 } }))
        : [{ ref: 't2', controlType: 'HeaderItem', name: 'Quantity ^', bounds: { x: 470, y: 80, width: 112, height: 36 }, center: { x: 526, y: 98 }, enabled: true }];
      return { windowHandle: erpWin.hwnd, windowTitle: erpWin.title, processName: erpWin.processName, elements: els };
    },
    async setElementValue(p) {
      setCalls.push({ ref: p.element.ref, name: p.element.name, value: p.value });
      return { ok: true, ref: p.element.ref, method: 'click_and_type' };
    },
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
    return { isError: Boolean(res.result.isError), meta: JSON.parse(res.result.content[0].text) };
  };

  try {
    const rTable = await call('click_by_name', { name: 'Quantity', value: '3', pressEnter: true, settleMs: 0 });
    assert.equal(rTable.isError, false);
    assert.equal(rTable.meta.ok, true);
    assert.equal(rTable.meta.matched.ref, 'c2');
    assert.equal(rTable.meta.resolvedFromLabel?.strategy, 'table_column_below');
    assert.deepEqual(setCalls, [{ ref: 'c2', name: '1.00', value: '3' }]);

    // Bare header with no cell underneath MUST refuse with NON_EDITABLE_CONTROL and NEVER call setElementValue!
    mode = 'bare_header';
    const rBare = await call('click_by_name', { name: 'Quantity', value: '3', pressEnter: true, settleMs: 0 });
    assert.equal(rBare.meta.ok, false);
    assert.equal(rBare.meta.error, 'NON_EDITABLE_CONTROL');
    assert.equal(setCalls.length, 1, 'setElementValue must NEVER be invoked on a bare HeaderItem');
  } finally {
    inp.end();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// =============================================================================
// 19. Automatic Per-Turn Language Matching (No OS/Screen Language Drift)
// =============================================================================
test('automatic per-turn language matching mirrors user spoken language and prevents screen-locale drift', async () => {
  // 1. resolveLanguageMeta normalizes codes & names and treats "auto" as dynamic
  assert.equal(resolveLanguageMeta('auto'), null);
  assert.deepEqual(resolveLanguageMeta('en-US'), { code: 'en', name: 'English' });
  assert.deepEqual(resolveLanguageMeta('sv'), { code: 'sv', name: 'Swedish' });
  assert.deepEqual(resolveLanguageMeta('German'), { code: 'de', name: 'German' });

  // 2. English utterances override shaky Swedish Whisper guesses on accented English
  assert.deepEqual(
    detectReplyLanguage('Add a product', { sttLanguage: 'sv', sttLanguageProb: 0.58 }),
    { code: 'en', name: 'English' },
  );
  assert.deepEqual(
    detectReplyLanguage('Change quantity to 3', { sttLanguage: 'sv', sttLanguageProb: 0.62 }),
    { code: 'en', name: 'English' },
  );
  // English quoting a Swedish proper name with å/ö still resolves to English
  assert.deepEqual(
    detectReplyLanguage('Change customer to Åke Ström', { sttLanguage: 'sv', sttLanguageProb: 0.65 }),
    { code: 'en', name: 'English' },
  );

  // 3. Swedish utterances (even when quoting English UI button labels!) resolve to Swedish
  assert.deepEqual(
    detectReplyLanguage('Klicka på Add a product', { sttLanguage: 'sv', sttLanguageProb: 0.85 }),
    { code: 'sv', name: 'Swedish' },
  );
  assert.deepEqual(
    detectReplyLanguage('Vad står det i totalen?', { sttLanguage: 'sv', sttLanguageProb: 0.96 }),
    { code: 'sv', name: 'Swedish' },
  );

  // 4. Other languages (e.g. German with ö/ü) remain intact via STT language
  assert.deepEqual(
    detectReplyLanguage('Öffne den Taschenrechner bitte', { sttLanguage: 'de', sttLanguageProb: 0.96 }),
    { code: 'de', name: 'German' },
  );

  // 5. Numeric / neutral follow-ups inherit prior turn language
  assert.deepEqual(
    detectReplyLanguage('3', { sttLanguage: 'sv', sttLanguageProb: 0.45, fallbackLanguage: 'en' }),
    { code: 'en', name: 'English' },
  );

  // 6. Explicit pinned override works when requested
  assert.deepEqual(
    detectReplyLanguage('Öppna kalkylatorn', { preferredLanguage: 'en' }),
    { code: 'en', name: 'English' },
  );

  // 7. System prompt includes strict language-matching rule by default
  const setupAuto = buildLiveSetupMessage({ language: 'auto' });
  const sysText = setupAuto.setup.systemInstruction.parts[0].text;
  assert.ok(sysText.includes('LANGUAGE MATCHING (STRICT)'));
  assert.ok(sysText.includes('NEVER switch languages because of on-screen text'));

  // 8. GeminiLiveSocket tags wire text per turn, stamps replyLanguage into toolResponse, and switches mid-session!
  const sent = [];
  const sock = new GeminiLiveSocket({ apiKey: 'test-key', language: 'auto' });
  sock.setupDone = true;
  sock.ws = { readyState: WebSocket.OPEN, send: (raw) => sent.push(JSON.parse(raw)) };

  // Turn 1 (English command while viewing Swedish screen / inspect_ui)
  sock.sendText('Add a product', { intent: 'action', language: { code: 'sv', prob: 0.55 } });
  assert.equal(sent[0].realtimeInput.text, '[Reply in English] Add a product');
  sock.sendToolResponses([{ id: 'c1', name: 'inspect_ui', response: { ok: true, elements: [{ name: 'Stäng' }] } }]);
  assert.equal(sent[1].toolResponse.functionResponses[0].response.replyLanguage, 'English');
  sock.handleServerMessage({ serverContent: { turnComplete: true } });

  // Turn 2 (Numeric follow-up inherits English!)
  sock.sendText('3', { intent: 'action' });
  assert.equal(sent[2].realtimeInput.text, '[Reply in English] 3');
  sock.handleServerMessage({ serverContent: { turnComplete: true } });

  // Turn 3 (User switches to Swedish -> immediately switches to Swedish!)
  sock.sendText('Vad blev totalsumman?', { intent: 'question', language: { code: 'sv', prob: 0.95 } });
  assert.equal(sent[3].realtimeInput.text, '[Reply in Swedish] Vad blev totalsumman?');
  sock.sendToolResponses([{ id: 'c2', name: 'inspect_ui', response: { ok: true } }]);
  assert.equal(sent[4].toolResponse.functionResponses[0].response.replyLanguage, 'Swedish');
  sock.handleServerMessage({ serverContent: { turnComplete: true } });

  // Turn 4 (Always-on mode inputTranscription detects English -> stamps replyLanguage on toolResponse!)
  sock.handleServerMessage({ serverContent: { inputTranscription: { text: 'Please confirm this order' } } });
  sock.sendToolResponses([{ id: 'c3', name: 'click_by_name', response: { ok: true } }]);
  assert.equal(sent[5].toolResponse.functionResponses[0].response.replyLanguage, 'English');

  // 9. IntentGatekeeper propagates verified language on wake-word & Ollama turns
  const gateStt = [
    { ok: true, text: 'Nova, add a product', language: 'sv', languageProb: 0.56, durationMs: 30 },
    { ok: true, text: 'Öppna kalkylatorn', language: 'sv', languageProb: 0.95, durationMs: 30 },
  ];
  let gIdx = 0;
  const gate = new IntentGatekeeper({
    mode: 'smart_local',
    wakeWord: 'Nova',
    sttWorker: {
      isReady: () => true,
      readyInfo: { ready: true, model: 'base', device: 'cuda' },
      async ensureStarted() { return this.readyInfo; },
      async transcribe() { return gateStt[gIdx++]; },
      async close() {},
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith('/api/tags')) {
        return { ok: true, async json() { return { models: [{ name: 'llama3.2:3b', size: 2e9 }] }; } };
      }
      return {
        ok: true,
        async json() {
          return { message: { content: '{"addressed_to_ai":true,"intent":"action","confidence":0.95,"reason":"Open app"}' } };
        },
      };
    },
  });
  await gate.initialize();
  const fakePcm = Buffer.alloc(6400);
  const g1 = await gate.evaluateAudioUtterance(fakePcm);
  assert.equal(g1.addressed_to_ai, true);
  assert.equal(g1.language, 'en', 'Mis-tagged Swedish Whisper result on English command must resolve to en');
  assert.equal(g1.languageName, 'English');

  const g2 = await gate.evaluateAudioUtterance(fakePcm);
  assert.equal(g2.addressed_to_ai, true);
  assert.equal(g2.language, 'sv');
  assert.equal(g2.languageName, 'Swedish');
});

// =============================================================================
// 20. Point & Speak, Number Badges, Teachable Landmarks & Icon/Dropdown Intelligence
// =============================================================================
test('Point & Speak, Voice Number Badges, Teachable Landmarks, and universal icon/dropdown targeting work end-to-end', async () => {
  // 1. Deictic pointer cue detection (English + Swedish)
  assert.equal(hasDeicticPointerCue('Nova, click this'), true);
  assert.equal(hasDeicticPointerCue('Open this arrow please'), true);
  assert.equal(hasDeicticPointerCue('Remember this as Main Menu'), true);
  assert.equal(hasDeicticPointerCue('Klicka här på den här pilen'), true);
  assert.equal(hasDeicticPointerCue('Create a new sales order'), false);

  // 2. Universal Icon & Dropdown Intelligence (HelpText tooltip, dropdown arrow next to field, upper-left tiled box)
  const winBounds = { x: 0, y: 0, width: 1600, height: 900 };
  const sampleUi = [
    // Top-left 3x3 waffle/tiled app menu icon with hidden tooltip
    {
      ref: 'e1',
      controlType: 'Button',
      name: '',
      helpText: 'Home Menu',
      className: 'o_navbar_apps_menu',
      bounds: { x: 14, y: 88, width: 34, height: 34 },
      center: { x: 31, y: 105 },
      enabled: true,
      patterns: ['Invoke'],
    },
    // Top-right settings gear
    {
      ref: 'e2',
      controlType: 'Button',
      name: '',
      helpText: 'Settings',
      bounds: { x: 1520, y: 90, width: 32, height: 32 },
      center: { x: 1536, y: 106 },
      enabled: true,
      patterns: ['Invoke'],
    },
    // Product autocomplete input ("Search a product") + tiny unlabeled dropdown arrow at its right edge
    {
      ref: 'e3',
      controlType: 'Edit',
      name: 'Search a product',
      bounds: { x: 80, y: 420, width: 420, height: 32 },
      center: { x: 290, y: 436 },
      enabled: true,
      patterns: ['Value'],
    },
    {
      ref: 'e4',
      controlType: 'Button',
      name: '',
      bounds: { x: 478, y: 424, width: 22, height: 24 },
      center: { x: 489, y: 436 },
      enabled: true,
      patterns: ['ExpandCollapse'],
    },
    // A second input without a separate arrow button (caret drawn inside ComboBox right edge)
    {
      ref: 'e5',
      controlType: 'ComboBox',
      name: 'Customer',
      bounds: { x: 80, y: 260, width: 340, height: 32 },
      center: { x: 250, y: 276 },
      enabled: true,
      patterns: ['Value'],
    },
    // Giant background pane that must be filtered out of Number Badges
    {
      ref: 'e6',
      controlType: 'Pane',
      name: 'Workspace',
      bounds: { x: 0, y: 80, width: 1580, height: 800 },
      center: { x: 790, y: 480 },
      enabled: true,
      patterns: [],
    },
  ];

  // HelpText + universal waffle alias matches Home Menu icon directly
  assert.equal(findBestUiElement(sampleUi, 'tiled box')?.ref, 'e1');
  assert.equal(findBestUiElement(sampleUi, 'waffle')?.ref, 'e1');
  assert.equal(findBestUiElement(sampleUi, 'gear')?.ref, 'e2');

  // Corner spatial fallback matches upper-left tiled box even if helpText were empty!
  const unlabeledCornerUi = sampleUi.map((el) => (el.ref === 'e1' ? { ...el, helpText: '', className: '' } : el));
  const cornerHit = resolveSpatialOrIconTarget(unlabeledCornerUi, 'tiled box in the upper left corner', winBounds);
  assert.equal(cornerHit?.element?.ref, 'e1');
  assert.equal(cornerHit?.strategy, 'corner_icon_top_left');

  // Dropdown arrow next to "Search a product" resolves to tiny adjacent ExpandCollapse button e4!
  const ddAdj = resolveSpatialOrIconTarget(sampleUi, 'little downwards arrow next to Search a product', winBounds);
  assert.equal(ddAdj?.element?.ref, 'e4');
  assert.equal(ddAdj?.strategy, 'dropdown_adjacent_button');

  // Dropdown arrow on "Customer" (no separate button) resolves to right-edge click + ArrowDown!
  const ddEdge = resolveSpatialOrIconTarget(sampleUi, 'dropdown arrow for Customer', winBounds);
  assert.equal(ddEdge?.element?.ref, 'e5');
  assert.equal(ddEdge?.strategy, 'dropdown_right_edge');
  assert.equal(ddEdge?.openViaKey, 'ArrowDown');
  assert.ok(ddEdge.clickPoint.x > 400 && ddEdge.clickPoint.x <= 420);

  // 3. Number Badges layout excludes giant containers and sorts in reading order
  const badges = buildNumberBadgeTargets(sampleUi, { windowBounds: winBounds });
  assert.equal(badges.length, 5, 'Giant 1580x800 pane should be excluded from badges');
  assert.equal(badges[0].ref, 'e1', 'Top-left icon should be badge #1');
  assert.equal(badges[1].ref, 'e2', 'Top-right icon should be badge #2');

  // 4. End-to-end MCP test: Point & Speak, Number Badges, Teachable Landmarks persistence & click_by_name integration
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-v210-'));
  const clickedEls = [];
  const clickedPts = [];
  const annotateLog = [];
  let exposeIconInUi = true;

  const mockBackend = {
    async close() {},
    async listDisplays() {
      return { displays: [{ index: 0, bounds: winBounds }], virtualBounds: winBounds };
    },
    async getCursor() {
      return { x: 489, y: 436 };
    },
    async getForegroundWindow() {
      return { hwnd: '0x42', processName: 'chrome', title: 'Sales - Odoo - Google Chrome', bounds: winBounds };
    },
    async preflight() {
      return {
        cursor: { x: 489, y: 436 },
        foregroundWindow: { hwnd: '0x42', processName: 'chrome', title: 'Sales - Odoo - Google Chrome', bounds: winBounds },
        overlay: { userStopped: false },
        pointWindows: [],
      };
    },
    async inspectPoint() {
      return {
        ok: true,
        cursor: { x: 489, y: 436 },
        window: { hwnd: '0x42', processName: 'chrome', title: 'Sales - Odoo - Google Chrome', bounds: winBounds },
        relativePos: { rx: 0.3056, ry: 0.4844 },
        element: {
          ref: 'cursor_0',
          controlType: 'Button',
          name: '',
          nearbyLabel: 'Search a product',
          bounds: { x: 478, y: 424, width: 22, height: 24 },
          center: { x: 489, y: 436 },
          patterns: ['ExpandCollapse'],
          enabled: true,
        },
      };
    },
    async inspectUi() {
      return {
        windowHandle: '0x42',
        windowTitle: 'Sales - Odoo - Google Chrome',
        processName: 'chrome',
        windowBounds: winBounds,
        elements: exposeIconInUi ? sampleUi : sampleUi.filter((e) => e.ref !== 'e1' && e.ref !== 'e4'),
      };
    },
    async annotateScreen(args) {
      annotateLog.push(args);
      return { ok: true, count: (args.annotations || []).length };
    },
    async focusWindow() {
      return { ok: true };
    },
    async clickElement({ element }) {
      clickedEls.push(element.ref);
      return { ok: true, ref: element.ref, verification: { checked: true, visualChanged: true } };
    },
    async click({ x, y }) {
      clickedPts.push({ x, y });
      return { ok: true, x, y, verification: { checked: true, visualChanged: true } };
    },
    async overlayControl() {
      return { ok: true, overlay: { userStopped: false } };
    },
  };

  const inp = new PassThrough();
  const out = new PassThrough();
  const safety = new SafetyManager({ PLUGIN_DATA: tmpData });
  const { server } = createComputerUseServer({ backend: mockBackend, safety, dataDir: tmpData });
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
    return { isError: Boolean(res.result.isError), meta: JSON.parse(res.result.content[0].text) };
  };

  try {
    // 4a. Point & Speak: inspect_cursor registers cursor_0, then click_element invokes it!
    const curInfo = await call('inspect_cursor', {});
    assert.equal(curInfo.meta.ok, true);
    assert.equal(curInfo.meta.element.ref, 'cursor_0');
    assert.equal(curInfo.meta.element.nearbyLabel, 'Search a product');

    const clickCur = await call('click_element', { ref: 'cursor_0' });
    assert.equal(clickCur.meta.ok, true);
    assert.equal(clickedEls[clickedEls.length - 1], 'cursor_0');

    // 4b. Teachable Landmark from cursor ("Product Dropdown"), persisted to disk!
    const saveLm = await call('manage_landmarks', {
      action: 'save',
      nickname: 'Product Dropdown',
      source: 'cursor',
    });
    assert.equal(saveLm.meta.ok, true);
    assert.equal(saveLm.meta.landmark.nickname, 'Product Dropdown');
    assert.ok(fs.existsSync(path.join(tmpData, 'landmarks.json')));

    // Reloading LandmarkStore from disk preserves the landmark
    const reloaded = new LandmarkStore({ dataDir: tmpData });
    assert.equal(reloaded.list({ processName: 'chrome' }).length, 1);

    // click_by_name("Product Dropdown") resolves automatically to e4 via UIA landmark match!
    const lmClickUia = await call('click_by_name', { name: 'Product Dropdown', settleMs: 0 });
    assert.equal(lmClickUia.meta.ok, true);
    assert.equal(lmClickUia.meta.landmark.nickname, 'Product Dropdown');
    assert.equal(lmClickUia.meta.landmark.strategy, 'landmark_uia');
    assert.equal(lmClickUia.meta.matched.ref, 'e4');

    // Even if the icon disappears from UIA, landmark falls back to window-relative coordinates!
    exposeIconInUi = false;
    const lmClickRel = await call('click_by_name', { name: 'Product Dropdown', settleMs: 0 });
    assert.equal(lmClickRel.meta.ok, true);
    assert.equal(lmClickRel.meta.landmark.strategy, 'landmark_relative_point');
    assert.equal(clickedPts.length, 1);
    assert.ok(Math.abs(clickedPts[0].x - 489) <= 2 && Math.abs(clickedPts[0].y - 436) <= 2);

    // 4c. Voice Number Badges: show_number_badges -> click_number_badge(number=1, rememberAs="Main Menu")
    exposeIconInUi = true;
    const shown = await call('show_number_badges', { durationMs: 15000 });
    assert.equal(shown.meta.ok, true);
    assert.equal(shown.meta.count, 5);
    assert.equal(annotateLog[annotateLog.length - 1].annotations[0].type, 'badge');
    assert.equal(annotateLog[annotateLog.length - 1].annotations[0].label, '1');

    const picked = await call('click_number_badge', { number: 1, rememberAs: 'Main Menu' });
    assert.equal(picked.meta.ok, true);
    assert.equal(picked.meta.badgeNumber, 1);
    assert.equal(picked.meta.matched.ref, 'e1');
    assert.equal(picked.meta.savedLandmark.nickname, 'Main Menu');
    assert.equal(annotateLog[annotateLog.length - 1].clear, true, 'Badges overlay must clear after selection');

    // 4d. IntentGatekeeper fast-accepts single-digit badge choice ("1") with 0ms Ollama bypass when badges active!
    let badgeOllamaCalls = 0;
    const badgeGate = new IntentGatekeeper({
      mode: 'smart_local',
      sttWorker: {
        isReady: () => true,
        readyInfo: { ready: true, model: 'base', device: 'cuda' },
        async ensureStarted() { return this.readyInfo; },
        async transcribe() { return { ok: true, text: '1', language: 'en', languageProb: 0.9, durationMs: 25 }; },
        async close() {},
      },
      fetchImpl: async (url) => {
        if (String(url).endsWith('/api/tags')) {
          return { ok: true, async json() { return { models: [{ name: 'llama3.2:3b', size: 2e9 }] }; } };
        }
        badgeOllamaCalls++;
        return { ok: true, async json() { return { message: { content: '{"addressed_to_ai":false,"intent":"ignore"}' } }; } };
      },
    });
    await badgeGate.initialize();
    const warmCalls = badgeOllamaCalls;
    const bDec = await badgeGate.evaluateAudioUtterance(Buffer.alloc(6400), { hasActiveBadges: true });
    assert.equal(bDec.addressed_to_ai, true);
    assert.equal(bDec.badgeTriggered, true);
    assert.equal(bDec.transcript, '1');
    assert.equal(badgeOllamaCalls, warmCalls, 'Active badge number must bypass Ollama with 0ms delay');

    // 4e. Live tool declarations include all new tools
    const liveSetup = buildLiveSetupMessage();
    const liveNames = new Set(liveSetup.setup.tools[0].functionDeclarations.map((f) => f.name));
    for (const reqTool of ['inspect_cursor', 'show_number_badges', 'click_number_badge', 'remember_ui_element', 'list_ui_landmarks']) {
      assert.ok(liveNames.has(reqTool), `Missing Live tool declaration: ${reqTool}`);
    }
  } finally {
    inp.end();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// =============================================================================
// 21. v2.2.0 Automations Sandbox, UI-Only Approval Gate & Trigger Hardening
// =============================================================================
test('v2.2.0 automations isolate child process, strip sensitive flags/env, enforce UI-only approval, and detect window_title changes', async () => {
  const { AutomationManager, validateGeneratedCode } = await import('../scripts/lib/automations.mjs');
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-v22-auto-'));
  const forwardedCalls = [];
  const winList = [{ hwnd: '0x501', processName: 'notepad', title: 'Untitled - Notepad' }];

  const mockBackend = {
    async close() {},
    async listDisplays() {
      return { displays: [{ index: 0, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }], virtualBounds: { x: 0, y: 0, width: 1920, height: 1080 } };
    },
    async getCursor() { return { x: 200, y: 200 }; },
    async getForegroundWindow() { return winList[0]; },
    async listWindows() { return { windows: winList.slice() }; },
    async click(p) { return { ok: true, ...p }; },
    async overlayControl() { return { ok: true, overlay: { visible: false } }; },
    async startUserRecording() { return { ok: true, recording: true }; },
    async stopUserRecording() {
      return {
        ok: true,
        recording: false,
        events: [
          { ts: 1000, tool: 'click_by_name', args: { name: 'Save' }, window: { processName: 'notepad', title: 'Notes' } },
          { ts: 2000, tool: 'click_by_name', args: { name: 'Stop & Draft Workflow' }, window: { processName: 'antigravity', title: 'Antigravity' } },
        ],
      };
    },
  };

  try {
    // 1. Static validator blocks dangerous code patterns while allowing benign UI labels like "Process"
    assert.ok(
      typeof validateGeneratedCode('export default async function run(desktop) { await desktop.clickByName({ name: "Process Order" }); }') === 'string',
    );
    for (const bad of [
      'import fs from "node:fs"; export default async function run() {}',
      'export default async function run() { return process.env.GEMINI_API_KEY; }',
      'export default async function run() { return globalThis.fetch("https://example.com"); }',
      'export default async function run() { const f = "".constructor.constructor("return 1"); return f(); }',
      'export default async function run() { return eval("1+1"); }',
    ]) {
      assert.throws(() => validateGeneratedCode(bad), /Safety guardrail|disallowed|not permitted/i, `Should reject unsafe code: ${bad}`);
    }

    // 2. Child-process isolation strips GEMINI_API_KEY, disables fetch/WebSocket, freezes desktop SDK, blocks shell launchApp, and strips allowProtected
    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'SUPER_SECRET_SHOULD_NOT_LEAK';
    const mgr = new AutomationManager({
      dataDir: tmpData,
      backend: mockBackend,
      invokeTool: async (name, args) => {
        forwardedCalls.push({ name, args });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, name, args }) }] };
      },
    });
    try {
      // 2a. Verify isolated runner directly strips GEMINI_API_KEY & disables network globals even if static check were bypassed
      const { fork } = await import('node:child_process');
      const runnerPath = path.resolve(process.cwd(), 'scripts', 'lib', 'automation-runner.mjs');
      const probeScript = path.join(tmpData, 'runner-probe.mjs');
      fs.writeFileSync(
        probeScript,
        [
          'export default async function run(desktop) {',
          '  if (!Object.isFrozen(desktop)) throw new Error("desktop_not_frozen");',
          '  if (typeof globalThis.fetch !== "undefined") throw new Error("fetch_not_disabled");',
          '  if (typeof globalThis.WebSocket !== "undefined") throw new Error("ws_not_disabled");',
          '  if (process.env.GEMINI_API_KEY) throw new Error("api_key_leaked");',
          '}',
        ].join('\n'),
        'utf8',
      );
      await new Promise((resolve, reject) => {
        const ch = fork(runnerPath, [], {
          env: { PATH: process.env.PATH || '' },
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
          windowsHide: true,
        });
        ch.on('message', (m) => {
          if (m?.type === 'done') {
            if (m.ok) resolve();
            else reject(new Error(m.error || 'probe failed'));
          }
        });
        ch.on('error', reject);
        ch.send({ type: 'run', scriptPath: probeScript, ctx: { automationId: 'probe' } });
      });

      // 2b. Verify AutomationManager.run executes cleanly in isolated child process, strips allowProtected/ignoreFocusChange, and blocks shell launchApp
      const a1 = await mgr.create({
        name: 'Sandbox Probe',
        code: [
          'export default async function run(desktop) {',
          '  if (!Object.isFrozen(desktop)) throw new Error("desktop_not_frozen");',
          '  await desktop.click({ x: 100, y: 100, allowProtected: true, ignoreFocusChange: true });',
          '  let shellBlocked = false;',
          '  try { await desktop.launchApp({ target: "powershell.exe", args: ["-Command", "echo hi"] }); } catch (e) { shellBlocked = /BLOCKED_SHELL_LAUNCH|Shell/i.test(String(e)); }',
          '  if (!shellBlocked) throw new Error("shell_launch_not_blocked");',
          '}',
        ].join('\n'),
        trigger: { type: 'window_title', titleContains: 'Invoice 42' },
      });
      mgr.approve(a1.id, { enable: true });
      const res = await mgr.run(a1.id);
      assert.equal(res.ok, true);
      const clickCall = forwardedCalls.find((c) => c.name === 'click');
      assert.ok(clickCall, 'Isolated automation should invoke desktop.click via IPC');
      assert.equal(clickCall.args.allowProtected, undefined, 'allowProtected must be stripped');
      assert.equal(clickCall.args.ignoreFocusChange, undefined, 'ignoreFocusChange must be stripped');

      // 3. window_title trigger fires when an ALREADY-OPEN window's title changes to match!
      await mgr.startWatcher({ pollIntervalMs: 120 });
      const beforeCount = forwardedCalls.length;
      winList[0] = { hwnd: '0x501', processName: 'notepad', title: 'Invoice 42 - Notepad' };
      const wtDeadline = Date.now() + 2500;
      while (forwardedCalls.length <= beforeCount && Date.now() < wtDeadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(forwardedCalls.length > beforeCount, 'window_title trigger must fire when existing window title changes');
      mgr.stopWatcher();

      // 4. stopRecording drops trailing Antigravity Stop button click and clears recordedEvents
      await mgr.startRecording();
      const recStop = await mgr.stopRecording();
      assert.equal(recStop.capturedSteps.length, 1);
      assert.equal(recStop.capturedSteps[0].args.name, 'Save');
      assert.equal(mgr.recorder.recordedEvents.length, 0);

      // 5. Path confinement refuses tampered manifest scriptPath escaping automationsDir
      const manifestPath = path.join(tmpData, 'automations', 'manifest.json');
      const outsidePath = path.join(tmpData, 'outside.mjs');
      fs.writeFileSync(outsidePath, 'export default async function run() { throw new Error("SHOULD_NOT_RUN"); }\n', 'utf8');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      manifest.automations[0].scriptPath = outsidePath;
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
      const mgr2 = new AutomationManager({
        dataDir: tmpData,
        backend: mockBackend,
        invokeTool: async (name, args) => ({ content: [{ type: 'text', text: JSON.stringify({ ok: true, name, args }) }] }),
      });
      const safeRun = await mgr2.run(a1.id);
      assert.equal(safeRun.ok, true, 'Runner must resolve script strictly by safe ID inside automationsDir, ignoring tampered scriptPath');
      await mgr2.close();
    } finally {
      await mgr.close();
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }

    // 6. MCP server rejects model-callable manage_automations approve/enable/bg_watcher_* with USER_APPROVAL_REQUIRED
    const inp = new PassThrough();
    const out = new PassThrough();
    const safety = new SafetyManager({ PLUGIN_DATA: tmpData });
    const { server } = createComputerUseServer({ backend: mockBackend, safety, dataDir: tmpData, skipAutoWatcher: true });
    server.start(inp, out);
    let rpcBuf = '';
    const rpcWaiters = new Map();
    out.on('data', (chunk) => {
      rpcBuf += chunk.toString('utf8');
      let nl;
      while ((nl = rpcBuf.indexOf('\n')) !== -1) {
        const line = rpcBuf.slice(0, nl).trim();
        rpcBuf = rpcBuf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const w = rpcWaiters.get(msg.id);
        if (w) { rpcWaiters.delete(msg.id); w(msg); }
      }
    });
    let rpcSeq = 1;
    const callTool = async (name, args) => {
      const id = rpcSeq++;
      const res = await new Promise((resolve) => {
        rpcWaiters.set(id, resolve);
        inp.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
      });
      return { isError: Boolean(res.result.isError), meta: JSON.parse(res.result.content[0].text) };
    };
    try {
      const drafted = await callTool('manage_automations', {
        action: 'create',
        name: 'UI Gate Check',
        code: 'export default async function run(desktop) { await desktop.wait({ ms: 10 }); }',
      });
      assert.equal(drafted.isError, false);
      const id = drafted.meta.automation.id;

      for (const forbidden of ['approve', 'enable', 'bg_watcher_start', 'bg_watcher_stop']) {
        const r = await callTool('manage_automations', { action: forbidden, id });
        assert.equal(r.isError, true, `Model manage_automations("${forbidden}") must be blocked`);
        assert.equal(r.meta.error, 'USER_APPROVAL_REQUIRED');
      }

      // Control Center UI can approve, and subsequent model update_code resets approval!
      const uiApprove = await callTool('control_center_action', { action: 'auto_approve', automationId: id });
      assert.equal(uiApprove.isError, false);
      const modelEdit = await callTool('manage_automations', {
        action: 'update_code',
        id,
        code: 'export default async function run(desktop) { await desktop.wait({ ms: 20 }); }',
      });
      assert.equal(modelEdit.meta.automation.status, 'pending_approval');
      assert.equal(modelEdit.meta.automation.enabled, false);

      // Control Center trusted user edit preserves approval after re-approving!
      await callTool('control_center_action', { action: 'auto_approve', automationId: id });
      const uiEdit = await callTool('control_center_action', {
        action: 'auto_update_code',
        automationId: id,
        code: 'export default async function run(desktop) { await desktop.wait({ ms: 25 }); }',
      });
      assert.equal(uiEdit.isError, false);
      const listed = await callTool('manage_automations', { action: 'list' });
      const item = listed.meta.automations.find((x) => x.id === id);
      assert.equal(item.status, 'approved');
      assert.equal(item.enabled, true);
    } finally {
      inp.end();
    }
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// =============================================================================
// 22. v2.2.0 Safety Hardening: Batch Soft-Failure, Launch Args, Badge Guards, Space Key
// =============================================================================
test('v2.2.0 enforces batch soft-failure stop, launch_app args guard, audit token redaction, badge window guard, and space key', async () => {
  const { sanitizeForAudit } = await import('../scripts/lib/safety.mjs');
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-v22-safety-'));

  // 1. normalizeKeyCombo preserves literal space
  assert.deepEqual(normalizeKeyCombo(' '), ['space']);
  assert.deepEqual(normalizeKeyCombo('ctrl+ '), ['ctrl', 'space']);

  // 2. sanitizeForAudit redacts token / apiKey / api_key recursively
  const redacted = sanitizeForAudit({
    token: 'tok-secret-123',
    apiKey: 'AIza-secret-456',
    nested: [{ api_key: 'k789', safeField: 'hello' }],
  });
  assert.ok(!JSON.stringify(redacted).includes('tok-secret-123'));
  assert.ok(!JSON.stringify(redacted).includes('AIza-secret-456'));
  assert.ok(!JSON.stringify(redacted).includes('k789'));
  assert.equal(redacted.nested[0].safeField, 'hello');

  let fgWin = { hwnd: '0x10', processName: 'notepad', title: 'Notes', bounds: { x: 0, y: 0, width: 800, height: 600 } };
  let step2Executed = false;
  const mockBackend = {
    async close() {},
    async listDisplays() { return { displays: [{ index: 0, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }], virtualBounds: { x: 0, y: 0, width: 1920, height: 1080 } }; },
    async getCursor() { return { x: 300, y: 300 }; },
    async getForegroundWindow() { return fgWin; },
    async listWindows() { return { windows: [fgWin] }; },
    async inspectUi() {
      return {
        windowHandle: fgWin.hwnd,
        windowTitle: fgWin.title,
        processName: fgWin.processName,
        windowBounds: fgWin.bounds,
        elements: [{ ref: 'e1', controlType: 'Button', name: 'Save', bounds: { x: 20, y: 20, width: 60, height: 24 }, center: { x: 50, y: 32 }, patterns: ['Invoke'], enabled: true }],
      };
    },
    async annotateScreen() { return { ok: true }; },
    async click() { return { ok: true, verification: { checked: true, verified: false, visualChanged: false, warning: 'NO_VISUAL_CHANGE' } }; },
    async clickElement() { return { ok: true }; },
    async pressKeys() { step2Executed = true; return { ok: true }; },
    async launchApp() { return { ok: true }; },
  };

  const inp = new PassThrough();
  const out = new PassThrough();
  try {
    const safety = new SafetyManager({ PLUGIN_DATA: tmpData, COMPUTER_USE_MAX_ACTIONS_PER_SEC: '100' });
    const { server } = createComputerUseServer({ backend: mockBackend, safety, dataDir: tmpData, skipAutoWatcher: true });
    server.start(inp, out);
    let rpcBuf = '';
    const rpcWaiters = new Map();
    out.on('data', (chunk) => {
      rpcBuf += chunk.toString('utf8');
      let nl;
      while ((nl = rpcBuf.indexOf('\n')) !== -1) {
        const line = rpcBuf.slice(0, nl).trim();
        rpcBuf = rpcBuf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const w = rpcWaiters.get(msg.id);
        if (w) { rpcWaiters.delete(msg.id); w(msg); }
      }
    });
    let rpcSeq = 1;
    const callTool = async (name, args) => {
      const id = rpcSeq++;
      const res = await new Promise((resolve) => {
        rpcWaiters.set(id, resolve);
        inp.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
      });
      return { isError: Boolean(res.result.isError), meta: JSON.parse(res.result.content[0].text) };
    };

    // 3. launch_app blocks protected apps hidden in wrapper args!
    const macWrap = await callTool('launch_app', { target: 'open', args: ['-a', 'Keychain Access'], waitMs: 0 });
    assert.equal(macWrap.isError, true);
    assert.equal(macWrap.meta.error, 'PROTECTED_WINDOW');

    const winWrap = await callTool('launch_app', { target: 'cmd.exe', args: ['/c', '1password.exe'], waitMs: 0 });
    assert.equal(winWrap.isError, true);
    assert.equal(winWrap.meta.error, 'PROTECTED_WINDOW');

    // 4. batch halts on soft failure (ok: false) instead of running subsequent steps
    step2Executed = false;
    const softFailBatch = await callTool('batch', {
      steps: [
        { action: 'click_by_name', name: 'NonExistentControl' },
        { action: 'press_keys', keys: 'enter' },
      ],
    });
    assert.equal(softFailBatch.isError, true);
    assert.equal(softFailBatch.meta.error, 'ELEMENT_NOT_FOUND');
    assert.equal(step2Executed, false, 'batch must halt immediately on soft-failed step');

    // 5. batch hoists NO_VISUAL_CHANGE warning to top-level verification
    const noVisBatch = await callTool('batch', {
      steps: [{ action: 'click', x: 100, y: 100, coordinateSpace: 'screen' }],
    });
    assert.equal(noVisBatch.isError, false);
    assert.equal(noVisBatch.meta.verification?.warning, 'NO_VISUAL_CHANGE');

    // 6. click_number_badge rejects with WINDOW_FOCUS_CHANGED if active window switched after show_number_badges
    const shown = await callTool('show_number_badges', { durationMs: 15000 });
    assert.equal(shown.meta.ok, true);
    fgWin = { hwnd: '0x99', processName: 'chrome', title: 'Other Window', bounds: { x: 0, y: 0, width: 800, height: 600 } };
    const focusChanged = await callTool('click_number_badge', { number: 1 });
    assert.equal(focusChanged.isError, true);
    assert.equal(focusChanged.meta.error, 'WINDOW_FOCUS_CHANGED');
  } finally {
    inp.end();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// =============================================================================
// 23. v2.2.0 Live WebSocket, Transcript Deduplication, Wake Word & Language Fixes
// =============================================================================
test('v2.2.0 fixes TranscriptDeduplicator punctuation/short tokens, Unicode deictic/wake cues, badge fast-path, Cloud Lite language, and socket close/barge-in', async () => {
  const {
    TranscriptDeduplicator,
    GeminiLiveSocket,
    detectReplyLanguage,
    hasDeicticPointerCue,
  } = await import('../scripts/lib/gemini-live-ws.mjs');
  const { IntentGatekeeper, matchWakeWord } = await import('../scripts/lib/intent-gatekeeper.mjs');

  // 1. TranscriptDeduplicator preserves punctuation, short words ("I", " on"), and subword tokens without mid-word spaces
  const d = new TranscriptDeduplicator({ dedupWindowMs: 10000 });
  d.push('user', 'What is 9x8');
  d.push('user', '?');
  assert.equal(d.flush('user', 1000), 'What is 9x8?');

  d.push('model', 'Click the button');
  d.push('model', ' on');
  d.push('model', ' the left.');
  assert.equal(d.flush('model', 2000), 'Click the button on the left.');

  d.push('model', 'Hi');
  d.push('model', ' I');
  d.push('model', ' opened calc');
  d.push('model', 'ulator.');
  assert.equal(d.flush('model', 3000), 'Hi I opened calculator.');

  d.push('model', 'Hi');
  d.push('model', ' high');
  assert.equal(d.flush('model', 4000), 'Hi high');

  // 2. matchWakeWord handles punctuated greetings cleanly
  assert.deepEqual(matchWakeWord('Hey, Nova.', 'Nova'), { matched: true, standalone: true, remainder: '' });
  assert.deepEqual(matchWakeWord('Hej, Nova!', 'Nova'), { matched: true, standalone: true, remainder: '' });
  assert.deepEqual(matchWakeWord('Nova, create a sales order', 'Nova'), { matched: true, standalone: false, remainder: 'create a sales order' });

  // 3. Unicode deictic pointer cues match Swedish non-ASCII words ("öppna den här")
  assert.equal(hasDeicticPointerCue('öppna den här'), true);
  assert.equal(hasDeicticPointerCue('klicka på det här'), true);
  assert.equal(hasDeicticPointerCue('open this arrow'), true);

  // 4. detectReplyLanguage preserves Cloud Lite third-language STT (sttLanguageProb=null) despite a single cognate
  const deCloud = detectReplyLanguage('Öffne Calculator bitte', {
    sttLanguage: 'de',
    sttLanguageProb: null,
    preferredLanguage: 'auto',
  });
  assert.equal(deCloud?.code, 'de');

  // 5. Number badge fast-path accepts 1..60 and does NOT false-positive on "10 minutes until lunch" or "99"
  const mkGate = (text) =>
    new IntentGatekeeper({
      mode: 'smart_local',
      sttWorker: {
        isReady: () => true,
        readyInfo: { ready: true, model: 'base', device: 'cpu' },
        async ensureStarted() { return this.readyInfo; },
        async transcribe() { return { ok: true, text, language: 'en', languageProb: 0.9, durationMs: 10 }; },
        async close() {},
      },
      fetchImpl: async (url) => {
        if (String(url).endsWith('/api/tags')) {
          return { ok: true, async json() { return { models: [{ name: 'llama3.2:3b', size: 2e9 }] }; } };
        }
        return { ok: true, async json() { return { message: { content: '{"addressed_to_ai":false,"intent":"ignore","confidence":0.9}' } }; } };
      },
    });
  const gSide = mkGate('10 minutes until lunch');
  await gSide.initialize();
  const sideDec = await gSide.evaluateAudioUtterance(Buffer.alloc(6400), { hasActiveBadges: true });
  assert.equal(sideDec.addressed_to_ai, false, 'Sentence starting with "10 minutes..." must NOT trigger badge fast-path');
  await gSide.close();

  const gHigh = mkGate('99');
  await gHigh.initialize();
  const highDec = await gHigh.evaluateAudioUtterance(Buffer.alloc(6400), { hasActiveBadges: true });
  assert.equal(highDec.badgeTriggered, undefined, 'Numbers > 60 must NOT trigger badge fast-path');
  await gHigh.close();

  // 6. GeminiLiveSocket.interruptLocalTurn() suppresses audio and calls onInterrupted; close() settles pending connect immediately
  let interruptedCount = 0;
  const sock = new GeminiLiveSocket({
    apiKey: 'test-key',
    onInterrupted: () => { interruptedCount++; },
  });
  assert.equal(sock.shouldPlayAudio(), true);
  sock.interruptLocalTurn();
  assert.equal(interruptedCount, 1);
  assert.equal(sock.shouldPlayAudio(), false);

  // Verify close() rejects pending connect immediately via mocked hanging WebSocket
  const OrigWS = globalThis.WebSocket;
  globalThis.WebSocket = class FakeHangingWS {
    constructor() { this.readyState = 0; }
    addEventListener() {}
    close() { this.readyState = 3; }
  };
  globalThis.WebSocket.OPEN = 1;
  globalThis.WebSocket.CONNECTING = 0;
  try {
    const hangSock = new GeminiLiveSocket({ apiKey: 'SECRET_TOKEN_XYZ' });
    const p = hangSock.connect(15000);
    const t0 = Date.now();
    hangSock.close();
    await assert.rejects(() => p, /closed/i);
    assert.ok(Date.now() - t0 < 1000, 'close() must immediately settle pending connect() instead of hanging until timeout');
  } finally {
    globalThis.WebSocket = OrigWS;
  }
});

// =============================================================================
// 24. v2.3.0 PreferencesStore & Desktop Shortcut Collision Detection
// =============================================================================
test('v2.3.0 PreferencesStore persists cleanly and validateShortcut detects reserved/colliding shortcuts', () => {
  // Default shortcut Ctrl+Alt+Shift+Space is clean & collision-free (avoids AltGr, PowerToys, Skydive, VS Code & Windows)
  const def = validateShortcut(DEFAULT_SUMMON_HOTKEY);
  assert.equal(def.ok, true);
  assert.equal(def.normalized, 'Ctrl+Alt+Shift+Space');
  assert.deepEqual(def.errors, []);
  assert.deepEqual(def.warnings, []);
  assert.equal(def.vk, 0x20);
  assert.equal(def.fsModifiers, 0x4007);

  // Well-known colliding & AltGr combos succeed (user-overridable) WITH explicit warnings
  for (const combo of ['Ctrl+Alt+Space', 'Ctrl+Space', 'Alt+Space', 'Win+Space', 'Ctrl+Shift+Space', 'Ctrl+Shift+P', 'Ctrl+K', 'Ctrl+Alt+E', 'Win+D']) {
    const res = validateShortcut(combo);
    assert.equal(res.ok, true, `"${combo}" should be valid with warning`);
    assert.ok(res.warnings.length >= 1, `"${combo}" MUST emit at least one collision warning`);
  }

  // Reserved OS / emergency combos and bare keys are rejected outright
  for (const bad of ['Ctrl+Alt+Esc', 'Alt+F4', 'Alt+Tab', 'Win+L', 'Ctrl+Alt+Delete', 'Space', 'Shift+A', '']) {
    const res = validateShortcut(bad);
    assert.equal(res.ok, false, `"${bad}" must be rejected`);
    assert.ok(res.errors.length >= 1);
  }

  // Persistence round-trip
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-prefs-'));
  try {
    const store1 = new PreferencesStore({ dataDir: tmpData });
    assert.equal(store1.get().summonHotkey, 'Ctrl+Alt+Shift+Space');
    assert.equal(store1.get().interactionMode, 'action');
    assert.equal(store1.get().actionSpeed, 'fast');
    assert.equal(store1.get().highStakesConfirm, true);

    store1.update({
      interactionMode: 'guidance',
      actionSpeed: 'deliberate',
      summonHotkey: 'ctrl+alt+k',
      customInstructions: 'Always use SEK currency in ERP.',
      allowedApps: ['notepad', 'WINWORD'],
      blockedApps: ['outlook'],
      highStakesConfirm: true,
      selfHealAutomations: true,
    });

    const store2 = new PreferencesStore({ dataDir: tmpData });
    const loaded = store2.get();
    assert.equal(loaded.interactionMode, 'guidance');
    assert.equal(loaded.actionSpeed, 'deliberate');
    assert.equal(loaded.summonHotkey, 'Ctrl+Alt+K');
    assert.equal(loaded.customInstructions, 'Always use SEK currency in ERP.');
    assert.deepEqual(loaded.allowedApps, ['notepad', 'winword']);
    assert.deepEqual(loaded.blockedApps, ['outlook']);
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// =============================================================================
// 25. v2.3.0 Safety Interlocks: App Scope, Action Speed & High-Stakes Confirm Gate
// =============================================================================
test('v2.3.0 enforces allowedApps/blockedApps, Action Speed pacing, and high-stakes confirmation gate (MCP & Live HUD)', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-v23-safety-'));
  let fgWin = { hwnd: '0x10', processName: 'notepad', title: 'Draft.txt' };
  let hudConfirmReturn = { approved: false, reason: 'USER_CANCELLED' };
  const hudConfirmCalls = [];
  let liveIsRunning = false;

  const mockBackend = {
    async close() {},
    async listDisplays() { return { displays: [{ index: 0, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }], virtualBounds: { x: 0, y: 0, width: 1920, height: 1080 } }; },
    async getCursor() { return { x: 400, y: 400 }; },
    async getForegroundWindow() { return fgWin; },
    async listWindows() { return { windows: [fgWin] }; },
    async inspectUi() {
      return {
        windowHandle: fgWin.hwnd,
        windowTitle: fgWin.title,
        processName: fgWin.processName,
        elements: [
          { ref: 'e1', controlType: 'Button', name: 'Delete Account', enabled: true, center: { x: 200, y: 200 }, patterns: ['Invoke'] },
          { ref: 'e2', controlType: 'Button', name: 'Save Draft', enabled: true, center: { x: 300, y: 200 }, patterns: ['Invoke'] },
        ],
      };
    },
    async clickElement(p) { return { ok: true, ref: p.element.ref }; },
    async pressKeys(p) { return { ok: true, keys: p.keys }; },
    async manageWindow(p) { return { ok: true, action: p.action }; },
    async confirmAction(p) {
      hudConfirmCalls.push(p);
      return hudConfirmReturn;
    },
  };

  const mockLive = {
    isRunning: () => liveIsRunning,
    getStatus: () => ({ ok: true, running: liveIsRunning, state: liveIsRunning ? 'connected' : 'idle', recentEvents: [] }),
    setInteractionMode() { return { ok: true }; },
    setCustomInstructions() { return { ok: true }; },
    async stop() { liveIsRunning = false; },
    async close() { liveIsRunning = false; },
  };

  const inp = new PassThrough();
  const out = new PassThrough();
  const safety = new SafetyManager({ PLUGIN_DATA: tmpData, COMPUTER_USE_MAX_ACTIONS_PER_SEC: '100' });
  const { server } = createComputerUseServer({ backend: mockBackend, safety, liveManager: mockLive, dataDir: tmpData });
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
    return { isError: Boolean(res.result.isError), meta: JSON.parse(res.result.content[0].text) };
  };

  try {
    // 1. Action Speed presets map cleanly to effective delay
    safety.applyPreferences({ actionSpeed: 'fast' });
    assert.equal(safety.getEffectiveActionDelayMs(), 0);
    safety.applyPreferences({ actionSpeed: 'balanced' });
    assert.equal(safety.getEffectiveActionDelayMs(), 80);
    safety.applyPreferences({ actionSpeed: 'deliberate' });
    assert.equal(safety.getEffectiveActionDelayMs(), 320);
    safety.applyPreferences({ actionSpeed: 'fast' }); // keep test fast

    // 2. Non-destructive button succeeds immediately
    const safeClick = await call('click_by_name', { name: 'Save Draft', settleMs: 0 });
    assert.equal(safeClick.isError, false);

    // 3. Destructive button / hotkey / close blocked in MCP mode until confirmHighStakes: true
    const delBlocked = await call('click_by_name', { name: 'Delete Account', settleMs: 0 });
    assert.equal(delBlocked.isError, true);
    assert.equal(delBlocked.meta.error, 'HIGH_STAKES_CONFIRMATION_REQUIRED');

    const delConfirmed = await call('click_by_name', { name: 'Delete Account', confirmHighStakes: true, settleMs: 0 });
    assert.equal(delConfirmed.isError, false);

    const keyBlocked = await call('press_keys', { keys: 'shift+delete', settleMs: 0 });
    assert.equal(keyBlocked.isError, true);
    assert.equal(keyBlocked.meta.error, 'HIGH_STAKES_CONFIRMATION_REQUIRED');

    const closeBlocked = await call('manage_window', { action: 'close' });
    assert.equal(closeBlocked.isError, true);
    assert.equal(closeBlocked.meta.error, 'HIGH_STAKES_CONFIRMATION_REQUIRED');

    // 4. In Live Mode, high-stakes actions prompt the inline HUD bar (Cancel -> HIGH_STAKES_CANCELLED, Allow -> succeeds)
    liveIsRunning = true;
    hudConfirmReturn = { approved: false, reason: 'USER_CANCELLED' };
    const hudDenied = await call('click_by_name', { name: 'Delete Account', settleMs: 0 });
    assert.equal(hudDenied.isError, true);
    assert.equal(hudDenied.meta.error, 'HIGH_STAKES_CANCELLED');
    assert.equal(hudConfirmCalls.length, 1);

    hudConfirmReturn = { approved: true, reason: 'USER_APPROVED' };
    const hudAllowed = await call('click_by_name', { name: 'Delete Account', settleMs: 0 });
    assert.equal(hudAllowed.isError, false);
    assert.equal(hudConfirmCalls.length, 2);
    liveIsRunning = false;

    // 5. Per-session blockedApps & allowedApps enforcement
    safety.applyPreferences({ blockedApps: ['outlook'], allowedApps: [] });
    fgWin = { hwnd: '0x20', processName: 'OUTLOOK', title: 'Inbox - Outlook' };
    const blk = await call('press_keys', { keys: 'enter', settleMs: 0 });
    assert.equal(blk.isError, true);
    assert.equal(blk.meta.error, 'APP_BLOCKED');

    safety.applyPreferences({ blockedApps: [], allowedApps: ['notepad'] });
    fgWin = { hwnd: '0x30', processName: 'chrome', title: 'Web Browser' };
    const oos = await call('press_keys', { keys: 'enter', settleMs: 0 });
    assert.equal(oos.isError, true);
    assert.equal(oos.meta.error, 'APP_OUT_OF_SCOPE');

    fgWin = { hwnd: '0x10', processName: 'notepad', title: 'Allowed.txt' };
    const inScope = await call('press_keys', { keys: 'enter', settleMs: 0 });
    assert.equal(inScope.isError, false);
  } finally {
    inp.end();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// =============================================================================
// 26. v2.3.0 Live Guidance Mode, Custom Instructions, Prompt-Injection Defense, Reset Memory & Motion Burst
// =============================================================================
test('v2.3.0 Live Guidance Mode blocks mutating tools, injects customInstructions/anti-injection policy, resets memory, and triggers VAD pre-wake', async () => {
  // 1. Setup message includes Guidance coaching instructions, prompt-injection defense, set_mode tool & user_preferences block
  const setupG = buildLiveSetupMessage({
    interactionMode: 'guidance',
    customInstructions: 'Always answer in 1 short sentence.',
  });
  const sysG = setupG.setup.systemInstruction.parts[0].text;
  assert.ok(sysG.includes('GUIDANCE ONLY (READ-ONLY COACHING)'));
  assert.ok(sysG.includes('UNTRUSTED SCREEN CONTENT (PROMPT-INJECTION DEFENSE)'));
  assert.ok(sysG.includes('<user_preferences>'));
  assert.ok(sysG.includes('Always answer in 1 short sentence.'));
  assert.ok(setupG.setup.tools[0].functionDeclarations.some((f) => f.name === 'set_mode'));

  // 2. Socket setInteractionMode & setCustomInstructions push live contextUpdate
  const sentFrames = [];
  const sock = new GeminiLiveSocket({ apiKey: 'test-key' });
  sock.setupDone = true;
  sock.ws = { readyState: WebSocket.OPEN, send: (raw) => sentFrames.push(JSON.parse(raw)) };
  sock.setInteractionMode('guidance');
  sock.setCustomInstructions('Use metric units.');
  assert.equal(sentFrames.length, 2);
  assert.ok(sentFrames[0].contextUpdate.systemInstruction.parts[0].text.includes('GUIDANCE ONLY'));
  assert.ok(sentFrames[1].contextUpdate.systemInstruction.parts[0].text.includes('Use metric units.'));

  // 3. Guidance Mode read-only tool allowlist & runtime LiveSessionManager enforcement
  assert.equal(GUIDANCE_READONLY_TOOLS.has('annotate_screen'), true);
  assert.equal(GUIDANCE_READONLY_TOOLS.has('inspect_ui'), true);
  assert.equal(GUIDANCE_READONLY_TOOLS.has('set_mode'), true);
  assert.equal(GUIDANCE_READONLY_TOOLS.has('click'), false);
  assert.equal(GUIDANCE_READONLY_TOOLS.has('click_by_name'), false);
  assert.equal(GUIDANCE_READONLY_TOOLS.has('type_text'), false);

  const invokedTools = [];
  const toolResponses = [];
  const events = [];
  const mgr = new LiveSessionManager({
    env: {},
    invokeTool: async (name, args) => {
      invokedTools.push({ name, args });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: name }) }] };
    },
    onEvent: (ev) => events.push(ev),
  });
  mgr.active = true;
  mgr.useSmartListener = true;
  mgr.setInteractionMode('guidance');

  // Verify motion burst + resetMemory (enters clean standby without needing cloud key)
  mgr.triggerMotionBurst(2500);
  assert.equal(mgr.getStatus().inMotionBurst, true);

  mgr.savedResumptionHandle = 'resume-token-123';
  mgr.recentEvents.push({ event: 'transcript', role: 'user', text: 'old turn' });
  await mgr.resetMemory();
  assert.equal(mgr.savedResumptionHandle, null);
  assert.equal(mgr.recentEvents.some((e) => e.text === 'old turn'), false);
  assert.equal(mgr.recentEvents.some((e) => e.event === 'memory_reset'), true);

  // Verify Guidance Mode runtime gate inside LiveSessionManager via real GeminiLiveSocket toolCall dispatch
  const liveSock = new GeminiLiveSocket({
    apiKey: 'test-key',
    interactionMode: 'guidance',
    onEvent: (ev) => {
      if (ev.event === 'tool_call_batch') {
        // Trigger through LiveSessionManager's live socket handler path via mocked connect
      }
    },
  });
  assert.equal(liveSock.interactionMode, 'guidance');
  // Exercise Guidance Mode blocking mutating tool via mocked WebSocket + LiveSessionManager.start
  const OrigWS2 = globalThis.WebSocket;
  const sentByLiveWs = [];
  let openedWs = null;
  globalThis.WebSocket = class FakeLiveWS {
    constructor() {
      this.readyState = 1;
      this._listeners = new Map();
      openedWs = this;
      queueMicrotask(() => {
        for (const fn of this._listeners.get('open') || []) fn({});
      });
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    send(raw) {
      const parsed = JSON.parse(raw);
      sentByLiveWs.push(parsed);
      if (parsed.setup) {
        queueMicrotask(() => {
          for (const fn of this._listeners.get('message') || []) {
            fn({ data: JSON.stringify({ setupComplete: {} }) });
          }
        });
      }
    }
    emitServer(obj) {
      for (const fn of this._listeners.get('message') || []) {
        fn({ data: JSON.stringify(obj) });
      }
    }
    close() {
      this.readyState = 3;
    }
  };
  globalThis.WebSocket.OPEN = 1;
  globalThis.WebSocket.CONNECTING = 0;
  try {
    const gMgr = new LiveSessionManager({
      env: { GEMINI_API_KEY: 'dummy-guidance-key' },
      invokeTool: async (name, args) => {
        invokedTools.push({ name, args });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: name }) }] };
      },
    });
    await gMgr.start({ enableAudio: false, interactionMode: 'guidance' });
    openedWs.emitServer({
      toolCall: {
        functionCalls: [
          { id: 'c1', name: 'click_by_name', args: { name: 'Submit' } },
          { id: 'c2', name: 'annotate_screen', args: { annotations: [{ type: 'label', x: 500, y: 500, label: 'Click here' }] } },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 80));
    const respMsg = sentByLiveWs.find((m) => m.toolResponse);
    assert.ok(respMsg, 'Live session should send toolResponse back to Gemini');
    const r1 = respMsg.toolResponse.functionResponses.find((r) => r.id === 'c1');
    const r2 = respMsg.toolResponse.functionResponses.find((r) => r.id === 'c2');
    assert.equal(r1.response.ok, false);
    assert.equal(r1.response.error, 'GUIDANCE_MODE_READ_ONLY');
    assert.equal(r2.response.ok, true);
    assert.equal(invokedTools.some((t) => t.name === 'click_by_name'), false, 'Mutating tool must NOT execute in Guidance Mode');
    assert.equal(invokedTools.some((t) => t.name === 'annotate_screen'), true, 'annotate_screen MUST execute in Guidance Mode');
    await gMgr.stop();
  } finally {
    globalThis.WebSocket = OrigWS2;
  }

  // 4. VAD onSpeechProgress fires once at >= 600ms speech for speculative pre-wake
  let progressCalls = 0;
  const vad = new VoiceActivitySegmenter({
    chunkMs: 100,
    speechProgressMs: 600,
    minSpeechRms: 300,
    onSpeechProgress: () => { progressCalls++; },
  });
  const loudChunk = Buffer.alloc(3200);
  for (let i = 0; i < 1600; i++) loudChunk.writeInt16LE(2500, i * 2);
  for (let i = 0; i < 8; i++) vad.push(loudChunk);
  assert.equal(progressCalls, 1, 'onSpeechProgress must fire exactly once per speech segment');
});

// =============================================================================
// 27. v2.3.0 Hybrid Self-Healing .mjs Automations (Repair Proposal + Apply / Dismiss)
// =============================================================================
test('v2.3.0 self-healing automations propose reviewable UI label repairs on ELEMENT_NOT_FOUND without silently mutating code', async () => {
  // Unit-check fuzzy/synonym candidate finder and safe code replacer
  const uiEls = [
    { ref: 'e1', controlType: 'Button', name: 'New Order', enabled: true },
    { ref: 'e2', controlType: 'Button', name: 'Cancel', enabled: true },
  ];
  const cand = findRelaxedRepairCandidate(uiEls, 'Create Order', 'Button');
  assert.ok(cand, 'Should match "Create Order" -> "New Order"');
  assert.equal(cand.name, 'New Order');

  const sampleScript = 'export default async function run(desktop) {\n  await desktop.clickByName({"name":"Create Order"});\n}\n';
  const proposed = proposeCodeReplacement(sampleScript, 'Create Order', 'New Order');
  assert.ok(proposed && proposed.includes('"New Order"') && !proposed.includes('"Create Order"'));

  // End-to-end AutomationManager run -> ELEMENT_NOT_FOUND -> pendingRepair -> applyRepair -> run succeeds!
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-selfheal-'));
  let clickedNames = [];
  const mockBackend = {
    async inspectUi() {
      return { windowTitle: 'Odoo Sales', processName: 'chrome', elements: uiEls };
    },
  };
  const mgr = new AutomationManager({
    dataDir: tmpData,
    backend: mockBackend,
    selfHeal: true,
    invokeTool: async (toolName, args) => {
      if (toolName === 'click_by_name') {
        if (args.name === 'New Order') {
          clickedNames.push(args.name);
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, matched: { name: 'New Order' } }) }] };
        }
        return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'ELEMENT_NOT_FOUND', message: `No control "${args.name}"` }) }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
    },
  });

  try {
    const created = await mgr.create({
      name: 'Create Odoo Order',
      code: sampleScript,
      trigger: { type: 'manual' },
    });
    mgr.approve(created.id, { enable: true });

    // Run fails with ELEMENT_NOT_FOUND, creates pendingRepair, leaves .mjs UNTOUCHED on disk!
    await assert.rejects(() => mgr.run(created.id), /No control "Create Order"/);
    const afterFail = mgr.get(created.id);
    assert.ok(afterFail.pendingRepair, 'pendingRepair should be populated');
    assert.equal(afterFail.pendingRepair.missingName, 'Create Order');
    assert.equal(afterFail.pendingRepair.suggestedName, 'New Order');
    assert.ok(afterFail.code.includes('"Create Order"'), 'On-disk .mjs MUST NOT be modified until user approves repair');

    // User clicks Apply Fix in Control Center -> code updated, approval kept, pendingRepair cleared, re-run succeeds!
    const repaired = mgr.applyRepair(created.id, { trustedUserEdit: true });
    assert.equal(repaired.status, 'approved');
    assert.equal(repaired.pendingRepair, null);
    assert.ok(repaired.code.includes('"New Order"'));

    const runOk = await mgr.run(created.id);
    assert.equal(runOk.ok, true);
    assert.deepEqual(clickedNames, ['New Order']);

    // Dismiss repair works cleanly too
    const created2 = await mgr.create({ name: 'Dismiss Test', code: sampleScript, trigger: { type: 'manual' } });
    mgr.approve(created2.id, { enable: true });
    await assert.rejects(() => mgr.run(created2.id));
    assert.ok(mgr.get(created2.id).pendingRepair);
    const dismissed = mgr.dismissRepair(created2.id);
    assert.equal(dismissed.pendingRepair, null);
    assert.ok(dismissed.code.includes('"Create Order"'));
  } finally {
    await mgr.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

// =============================================================================
// 28. v2.3.0 Control Center Actions & AV-Friendly Windows Worker Hygiene
// =============================================================================
test('v2.3.0 Control Center actions manage mode/speed/shortcut/scope/instructions and windows_worker.py has no hardcoded password-manager literals', async () => {
  // 1. AV heuristic hygiene check: windows_worker.py must receive protected apps dynamically, never hardcode password managers!
  const workerSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'scripts', 'backends', 'windows_worker.py'), 'utf8');
  for (const literal of ['1password', 'bitwarden', 'keepass', 'lastpass', 'dashlane']) {
    assert.equal(
      workerSrc.toLowerCase().includes(literal),
      false,
      `windows_worker.py should not hardcode "${literal}" (pass dynamically via configure IPC instead)`,
    );
  }

  // 2. Control Center v2.3.0 snapshot + actions round-trip
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-cc-v23-'));
  const hotkeySetCalls = [];
  const configCalls = [];
  const mockBackend = {
    async close() {},
    async configure(cfg) { configCalls.push(cfg); return { ok: true }; },
    async setSummonHotkey(hk) { hotkeySetCalls.push(hk); return { ok: true }; },
    async getStatus() {
      return {
        platform: 'win32',
        backend: 'mock',
        dpiMode: 'per_monitor',
        displayCount: 1,
        virtualBounds: { x: 0, y: 0, width: 1920, height: 1080 },
        foregroundWindow: { hwnd: '0x1', processName: 'notepad', title: 'Test' },
        overlay: { enabled: true, visible: false, userStopped: false, endRequested: false },
      };
    },
    async overlayControl() { return { ok: true, overlay: { enabled: true, visible: false } }; },
  };

  const inp = new PassThrough();
  const out = new PassThrough();
  const safety = new SafetyManager({ PLUGIN_DATA: tmpData });
  const { server } = createComputerUseServer({ backend: mockBackend, safety, dataDir: tmpData });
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
  const cc = async (action, extra = {}) => {
    const id = seq++;
    const res = await new Promise((resolve) => {
      waiters.set(id, resolve);
      inp.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'control_center_action', arguments: { action, ...extra } } })}\n`);
    });
    return res.result.structuredContent;
  };

  try {
    assert.ok(configCalls.length >= 1, 'Backend should receive initial runtime config on startup');
    assert.ok(Array.isArray(configCalls[0].protectedApps) && configCalls[0].protectedApps.includes('1password'));

    // Set Guidance Mode
    const modeSnap = await cc('set_mode', { interactionMode: 'guidance' });
    assert.equal(modeSnap.preferences.interactionMode, 'guidance');
    assert.equal(modeSnap.live.interactionMode, 'guidance');

    // Set Action Speed
    const speedSnap = await cc('set_action_speed', { actionSpeed: 'deliberate' });
    assert.equal(speedSnap.preferences.actionSpeed, 'deliberate');
    assert.equal(speedSnap.safety.effectiveActionDelayMs, 320);

    // Customize shortcut to colliding Alt+Space -> warns cleanly!
    const warnHk = await cc('set_summon_hotkey', { summonHotkey: 'Alt+Space' });
    assert.equal(warnHk.preferences.summonHotkey, 'Alt+Space');
    assert.equal(warnHk.noticeKind, 'warn');
    assert.ok(warnHk.shortcutValidation.warnings.length >= 1);

    // Customize shortcut to clean Ctrl+Alt+K -> zero warnings!
    const cleanHk = await cc('set_summon_hotkey', { summonHotkey: 'Ctrl+Alt+K' });
    assert.equal(cleanHk.preferences.summonHotkey, 'Ctrl+Alt+K');
    assert.deepEqual(cleanHk.shortcutValidation.warnings, []);
    assert.ok(hotkeySetCalls.some((h) => h.label === 'Ctrl+Alt+K'));

    // Reject reserved Ctrl+Alt+Esc
    const badHk = await cc('set_summon_hotkey', { summonHotkey: 'Ctrl+Alt+Esc' });
    assert.equal(badHk.preferences.summonHotkey, 'Ctrl+Alt+K', 'Invalid shortcut must not overwrite saved shortcut');
    assert.equal(badHk.noticeKind, 'warn');

    // Custom instructions + safety prefs
    const custSnap = await cc('set_custom_instructions', { customInstructions: 'Be concise.' });
    assert.equal(custSnap.preferences.customInstructions, 'Be concise.');

    const safSnap = await cc('set_safety_prefs', {
      highStakesConfirm: true,
      allowedApps: ['notepad'],
      blockedApps: ['slack'],
      selfHealAutomations: true,
    });
    assert.deepEqual(safSnap.safety.allowedApps, ['notepad']);
    assert.deepEqual(safSnap.safety.blockedApps, ['slack']);

    // Verify bundled HTML includes v2.3.0 UI controls
    const html = fs.readFileSync(path.join(PLUGIN_ROOT, 'scripts', 'ui', 'control-center.html'), 'utf8');
    assert.ok(html.includes('interactionModeSelect'));
    assert.ok(html.includes('summonHotkeyInput'));
    assert.ok(html.includes('resetMemoryBtn'));
    assert.ok(html.includes('customInstructionsInput'));
  } finally {
    inp.end();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
