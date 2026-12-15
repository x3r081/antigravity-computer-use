import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_CODEGEN_MODEL = 'gemini-4-hydrogen';
export const TRIGGER_TYPES = ['app_opened', 'window_title', 'manual', 'schedule'];

function slugify(str) {
  return String(str || 'automation')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'automation';
}

function normalizeTrigger(raw = {}) {
  const typeRaw = String(raw?.type || 'manual').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const type = TRIGGER_TYPES.includes(typeRaw) ? typeRaw : 'manual';
  return {
    type,
    processName: String(raw?.processName || '').trim(),
    titleContains: String(raw?.titleContains || '').trim(),
    cooldownMs: Math.max(2000, Math.min(3600000, Number(raw?.cooldownMs ?? 15000) || 15000)),
    intervalSec: Math.max(0, Math.min(86400, Number(raw?.intervalSec ?? 0) || 0)),
  };
}

function summarizeArgsForTrace(tool, args = {}) {
  if (!args || typeof args !== 'object') return {};
  const copy = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === 'allowProtected' || k === 'captureId' || k === 'observeAfter' || k === 'observeFormat' || k === 'observeScope' || k === 'observeHwnd') {
      continue;
    }
    copy[k] = v;
  }
  if (tool === 'batch' && Array.isArray(args.steps)) {
    copy.steps = args.steps.map((s) => summarizeArgsForTrace(s?.action || 'step', s));
  }
  return copy;
}

/**
 * Deterministic compiler that turns a semantic action trace into a clean,
 * editable Node.js (.mjs) script calling the plugin's guarded `desktop` runner.
 */
export function compileTraceToScript({ name = 'Recorded Workflow', description = '', trigger = {}, steps = [] } = {}) {
  const lines = [
    `// Automation: ${String(name).replace(/[\r\n]+/g, ' ')}`,
  ];
  if (description) {
    lines.push(`// Goal: ${String(description).replace(/[\r\n]+/g, ' ')}`);
  }
  const trig = normalizeTrigger(trigger);
  if (trig.type === 'app_opened' && trig.processName) {
    lines.push(`// Trigger: Every time "${trig.processName}" opens${trig.titleContains ? ` (title contains "${trig.titleContains}")` : ''}`);
  } else if (trig.type === 'window_title' && trig.titleContains) {
    lines.push(`// Trigger: When a window matching "${trig.titleContains}" appears`);
  } else if (trig.type === 'schedule' && trig.intervalSec > 0) {
    lines.push(`// Trigger: Every ${trig.intervalSec}s`);
  } else {
    lines.push('// Trigger: Manual run');
  }
  lines.push('');
  lines.push('export default async function run(desktop, ctx) {');

  if (trig.type === 'app_opened' || trig.type === 'window_title') {
    lines.push('  // Give the newly opened window a brief moment to finish initializing UI controls');
    lines.push('  await desktop.wait(350);');
    lines.push('  if (ctx?.window?.hwnd) {');
    lines.push('    await desktop.focusWindow({ hwnd: ctx.window.hwnd });');
    lines.push('  }');
  }

  const emittedSteps = Array.isArray(steps) ? steps : [];
  if (emittedSteps.length === 0) {
    lines.push('  // Add desktop steps below (e.g. desktop.clickByName, desktop.pressKeys, desktop.manageWindow)');
    lines.push('  desktop.log("Automation ran with no recorded steps yet.");');
  } else {
    for (const step of emittedSteps) {
      const action = step?.action || step?.tool || '';
      const a = step?.args || step || {};
      if (action === 'click_by_name' && a.name) {
        const argObj = { name: a.name };
        if (a.value !== undefined && a.value !== null) argObj.value = String(a.value);
        if (a.pressEnter !== undefined) argObj.pressEnter = Boolean(a.pressEnter);
        if (a.controlType) argObj.controlType = a.controlType;
        if (a.clicks && a.clicks > 1) argObj.clicks = a.clicks;
        lines.push(`  await desktop.clickByName(${JSON.stringify(argObj)});`);
      } else if (action === 'press_keys' && a.keys) {
        const argObj = { keys: a.keys };
        if (a.repeat && a.repeat > 1) argObj.repeat = a.repeat;
        lines.push(`  await desktop.pressKeys(${JSON.stringify(argObj)});`);
      } else if (action === 'type_text' && a.text !== undefined) {
        const argObj = { text: String(a.text) };
        if (a.clearFirst) argObj.clearFirst = true;
        if (a.pressEnter) argObj.pressEnter = true;
        lines.push(`  await desktop.typeText(${JSON.stringify(argObj)});`);
      } else if (action === 'manage_window' && a.action) {
        const argObj = { action: a.action };
        if (a.x !== undefined) argObj.x = a.x;
        if (a.y !== undefined) argObj.y = a.y;
        if (a.width !== undefined) argObj.width = a.width;
        if (a.height !== undefined) argObj.height = a.height;
        lines.push(`  await desktop.manageWindow({ hwnd: ctx?.window?.hwnd, ...${JSON.stringify(argObj)} });`);
      } else if (action === 'focus_window') {
        const argObj = {};
        if (a.processName) argObj.processName = a.processName;
        if (a.titleContains) argObj.titleContains = a.titleContains;
        if (Object.keys(argObj).length > 0) {
          lines.push(`  await desktop.focusWindow(${JSON.stringify(argObj)});`);
        }
      } else if (action === 'launch_app' && a.target) {
        const argObj = { target: a.target };
        if (Array.isArray(a.args) && a.args.length > 0) argObj.args = a.args;
        lines.push(`  await desktop.launchApp(${JSON.stringify(argObj)});`);
      } else if (action === 'click' && typeof a.x === 'number' && typeof a.y === 'number') {
        lines.push(
          `  await desktop.click(${JSON.stringify({
            x: a.x,
            y: a.y,
            coordinateSpace: a.coordinateSpace || 'screen',
            button: a.button || 'left',
            clicks: a.clicks || 1,
          })});`,
        );
      } else if (action === 'drag' && typeof a.startX === 'number') {
        lines.push(
          `  await desktop.drag(${JSON.stringify({
            startX: a.startX,
            startY: a.startY,
            endX: a.endX,
            endY: a.endY,
            coordinateSpace: a.coordinateSpace || 'screen',
          })});`,
        );
      } else if (action === 'wait') {
        lines.push(`  await desktop.wait(${Math.max(50, Number(a.ms) || 300)});`);
      } else if (action === 'batch' && Array.isArray(a.steps)) {
        for (const sub of a.steps) {
          const subCode = compileTraceToScript({ steps: [{ action: sub.action, args: sub }] })
            .split('\n')
            .filter((l) => l.startsWith('  await desktop.'));
          lines.push(...subCode);
        }
      }
    }
  }

  lines.push('}');
  lines.push('');
  return lines.join('\n');
}

