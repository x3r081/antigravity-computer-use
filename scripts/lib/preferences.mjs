import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const INTERACTION_MODES = ['action', 'guidance'];
export const ACTION_SPEEDS = ['deliberate', 'balanced', 'fast'];
export const ACTION_SPEED_DELAYS = {
  deliberate: 320,
  balanced: 80,
  fast: 0,
};
export const DEFAULT_SUMMON_HOTKEY = 'Ctrl+Alt+Shift+Space';

const MODIFIER_ALIASES = {
  ctrl: 'Ctrl',
  control: 'Ctrl',
  lctrl: 'Ctrl',
  rctrl: 'Ctrl',
  alt: 'Alt',
  option: 'Alt',
  lalt: 'Alt',
  ralt: 'Alt',
  shift: 'Shift',
  lshift: 'Shift',
  rshift: 'Shift',
  win: 'Win',
  meta: 'Win',
  super: 'Win',
  cmd: 'Win',
  command: 'Win',
};

const MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift', 'Win'];
const WIN32_MOD_BITS = {
  Alt: 0x0001,
  Ctrl: 0x0002,
  Shift: 0x0004,
  Win: 0x0008,
};

const SPECIAL_KEY_VK = {
  space: { label: 'Space', vk: 0x20 },
  spacebar: { label: 'Space', vk: 0x20 },
  tab: { label: 'Tab', vk: 0x09 },
  enter: { label: 'Enter', vk: 0x0d },
  return: { label: 'Enter', vk: 0x0d },
  esc: { label: 'Esc', vk: 0x1b },
  escape: { label: 'Esc', vk: 0x1b },
  backspace: { label: 'Backspace', vk: 0x08 },
  delete: { label: 'Delete', vk: 0x2e },
  del: { label: 'Delete', vk: 0x2e },
  insert: { label: 'Insert', vk: 0x2d },
  home: { label: 'Home', vk: 0x24 },
  end: { label: 'End', vk: 0x23 },
  pageup: { label: 'PageUp', vk: 0x21 },
  pagedown: { label: 'PageDown', vk: 0x22 },
  up: { label: 'Up', vk: 0x26 },
  down: { label: 'Down', vk: 0x28 },
  left: { label: 'Left', vk: 0x25 },
  right: { label: 'Right', vk: 0x27 },
  backtick: { label: '`', vk: 0xc0 },
  '`': { label: '`', vk: 0xc0 },
};

for (let i = 1; i <= 12; i++) {
  SPECIAL_KEY_VK[`f${i}`] = { label: `F${i}`, vk: 0x6f + i };
}

/**
 * Known OS, IDE, browser, and popular desktop launcher shortcuts to warn users
 * before registering a colliding global shortcut.
 */
