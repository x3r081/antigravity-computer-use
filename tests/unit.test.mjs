import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CaptureRegistry,
  ElementRegistry,
  computeScaledDimensions,
  resolvePoint,
  toWin32VirtualAbsolute,
} from '../scripts/lib/coordinates.mjs';
import { SafetyError, SafetyManager, sanitizeForAudit } from '../scripts/lib/safety.mjs';
import { normalizeKeyCombo } from '../scripts/backends/index.mjs';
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

test('ElementRegistry stores and replaces semantic UI refs', () => {
  const reg = new ElementRegistry();
  reg.replace([{ ref: 'e1', name: 'OK' }, { ref: 'e2', name: 'Cancel' }], '0x1234');
  assert.equal(reg.count(), 2);
  assert.equal(reg.get('e1').name, 'OK');
  reg.replace([{ ref: 'e1', name: 'Save' }], '0x5678');
  assert.equal(reg.count(), 1);
  assert.equal(reg.get('e2'), null);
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

    // Protected password manager guard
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

    // Audit privacy redaction
    const sanitized = sanitizeForAudit({ text: 'super-secret-password', x: 100, nested: { value: 'token123' } });
    assert.equal(sanitized.text, '<redacted length=21>');
    assert.equal(sanitized.nested.value, '<redacted length=8>');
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
    assert.equal(list.result.tools.length, 20);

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