/**
 * Tracks a rolling semantic trace of AI-executed desktop actions and supports
 * explicit "Record My Actions" sessions capturing semantic UIA controls.
 */
export class WorkflowRecorder {
  constructor({ maxHistory = 60 } = {}) {
    this.maxHistory = maxHistory;
    this.history = [];
    this.recording = false;
    this.recordingStartedAt = null;
    this.recordedEvents = [];
  }

  recordAction({ source = 'ai', tool, args = {}, result = null, window = null, ts = Date.now() } = {}) {
    const ignoredTools = new Set([
      'status',
      'list_displays',
      'list_windows',
      'inspect_ui',
      'screenshot',
      'overlay',
      'open_control_center',
      'control_center_action',
      'live_session',
      'manage_automations',
    ]);
    if (!tool || ignoredTools.has(tool)) return;

    const cleanArgs = summarizeArgsForTrace(tool, args);
    // Avoid capturing raw text from password-like controls
    if (result?.matched?.name && /pass|secret|pin|token/i.test(String(result.matched.name))) {
      if (cleanArgs.value !== undefined) cleanArgs.value = '<redacted>';
      if (cleanArgs.text !== undefined) cleanArgs.text = '<redacted>';
    }

    const entry = {
      ts,
      source,
      tool,
      args: cleanArgs,
      matched: result?.matched ? { name: result.matched.name, controlType: result.matched.controlType } : null,
      window: window ? { processName: window.processName || '', title: window.title || '' } : null,
    };

    this.history.push(entry);
    if (this.history.length > this.maxHistory) {
      this.history.splice(0, this.history.length - this.maxHistory);
    }
    if (this.recording) {
      this.recordedEvents.push(entry);
    }
  }

  startRecording() {
    this.recording = true;
    this.recordingStartedAt = new Date().toISOString();
    this.recordedEvents = [];
    return this.getStatus();
  }