const KNOWN_SHORTCUT_COLLISIONS = {
  'ctrl+alt+esc': {
    severity: 'error',
    reason: 'Reserved by Computer Use as the global emergency Stop hotkey.',
  },
  'ctrl+alt+delete': {
    severity: 'error',
    reason: 'Reserved by Windows security attention sequence (SAS).',
  },
  'ctrl+shift+esc': {
    severity: 'error',
    reason: 'Reserved by Windows Task Manager.',
  },
  'alt+f4': {
    severity: 'error',
    reason: 'Reserved by Windows to close the active window.',
  },
  'alt+tab': {
    severity: 'error',
    reason: 'Reserved by OS window switcher.',
  },
  'win+l': {
    severity: 'error',
    reason: 'Reserved by Windows Lock Screen.',
  },
  'ctrl+alt+space': {
    severity: 'warn',
    reason: 'Frequently claimed by Windows launchers, PowerToys, or remote desktop utilities — check live OS status if it reports In Use.',
  },
  'ctrl+space': {
    severity: 'warn',
    reason: 'Collides with OpenAI ChatGPT / Skydive launcher, VS Code IntelliSense, and Windows IME toggle.',
  },
  'alt+space': {
    severity: 'warn',
    reason: 'Collides with Windows System Window Menu, PowerToys Run, and Spotlight/Raycast/Alfred.',
  },
  'win+space': {
    severity: 'warn',
    reason: 'Collides with Windows keyboard layout switcher / macOS Spotlight.',
  },
  'ctrl+shift+space': {
    severity: 'warn',
    reason: 'Collides with VS Code, Antigravity, and JetBrains parameter hints.',
  },
  'win+d': { severity: 'warn', reason: 'Collides with Windows Show Desktop.' },
  'win+r': { severity: 'warn', reason: 'Collides with Windows Run dialog.' },
  'win+e': { severity: 'warn', reason: 'Collides with Windows File Explorer.' },
  'win+v': { severity: 'warn', reason: 'Collides with Windows Clipboard History.' },
  'win+s': { severity: 'warn', reason: 'Collides with Windows Search.' },
  'win+shift+s': { severity: 'warn', reason: 'Collides with Windows Snipping Tool.' },
  'ctrl+shift+p': { severity: 'warn', reason: 'Collides with VS Code / Antigravity Command Palette.' },
  'ctrl+shift+i': { severity: 'warn', reason: 'Collides with Chrome / Edge / Electron DevTools.' },
  'ctrl+shift+c': { severity: 'warn', reason: 'Collides with DevTools Inspect Element and terminal copy.' },
  'ctrl+shift+f': { severity: 'warn', reason: 'Collides with VS Code / Antigravity Search in Files.' },
  'ctrl+shift+n': { severity: 'warn', reason: 'Collides with Chrome Incognito / new window shortcuts.' },
  'ctrl+shift+t': { severity: 'warn', reason: 'Collides with browser Reopen Closed Tab.' },
  'alt+shift+tab': { severity: 'warn', reason: 'Collides with reverse OS window switching.' },
  'ctrl+alt+tab': { severity: 'warn', reason: 'Collides with Windows persistent Task Switcher.' },
};

const COMMON_SINGLE_MOD_LETTERS = new Set([
  'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'k', 'l', 'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z',
]);

const ALTGR_INTL_KEYS = new Set(['2', '3', '4', '5', '7', '8', '9', '0', 'e', 'm', 'q']);

export function normalizeInteractionMode(mode) {
  const m = String(mode || 'action').trim().toLowerCase();
  if (m === 'guidance' || m === 'guide' || m === 'coach' || m === 'read_only' || m === 'teach') {
    return 'guidance';
  }
  return 'action';
}

export function normalizeActionSpeed(speed) {
  const s = String(speed || 'fast').trim().toLowerCase();
  if (s === 'deliberate' || s === 'slow' || s === 'careful' || s === 'audit') return 'deliberate';
  if (s === 'balanced' || s === 'normal' || s === 'medium') return 'balanced';
  return 'fast';
}

/**
 * Parse, normalize, and collision-check a global desktop shortcut string (e.g. "Ctrl+Alt+Space").
 * Returns Win32 RegisterHotKey metadata plus collision warnings if the shortcut overlaps OS or app bindings.
 */
