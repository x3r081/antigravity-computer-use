import { fork } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBestUiElement, resolveSpatialOrIconTarget } from './coordinates.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNNER_SCRIPT_PATH = path.resolve(__dirname, 'automation-runner.mjs');

export const DEFAULT_CODEGEN_MODEL = 'gemini-4-hydrogen';
export const TRIGGER_TYPES = ['app_opened', 'window_title', 'manual', 'schedule'];

const SAFE_ID_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;

const BLOCKED_AUTOMATION_SHELLS = new Set([
  'cmd',
  'command',
  'powershell',
  'pwsh',
  'wscript',
  'cscript',
  'mshta',
  'rundll32',
  'regsvr32',
  'certutil',
  'bitsadmin',
  'bash',
  'sh',
  'dash',
  'zsh',
  'fish',
  'ksh',
  'csh',
  'tcsh',
  'osascript',
  'python',
  'python3',
  'py',
  'node',
  'perl',
  'ruby',
  'php',
]);

function supportsNodePermissionModel() {
  const parts = String(process.versions?.node || '0.0.0').split('.').map((n) => Number.parseInt(n, 10) || 0);
  return parts[0] > 22 || (parts[0] === 22 && parts[1] >= 13);
}

function slugify(str) {
  return (
    String(str || 'automation')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'automation'
  );
}

function normalizeTrigger(raw = {}) {
  const typeRaw = String(raw?.type || 'manual').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const type = TRIGGER_TYPES.includes(typeRaw) ? typeRaw : 'manual';
  const rawInterval = Number(raw?.intervalSec ?? 0) || 0;
  const intervalSec =
    type === 'schedule'
      ? Math.max(5, Math.min(86400, rawInterval || 60))
      : Math.max(0, Math.min(86400, rawInterval));
  return {
    type,
    processName: String(raw?.processName || '').trim(),
    titleContains: String(raw?.titleContains || '').trim(),
    cooldownMs: Math.max(2000, Math.min(3600000, Number(raw?.cooldownMs ?? 15000) || 15000)),
    intervalSec,
  };
}

function stripSecurityBypassFlags(args) {
  if (Array.isArray(args)) {
    return args.map((item) => stripSecurityBypassFlags(item));
  }
  if (!args || typeof args !== 'object') return args;
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === 'allowProtected' || k === 'ignoreFocusChange' || k === 'confirmHighStakes') continue;
    out[k] = v && typeof v === 'object' ? stripSecurityBypassFlags(v) : v;
  }
  return out;
}

function isBlockedShellTarget(target) {
  const raw = String(target || '').trim().toLowerCase();
  if (!raw) return false;
  const base = path.basename(raw.replace(/\\/g, '/'));
  const stem = base.replace(/\.(exe|com|bat|cmd|ps1|vbs|js|sh|app)$/i, '');
  return BLOCKED_AUTOMATION_SHELLS.has(stem) || BLOCKED_AUTOMATION_SHELLS.has(base);
}

function summarizeArgsForTrace(tool, args = {}) {
  if (!args || typeof args !== 'object') return {};
  const copy = {};
  for (const [k, v] of Object.entries(args)) {
    if (
      k === 'allowProtected' ||
      k === 'ignoreFocusChange' ||
      k === 'captureId' ||
      k === 'observeAfter' ||
      k === 'observeFormat' ||
      k === 'observeScope' ||
      k === 'observeHwnd'
    ) {
      continue;
    }
    copy[k] = v;
  }
  if (tool === 'batch' && Array.isArray(args.steps)) {
    copy.steps = args.steps.map((s) => summarizeArgsForTrace(s?.action || 'step', s));
  }
  return copy;
}

function isSensitiveNameOrWindow(name = '', window = null) {
  const re = /pass(?:word|code|phrase)?|secret|pin\b|token|api[\s_-]*key|credit[\s_-]*card|cvv|ssn|1password|bitwarden|keepass|lastpass|dashlane|enpass|keychain/i;
  if (name && re.test(String(name))) return true;
  if (window && (re.test(String(window.title || '')) || re.test(String(window.processName || '')))) return true;
  return false;
}