  stopRecording() {
    this.recording = false;
    const captured = [...this.recordedEvents];
    return {
      ...this.getStatus(),
      capturedSteps: captured,
    };
  }

  getRecentSteps(limit = 20) {
    if (this.recordedEvents.length > 0) {
      return this.recordedEvents.slice(-limit);
    }
    return this.history.slice(-limit);
  }

  getStatus() {
    return {
      recording: this.recording,
      startedAt: this.recordingStartedAt,
      recordedCount: this.recordedEvents.length,
      recentHistoryCount: this.history.length,
    };
  }
}

const CODEGEN_SYSTEM_PROMPT = [
  'You generate clean, safe, idiomatic Node.js ESM (.mjs) desktop automation scripts for the Antigravity Computer Use plugin.',
  'Return ONLY a single valid JSON object with keys:',
  '{"name": string, "description": string, "trigger": {"type": "app_opened"|"window_title"|"manual"|"schedule", "processName": string, "titleContains": string, "cooldownMs": number, "intervalSec": number}, "code": string}',
  '',
  'The `code` field MUST be valid ESM JavaScript exporting `export default async function run(desktop, ctx) { ... }`.',
  'Allowed methods on `desktop` (ALL go through OS safety guardrails automatically):',
  '- await desktop.clickByName({ name, value?, pressEnter?, controlType?, clicks?, method? })  // PREFERRED for buttons, menus, Word Font Size, Calculator, Paint',
  '- await desktop.pressKeys({ keys, repeat? })  // e.g. "ctrl+a", "ctrl+s", "win+left"',
  '- await desktop.typeText({ text, clearFirst?, pressEnter? })',
  '- await desktop.focusWindow({ hwnd?, titleContains?, processName? })',
  '- await desktop.manageWindow({ action: "minimize"|"maximize"|"restore"|"close"|"move_resize", hwnd?, x?, y?, width?, height? })',
  '- await desktop.launchApp({ target, args? })',
  '- await desktop.click({ x, y, coordinateSpace?, button?, clicks? })',
  '- await desktop.drag({ startX, startY, endX, endY, coordinateSpace? })',
  '- await desktop.inspectUi({ query?, hwnd? })',
  '- await desktop.listWindows({ query? })',
  '- await desktop.annotateScreen({ annotations, durationMs?, clear? })',
  '- await desktop.wait(ms)',
  '- desktop.log(message)',
  '',
  'RULES:',
  '1. NEVER import `fs`, `child_process`, `net`, `http`, or run shell commands inside `code` — use ONLY `desktop.*` methods and pure JS logic!',
  '2. Prefer semantic `desktop.clickByName(...)`, `desktop.pressKeys(...)`, and `desktop.manageWindow(...)` over fragile pixel coordinates.',
  '3. For `app_opened` triggers, infer the exact Windows/macOS/Linux processName (e.g., "WINWORD" for Word, "EXCEL" for Excel, "notepad" for Notepad, "mspaint" for Paint, "CalculatorApp" for Calculator, "chrome" for Chrome, "Code" for VS Code) and add `await desktop.wait(350)` before interacting with newly opened UI controls.',
].join('\n');