export function validateShortcut(rawShortcut) {
  const raw = String(rawShortcut ?? '').trim();
  if (!raw) {
    const msg = 'Enter a shortcut with at least one modifier key (e.g. Ctrl+Alt+Space).';
    return {
      ok: false,
      valid: false,
      disabled: false,
      normalized: '',
      modifiers: [],
      key: '',
      fsModifiers: 0,
      vk: 0,
      win32: null,
      severity: 'error',
      warnings: [],
      errors: [msg],
      error: msg,
    };
  }
  if (raw.toLowerCase() === 'none' || raw.toLowerCase() === 'off' || raw.toLowerCase() === 'disabled') {
    return {
      ok: true,
      valid: true,
      disabled: true,
      normalized: '',
      modifiers: [],
      key: '',
      fsModifiers: 0,
      vk: 0,
      win32: null,
      severity: 'ok',
      warnings: [],
      errors: [],
      error: null,
    };
  }

  const tokens = raw
    .split(/\+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    const msg = 'Shortcut is empty.';
    return {
      ok: false,
      valid: false,
      disabled: false,
      normalized: '',
      modifiers: [],
      key: '',
      fsModifiers: 0,
      vk: 0,
      win32: null,
      severity: 'error',
      warnings: [],
      errors: [msg],
      error: msg,
    };
  }

  const modSet = new Set();
  const keys = [];
  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (MODIFIER_ALIASES[low]) {
      modSet.add(MODIFIER_ALIASES[low]);
    } else {
      keys.push(tok);
    }
  }

  if (modSet.size === 0) {
    const msg = 'Global shortcuts must include at least one modifier key (Ctrl, Alt, Shift, or Win) so normal typing is not hijacked.';
    return {
      ok: false,
      valid: false,
      disabled: false,
      normalized: '',
      modifiers: [],
      key: keys[0] || '',
      fsModifiers: 0,
      vk: 0,
      win32: null,
      severity: 'error',
      warnings: [],
      errors: [msg],
      error: msg,
    };
  }
  if (keys.length !== 1) {
    const msg =
      keys.length === 0
        ? 'Global shortcut needs a main key in addition to modifiers (e.g. Ctrl+Alt+Space).'
        : `Global shortcut must have exactly one non-modifier key (got: ${keys.join(', ')}).`;
    return {
      ok: false,
      valid: false,
      disabled: false,
      normalized: '',
      modifiers: MODIFIER_ORDER.filter((m) => modSet.has(m)),
      key: '',
      fsModifiers: 0,
      vk: 0,
      win32: null,
      severity: 'error',
      warnings: [],
      errors: [msg],
      error: msg,
    };
  }

  const keyRaw = keys[0];
  const keyLow = keyRaw.toLowerCase();
  let keyLabel = '';
  let vk = 0;

  if (SPECIAL_KEY_VK[keyLow]) {
    keyLabel = SPECIAL_KEY_VK[keyLow].label;
    vk = SPECIAL_KEY_VK[keyLow].vk;
  } else if (/^[a-z]$/i.test(keyRaw)) {
    keyLabel = keyRaw.toUpperCase();
    vk = keyLabel.charCodeAt(0);
  } else if (/^[0-9]$/.test(keyRaw)) {
    keyLabel = keyRaw;
    vk = keyRaw.charCodeAt(0);
  } else {
    const msg = `Unsupported shortcut key "${keyRaw}". Use Space, A-Z, 0-9, F1-F12, Tab, Enter, Backtick, or Arrow keys.`;
    return {
      ok: false,
      valid: false,
      disabled: false,
      normalized: '',
      modifiers: MODIFIER_ORDER.filter((m) => modSet.has(m)),
      key: keyRaw,
      fsModifiers: 0,
      vk: 0,
      win32: null,
      severity: 'error',
      warnings: [],
      errors: [msg],
      error: msg,
    };
  }

  const modifiers = MODIFIER_ORDER.filter((m) => modSet.has(m));
  const normalized = [...modifiers, keyLabel].join('+');
  const canonicalLower = normalized.toLowerCase();

  let fsModifiers = 0x4000; // MOD_NOREPEAT
  for (const m of modifiers) {
    fsModifiers |= WIN32_MOD_BITS[m] || 0;
  }

  const warnings = [];
  let severity = 'ok';
  let error = null;

  const known = KNOWN_SHORTCUT_COLLISIONS[canonicalLower];
  if (known) {
    if (known.severity === 'error') {
      const msg = `${normalized} cannot be used: ${known.reason}`;
      return {
        ok: false,
        valid: false,
        disabled: false,
        normalized,
        modifiers,
        key: keyLabel,
        fsModifiers,
        vk,
        win32: { fsModifiers, vk },
        severity: 'error',
        warnings: [known.reason],
        errors: [msg],
        error: msg,
      };
    }
    warnings.push(`${normalized}: ${known.reason}`);
    severity = 'warn';
  }

  if (modifiers.length === 1 && modifiers[0] === 'Shift') {
    const msg = `${normalized} uses only Shift, which breaks normal typing. Add Ctrl or Alt (e.g. Ctrl+Alt+Space).`;
    return {
      ok: false,
      valid: false,
      disabled: false,
      normalized,
      modifiers,
      key: keyLabel,
      fsModifiers,
      vk,
      win32: { fsModifiers, vk },
      severity: 'error',
      warnings: ['Shift alone conflicts with typing uppercase characters.'],
      errors: [msg],
      error: msg,
    };
  }

  if (modifiers.length === 1 && (modifiers[0] === 'Ctrl' || modifiers[0] === 'Alt') && COMMON_SINGLE_MOD_LETTERS.has(keyLow)) {
    warnings.push(
      `${normalized} uses a single modifier with a letter key, which commonly collides with shortcuts inside active apps (prefer a 2-modifier combo like Ctrl+Alt+Space or Ctrl+Alt+N).`,
    );
    severity = 'warn';
  }

  if (modifiers.length === 2 && modifiers[0] === 'Ctrl' && modifiers[1] === 'Alt' && ALTGR_INTL_KEYS.has(keyLow)) {
    warnings.push(
      `${normalized} collides with AltGr characters (@, €, {, [, ], }, µ) on European/Nordic keyboards. Prefer Ctrl+Alt+Shift+Space or Ctrl+Alt+Shift+<Key>.`,
    );
    severity = 'warn';
  }

  if (modifiers.includes('Win') && !known) {
    warnings.push(
      `${normalized} uses the Win key, which Windows frequently reserves for system shortcuts — test registration or prefer Ctrl+Alt+<key>.`,
    );
    severity = 'warn';
  }

  return {
    ok: true,
    valid: true,
    disabled: false,
    normalized,
    modifiers,
    key: keyLabel,
    fsModifiers,
    vk,
    win32: { fsModifiers, vk },
    severity,
    warnings,
    errors: [],
    error,
  };
}