function matchProcessTrigger(procLow, targetProc) {
  if (!targetProc) return true;
  if (procLow === targetProc) return true;
  // Allow word/separator-delimited match (e.g. "calc" -> "calculatorapp" only if exact/prefix boundary),
  // avoiding false matches like "code" -> "barcode" or "word" -> "wordpad".
  const escaped = targetProc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s._-])${escaped}(?:$|[\\s._-])`, 'i').test(procLow);
}

/**
 * Deterministic compiler that turns a semantic action trace into a clean,
 * editable Node.js (.mjs) script calling the plugin's guarded `desktop` runner.
 */
export function compileTraceToScript({ name = 'Recorded Workflow', description = '', trigger = {}, steps = [] } = {}) {
  const lines = [`// Automation: ${String(name).replace(/[\r\n]+/g, ' ')}`];
  if (description) {
    lines.push(`// Goal: ${String(description).replace(/[\r\n]+/g, ' ')}`);
  }
  const trig = normalizeTrigger(trigger);
  if (trig.type === 'app_opened' && trig.processName) {
    lines.push(
      `// Trigger: Every time "${trig.processName}" opens${trig.titleContains ? ` (title contains "${trig.titleContains}")` : ''}`,
    );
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
        if (a.value !== undefined && a.value !== null && a.value !== '<redacted>') argObj.value = String(a.value);
        if (a.pressEnter !== undefined) argObj.pressEnter = Boolean(a.pressEnter);
        if (a.controlType) argObj.controlType = a.controlType;
        if (a.clicks && a.clicks > 1) argObj.clicks = a.clicks;
        lines.push(`  await desktop.clickByName(${JSON.stringify(argObj)});`);
      } else if (action === 'click_element') {
        if (step?.matched?.name) {
          lines.push(`  await desktop.clickByName(${JSON.stringify({ name: step.matched.name })});`);
        } else if (a.ref) {
          lines.push(`  await desktop.clickElement(${JSON.stringify({ ref: a.ref, method: a.method || 'auto' })});`);
        }
      } else if (action === 'set_element_value') {
        const val = a.value === '<redacted>' ? '' : String(a.value ?? '');
        if (step?.matched?.name) {
          lines.push(
            `  await desktop.clickByName(${JSON.stringify({ name: step.matched.name, value: val, pressEnter: Boolean(a.pressEnter) })});`,
          );
        } else if (a.ref) {
          lines.push(
            `  await desktop.setElementValue(${JSON.stringify({ ref: a.ref, value: val, clearFirst: a.clearFirst !== false, pressEnter: Boolean(a.pressEnter) })});`,
          );
        }
      } else if (action === 'click_number_badge') {
        if (step?.matched?.name) {
          const argObj = { name: step.matched.name };
          if (a.value !== undefined && a.value !== null && a.value !== '<redacted>') argObj.value = String(a.value);
          lines.push(`  await desktop.clickByName(${JSON.stringify(argObj)});`);
        } else if (a.number) {
          lines.push(`  await desktop.clickNumberBadge(${JSON.stringify({ number: a.number })});`);
        }
      } else if (action === 'press_keys' && a.keys) {
        const argObj = { keys: a.keys };
        if (a.repeat && a.repeat > 1) argObj.repeat = a.repeat;
        lines.push(`  await desktop.pressKeys(${JSON.stringify(argObj)});`);
      } else if (action === 'type_text' && a.text !== undefined && a.text !== '<redacted>') {
        const argObj = { text: String(a.text) };
        if (a.clearFirst) argObj.clearFirst = true;
        if (a.pressEnter) argObj.pressEnter = true;
        lines.push(`  await desktop.typeText(${JSON.stringify(argObj)});`);
      } else if (action === 'scroll') {
        const argObj = { deltaY: Number(a.deltaY || 0), deltaX: Number(a.deltaX || 0) };
        if (typeof a.x === 'number' && typeof a.y === 'number') {
          argObj.x = a.x;
          argObj.y = a.y;
          argObj.coordinateSpace = a.coordinateSpace || 'screen';
        }
        lines.push(`  await desktop.scroll(${JSON.stringify(argObj)});`);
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
      'inspect_cursor',
      'show_number_badges',
      'screenshot',
      'overlay',
      'clipboard_get',
      'clipboard_set',
      'open_control_center',
      'control_center_action',
      'live_session',
      'manage_automations',
      'manage_landmarks',
    ]);
    if (!tool || ignoredTools.has(tool)) return;
    // Never record actions authorized with allowProtected (e.g. password managers/UAC)
    if (args?.allowProtected) return;
    // Never record failed tool calls
    if (result && result.ok === false) return;

    const cleanArgs = summarizeArgsForTrace(tool, args);
    const matchedName = result?.matched?.name || result?.targetName || args?.name || '';
    const sensitive = Boolean(result?.isPassword) || isSensitiveNameOrWindow(matchedName, window);
    if (sensitive) {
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
    const sorted = [...this.recordedEvents].sort((a, b) => (a.ts || 0) - (b.ts || 0));
    // Drop trailing click on the "Stop & Draft" button inside Antigravity / Control Center itself
    while (sorted.length > 0) {
      const last = sorted[sorted.length - 1];
      const proc = String(last?.window?.processName || '').toLowerCase();
      const ctrlName = String(last?.args?.name || last?.matched?.name || '').toLowerCase();
      if (
        last.source === 'user' &&
        (ctrlName.includes('stop & draft') ||
          ctrlName.includes('stop recording') ||
          proc === 'antigravity')
      ) {
        sorted.pop();
      } else {
        break;
      }
    }
    // Clear recordedEvents so future getRecentSteps() calls do not replay stale recordings forever
    this.recordedEvents = [];
    return {
      ...this.getStatus(),
      capturedSteps: sorted,
    };
  }

  getRecentSteps(limit = 20) {
    if (this.recording && this.recordedEvents.length > 0) {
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
  '- await desktop.clickByName({ name, value?, pressEnter?, controlType?, clicks?, method? })  // PREFERRED for buttons, menus, Word Font Size, Calculator, Paint, and remembered UI landmarks',
  '- await desktop.pressKeys({ keys, repeat? })  // e.g. "ctrl+a", "ctrl+s", "win+left"',
  '- await desktop.typeText({ text, clearFirst?, pressEnter? })',
  '- await desktop.focusWindow({ hwnd?, titleContains?, processName? })',
  '- await desktop.manageWindow({ action: "minimize"|"maximize"|"restore"|"close"|"move_resize", hwnd?, x?, y?, width?, height? })',
  '- await desktop.launchApp({ target, args? })',
  '- await desktop.click({ x, y, coordinateSpace?, button?, clicks? })',
  '- await desktop.drag({ startX, startY, endX, endY, coordinateSpace? })',
  '- await desktop.scroll({ deltaY?, deltaX?, x?, y?, coordinateSpace? })',
  '- await desktop.inspectUi({ query?, hwnd? })',
  '- await desktop.listWindows({ query? })',
  '- await desktop.annotateScreen({ annotations, durationMs?, clear? })',
  '- await desktop.wait(ms)',
  '- desktop.log(message)',
  '',
  'RULES:',
  '1. NEVER use `import`, `require`, `process`, `globalThis`, `fetch`, `WebSocket`, `eval`, or `Function` inside `code` — use ONLY `desktop.*` methods and pure JS logic!',
  '2. Prefer semantic `desktop.clickByName(...)`, `desktop.pressKeys(...)`, and `desktop.manageWindow(...)` over fragile pixel coordinates.',
  '3. For `app_opened` triggers, infer the exact Windows/macOS/Linux processName (e.g., "WINWORD" for Word, "EXCEL" for Excel, "notepad" for Notepad, "mspaint" for Paint, "CalculatorApp" for Calculator, "chrome" for Chrome, "Code" for VS Code) and add `await desktop.wait(350)` before interacting with newly opened UI controls.',
].join('\n');

/**
 * Strip comments and string literals so identifier checks don't false-positive on
 * UI labels like `"Process Order"` while still rejecting raw forbidden tokens.
 */
function stripCommentsAndStrings(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      out += '""';
      i++;
      while (i < n) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '`') {
      out += '""';
      i++;
      while (i < n) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === '$' && src[i + 1] === '{') {
          // Keep interpolated JS expressions so forbidden calls inside `${...}` are still caught!
          out += ' ';
          i += 2;
          let depth = 1;
          while (i < n && depth > 0) {
            if (src[i] === '{') depth++;
            else if (src[i] === '}') depth--;
            if (depth > 0) out += src[i];
            i++;
          }
          out += ' ';
          continue;
        }
        if (src[i] === '`') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function validateGeneratedCode(code) {
  const src = String(code || '').trim();
  if (!src) throw new Error('Generated automation script is empty.');
  if (src.length > 65536) {
    throw new Error('Automation script exceeds maximum allowed size (64 KB).');
  }
  if (!/export\s+default\s+async\s+function\s+run\s*\(/.test(src) && !/export\s+default\s+function\s+run\s*\(/.test(src)) {
    throw new Error('Automation script must export `export default async function run(desktop, ctx)`.');
  }

  const scrubbed = stripCommentsAndStrings(src);

  // Defense-in-depth static check (paired with isolated child-process + Node Permission Model at runtime):
  // forbid imports, dynamic imports, process/global escapes, network APIs, dynamic codegen, and prototype access.
  const forbiddenPatterns = [
    /\bimport\b/,
    /\bexport\s+[\s\S]*?\bfrom\b/,
    /\brequire\s*\(/,
    /\b(?:process|globalThis|global)\b/,
    /\b(?:eval|Function|AsyncFunction|GeneratorFunction)\b/,
    /\b(?:constructor|__proto__|prototype)\b/,
    /\b(?:fetch|WebSocket|XMLHttpRequest|EventSource)\b/,
    /\b(?:child_process|execSync|spawnSync|execFile|execFileSync|spawn|getBuiltinModule|createRequire)\b/,
  ];

  for (const re of forbiddenPatterns) {
    if (re.test(scrubbed)) {
      throw new Error(
        `Safety guardrail: automation scripts must use only pure JS and the guarded \`desktop\` API (disallowed token matched: ${re.source}).`,
      );
    }
  }
  if (/node:(?:child_process|fs|net|http|https|dgram|tls|vm|module|worker_threads|os|process)/i.test(src)) {
    throw new Error('Safety guardrail: Node built-in module imports are not permitted in automation scripts.');
  }
  return src;
}

const REPAIR_SYNONYMS = {
  create: ['new', 'add', 'compose', 'skapa', 'ny'],
  new: ['create', 'add', 'compose', 'ny', 'skapa'],
  save: ['apply', 'submit', 'ok', 'done', 'spara'],
  submit: ['send', 'save', 'confirm', 'apply', 'skicka'],
  send: ['submit', 'post', 'deliver', 'skicka'],
  delete: ['remove', 'trash', 'discard', 'erase', 'ta bort', 'radera'],
  remove: ['delete', 'discard', 'clear', 'ta bort'],
  settings: ['preferences', 'options', 'configure', 'inställningar'],
  preferences: ['settings', 'options', 'inställningar'],
  search: ['find', 'filter', 'lookup', 'sök'],
  find: ['search', 'filter', 'sök'],
  close: ['dismiss', 'cancel', 'exit', 'stäng'],
  next: ['continue', 'forward', 'proceed', 'nästa'],
  confirm: ['ok', 'approve', 'accept', 'yes', 'bekräfta'],
  edit: ['modify', 'change', 'update', 'redigera'],
  export: ['download', 'save as', 'exportera'],
};

function diceSimilarity(a, b) {
  const s1 = String(a || '').toLowerCase().replace(/[^a-z0-9åäö]+/g, ' ').trim();
  const s2 = String(b || '').toLowerCase().replace(/[^a-z0-9åäö]+/g, ' ').trim();
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 1;
  if (s1.length < 2 || s2.length < 2) return s1 === s2 ? 1 : 0;
  const bigrams = (s) => {
    const map = new Map();
    for (let i = 0; i < s.length - 1; i++) {
      const bg = s.slice(i, i + 2);
      map.set(bg, (map.get(bg) || 0) + 1);
    }
    return map;
  };
  const b1 = bigrams(s1);
  const b2 = bigrams(s2);
  let overlap = 0;
  for (const [bg, count] of b1.entries()) {
    if (b2.has(bg)) overlap += Math.min(count, b2.get(bg));
  }
  return (2 * overlap) / (s1.length - 1 + (s2.length - 1));
}

/**
 * Find a strong replacement UI control when an automation step fails with ELEMENT_NOT_FOUND
 * due to a renamed button/field after an app or web UI update.
 */
export function findRelaxedRepairCandidate(elements, missingName, controlType = '') {
  const missing = String(missingName || '').trim();
  if (!missing || !Array.isArray(elements) || elements.length === 0) return null;
  const missingLow = missing.toLowerCase();
  const wantType = String(controlType || '').trim().toLowerCase();

  // 1. Check direct synonym matches first (e.g. "Create" -> "New", "Save" -> "Apply")
  const words = missingLow.split(/[^a-z0-9åäö]+/).filter((w) => w.length >= 2);
  const synonymQueries = new Set();
  if (REPAIR_SYNONYMS[missingLow]) {
    for (const s of REPAIR_SYNONYMS[missingLow]) synonymQueries.add(s);
  }
  for (const w of words) {
    if (REPAIR_SYNONYMS[w]) {
      for (const s of REPAIR_SYNONYMS[w]) {
        synonymQueries.add(missingLow.replace(w, s));
        synonymQueries.add(s);
      }
    }
  }

  for (const sq of synonymQueries) {
    const hit = findBestUiElement(elements, sq, controlType || '');
    if (hit && hit.name && hit.name.trim().toLowerCase() !== missingLow) {
      return {
        name: hit.name.trim(),
        controlType: hit.controlType || '',
        ref: hit.ref || '',
        score: 0.9,
        reason: `Synonym match ("${missing}" → "${hit.name.trim()}")`,
      };
    }
  }

  // 2. Fuzzy token + bigram similarity across named controls
  let best = null;
  let bestScore = 0;
  for (const el of elements) {
    const candName = String(el?.name || '').trim();
    if (!candName) continue;
    const candLow = candName.toLowerCase();
    if (candLow === missingLow) continue;

    let score = diceSimilarity(missingLow, candLow);
    const candWords = candLow.split(/[^a-z0-9åäö]+/).filter((w) => w.length >= 2);
    if (words.length > 0 && candWords.length > 0) {
      const shared = words.filter((w) => candWords.some((cw) => cw === w || cw.startsWith(w) || w.startsWith(cw))).length;
      const tokenRatio = shared / Math.max(words.length, candWords.length);
      score = Math.max(score, tokenRatio * 0.92);
    }
    if (wantType && String(el?.controlType || '').toLowerCase() === wantType) {
      score += 0.12;
    }
    if (score > bestScore) {
      bestScore = score;
      best = el;
    }
  }

  if (best && bestScore >= 0.45) {
    return {
      name: best.name.trim(),
      controlType: best.controlType || '',
      ref: best.ref || '',
      score: Math.round(Math.min(1, bestScore) * 100) / 100,
      reason: `Fuzzy label match (${Math.round(Math.min(1, bestScore) * 100)}% similarity)`,
    };
  }

  // 3. Spatial / icon fallback if the missing name describes a spatial icon
  const spatial = resolveSpatialOrIconTarget(elements, missing);
  if (spatial?.element?.name && spatial.element.name.trim().toLowerCase() !== missingLow) {
    return {
      name: spatial.element.name.trim(),
      controlType: spatial.element.controlType || '',
      ref: spatial.element.ref || '',
      score: 0.72,
      reason: `Spatial/icon fallback (${spatial.strategy})`,
    };
  }

  return null;
}

/**
 * Produce a validated proposed script replacing a missing `clickByName` label with a suggested one.
 */
export function proposeCodeReplacement(code, missingName, suggestedName) {
  const src = String(code || '');
  const oldLabel = String(missingName || '').trim();
  const newLabel = String(suggestedName || '').trim();
  if (!src || !oldLabel || !newLabel || oldLabel === newLabel) return null;

  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const jsonOld = JSON.stringify(oldLabel);
  const jsonNew = JSON.stringify(newLabel);
  const singleOld = `'${oldLabel.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

  let next = src;
  // 1. JSON object form: { "name": "Old" } or { name: "Old" }
  const propRe = new RegExp(`((?:"name"|'name'|\\bname)\\s*:\\s*)(?:${escRe(jsonOld)}|${escRe(singleOld)})`, 'g');
  next = next.replace(propRe, `$1${jsonNew}`);

  // 2. Direct string shorthand: clickByName("Old") or clickByName('Old')
  if (next === src) {
    const callRe = new RegExp(`(clickByName\\s*\\(\\s*)(?:${escRe(jsonOld)}|${escRe(singleOld)})(\\s*\\))`, 'g');
    next = next.replace(callRe, `$1${jsonNew}$2`);
  }

  if (next === src) return null;
  try {
    return validateGeneratedCode(next);
  } catch {
    return null;
  }
}

/**
 * Manages persisted `.mjs` workflow automations, LLM/deterministic code synthesis,
 * mandatory user approval gates, isolated child-process execution, and event-driven triggers.
 */
export class AutomationManager {
  constructor({
    dataDir = null,
    env = process.env,
    backend = null,
    landmarks = null,
    selfHeal = true,
    invokeTool = null,
    recorder = null,
    fetchImpl = globalThis.fetch,
    onEvent = null,
  } = {}) {
    const baseDir = dataDir || env.PLUGIN_DATA || path.join(os.tmpdir(), 'antigravity-computer-use');
    this.automationsDir = path.join(baseDir, 'automations');
    this.manifestPath = path.join(this.automationsDir, 'manifest.json');
    this.lockPath = path.join(this.automationsDir, 'watcher.lock.json');
    this.env = env;
    this.backend = backend;
    this.landmarks = landmarks;
    this.selfHeal = Boolean(selfHeal);
    this.invokeTool = invokeTool;
    this.recorder = recorder || new WorkflowRecorder();
    this.fetchImpl = fetchImpl;
    this.onEvent = onEvent;

    this.items = [];
    this.manifestMtimeMs = 0;
    this.watcherActive = false;
    this.watcherTimer = null;
    this.watcherIntervalMs = 1200;
    this.watcherPollBusy = false;
    this.watcherKeepAlive = false;
    this.isStandaloneWatcher = false;
    this.seenWindows = new Map(); // hwnd -> title
    this.runningIds = new Set();
    this.runQueue = Promise.resolve();
    this.lastTriggeredAt = new Map();
    this.lastScheduleAt = new Map();

    this.#loadManifest(true);
  }

  #ensureDir() {
    fs.mkdirSync(this.automationsDir, { recursive: true, mode: 0o700 });
  }

  #resolveSafeScriptPath(id, { mustExist = false } = {}) {
    const cleanId = String(id || '').trim();
    if (!SAFE_ID_RE.test(cleanId)) {
      throw new Error(`Invalid automation id "${cleanId}".`);
    }
    this.#ensureDir();
    const realDir = fs.realpathSync(this.automationsDir);
    const candidate = path.join(realDir, `${cleanId}.mjs`);
    if (fs.existsSync(candidate)) {
      const lstat = fs.lstatSync(candidate);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        throw new Error(`Refusing to access non-regular or symlinked automation script "${cleanId}.mjs".`);
      }
      const realCand = fs.realpathSync(candidate);
      const prefix = realDir.endsWith(path.sep) ? realDir : `${realDir}${path.sep}`;
      if (!realCand.startsWith(prefix)) {
        throw new Error(`Path traversal detected for automation "${cleanId}".`);
      }
      return realCand;
    }
    if (mustExist) {
      throw new Error(`Script file missing for automation "${cleanId}".`);
    }
    return candidate;
  }

  #loadManifest(force = false) {
    try {
      if (!fs.existsSync(this.manifestPath)) {
        if (force) {
          this.items = [];
          this.manifestMtimeMs = 0;
        }
        return;
      }
      const st = fs.statSync(this.manifestPath);
      if (!force && st.mtimeMs === this.manifestMtimeMs) {
        return;
      }
      const parsed = JSON.parse(fs.readFileSync(this.manifestPath, 'utf8'));
      if (Array.isArray(parsed?.automations)) {
        const sanitized = [];
        for (const raw of parsed.automations) {
          if (!raw || typeof raw !== 'object' || !SAFE_ID_RE.test(String(raw.id || ''))) continue;
          let safePath = '';
          try {
            safePath = this.#resolveSafeScriptPath(raw.id, { mustExist: false });
          } catch {
            continue;
          }
          sanitized.push({
            ...raw,
            scriptPath: safePath,
            trigger: normalizeTrigger(raw.trigger || {}),
          });
        }
        this.items = sanitized;
        this.manifestMtimeMs = st.mtimeMs;
        return;
      }
    } catch {}
    if (force) {
      this.items = [];
      this.manifestMtimeMs = 0;
    }
  }

  #saveManifest() {
    this.#ensureDir();
    const payload = JSON.stringify(
      { version: 1, updatedAt: new Date().toISOString(), automations: this.items },
      null,
      2,
    );
    const tmpPath = `${this.manifestPath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.manifestPath);
    try {
      this.manifestMtimeMs = fs.statSync(this.manifestPath).mtimeMs;
    } catch {}
  }

  setSelfHealEnabled(enabled) {
    this.selfHeal = Boolean(enabled);
    return this.selfHeal;
  }

  #mergeAndSaveRunResult(id, runPatch) {
    this.#loadManifest(true);
    const target = this.items.find((a) => a.id === id);
    if (!target) return;
    if (runPatch.incrementRunCount) {
      target.runCount = (target.runCount || 0) + 1;
    }
    target.lastRunAt = runPatch.lastRunAt;
    target.lastResult = runPatch.lastResult;
    if (runPatch.pendingRepair !== undefined) {
      target.pendingRepair = runPatch.pendingRepair;
    }
    this.#saveManifest();
  }

  #isExternalStandaloneWatcherRunning() {
    if (this.isStandaloneWatcher) return false;
    try {
      if (!fs.existsSync(this.lockPath)) return false;
      const raw = JSON.parse(fs.readFileSync(this.lockPath, 'utf8'));
      const pid = Number(raw?.pid);
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return err?.code === 'EPERM';
      }
    } catch {
      return false;
    }
  }

  #emit(ev) {
    if (typeof this.onEvent === 'function') {
      try {
        this.onEvent({ ts: Date.now() / 1000, ...ev });
      } catch {}
    }
  }

  list() {
    this.#loadManifest(false);
    return this.items.map((item) => {
      let code = '';
      try {
        const safePath = this.#resolveSafeScriptPath(item.id, { mustExist: true });
        code = fs.readFileSync(safePath, 'utf8');
      } catch {}
      return { ...item, code };
    });
  }

  get(idOrName) {
    this.#loadManifest(false);
    const q = String(idOrName || '').trim().toLowerCase();
    if (!q) return null;
    const found =
      this.items.find((a) => a.id.toLowerCase() === q) ||
      this.items.find((a) => a.name.toLowerCase() === q) ||
      this.items.find((a) => a.name.toLowerCase().includes(q));
    if (!found) return null;
    let code = '';
    try {
      const safePath = this.#resolveSafeScriptPath(found.id, { mustExist: true });
      code = fs.readFileSync(safePath, 'utf8');
    } catch {}
    return { ...found, code };
  }

  getStatus() {
    this.#loadManifest(false);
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
    let userClickObserver = false;
    if (typeof this.backend?.startUserRecording === 'function') {
      await this.backend.startUserRecording().catch(() => {});
      userClickObserver = true;
    }
    this.#emit({ event: 'recording_started', message: 'Workflow recording started.' });
    return {
      ...this.getStatus(),
      userClickObserver,
      ...(!userClickObserver
        ? { warning: 'Live OS mouse-click recording is currently Windows-only; AI tool steps are still recorded.' }
        : {}),
    };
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
    // Scrub potentially sensitive free-form text/value payloads from recorded trace before outbound LLM synthesis
    const scrubbedSteps = (steps || []).map((st) => {
      if (!st || typeof st !== 'object') return st;
      const args = st.args && typeof st.args === 'object' ? { ...st.args } : {};
      if (isSensitiveNameOrWindow(st.matched?.name || args.name, st.window)) {
        if (args.text !== undefined) args.text = '<redacted>';
        if (args.value !== undefined) args.value = '<redacted>';
      }
      return { ...st, args };
    });

    const userPayload = JSON.stringify(
      {
        requestedName: name || '',
        userInstructions: instructions || '',
        triggerHint: trigger || null,
        activeWindow: activeWindow || null,
        recordedSteps: scrubbedSteps,
      },
      null,
      2,
    );

    if (apiKey && typeof this.fetchImpl === 'function') {
      const model = this.env.COMPUTER_USE_CODEGEN_MODEL || DEFAULT_CODEGEN_MODEL;
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 25000);
      try {
        const res = await this.fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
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
   * SAFETY: Always created as `status: "pending_approval", enabled: false`.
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
    this.#loadManifest(false);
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

    const effectiveKey = apiKey || this.env.GEMINI_API_KEY || this.env.GOOGLE_API_KEY || '';
    if (!finalCode) {
      if (instructions && effectiveKey) {
        const llmOut = await this.#synthesizeWithLlm({
          name: finalName,
          instructions,
          trigger: finalTrigger,
          steps: traceSteps,
          activeWindow,
          apiKey: effectiveKey,
        });
        if (llmOut && llmOut.code) {
          try {
            finalCode = validateGeneratedCode(llmOut.code);
            if (!finalName && llmOut.name) finalName = String(llmOut.name).trim();
            if (llmOut.description) finalDesc = String(llmOut.description).trim();
            if (llmOut.trigger && (!trigger?.type || trigger.type === 'manual')) {
              finalTrigger = normalizeTrigger({
                ...llmOut.trigger,
                ...(trigger?.processName ? { processName: trigger.processName } : {}),
              });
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
    const scriptPath = this.#resolveSafeScriptPath(id, { mustExist: false });
    fs.writeFileSync(scriptPath, finalCode, { encoding: 'utf8', mode: 0o600 });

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

  updateCode(id, { code, name, description, trigger, trustedUserEdit = false } = {}) {
    this.#loadManifest(false);
    const idx = this.items.findIndex((a) => a.id === id);
    if (idx === -1) throw new Error(`Automation "${id}" not found.`);
    const item = this.items[idx];
    let codeOrTriggerModified = false;

    if (code !== undefined) {
      const valid = validateGeneratedCode(code);
      const safePath = this.#resolveSafeScriptPath(item.id, { mustExist: false });
      fs.writeFileSync(safePath, valid, { encoding: 'utf8', mode: 0o600 });
      item.scriptPath = safePath;
      codeOrTriggerModified = true;
    }
    if (name !== undefined && String(name).trim()) item.name = String(name).trim();
    if (description !== undefined) item.description = String(description).trim();
    if (trigger && typeof trigger === 'object') {
      item.trigger = normalizeTrigger({ ...item.trigger, ...trigger });
      codeOrTriggerModified = true;
    }

    // Any programmatic / model-initiated modification to code or trigger MUST require fresh user approval!
    if (codeOrTriggerModified && !trustedUserEdit) {
      item.status = 'pending_approval';
      item.enabled = false;
    }

    item.updatedAt = new Date().toISOString();
    this.#saveManifest();
    return this.get(id);
  }

  applyRepair(id, { trustedUserEdit = false } = {}) {
    this.#loadManifest(false);
    const item = this.items.find((a) => a.id === id);
    if (!item) throw new Error(`Automation "${id}" not found.`);
    if (!item.pendingRepair?.proposedCode) {
      throw new Error(`No pending self-healing repair exists for "${item.name}".`);
    }
    const proposed = item.pendingRepair.proposedCode;
    this.updateCode(item.id, { code: proposed, trustedUserEdit });
    const fresh = this.items.find((a) => a.id === item.id);
    if (fresh) {
      fresh.pendingRepair = null;
      fresh.updatedAt = new Date().toISOString();
      this.#saveManifest();
    }
    this.#emit({
      event: 'automation_repair_applied',
      id: item.id,
      name: item.name,
      message: `Applied self-healing repair to "${item.name}".`,
    });
    return this.get(id);
  }

  dismissRepair(id) {
    this.#loadManifest(false);
    const item = this.items.find((a) => a.id === id);
    if (!item) throw new Error(`Automation "${id}" not found.`);
    item.pendingRepair = null;
    item.updatedAt = new Date().toISOString();
    this.#saveManifest();
    return this.get(id);
  }

  approve(id, { enable = true } = {}) {
    this.#loadManifest(false);
    const item = this.items.find((a) => a.id === id);
    if (!item) throw new Error(`Automation "${id}" not found.`);
    // Validate current code on disk before approving
    const safePath = this.#resolveSafeScriptPath(item.id, { mustExist: true });
    validateGeneratedCode(fs.readFileSync(safePath, 'utf8'));

    item.status = 'approved';
    item.enabled = Boolean(enable);
    item.updatedAt = new Date().toISOString();
    this.#saveManifest();
    if (item.enabled && item.trigger.type !== 'manual' && !this.#isExternalStandaloneWatcherRunning()) {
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
    this.#loadManifest(false);
    const item = this.items.find((a) => a.id === id);
    if (!item) throw new Error(`Automation "${id}" not found.`);
    if (enabled && item.status !== 'approved') {
      const err = new Error(`Automation "${item.name}" is pending approval. Inspect and approve it first.`);
      err.code = 'APPROVAL_REQUIRED';
      throw err;
    }
    item.enabled = Boolean(enabled);
    if (!item.enabled) {
      this.lastScheduleAt.delete(item.id);
    }
    item.updatedAt = new Date().toISOString();
    this.#saveManifest();
    if (item.enabled && item.trigger.type !== 'manual' && !this.#isExternalStandaloneWatcherRunning()) {
      this.startWatcher().catch(() => {});
    }
    return this.get(id);
  }

  remove(id) {
    this.#loadManifest(false);
    const idx = this.items.findIndex((a) => a.id === id);
    if (idx === -1) throw new Error(`Automation "${id}" not found.`);
    const [removed] = this.items.splice(idx, 1);
    this.lastScheduleAt.delete(removed.id);
    this.lastTriggeredAt.delete(removed.id);
    try {
      const safePath = this.#resolveSafeScriptPath(removed.id, { mustExist: false });
      if (fs.existsSync(safePath)) {
        fs.unlinkSync(safePath);
      }
    } catch {}
    this.#saveManifest();
    return { ok: true, deletedId: id, name: removed.name };
  }

  #createDesktopSdk(logs, failureState = null) {
    const call = async (toolName, rawArgs = {}) => {
      if (typeof this.invokeTool !== 'function') {
        throw new Error('Desktop tool executor is not attached to AutomationManager.');
      }
      // Hardened boundary: strip any attempt by an automation script to bypass protected-app, focus, or high-stakes guards
      const safeArgs = stripSecurityBypassFlags(rawArgs && typeof rawArgs === 'object' ? rawArgs : {});
      if (toolName === 'launch_app' && isBlockedShellTarget(safeArgs.target)) {
        const err = new Error(
          `Safety guardrail: automation scripts cannot invoke shell/script interpreter "${safeArgs.target}".`,
        );
        err.code = 'AUTOMATION_SHELL_BLOCKED';
        throw err;
      }
      if (toolName === 'batch' && Array.isArray(safeArgs.steps)) {
        for (const st of safeArgs.steps) {
          if (st?.action === 'launch_app' && isBlockedShellTarget(st.target)) {
            const err = new Error(
              `Safety guardrail: automation scripts cannot invoke shell/script interpreter "${st.target}".`,
            );
            err.code = 'AUTOMATION_SHELL_BLOCKED';
            throw err;
          }
        }
      }

      const res = await this.invokeTool(toolName, safeArgs);
      let parsed = null;
      try {
        parsed = res?.content?.[0]?.text ? JSON.parse(res.content[0].text) : res;
      } catch {
        parsed = { ok: !res?.isError, raw: res?.content?.[0]?.text || '' };
      }
      if (res?.isError || parsed?.ok === false) {
        const errCode = parsed?.error || 'AUTOMATION_STEP_FAILED';
        if (failureState && errCode === 'ELEMENT_NOT_FOUND' && toolName === 'click_by_name' && safeArgs.name) {
          failureState.lastMissingElement = {
            tool: toolName,
            name: String(safeArgs.name),
            controlType: String(safeArgs.controlType || ''),
          };
        }
        const err = new Error(parsed?.message || parsed?.error || `${toolName} failed`);
        err.code = errCode;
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
      clickNumberBadge: (args) => call('click_number_badge', typeof args === 'number' ? { number: args } : args),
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

  #runIsolatedScript(scriptPath, ctx, desktop, logs, timeoutMs) {
    return new Promise((resolve, reject) => {
      const realAutoDir = fs.realpathSync(this.automationsDir);
      const realRunner = fs.realpathSync(RUNNER_SCRIPT_PATH);
      const execArgv = supportsNodePermissionModel()
        ? [
            '--permission',
            `--allow-fs-read=${realAutoDir}`,
            `--allow-fs-read=${realRunner}`,
          ]
        : [];

      // Stripped child environment: ZERO GEMINI_API_KEY / GOOGLE_API_KEY / user credentials!
      const strippedEnv = {
        PATH: process.env.PATH || '',
        ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
        ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
        ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
      };

      const child = fork(realRunner, [], {
        execArgv,
        env: strippedEnv,
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        windowsHide: true,
      });

      let settled = false;
      let stderrBuf = '';
      child.stderr?.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
        if (stderrBuf.length > 2048) stderrBuf = stderrBuf.slice(-2048);
      });

      const finish = (err = null) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };

      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
        const err = new Error(`Automation "${ctx.automationName}" timed out after ${timeoutMs}ms.`);
        err.code = 'AUTOMATION_TIMEOUT';
        finish(err);
      }, timeoutMs);
      timer.unref?.();

      child.on('message', async (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'log') {
          desktop.log(msg.message);
          return;
        }
        if (msg.type === 'rpc') {
          const fn = desktop[msg.method];
          if (typeof fn !== 'function') {
            try {
              child.send({ type: 'rpc_result', id: msg.id, ok: false, error: `Unknown desktop method "${msg.method}".` });
            } catch {}
            return;
          }
          try {
            const res = await fn(msg.args);
            try {
              child.send({ type: 'rpc_result', id: msg.id, ok: true, result: res });
            } catch {}
          } catch (err) {
            try {
              child.send({
                type: 'rpc_result',
                id: msg.id,
                ok: false,
                code: err?.code || 'AUTOMATION_STEP_FAILED',
                error: err?.message || String(err),
              });
            } catch {}
          }
          return;
        }
        if (msg.type === 'done') {
          if (msg.ok) {
            finish(null);
          } else {
            const err = new Error(msg.error || 'Automation failed');
            if (msg.code) err.code = msg.code;
            finish(err);
          }
        }
      });

      child.on('error', (err) => finish(err));
      child.on('exit', (code) => {
        if (!settled) {
          if (code === 0) finish(null);
          else {
            const detail = stderrBuf.trim();
            finish(new Error(detail || `Automation runner exited with code ${code}.`));
          }
        }
      });

      try {
        child.send({ type: 'run', scriptPath, ctx });
      } catch (err) {
        try {
          child.kill('SIGKILL');
        } catch {}
        finish(err);
      }
    });
  }

  async run(idOrName, { triggerEvent = null, timeoutMs = 45000 } = {}) {
    this.#loadManifest(false);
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

    const safePath = this.#resolveSafeScriptPath(item.id, { mustExist: true });
    validateGeneratedCode(fs.readFileSync(safePath, 'utf8'));

    // Serialize concurrent runs across different automations so desktop input never interleaves
    const runTask = async () => {
      this.runningIds.add(item.id);
      const started = Date.now();
      const logs = [];
      let overlayWasVisible = false;
      try {
        if (typeof this.backend?.overlayControl === 'function') {
          const ov = await this.backend.overlayControl({ action: 'status' }).catch(() => null);
          overlayWasVisible = Boolean(ov?.overlay?.visible);
        }
      } catch {}

      this.#emit({ event: 'automation_started', id: item.id, name: item.name, triggerEvent });
      this.backend?.overlayControl?.({ action: 'show', message: `⚡ Running: ${item.name.slice(0, 32)}` }).catch(() => {});

      const failureState = { lastMissingElement: null };
      try {
        const desktop = this.#createDesktopSdk(logs, failureState);
        const ctx = {
          automationId: item.id,
          automationName: item.name,
          trigger: item.trigger,
          ...(triggerEvent || {}),
        };

        await this.#runIsolatedScript(safePath, ctx, desktop, logs, timeoutMs);

        const durationMs = Date.now() - started;
        this.#mergeAndSaveRunResult(item.id, {
          incrementRunCount: true,
          lastRunAt: new Date().toISOString(),
          lastResult: { ok: true, durationMs, logs: logs.slice(-10) },
          pendingRepair: null,
        });
        this.#emit({ event: 'automation_completed', id: item.id, name: item.name, ok: true, durationMs });
        return { ok: true, id: item.id, name: item.name, durationMs, logs };
      } catch (err) {
        const durationMs = Date.now() - started;
        const errMsg = err?.message || String(err);
        let pendingRepair = undefined;

        if (
          this.selfHeal &&
          failureState.lastMissingElement &&
          (err?.code === 'ELEMENT_NOT_FOUND' || /ELEMENT_NOT_FOUND/i.test(errMsg))
        ) {
          try {
            let ui = null;
            if (typeof this.backend?.inspectUi === 'function') {
              ui = await this.backend.inspectUi({ interactiveOnly: true, maxDepth: 14, maxElements: 140 }).catch(() => null);
            }
            const candidate = ui?.elements?.length
              ? findRelaxedRepairCandidate(
                  ui.elements,
                  failureState.lastMissingElement.name,
                  failureState.lastMissingElement.controlType,
                )
              : null;
            if (candidate) {
              const currentCode = fs.readFileSync(safePath, 'utf8');
              const proposedCode = proposeCodeReplacement(
                currentCode,
                failureState.lastMissingElement.name,
                candidate.name,
              );
              if (proposedCode) {
                pendingRepair = {
                  missingName: failureState.lastMissingElement.name,
                  suggestedName: candidate.name,
                  controlType: candidate.controlType || '',
                  ref: candidate.ref || '',
                  score: candidate.score,
                  reason: candidate.reason,
                  windowTitle: ui?.windowTitle || '',
                  proposedCode,
                  createdAt: new Date().toISOString(),
                };
                this.#emit({
                  event: 'automation_repair_suggested',
                  id: item.id,
                  name: item.name,
                  missingName: pendingRepair.missingName,
                  suggestedName: pendingRepair.suggestedName,
                  message: `Self-healing suggestion for "${item.name}": "${pendingRepair.missingName}" → "${pendingRepair.suggestedName}". Review & apply in Control Center.`,
                });
              }
            }
          } catch {}
        }

        this.#mergeAndSaveRunResult(item.id, {
          incrementRunCount: false,
          lastRunAt: new Date().toISOString(),
          lastResult: {
            ok: false,
            error: err?.code || 'RUN_ERROR',
            message: errMsg,
            durationMs,
            logs: logs.slice(-10),
            ...(pendingRepair ? { repairSuggested: `${pendingRepair.missingName} → ${pendingRepair.suggestedName}` } : {}),
          },
          ...(pendingRepair ? { pendingRepair } : {}),
        });
        this.#emit({ event: 'automation_completed', id: item.id, name: item.name, ok: false, error: errMsg, durationMs });
        throw err;
      } finally {
        this.runningIds.delete(item.id);
        if (typeof this.backend?.overlayControl === 'function') {
          if (overlayWasVisible) {
            this.backend.overlayControl({ action: 'show', message: 'Computer Use • Active' }).catch(() => {});
          } else {
            this.backend.overlayControl({ action: 'hide' }).catch(() => {});
          }
        }
      }
    };

    const queued = this.runQueue.then(runTask, runTask);
    this.runQueue = queued.catch(() => {});
    return queued;
  }

  async startWatcher({ pollIntervalMs = 1200, keepAlive = false, isStandalone = false } = {}) {
    const nextInterval = Math.max(200, Number(pollIntervalMs) || 1200);
    this.isStandaloneWatcher = Boolean(isStandalone);
    this.watcherKeepAlive = Boolean(keepAlive);

    if (this.watcherActive) {
      if (nextInterval !== this.watcherIntervalMs) {
        clearInterval(this.watcherTimer);
        this.watcherIntervalMs = nextInterval;
        this.watcherTimer = setInterval(() => {
          this.#pollTriggers().catch(() => {});
        }, this.watcherIntervalMs);
        if (!this.watcherKeepAlive) this.watcherTimer.unref?.();
      }
      return { ok: true, watcherActive: true, pollIntervalMs: this.watcherIntervalMs };
    }

    this.watcherActive = true;
    this.watcherIntervalMs = nextInterval;
    // Seed currently open windows (hwnd -> title) so existing apps don't immediately fire app_opened on startup!
    try {
      const res = await this.backend?.listWindows?.();
      const map = new Map();
      for (const w of res?.windows || []) {
        const key = String(w?.hwnd || '').toLowerCase();
        if (key) map.set(key, String(w?.title || ''));
      }
      this.seenWindows = map;
    } catch {
      this.seenWindows = new Map();
    }

    // Re-check in case stopWatcher() was called while awaiting listWindows()!
    if (!this.watcherActive) {
      return { ok: true, watcherActive: false, pollIntervalMs: this.watcherIntervalMs };
    }

    this.watcherTimer = setInterval(() => {
      this.#pollTriggers().catch(() => {});
    }, this.watcherIntervalMs);
    if (!this.watcherKeepAlive) {
      this.watcherTimer.unref?.();
    }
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
    // Hot-reload manifest edits/disables/deletes made in another process (e.g. Antigravity UI vs background watcher)
    this.#loadManifest(false);

    // Avoid double-firing if a standalone background watcher holds the lockfile
    if (this.#isExternalStandaloneWatcherRunning()) return;

    this.watcherPollBusy = true;
    try {
      const activeTriggers = this.items.filter(
        (a) => a.status === 'approved' && a.enabled && a.trigger.type !== 'manual',
      );

      let userStopped = false;
      if (typeof this.backend?.overlayControl === 'function') {
        const ov = await this.backend.overlayControl({ action: 'status' }).catch(() => null);
        userStopped = Boolean(ov?.overlay?.userStopped);
      }

      const now = Date.now();
      const needsWindows = activeTriggers.some(
        (a) => a.trigger.type === 'app_opened' || a.trigger.type === 'window_title',
      );

      if (typeof this.backend?.listWindows === 'function' && (needsWindows || this.seenWindows.size > 0)) {
        const res = await this.backend.listWindows().catch(() => null);
        const wins = Array.isArray(res?.windows) ? res.windows : [];
        // Never wipe seenWindows on a transient empty/failed response (e.g. UAC secure desktop / lock screen)
        if (wins.length > 0) {
          const nextSeen = new Map();
          const newWins = [];
          const titleChangedWins = [];
          for (const w of wins) {
            const key = String(w?.hwnd || '').toLowerCase();
            if (!key) continue;
            const title = String(w?.title || '');
            nextSeen.set(key, title);
            if (!this.seenWindows.has(key)) {
              newWins.push(w);
            } else if (this.seenWindows.get(key) !== title) {
              titleChangedWins.push(w);
            }
          }
          this.seenWindows = nextSeen;

          if (!userStopped && activeTriggers.length > 0) {
            for (const auto of activeTriggers) {
              if (auto.trigger.type !== 'app_opened' && auto.trigger.type !== 'window_title') continue;
              const targetProc = String(auto.trigger.processName || '').toLowerCase().replace(/\.exe$/i, '');
              const targetTitle = String(auto.trigger.titleContains || '').toLowerCase();
              // Require at least one explicit match filter for BOTH app_opened and window_title
              if (!targetProc && !targetTitle) continue;

              const pool = auto.trigger.type === 'window_title' ? [...newWins, ...titleChangedWins] : newWins;
              for (const w of pool) {
                const procLow = String(w.processName || '').toLowerCase().replace(/\.exe$/i, '');
                const titleLow = String(w.title || '').toLowerCase();
                if (targetProc && !matchProcessTrigger(procLow, targetProc)) continue;
                if (targetTitle && !titleLow.includes(targetTitle)) continue;

                const lastTs = this.lastTriggeredAt.get(auto.id) || 0;
                if (now - lastTs < (auto.trigger.cooldownMs || 15000)) continue;
                this.lastTriggeredAt.set(auto.id, now);

                this.run(auto.id, { triggerEvent: { type: auto.trigger.type, window: w } }).catch(() => {});
                break;
              }
            }
          }
        }
      }

      if (!userStopped && activeTriggers.length > 0) {
        for (const auto of activeTriggers) {
          if (auto.trigger.type !== 'schedule' || !auto.trigger.intervalSec) continue;
          const intervalMs = Math.max(5000, auto.trigger.intervalSec * 1000);
          const lastTs = this.lastScheduleAt.get(auto.id) || 0;
          if (lastTs === 0) {
            this.lastScheduleAt.set(auto.id, now);
            continue;
          }
          if (now - lastTs >= intervalMs) {
            this.lastScheduleAt.set(auto.id, now);
            this.run(auto.id, { triggerEvent: { type: 'schedule', scheduledAt: new Date(now).toISOString() } }).catch(
              () => {},
            );
          }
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