function validateGeneratedCode(code) {
  const src = String(code || '').trim();
  if (!src) throw new Error('Generated automation script is empty.');
  if (!/export\s+default\s+async\s+function\s+run\s*\(/.test(src) && !/export\s+default\s+function\s+run\s*\(/.test(src)) {
    throw new Error('Automation script must export `export default async function run(desktop, ctx)`.');
  }
  // Defense-in-depth static check: prevent generated automations from bypassing desktop guardrails via raw OS/shell imports
  const forbidden = /\b(?:child_process|node:child_process|execSync|spawnSync|eval\s*\(|new\s+Function\s*\()/;
  if (forbidden.test(src)) {
    throw new Error('Safety guardrail: automation scripts must use the guarded `desktop` API rather than shell execution or eval().');
  }
  return src;
}

/**
 * Manages persisted `.mjs` workflow automations, LLM/deterministic code synthesis,
 * mandatory user approval gates, guarded script execution, and event-driven triggers.
 */
export class AutomationManager {
  constructor({
    dataDir = null,
    env = process.env,
    backend = null,
    invokeTool = null,
    recorder = null,
    fetchImpl = globalThis.fetch,
    onEvent = null,
  } = {}) {
    const baseDir = dataDir || env.PLUGIN_DATA || path.join(os.tmpdir(), 'antigravity-computer-use');
    this.automationsDir = path.join(baseDir, 'automations');
    this.manifestPath = path.join(this.automationsDir, 'manifest.json');
    this.env = env;
    this.backend = backend;
    this.invokeTool = invokeTool;
    this.recorder = recorder || new WorkflowRecorder();
    this.fetchImpl = fetchImpl;
    this.onEvent = onEvent;

    this.items = [];
    this.watcherActive = false;
    this.watcherTimer = null;
    this.watcherIntervalMs = 1200;
    this.watcherPollBusy = false;
    this.seenHwnds = new Set();
    this.runningIds = new Set();
    this.lastTriggeredAt = new Map();
    this.lastScheduleAt = new Map();
    this.userRecordingTimer = null;
    this.importSeq = 0;

    this.#loadManifest();
  }

  #ensureDir() {
    fs.mkdirSync(this.automationsDir, { recursive: true });
  }

  #loadManifest() {
    try {
      if (fs.existsSync(this.manifestPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.manifestPath, 'utf8'));
        if (Array.isArray(parsed?.automations)) {
          this.items = parsed.automations;
          return;
        }
      }
    } catch {}
    this.items = [];
  }

  #saveManifest() {
    this.#ensureDir();
    fs.writeFileSync(
      this.manifestPath,
      JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), automations: this.items }, null, 2),
      'utf8',
    );
  }

  #emit(ev) {
    if (typeof this.onEvent === 'function') {
      try {
        this.onEvent({ ts: Date.now() / 1000, ...ev });
      } catch {}
    }
  }

  list() {
    return this.items.map((item) => {
      let code = '';
      try {
        if (item.scriptPath && fs.existsSync(item.scriptPath)) {
          code = fs.readFileSync(item.scriptPath, 'utf8');
        }
      } catch {}
      return { ...item, code };
    });
  }

  get(idOrName) {
    const q = String(idOrName || '').trim().toLowerCase();
    if (!q) return null;
    const found =
      this.items.find((a) => a.id.toLowerCase() === q) ||
      this.items.find((a) => a.name.toLowerCase() === q) ||
      this.items.find((a) => a.name.toLowerCase().includes(q));
    if (!found) return null;
    let code = '';
    try {
      if (found.scriptPath && fs.existsSync(found.scriptPath)) {
        code = fs.readFileSync(found.scriptPath, 'utf8');
      }
    } catch {}
    return { ...found, code };
  }

  getStatus() {
    const approvedCount = this.items.filter((a) => a.status === 'approved').length;
    const enabledCount = this.items.filter((a) => a.status === 'approved' && a.enabled).length;
    const pendingCount = this.items.filter((a) => a.status !== 'approved').length;
    return {
      ok: true,
      dir: this.automationsDir,
      watcherActive: this.watcherActive,
      totalCount: this.items.length,
      approvedCount,
      enabledCount,
      pendingCount,
      recorder: this.recorder.getStatus(),
      automations: this.list(),
    };
  }

  async startRecording() {
    this.recorder.startRecording();
    // Ask Windows backend to start lightweight non-hook UIA click/window observer if supported
    if (typeof this.backend?.startUserRecording === 'function') {
      await this.backend.startUserRecording().catch(() => {});
    }
    this.#emit({ event: 'recording_started', message: 'Workflow recording started.' });
    return this.getStatus();
  }

  async stopRecording() {
    if (typeof this.backend?.stopUserRecording === 'function') {
      try {
        const res = await this.backend.stopUserRecording();
        for (const ev of res?.events || []) {
          this.recorder.recordAction({
            source: 'user',
            tool: ev.tool || 'click_by_name',
            args: ev.args || {},
            window: ev.window || null,
            ts: ev.ts || Date.now(),
          });
        }
      } catch {}
    }
    const stopped = this.recorder.stopRecording();
    this.#emit({
      event: 'recording_stopped',
      capturedCount: stopped.capturedSteps.length,
      message: `Recorded ${stopped.capturedSteps.length} workflow step(s).`,
    });
    return { ...this.getStatus(), capturedSteps: stopped.capturedSteps };
  }

  async #synthesizeWithLlm({ name, instructions, trigger, steps, activeWindow, apiKey }) {
    const userPayload = JSON.stringify(
      {
        requestedName: name || '',
        userInstructions: instructions || '',
        triggerHint: trigger || null,
        activeWindow: activeWindow || null,
        recordedSteps: steps || [],
      },
      null,
      2,
    );

    // 1. Prefer Gemini 4 Hydrogen when API key is configured
    if (apiKey && typeof this.fetchImpl === 'function') {
      const model = this.env.COMPUTER_USE_CODEGEN_MODEL || DEFAULT_CODEGEN_MODEL;
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 25000);
      try {
        const res = await this.fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: ctrl.signal,
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: CODEGEN_SYSTEM_PROMPT }] },
            contents: [{ role: 'user', parts: [{ text: userPayload }] }],
            generationConfig: {
              temperature: 0.1,
              maxOutputTokens: 2048,
              responseMimeType: 'application/json',
            },
          }),
        });
        if (res.ok) {
          const data = await res.json();
          const txt = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
          const match = txt.match(/\{[\s\S]*\}/);
          if (match) {
            return JSON.parse(match[0]);
          }
        }
      } catch {
        // Fall through cleanly to deterministic compiler
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  }

  /**
   * Create a new `.mjs` workflow automation from explicit code, recorded steps,
   * and/or natural-language instructions.
   *
   * SAFETY: Always created as `status: "pending_approval", enabled: false` so the
   * user can inspect the generated `.mjs` script and trigger before enabling!
   */
  async create({
    name = '',
    description = '',
    instructions = '',
    trigger = {},
    code = '',
    steps = null,
    useRecentTrace = true,
    apiKey = '',
  } = {}) {
    let activeWindow = null;
    try {
      activeWindow = await this.backend?.getForegroundWindow?.();
    } catch {}

    const traceSteps = Array.isArray(steps)
      ? steps
      : useRecentTrace
        ? this.recorder.getRecentSteps(20)
        : [];

    let finalName = String(name || '').trim();
    let finalDesc = String(description || instructions || '').trim();
    let finalTrigger = normalizeTrigger(trigger);
    let finalCode = String(code || '').trim();
    let synthesizedBy = 'manual';

    if (!finalCode) {
      if (instructions && (apiKey || this.env.GEMINI_API_KEY)) {
        const llmOut = await this.#synthesizeWithLlm({
          name: finalName,
          instructions,
          trigger: finalTrigger,
          steps: traceSteps,
          activeWindow,
          apiKey: apiKey || this.env.GEMINI_API_KEY || '',
        });
        if (llmOut && llmOut.code) {
          try {
            finalCode = validateGeneratedCode(llmOut.code);
            if (!finalName && llmOut.name) finalName = String(llmOut.name).trim();
            if (llmOut.description) finalDesc = String(llmOut.description).trim();
            if (llmOut.trigger && (!trigger?.type || trigger.type === 'manual')) {
              finalTrigger = normalizeTrigger({ ...llmOut.trigger, ...(trigger?.processName ? { processName: trigger.processName } : {}) });
            }
            synthesizedBy = 'llm';
          } catch {
            finalCode = '';
          }
        }
      }

      if (!finalCode) {
        if (!finalName) {
          finalName = finalTrigger.processName
            ? `${finalTrigger.processName} Automation`
            : activeWindow?.processName
              ? `${activeWindow.processName} Workflow`
              : 'Recorded Workflow';
        }
        finalCode = compileTraceToScript({
          name: finalName,
          description: finalDesc,
          trigger: finalTrigger,
          steps: traceSteps,
        });
        synthesizedBy = 'trace_compiler';
      }
    }

    finalCode = validateGeneratedCode(finalCode);
    if (!finalName) finalName = 'Desktop Automation';

    const suffix = crypto.randomBytes(3).toString('hex');
    const id = `${slugify(finalName)}-${suffix}`;
    this.#ensureDir();
    const scriptPath = path.join(this.automationsDir, `${id}.mjs`);
    fs.writeFileSync(scriptPath, finalCode, 'utf8');

    const nowIso = new Date().toISOString();
    const record = {
      id,
      name: finalName,
      description: finalDesc,
      status: 'pending_approval',
      enabled: false,
      trigger: finalTrigger,
      scriptPath,
      synthesizedBy,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastRunAt: null,
      lastResult: null,
      runCount: 0,
    };

    this.items.push(record);
    this.#saveManifest();
    this.#emit({
      event: 'automation_created',
      id,
      name: finalName,
      status: 'pending_approval',
      message: `Drafted automation "${finalName}" — review code & click Approve in Control Center to enable.`,
    });
    return { ...record, code: finalCode };
  }

  updateCode(id, { code, name, description, trigger } = {}) {
    const idx = this.items.findIndex((a) => a.id === id);
    if (idx === -1) throw new Error(`Automation "${id}" not found.`);
    const item = this.items[idx];
    if (code !== undefined) {
      const valid = validateGeneratedCode(code);
      this.#ensureDir();
      fs.writeFileSync(item.scriptPath, valid, 'utf8');
      // Editing code requires re-approval if previously unapproved; keep approved if user explicitly saved it in UI
    }
    if (name !== undefined && String(name).trim()) item.name = String(name).trim();
    if (description !== undefined) item.description = String(description).trim();
    if (trigger && typeof trigger === 'object') item.trigger = normalizeTrigger({ ...item.trigger, ...trigger });
    item.updatedAt = new Date().toISOString();
    this.#saveManifest();
    return this.get(id);
  }

  approve(id, { enable = true } = {}) {
    const item = this.items.find((a) => a.id === id);
    if (!item) throw new Error(`Automation "${id}" not found.`);
    item.status = 'approved';
    item.enabled = Boolean(enable);
    item.updatedAt = new Date().toISOString();
    this.#saveManifest();
    if (item.enabled && item.trigger.type !== 'manual') {
      this.startWatcher().catch(() => {});
    }
    this.#emit({
      event: 'automation_approved',
      id: item.id,
      name: item.name,
      enabled: item.enabled,
      message: `Approved automation "${item.name}" (${item.enabled ? 'enabled' : 'disabled'}).`,
    });
    return this.get(id);
  }

  setEnabled(id, enabled) {
    const item = this.items.find((a) => a.id === id);
    if (!item) throw new Error(`Automation "${id}" not found.`);
    if (enabled && item.status !== 'approved') {
      const err = new Error(`Automation "${item.name}" is pending approval. Inspect and approve it first.`);
      err.code = 'APPROVAL_REQUIRED';
      throw err;
    }
    item.enabled = Boolean(enabled);
    item.updatedAt = new Date().toISOString();
    this.#saveManifest();
    if (item.enabled && item.trigger.type !== 'manual') {
      this.startWatcher().catch(() => {});
    }
    return this.get(id);
  }

  remove(id) {
    const idx = this.items.findIndex((a) => a.id === id);
    if (idx === -1) throw new Error(`Automation "${id}" not found.`);
    const [removed] = this.items.splice(idx, 1);
    try {
      if (removed.scriptPath && fs.existsSync(removed.scriptPath)) {
        fs.unlinkSync(removed.scriptPath);
      }
    } catch {}
    this.#saveManifest();
    return { ok: true, deletedId: id, name: removed.name };
  }

  #createDesktopSdk(logs) {
    const call = async (toolName, args = {}) => {
      if (typeof this.invokeTool !== 'function') {
        throw new Error('Desktop tool executor is not attached to AutomationManager.');
      }
      const res = await this.invokeTool(toolName, args);
      let parsed = null;
      try {
        parsed = res?.content?.[0]?.text ? JSON.parse(res.content[0].text) : res;
      } catch {
        parsed = { ok: !res?.isError, raw: res?.content?.[0]?.text || '' };
      }
      if (res?.isError || parsed?.ok === false) {
        const err = new Error(parsed?.message || parsed?.error || `${toolName} failed`);
        err.code = parsed?.error || 'AUTOMATION_STEP_FAILED';
        throw err;
      }
      return parsed;
    };

    return {
      clickByName: (args) => call('click_by_name', typeof args === 'string' ? { name: args } : args),
      click: (args) => call('click', args),
      drag: (args) => call('drag', args),
      scroll: (args) => call('scroll', args),
      typeText: (args) => call('type_text', typeof args === 'string' ? { text: args } : args),
      pressKeys: (args) => call('press_keys', typeof args === 'string' ? { keys: args } : args),
      focusWindow: (args) => call('focus_window', args),
      manageWindow: (args) => call('manage_window', args),
      launchApp: (args) => call('launch_app', typeof args === 'string' ? { target: args } : args),
      inspectUi: (args = {}) => call('inspect_ui', args),
      listWindows: (args = {}) => call('list_windows', args),
      clickElement: (args) => call('click_element', typeof args === 'string' ? { ref: args } : args),
      setElementValue: (args) => call('set_element_value', args),
      annotateScreen: (args) => call('annotate_screen', args),
      batch: (args) => call('batch', Array.isArray(args) ? { steps: args } : args),
      wait: async (msOrOpts = 300) => {
        if (typeof msOrOpts === 'number') {
          await new Promise((r) => setTimeout(r, Math.max(0, Math.min(30000, msOrOpts))));
          return { ok: true, waitedMs: msOrOpts };
        }
        return call('wait', msOrOpts);
      },
      log: (msg) => {
        const line = String(msg || '');
        logs.push(line);
        this.backend?.overlayControl?.({ action: 'show', message: `⚡ ${line.slice(0, 44)}` }).catch(() => {});
      },
    };
  }

  async run(idOrName, { triggerEvent = null, timeoutMs = 45000 } = {}) {
    const found = this.get(idOrName);
    if (!found) {
      throw new Error(`Automation "${idOrName}" not found.`);
    }
    const item = this.items.find((a) => a.id === found.id);
    if (item.status !== 'approved') {
      const err = new Error(`Automation "${item.name}" requires explicit user approval before running.`);
      err.code = 'APPROVAL_REQUIRED';
      throw err;
    }
    if (this.runningIds.has(item.id)) {
      return { ok: false, skipped: true, reason: 'ALREADY_RUNNING', id: item.id };
    }
    if (!item.scriptPath || !fs.existsSync(item.scriptPath)) {
      throw new Error(`Script file missing for automation "${item.name}": ${item.scriptPath}`);
    }

    validateGeneratedCode(fs.readFileSync(item.scriptPath, 'utf8'));

    this.runningIds.add(item.id);
    const started = Date.now();
    const logs = [];
    this.#emit({ event: 'automation_started', id: item.id, name: item.name, triggerEvent });
    this.backend?.overlayControl?.({ action: 'show', message: `⚡ Running: ${item.name.slice(0, 32)}` }).catch(() => {});

    try {
      const stat = fs.statSync(item.scriptPath);
      const modUrl = `${pathToFileURL(item.scriptPath).href}?v=${stat.mtimeMs}-${++this.importSeq}`;
      const mod = await import(modUrl);
      const fn = mod?.default;
      if (typeof fn !== 'function') {
        throw new Error('Automation module does not have a default export function.');
      }

      const desktop = this.#createDesktopSdk(logs);
      const ctx = {
        automationId: item.id,
        automationName: item.name,
        trigger: item.trigger,
        ...(triggerEvent || {}),
      };

      let runTimer = null;
      try {
        await Promise.race([
          Promise.resolve(fn(desktop, ctx)),
          new Promise((_, reject) => {
            runTimer = setTimeout(
              () => reject(new Error(`Automation "${item.name}" timed out after ${timeoutMs}ms.`)),
              timeoutMs,
            );
            runTimer.unref?.();
          }),
        ]);
      } finally {
        if (runTimer) clearTimeout(runTimer);
      }

      const durationMs = Date.now() - started;
      item.runCount = (item.runCount || 0) + 1;
      item.lastRunAt = new Date().toISOString();
      item.lastResult = { ok: true, durationMs, logs: logs.slice(-10) };
      this.#saveManifest();
      this.#emit({ event: 'automation_completed', id: item.id, name: item.name, ok: true, durationMs });
      return { ok: true, id: item.id, name: item.name, durationMs, logs };
    } catch (err) {
      const durationMs = Date.now() - started;
      const errMsg = err?.message || String(err);
      item.lastRunAt = new Date().toISOString();
      item.lastResult = { ok: false, error: err?.code || 'RUN_ERROR', message: errMsg, durationMs, logs: logs.slice(-10) };
      this.#saveManifest();
      this.#emit({ event: 'automation_completed', id: item.id, name: item.name, ok: false, error: errMsg, durationMs });
      throw err;
    } finally {
      this.runningIds.delete(item.id);
    }
  }

  async startWatcher({ pollIntervalMs = 1200 } = {}) {
    const nextInterval = Math.max(200, Number(pollIntervalMs) || 1200);
    if (this.watcherActive) {
      if (nextInterval !== this.watcherIntervalMs) {
        clearInterval(this.watcherTimer);
        this.watcherIntervalMs = nextInterval;
        this.watcherTimer = setInterval(() => {
          this.#pollTriggers().catch(() => {});
        }, this.watcherIntervalMs);
        this.watcherTimer.unref?.();
      }
      return { ok: true, watcherActive: true, pollIntervalMs: this.watcherIntervalMs };
    }
    this.watcherActive = true;
    this.watcherIntervalMs = nextInterval;
    // Seed currently open windows so existing apps don't immediately fire app_opened on startup!
    try {
      const res = await this.backend?.listWindows?.();
      this.seenHwnds = new Set((res?.windows || []).map((w) => String(w.hwnd || '').toLowerCase()).filter(Boolean));
    } catch {
      this.seenHwnds = new Set();
    }

    this.watcherTimer = setInterval(() => {
      this.#pollTriggers().catch(() => {});
    }, this.watcherIntervalMs);
    this.watcherTimer.unref?.();
    this.#emit({ event: 'watcher_started', message: 'Automation trigger watcher started.' });
    return { ok: true, watcherActive: true, pollIntervalMs: this.watcherIntervalMs };
  }

  stopWatcher() {
    if (this.watcherTimer) {
      clearInterval(this.watcherTimer);
      this.watcherTimer = null;
    }
    this.watcherActive = false;
    this.#emit({ event: 'watcher_stopped', message: 'Automation trigger watcher paused.' });
    return { ok: true, watcherActive: false };
  }

  async #pollTriggers() {
    if (!this.watcherActive || this.watcherPollBusy) return;
    const activeTriggers = this.items.filter((a) => a.status === 'approved' && a.enabled && a.trigger.type !== 'manual');
    if (activeTriggers.length === 0) return;

    this.watcherPollBusy = true;
    try {
      // Respect user Pause/Stop before firing any background trigger
      if (typeof this.backend?.overlayControl === 'function') {
        const ov = await this.backend.overlayControl({ action: 'status' }).catch(() => null);
        if (ov?.overlay?.userStopped) return;
      }

      const now = Date.now();
      const needsWindows = activeTriggers.some((a) => a.trigger.type === 'app_opened' || a.trigger.type === 'window_title');
      if (needsWindows && typeof this.backend?.listWindows === 'function') {
        const res = await this.backend.listWindows();
        const wins = res?.windows || [];
        const currentHwnds = new Set();
        const newWins = [];
        for (const w of wins) {
          const key = String(w.hwnd || '').toLowerCase();
          if (!key) continue;
          currentHwnds.add(key);
          if (!this.seenHwnds.has(key)) {
            newWins.push(w);
          }
        }
        this.seenHwnds = currentHwnds;

        for (const w of newWins) {
          const procLow = String(w.processName || '').toLowerCase().replace(/\.exe$/i, '');
          const titleLow = String(w.title || '').toLowerCase();
          for (const auto of activeTriggers) {
            if (auto.trigger.type !== 'app_opened' && auto.trigger.type !== 'window_title') continue;
            const targetProc = String(auto.trigger.processName || '').toLowerCase().replace(/\.exe$/i, '');
            const targetTitle = String(auto.trigger.titleContains || '').toLowerCase();
            if (auto.trigger.type === 'app_opened' && !targetProc && !targetTitle) continue;
            if (targetProc && procLow !== targetProc && !procLow.includes(targetProc)) continue;
            if (targetTitle && !titleLow.includes(targetTitle)) continue;

            const lastTs = this.lastTriggeredAt.get(auto.id) || 0;
            if (now - lastTs < (auto.trigger.cooldownMs || 15000)) continue;
            this.lastTriggeredAt.set(auto.id, now);

            this.run(auto.id, { triggerEvent: { type: auto.trigger.type, window: w } }).catch(() => {});
          }
        }
      }

      // Interval schedule triggers
      for (const auto of activeTriggers) {
        if (auto.trigger.type !== 'schedule' || !auto.trigger.intervalSec) continue;
        const intervalMs = auto.trigger.intervalSec * 1000;
        const lastTs = this.lastScheduleAt.get(auto.id) || 0;
        if (lastTs === 0) {
          this.lastScheduleAt.set(auto.id, now);
          continue;
        }
        if (now - lastTs >= intervalMs) {
          this.lastScheduleAt.set(auto.id, now);
          this.run(auto.id, { triggerEvent: { type: 'schedule', scheduledAt: new Date(now).toISOString() } }).catch(() => {});
        }
      }
    } finally {
      this.watcherPollBusy = false;
    }
  }

  async close() {
    this.stopWatcher();
    if (this.recorder.recording) {
      await this.stopRecording().catch(() => {});
    }
  }
}