function normalizeAppPatternList(input) {
  if (Array.isArray(input)) {
    return [...new Set(input.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean))].slice(0, 50);
  }
  if (typeof input === 'string') {
    return [
      ...new Set(
        input
          .split(/[\n,;]+/)
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      ),
    ].slice(0, 50);
  }
  return [];
}

/**
 * Persistent user preferences stored under `${PLUGIN_DATA}/preferences.json`.
 */
export class PreferencesStore {
  constructor({ dataDir = null, env = process.env } = {}) {
    this.dataDir = dataDir || env.PLUGIN_DATA || path.join(os.tmpdir(), 'antigravity-computer-use');
    this.filePath = path.join(this.dataDir, 'preferences.json');
    this.prefs = this.#defaults(env);
    this.#load();
  }

  #defaults(env = process.env) {
    const rawHotkey = env.COMPUTER_USE_SUMMON_HOTKEY !== undefined
      ? String(env.COMPUTER_USE_SUMMON_HOTKEY)
      : DEFAULT_SUMMON_HOTKEY;
    const checked = validateShortcut(rawHotkey);
    return {
      interactionMode: normalizeInteractionMode(env.COMPUTER_USE_MODE || 'action'),
      actionSpeed: normalizeActionSpeed(env.COMPUTER_USE_ACTION_SPEED || 'fast'),
      summonHotkey: checked.valid ? checked.normalized : DEFAULT_SUMMON_HOTKEY,
      customInstructions: String(env.COMPUTER_USE_CUSTOM_INSTRUCTIONS || '').trim().slice(0, 4000),
      highStakesConfirm: String(env.COMPUTER_USE_HIGH_STAKES_CONFIRM ?? 'true').toLowerCase() !== 'false',
      allowedApps: normalizeAppPatternList(env.COMPUTER_USE_ALLOWED_APPS || ''),
      blockedApps: normalizeAppPatternList(env.COMPUTER_USE_BLOCKED_APPS || ''),
      selfHealAutomations: String(env.COMPUTER_USE_SELF_HEAL ?? 'true').toLowerCase() !== 'false',
      updatedAt: null,
    };
  }

  #load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return;
      if (parsed.interactionMode !== undefined) {
        this.prefs.interactionMode = normalizeInteractionMode(parsed.interactionMode);
      }
      if (parsed.actionSpeed !== undefined) {
        this.prefs.actionSpeed = normalizeActionSpeed(parsed.actionSpeed);
      }
      if (parsed.summonHotkey !== undefined) {
        const chk = validateShortcut(parsed.summonHotkey);
        if (chk.valid) this.prefs.summonHotkey = chk.normalized;
      }
      if (typeof parsed.customInstructions === 'string') {
        this.prefs.customInstructions = parsed.customInstructions.trim().slice(0, 4000);
      }
      if (typeof parsed.highStakesConfirm === 'boolean') {
        this.prefs.highStakesConfirm = parsed.highStakesConfirm;
      }
      if (parsed.allowedApps !== undefined) {
        this.prefs.allowedApps = normalizeAppPatternList(parsed.allowedApps);
      }
      if (parsed.blockedApps !== undefined) {
        this.prefs.blockedApps = normalizeAppPatternList(parsed.blockedApps);
      }
      if (typeof parsed.selfHealAutomations === 'boolean') {
        this.prefs.selfHealAutomations = parsed.selfHealAutomations;
      }
      if (typeof parsed.updatedAt === 'string') {
        this.prefs.updatedAt = parsed.updatedAt;
      }
    } catch {
      // Corrupt preferences file falls back to safe defaults.
    }
  }

  #save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.prefs.updatedAt = new Date().toISOString();
    const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.prefs, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.filePath);
  }

  get() {
    const shortcutCheck = validateShortcut(this.prefs.summonHotkey);
    return {
      ...this.prefs,
      allowedApps: [...this.prefs.allowedApps],
      blockedApps: [...this.prefs.blockedApps],
      shortcutValidation: shortcutCheck,
    };
  }

  update(patch = {}) {
    if (!patch || typeof patch !== 'object') return this.get();
    if (patch.interactionMode !== undefined) {
      this.prefs.interactionMode = normalizeInteractionMode(patch.interactionMode);
    }
    if (patch.actionSpeed !== undefined) {
      this.prefs.actionSpeed = normalizeActionSpeed(patch.actionSpeed);
    }
    if (patch.summonHotkey !== undefined) {
      const check = validateShortcut(patch.summonHotkey);
      if (!check.valid) {
        const err = new Error(check.error || `Invalid shortcut "${patch.summonHotkey}".`);
        err.code = 'INVALID_SHORTCUT';
        err.details = check;
        throw err;
      }
      this.prefs.summonHotkey = check.normalized;
    }
    if (patch.customInstructions !== undefined) {
      this.prefs.customInstructions = String(patch.customInstructions || '').trim().slice(0, 4000);
    }
    if (patch.highStakesConfirm !== undefined) {
      this.prefs.highStakesConfirm = Boolean(patch.highStakesConfirm);
    }
    if (patch.allowedApps !== undefined) {
      this.prefs.allowedApps = normalizeAppPatternList(patch.allowedApps);
    }
    if (patch.blockedApps !== undefined) {
      this.prefs.blockedApps = normalizeAppPatternList(patch.blockedApps);
    }
    if (patch.selfHealAutomations !== undefined) {
      this.prefs.selfHealAutomations = Boolean(patch.selfHealAutomations);
    }
    this.#save();
    return this.get();
  }
}
