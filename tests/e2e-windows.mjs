#!/usr/bin/env node
/**
 * Live Isolated Windows End-to-End Test for the Computer Use MCP Server.
 *
 * Launches a self-contained pure-Python native Win32 GUI harness exposing genuine
 * Win32/UIA controls (EDIT, ES_PASSWORD EDIT, BS_AUTOCHECKBOX, BS_PUSHBUTTON, STATIC)
 * and drives it through the real MCP server over stdio to verify:
 *  - Per-Monitor V2 DPI awareness, display geometry, and window enumeration
 *  - Top-left corner fail-safe enforcement
 *  - Screenshot capture (PNG + Set-of-Mark UI badges + 0..1000 grid, JPEG + grid)
 *  - COM IUIAutomation tree inspection + password field masking ("<password>")
 *  - Native UIA set_element_value (Unicode Swedish text) and click_element (Toggle + Invoke)
 *  - Real SendInput clicks on interactive Default desktops
 *    (or clean ERROR_ACCESS_DENIED diagnostic on non-interactive/sandbox desktops)
 *  - Window move_resize and close
 *  - Privacy-preserving audit.jsonl redaction
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') {
  console.log('Skipping Windows E2E test on non-Windows platform.');
  process.exit(0);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-e2e-win-'));
const stateFile = path.join(tmpDir, 'harness_state.json');
const keepPreviewPath = process.env.CU_SAVE_PREVIEW_PATH || '';

const HARNESS_PY = `
import ctypes, ctypes.wintypes as wt, json, sys

state_path = sys.argv[1]
user32 = ctypes.WinDLL("user32", use_last_error=True)
gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

LRESULT = ctypes.c_ssize_t
WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM)

class WNDCLASSEXW(ctypes.Structure):
    _fields_ = [
        ("cbSize", wt.UINT), ("style", wt.UINT), ("lpfnWndProc", WNDPROC),
        ("cbClsExtra", ctypes.c_int), ("cbWndExtra", ctypes.c_int),
        ("hInstance", wt.HINSTANCE), ("hIcon", wt.HICON), ("hCursor", wt.HANDLE),
        ("hbrBackground", wt.HBRUSH), ("lpszMenuName", wt.LPCWSTR),
        ("lpszClassName", wt.LPCWSTR), ("hIconSm", wt.HICON),
    ]

user32.DefWindowProcW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
user32.DefWindowProcW.restype = LRESULT
user32.RegisterClassExW.argtypes = [ctypes.POINTER(WNDCLASSEXW)]
user32.RegisterClassExW.restype = wt.ATOM
user32.CreateWindowExW.argtypes = [wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.HWND, wt.HMENU, wt.HINSTANCE, wt.LPVOID]
user32.CreateWindowExW.restype = wt.HWND
user32.SendMessageW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
user32.SendMessageW.restype = LRESULT
user32.GetWindowTextW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.restype = ctypes.c_int
user32.SetWindowTextW.argtypes = [wt.HWND, wt.LPCWSTR]
user32.SetWindowTextW.restype = wt.BOOL
kernel32.GetModuleHandleW.argtypes = [wt.LPCWSTR]
kernel32.GetModuleHandleW.restype = wt.HINSTANCE

WS_OVERLAPPEDWINDOW = 0x00CF0000
WS_VISIBLE = 0x10000000
WS_CHILD = 0x40000000
WS_BORDER = 0x00800000
WS_TABSTOP = 0x00010000
ES_AUTOHSCROLL = 0x0080
ES_PASSWORD = 0x0020
BS_AUTOCHECKBOX = 0x0003
BS_PUSHBUTTON = 0x0000
WM_COMMAND = 0x0111
WM_DESTROY = 0x0002
BM_GETCHECK = 0x00F0
WM_SETFONT = 0x0030

ID_EDIT = 101
ID_PASS = 102
ID_CHECK = 103
ID_SUBMIT = 104

handles = {}
clicks = [0]

def get_text(hwnd):
    buf = ctypes.create_unicode_buffer(512)
    user32.GetWindowTextW(hwnd, buf, 512)
    return buf.value

def write_state():
    data = {
        "status": get_text(handles["label"]),
        "entry": get_text(handles["edit"]),
        "checked": bool(user32.SendMessageW(handles["check"], BM_GETCHECK, 0, 0)),
        "clicks": clicks[0],
    }
    with open(state_path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)

def wnd_proc(hwnd, msg, wparam, lparam):
    if msg == WM_COMMAND:
        ctrl_id = wparam & 0xFFFF
        if ctrl_id == ID_SUBMIT:
            clicks[0] += 1
            val = get_text(handles["edit"])
            user32.SetWindowTextW(handles["label"], "SUBMITTED:" + val)
            write_state()
        elif ctrl_id in (ID_CHECK, ID_EDIT):
            write_state()
    elif msg == WM_DESTROY:
        user32.PostQuitMessage(0)
        return 0
    return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

proc_ref = WNDPROC(wnd_proc)
hinst = kernel32.GetModuleHandleW(None)
cls_name = "AgyComputerUseE2EClass"

wc = WNDCLASSEXW()
wc.cbSize = ctypes.sizeof(WNDCLASSEXW)
wc.lpfnWndProc = proc_ref
wc.hInstance = hinst
wc.hbrBackground = wt.HBRUSH(6) # COLOR_WINDOW + 1
wc.lpszClassName = cls_name
user32.RegisterClassExW(ctypes.byref(wc))

hwnd = user32.CreateWindowExW(
    0, cls_name, "AGY_CU_E2E_HARNESS", WS_OVERLAPPEDWINDOW | WS_VISIBLE,
    240, 180, 520, 340, None, None, hinst, None
)

font = gdi32.CreateFontW(-15, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 5, 0, "Segoe UI")

def add_ctrl(cls, text, style, x, y, w, h, cid):
    c = user32.CreateWindowExW(0, cls, text, WS_CHILD | WS_VISIBLE | style, x, y, w, h, hwnd, wt.HMENU(cid), hinst, None)
    user32.SendMessageW(c, WM_SETFONT, font, 1)
    return c

handles["label"] = add_ctrl("STATIC", "READY", 0, 24, 18, 450, 26, 100)
handles["name_lbl"] = add_ctrl("STATIC", "Name Input", 0, 24, 52, 160, 22, 105)
handles["edit"] = add_ctrl("EDIT", "", WS_BORDER | WS_TABSTOP | ES_AUTOHSCROLL, 24, 76, 440, 28, ID_EDIT)
handles["pass_lbl"] = add_ctrl("STATIC", "Secret Password", 0, 24, 114, 160, 22, 106)
handles["pass"] = add_ctrl("EDIT", "TOP_SECRET_999", WS_BORDER | WS_TABSTOP | ES_PASSWORD | ES_AUTOHSCROLL, 24, 138, 440, 28, ID_PASS)
handles["check"] = add_ctrl("BUTTON", "Enable Automation", WS_TABSTOP | BS_AUTOCHECKBOX, 24, 182, 240, 28, ID_CHECK)
handles["submit"] = add_ctrl("BUTTON", "Run Submit", WS_TABSTOP | BS_PUSHBUTTON, 24, 226, 150, 38, ID_SUBMIT)

user32.ShowWindow(hwnd, 5)
user32.UpdateWindow(hwnd)
write_state()
print("HARNESS_READY", flush=True)

msg = wt.MSG()
while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
    user32.TranslateMessage(ctypes.byref(msg))
    user32.DispatchMessageW(ctypes.byref(msg))
`;

function startMcpClient(envOverrides = {}) {
  const serverPath = path.join(PLUGIN_ROOT, 'scripts', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PLUGIN_DATA: tmpDir, ...envOverrides },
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
      }, 25000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const callTool = async (name, args = {}) => {
    const res = await rpc('tools/call', { name, arguments: args });
    assert.ok(!res.error, `JSON-RPC error on ${name}: ${JSON.stringify(res.error)}`);
    const meta = JSON.parse(res.result.content[0].text);
    return { meta, isError: Boolean(res.result.isError), content: res.result.content };
  };

  const close = async () => {
    child.stdin.end();
    await new Promise((r) => child.once('exit', r));
  };

  return { rpc, callTool, close };
}

async function main() {
  const harnessScript = path.join(tmpDir, 'harness.py');
  fs.writeFileSync(harnessScript, HARNESS_PY, 'utf8');

  const harness = spawn('python', ['-u', harnessScript, stateFile], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let harnessErr = '';
  harness.stderr.on('data', (d) => (harnessErr += d.toString('utf8')));

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Harness timed out. stderr=${harnessErr}`)), 10000);
    harness.stdout.on('data', (d) => {
      if (d.toString('utf8').includes('HARNESS_READY')) {
        clearTimeout(timer);
        resolve();
      }
    });
    harness.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Harness exited early (code=${code}). stderr=${harnessErr}`));
    });
  });

  // 1. Verify status + fail-safe guard
  let interactiveDesktop = true;
  const fsClient = startMcpClient({ COMPUTER_USE_FAILSAFE: 'true' });
  try {
    await fsClient.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    const st = await fsClient.callTool('status');
    assert.equal(st.meta.ok, true, `status failed: ${JSON.stringify(st.meta)}`);
    assert.equal(st.meta.dpiAware, true);
    interactiveDesktop = Boolean(st.meta.interactiveDesktop);
    console.log(`[PASS] status: backend=${st.meta.backend}, dpiMode=${st.meta.dpiMode}, displays=${st.meta.displayCount}, virtual=${st.meta.virtualBounds.width}x${st.meta.virtualBounds.height}, interactive=${interactiveDesktop}`);

    if (st.meta.cursor.x <= 2 && st.meta.cursor.y <= 2) {
      const blocked = await fsClient.callTool('click', { x: 300, y: 300 });
      assert.equal(blocked.isError, true);
      assert.equal(blocked.meta.error, 'FAILSAFE_TRIGGERED');
      console.log('[PASS] corner fail-safe cleanly aborted click at (0,0)');
    }
  } finally {
    await fsClient.close();
  }

  // 2. Full E2E verification against native Win32 window
  const client = startMcpClient({ COMPUTER_USE_FAILSAFE: 'false' });
  try {
    await client.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });

    const disp = await client.callTool('list_displays');
    assert.ok(disp.meta.displays.length >= 1);
    console.log(`[PASS] list_displays: ${disp.meta.displays.length} display(s), primary=${disp.meta.displays[0].bounds.width}x${disp.meta.displays[0].bounds.height} @ ${disp.meta.displays[0].scaleFactor}x`);

    const wins = await client.callTool('list_windows', { query: 'AGY_CU_E2E_HARNESS' });
    assert.equal(wins.meta.count, 1);
    const win = wins.meta.windows[0];
    console.log(`[PASS] list_windows: found ${win.title} (${win.hwnd}) bounds=${JSON.stringify(win.bounds)}`);

    const foc = await client.callTool('focus_window', { hwnd: win.hwnd });
    assert.equal(foc.meta.ok, true, `focus_window failed: ${JSON.stringify(foc.meta)}`);
    console.log(`[PASS] focus_window: ok=${foc.meta.ok}, focused=${foc.meta.focused}`);

    // PNG + Set-of-Mark UI Automation badges + 0..1000 Grid screenshot
    const pngShot = await client.callTool('screenshot', {
      scope: 'window',
      hwnd: win.hwnd,
      annotate: 'both',
      format: 'png',
      drawCursor: false,
    });
    assert.equal(pngShot.meta.ok, true, `pngShot failed: ${JSON.stringify(pngShot.meta)}`);
    assert.equal(pngShot.content.length, 2);
    assert.equal(pngShot.content[1].mimeType, 'image/png');
    const pngBytes = Buffer.from(pngShot.content[1].data, 'base64');
    assert.equal(pngBytes[0], 0x89);
    assert.equal(pngBytes[1], 0x50);
    assert.ok(fs.existsSync(pngShot.meta.filePath));
    if (keepPreviewPath) {
      fs.copyFileSync(pngShot.meta.filePath, keepPreviewPath);
    }
    console.log(`[PASS] screenshot(png+ui+grid): ${pngShot.meta.imageSize.width}x${pngShot.meta.imageSize.height}, ${pngBytes.length} bytes, uiElements=${pngShot.meta.elementCount}`);

    // JPEG grid screenshot
    const jpgShot = await client.callTool('screenshot', {
      scope: 'window',
      hwnd: win.hwnd,
      annotate: 'grid',
      format: 'jpeg',
      quality: 85,
    });
    const jpgBytes = Buffer.from(jpgShot.content[1].data, 'base64');
    assert.equal(jpgBytes[0], 0xff);
    assert.equal(jpgBytes[1], 0xd8);
    console.log(`[PASS] screenshot(jpeg+grid): ${jpgShot.meta.imageSize.width}x${jpgShot.meta.imageSize.height}, ${jpgBytes.length} bytes`);

    // COM IUIAutomation inspection + password masking check!
    const ui = await client.callTool('inspect_ui', { hwnd: win.hwnd, interactiveOnly: true });
    assert.equal(ui.meta.ok, true);
    assert.ok(ui.meta.elementCount >= 4, `Expected >= 4 interactive UIA controls, got ${ui.meta.elementCount}`);

    const nameInput = ui.meta.elements.find((e) => e.controlType === 'Edit' && (e.automationId === '101' || e.name.includes('Name Input')));
    const secretInput = ui.meta.elements.find((e) => e.controlType === 'Edit' && (e.automationId === '102' || e.name.includes('Secret Password')));
    const checkBox = ui.meta.elements.find((e) => e.controlType === 'CheckBox' && e.name.includes('Enable Automation'));
    const submitBtn = ui.meta.elements.find((e) => e.controlType === 'Button' && e.name.includes('Run Submit'));

    assert.ok(nameInput, `Missing Name Input in UIA tree: ${JSON.stringify(ui.meta.elements)}`);
    assert.ok(secretInput, `Missing Secret Password in UIA tree: ${JSON.stringify(ui.meta.elements)}`);
    assert.ok(checkBox, `Missing CheckBox in UIA tree: ${JSON.stringify(ui.meta.elements)}`);
    assert.ok(submitBtn, `Missing Run Submit Button in UIA tree: ${JSON.stringify(ui.meta.elements)}`);

    // CRITICAL SECURITY CHECK: Password value must NEVER be exposed!
    assert.equal(secretInput.value, '<password>', `Password field leaked value: ${secretInput.value}`);
    assert.ok(!JSON.stringify(ui.meta).includes('TOP_SECRET_999'), 'Password secret leaked in inspect_ui payload!');
    console.log(`[PASS] inspect_ui: found Edit(${nameInput.ref}), masked Password(${secretInput.ref}="<password>"), CheckBox(${checkBox.ref}), Button(${submitBtn.ref})`);

    // Native COM UIA set_element_value with Unicode Swedish characters!
    const sampleText = 'Antigravity åäö 2026!';
    const setRes = await client.callTool('set_element_value', {
      ref: nameInput.ref,
      value: sampleText,
      clearFirst: true,
    });
    assert.equal(setRes.isError, false);
    assert.equal(setRes.meta.method, 'uia_value_pattern');
    assert.equal(setRes.meta.verification?.checked, true);
    assert.equal(setRes.meta.verification?.verified, true);
    console.log(`[PASS] set_element_value(${nameInput.ref}): method=${setRes.meta.method}, verified=${setRes.meta.verification.verified}, Unicode text entered`);

    // Native COM UIA TogglePattern on CheckBox
    const togRes = await client.callTool('click_element', {
      ref: checkBox.ref,
      method: 'invoke',
    });
    assert.equal(togRes.isError, false);
    assert.equal(togRes.meta.method, 'uia_toggle');
    console.log(`[PASS] click_element(${checkBox.ref}, invoke): method=${togRes.meta.method}`);

    // Native COM UIA InvokePattern on Submit Button
    const invRes = await client.callTool('click_element', {
      ref: submitBtn.ref,
      method: 'invoke',
      settleMs: 150,
    });
    assert.equal(invRes.isError, false);
    assert.equal(invRes.meta.method, 'uia_invoke');
    assert.ok(invRes.meta.verification && typeof invRes.meta.verification.checked === 'boolean', 'click_element should attach verification metadata');
    console.log(`[PASS] click_element(${submitBtn.ref}, invoke): method=${invRes.meta.method}, verification=${JSON.stringify(invRes.meta.verification)}`);

    // Verify live GUI state updated authoritatively!
    const liveState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(liveState.entry, sampleText);
    assert.equal(liveState.checked, true);
    assert.equal(liveState.clicks, 1);
    assert.equal(liveState.status, `SUBMITTED:${sampleText}`);
    console.log(`[PASS] Live native Win32 GUI state verified: ${JSON.stringify(liveState)}`);

    // Verify SendInput behavior (full physical click on interactive Default desktop; clear ERROR_ACCESS_DENIED on non-interactive desktop)
    const clickRes = await client.callTool('click', {
      x: submitBtn.center.x,
      y: submitBtn.center.y,
      coordinateSpace: 'screen',
      settleMs: 150,
    });
    if (interactiveDesktop) {
      assert.equal(clickRes.isError, false);
      const afterClick = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      assert.equal(afterClick.clicks, 2);
      console.log('[PASS] Real synthetic physical click verified on interactive Default desktop (clicks=2)');
    } else {
      assert.equal(clickRes.isError, true);
      assert.ok(clickRes.meta.message.includes('blocked by Windows'));
      console.log('[PASS] Synthetic click cleanly surfaced non-interactive desktop error diagnostic');
    }

    // Verify manual Stop halts mutating actions (click_element, type_text, press_keys) immediately with USER_STOPPED
    const stopRes = await client.callTool('overlay', { action: 'stop', message: 'E2E manual stop test' });
    assert.equal(stopRes.meta.ok, true);
    assert.equal(stopRes.meta.overlay.userStopped, true);
    const haltedRes = await client.callTool('click_element', { ref: submitBtn.ref, method: 'auto' });
    assert.equal(haltedRes.isError, true);
    assert.equal(haltedRes.meta.error, 'USER_STOPPED');
    const haltedType = await client.callTool('type_text', { text: 'should not type' });
    assert.equal(haltedType.isError, true);
    assert.equal(haltedType.meta.error, 'USER_STOPPED');
    const haltedKeys = await client.callTool('press_keys', { keys: 'enter' });
    assert.equal(haltedKeys.isError, true);
    assert.equal(haltedKeys.meta.error, 'USER_STOPPED');
    console.log('[PASS] overlay(stop) immediately halted click_element, type_text, and press_keys with USER_STOPPED');

    const resumeRes = await client.callTool('overlay', { action: 'resume' });
    assert.equal(resumeRes.meta.overlay.userStopped, false);
    assert.equal(resumeRes.meta.overlay.endRequested, false);

    // Verify overlay(action="end") stops completely (userStopped + endRequested + hidden) and halts mutations
    const endRes = await client.callTool('overlay', { action: 'end', message: 'E2E stop completely test' });
    assert.equal(endRes.meta.ok, true);
    assert.equal(endRes.meta.overlay.userStopped, true);
    assert.equal(endRes.meta.overlay.endRequested, true);
    assert.equal(endRes.meta.overlay.visible, false);
    const haltedAfterEnd = await client.callTool('click_element', { ref: submitBtn.ref, method: 'auto' });
    assert.equal(haltedAfterEnd.isError, true);
    assert.equal(haltedAfterEnd.meta.error, 'USER_STOPPED');
    const resumeAfterEnd = await client.callTool('overlay', { action: 'resume' });
    assert.equal(resumeAfterEnd.meta.overlay.userStopped, false);
    assert.equal(resumeAfterEnd.meta.overlay.endRequested, false);
    console.log('[PASS] overlay(end) stopped completely, hid overlay, halted mutations, and resume restored cleanly');

    // Verify MCP App Control Center resource & entrypoint work live over stdio
    const resRead = await client.rpc('resources/read', { uri: 'ui://computer-use/control-center.html' });
    assert.ok(!resRead.error && resRead.result.contents[0].mimeType === 'text/html;profile=mcp-app');
    const ccOpen = await client.callTool('open_control_center', {});
    assert.equal(ccOpen.isError, false);
    assert.equal(ccOpen.meta.ok, true);
    console.log('[PASS] MCP App Control Center (ui://computer-use/control-center.html + open_control_center) verified live');

    // Verify protected-app guard blocks background UIA, manage_window, focus_window, and coordinate click against a protected target
    const protClient = startMcpClient({
      COMPUTER_USE_FAILSAFE: 'false',
      COMPUTER_USE_PROTECTED_APPS: 'agy_cu_e2e_harness',
    });
    try {
      await protClient.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'e2e-prot', version: '1' } });
      const protUi = await protClient.callTool('inspect_ui', { hwnd: win.hwnd, interactiveOnly: true });
      assert.equal(protUi.isError, false, `protUi failed: ${JSON.stringify(protUi.meta)}`);
      const protBtn = protUi.meta.elements.find((e) => e.controlType === 'Button' && e.name.includes('Run Submit'));
      assert.ok(protBtn, 'Missing submit button in protected client UIA tree');

      const protBgClick = await protClient.callTool('click_element', { ref: protBtn.ref, method: 'invoke' });
      assert.equal(protBgClick.isError, true);
      assert.equal(protBgClick.meta.error, 'PROTECTED_WINDOW');

      const protManage = await protClient.callTool('manage_window', { hwnd: win.hwnd, action: 'minimize' });
      assert.equal(protManage.isError, true);
      assert.equal(protManage.meta.error, 'PROTECTED_WINDOW');

      const protFocus = await protClient.callTool('focus_window', { hwnd: win.hwnd });
      assert.equal(protFocus.isError, true);
      assert.equal(protFocus.meta.error, 'PROTECTED_WINDOW');

      const protPtClick = await protClient.callTool('click', { x: protBtn.center.x, y: protBtn.center.y, coordinateSpace: 'screen' });
      assert.equal(protPtClick.isError, true);
      assert.equal(protPtClick.meta.error, 'PROTECTED_WINDOW');

      console.log('[PASS] Protected-app guard blocked live background UIA, manage_window, focus_window, and coordinate click with PROTECTED_WINDOW');
    } finally {
      await protClient.close();
    }

    // Verify UIA-first background click_element(method="auto") invokes CheckBox without needing physical mouse!
    const bgToggle = await client.callTool('click_element', { ref: checkBox.ref, method: 'auto' });
    assert.equal(bgToggle.isError, false);
    assert.equal(bgToggle.meta.method, 'uia_toggle');
    assert.equal(bgToggle.meta.background, true);
    console.log('[PASS] click_element(auto) ran background UIA TogglePattern without touching real mouse');

    // Verify manage_window move_resize
    const moveRes = await client.callTool('manage_window', { hwnd: win.hwnd, action: 'move_resize', x: 300, y: 200, width: 580, height: 360 });
    assert.equal(moveRes.isError, false, `move_resize failed: ${JSON.stringify(moveRes.meta)}`);
    await client.callTool('wait', { ms: 150 });
    const afterResize = await client.callTool('list_windows', { query: 'AGY_CU_E2E_HARNESS' });
    assert.ok(Math.abs(afterResize.meta.windows[0].bounds.width - 580) <= 25);
    console.log(`[PASS] manage_window(move_resize): new bounds=${JSON.stringify(afterResize.meta.windows[0].bounds)}`);

    // Verify query-filtered inspect_ui traverses children cleanly and returns matching control
    const filteredUi = await client.callTool('inspect_ui', { hwnd: win.hwnd, interactiveOnly: true, query: 'Submit' });
    assert.equal(filteredUi.isError, false);
    assert.ok(filteredUi.meta.elementCount >= 1 && filteredUi.meta.elements.every((e) => e.name.toLowerCase().includes('submit')));
    console.log(`[PASS] inspect_ui(query="Submit"): fast filtered lookup returned ${filteredUi.meta.elementCount} control(s)`);

    // Refresh full UIA refs and test single-turn batch + inline observeAfter="screenshot_ui"!
    const uiRefresh = await client.callTool('inspect_ui', { hwnd: win.hwnd, interactiveOnly: true });
    const bName = uiRefresh.meta.elements.find((e) => e.controlType === 'Edit' && (e.automationId === '101' || e.name.includes('Name Input')));
    const bCheck = uiRefresh.meta.elements.find((e) => e.controlType === 'CheckBox' && e.name.includes('Enable Automation'));
    const bSubmit = uiRefresh.meta.elements.find((e) => e.controlType === 'Button' && e.name.includes('Run Submit'));
    const batchText = 'Turbo Batch v1.1 åäö!';
    const tBatch0 = Date.now();
    const batchRes = await client.callTool('batch', {
      stepDelayMs: 15,
      observeAfter: 'screenshot_ui',
      observeScope: 'window',
      observeHwnd: win.hwnd,
      observeFormat: 'jpeg',
      steps: [
        { action: 'set_element_value', ref: bName.ref, value: batchText, clearFirst: true },
        { action: 'click_element', ref: bCheck.ref, method: 'auto' },
        { action: 'click_element', ref: bSubmit.ref, method: 'auto' },
      ],
    });
    const batchMs = Date.now() - tBatch0;
    assert.equal(batchRes.isError, false, `batch failed: ${JSON.stringify(batchRes.meta)}`);
    assert.equal(batchRes.meta.completedSteps, 3);
    assert.equal(batchRes.meta.observation.mode, 'screenshot_ui');
    assert.equal(batchRes.content.length, 2);
    assert.equal(batchRes.content[1].mimeType, 'image/jpeg');
    const afterBatch = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(afterBatch.entry, batchText);
    assert.equal(afterBatch.status, `SUBMITTED:${batchText}`);
    console.log(`[PASS] batch(3 steps + inline JPEG+UI observation): completed in ${batchMs}ms, live state verified`);

    // Verify annotate_screen draws & clears cleanly (no errors)
    const annRes = await client.callTool('annotate_screen', {
      durationMs: 1500,
      annotations: [{ ref: bSubmit.ref, label: 'Submit target', color: 'green' }],
    });
    assert.equal(annRes.isError, false);
    const annClear = await client.callTool('annotate_screen', { clear: true });
    assert.equal(annClear.isError, false);
    console.log('[PASS] annotate_screen: draw by ref + clear succeeded cleanly');

    // Verify semantic click_by_name finds & invokes "Run Submit" cleanly with zero-pixel error!
    const byNameRes = await client.callTool('click_by_name', { hwnd: win.hwnd, name: 'Run Submit', settleMs: 40 });
    assert.equal(byNameRes.isError, false, `click_by_name failed: ${JSON.stringify(byNameRes.meta)}`);
    assert.equal(byNameRes.meta.ok, true);
    assert.ok(byNameRes.meta.matched.name.includes('Run Submit'));
    const byNameMiss = await client.callTool('click_by_name', { hwnd: win.hwnd, name: 'DefinitelyMissingBtn', settleMs: 0 });
    assert.equal(byNameMiss.meta.ok, false);
    assert.equal(byNameMiss.meta.error, 'ELEMENT_NOT_FOUND');
    assert.ok(byNameMiss.meta.availableControls.length >= 3);
    console.log(`[PASS] click_by_name: zero-pixel UIA invoke matched "${byNameRes.meta.matched.name}" & miss listed ${byNameMiss.meta.availableControls.length} controls`);

    // Verify Tier 2 Gemini 4 Live dry_run readiness through the MCP tool (SDK, config, 16 NON_BLOCKING tools, audio devices)
    const liveDry = await client.callTool('live_session', {
      action: 'dry_run',
      voice: 'Aoede',
      thinkingLevel: 'minimal',
      proactiveVideo: true,
    });
    assert.equal(liveDry.isError, false, `live_session(dry_run) failed: ${JSON.stringify(liveDry.meta)}`);
    assert.equal(liveDry.meta.ready.dryRun, true);
    assert.equal(liveDry.meta.ready.model, 'gemini-4-live');
    assert.equal(liveDry.meta.ready.toolCount, 16);
    assert.ok(liveDry.meta.ready.audioDevices && typeof liveDry.meta.ready.audioDevices.inputCount === 'number');
    console.log(`[PASS] live_session(dry_run): model=${liveDry.meta.ready.model}, tools=${liveDry.meta.ready.toolCount} NON_BLOCKING, audioIn=${liveDry.meta.ready.audioDevices.inputCount}, audioOut=${liveDry.meta.ready.audioDevices.outputCount}`);

    // Verify audit log privacy redaction (including batch step secrets!)
    const auditLog = fs.readFileSync(path.join(tmpDir, 'audit.jsonl'), 'utf8');
    assert.ok(!auditLog.includes(sampleText), 'Typed text leaked into audit.jsonl!');
    assert.ok(!auditLog.includes(batchText), 'Batch text leaked into audit.jsonl!');
    assert.ok(auditLog.includes('<redacted length='));
    console.log('[PASS] audit.jsonl verified privacy-preserving redaction (including batch steps)');

    await client.callTool('manage_window', { hwnd: win.hwnd, action: 'close' });
    console.log('[PASS] manage_window(close) sent WM_CLOSE cleanly');
  } finally {
    await client.close();
    try { harness.kill(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('\nALL LIVE WINDOWS E2E CHECKS PASSED!');
}

main().catch((err) => {
  console.error('E2E FAILED:', err);
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
