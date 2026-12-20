import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ACTION_SPEED_DELAYS, normalizeActionSpeed } from './preferences.mjs';

export const DEFAULT_PROTECTED_APPS = [
  'consent',
  'credentialuibroker',
  '1password',
  'bitwarden',
  'keepass',
  'keepassxc',
  'lastpass',
  'dashlane',
  'enpass',
  'roboform',
  'authy',
  'keychain access',
  'securityagent',
  'logonui',
  'lockapp',
  'sechealthui',
];

export const DEFAULT_HIGH_STAKES_PATTERNS = [
  'delete',
  'delete permanently',
  'remove permanently',
  'empty trash',
  'empty recycle bin',
  'send',
  'send email',
  'publish',
  'purchase',
  'buy now',
  'pay now',
  'place order',
  'submit order',
  'confirm payment',
  'wire transfer',
  'format drive',
  'shut down',
  'shutdown',
  'restart',
  'ta bort',
  'radera',
  'töm papperskorgen',
  'skicka',
  'publicera',
  'betala',
  'bekräfta order',
];

export const DEFAULT_HIGH_STAKES_HOTKEYS = [
  'shift+delete',
  'alt+f4',
  'ctrl+shift+delete',
];

export class SafetyError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SafetyError';
    this.code = code;
    this.details = details;
  }
}

export class SafetyManager {
  constructor(env = process.env) {
    this.failsafe = parseBool(env.COMPUTER_USE_FAILSAFE, true);
    this.failsafeMargin = parseIntOr(env.COMPUTER_USE_FAILSAFE_MARGIN, 2, 0, 32);
    this.readOnly = parseBool(env.COMPUTER_USE_READ_ONLY, false);
    this.maxActionsPerSec = parseIntOr(env.COMPUTER_USE_MAX_ACTIONS_PER_SEC, 20, 1, 200);
    this.actionDelayMs = parseIntOr(env.COMPUTER_USE_ACTION_DELAY_MS, 0, 0, 5000);
    this.actionSpeed = normalizeActionSpeed(env.COMPUTER_USE_ACTION_SPEED || 'fast');
    this.auditEnabled = parseBool(env.COMPUTER_USE_AUDIT_LOG, true);
    this.maxSavedScreenshots = parseIntOr(env.COMPUTER_USE_MAX_SAVED_SCREENSHOTS, 20, 1, 200);
    this.guardWindowSwitch = parseBool(env.COMPUTER_USE_GUARD_WINDOW_SWITCH, true);
    this.overlayEnabled = parseBool(env.COMPUTER_USE_OVERLAY, true);
    this.restoreCursor = parseBool(env.COMPUTER_USE_RESTORE_CURSOR, true);
    this.backgroundFirst = parseBool(env.COMPUTER_USE_BACKGROUND_FIRST, true);
    this.userYieldMs = parseIntOr(env.COMPUTER_USE_USER_YIELD_MS, 1200, 0, 15000);
    this.highStakesConfirm = parseBool(env.COMPUTER_USE_HIGH_STAKES_CONFIRM, true);
    this.highStakesPatterns = [...DEFAULT_HIGH_STAKES_PATTERNS];
    this.allowedApps = parsePatternList(env.COMPUTER_USE_ALLOWED_APPS);
    this.blockedApps = parsePatternList(env.COMPUTER_USE_BLOCKED_APPS);

    const rawProtected = env.COMPUTER_USE_PROTECTED_APPS;
    if (rawProtected === undefined) {
      this.protectedApps = [...DEFAULT_PROTECTED_APPS];
    } else if (rawProtected.trim() === '') {
      this.protectedApps = [];
    } else {
      this.protectedApps = rawProtected
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    }

    this.dataDir = env.PLUGIN_DATA || path.join(os.tmpdir(), 'antigravity-computer-use');
    this.screenshotsDir = path.join(this.dataDir, 'screenshots');
    this.auditPath = path.join(this.dataDir, 'audit.jsonl');
    this.actionTimestamps = [];
  }

  applyPreferences(prefs = {}) {
    if (!prefs || typeof prefs !== 'object') return;
    if (prefs.actionSpeed !== undefined) {
      this.actionSpeed = normalizeActionSpeed(prefs.actionSpeed);
    }
    if (prefs.highStakesConfirm !== undefined) {
      this.highStakesConfirm = Boolean(prefs.highStakesConfirm);
    }
    if (prefs.allowedApps !== undefined) {
      this.allowedApps = parsePatternList(prefs.allowedApps);
    }
    if (prefs.blockedApps !== undefined) {
      this.blockedApps = parsePatternList(prefs.blockedApps);
    }
  }

  getEffectiveActionDelayMs() {
    const speedDelay = ACTION_SPEED_DELAYS[this.actionSpeed] ?? 0;
    return Math.max(this.actionDelayMs, speedDelay);
  }

  getConfig() {
    return {
      failsafe: this.failsafe,
      failsafeMargin: this.failsafeMargin,
      readOnly: this.readOnly,
      maxActionsPerSec: this.maxActionsPerSec,
      actionDelayMs: this.actionDelayMs,
      actionSpeed: this.actionSpeed,
      effectiveActionDelayMs: this.getEffectiveActionDelayMs(),
      protectedApps: this.protectedApps,
      allowedApps: [...this.allowedApps],
      blockedApps: [...this.blockedApps],
      highStakesConfirm: this.highStakesConfirm,
      auditEnabled: this.auditEnabled,
      guardWindowSwitch: this.guardWindowSwitch,
      overlayEnabled: this.overlayEnabled,
      restoreCursor: this.restoreCursor,
      backgroundFirst: this.backgroundFirst,
      userYieldMs: this.userYieldMs,
      dataDir: this.dataDir,
    };
  }

  #extractCandidateFields(candidate) {
    const fields = [];
    if (!candidate) return fields;
    if (typeof candidate === 'string') {
      const raw = candidate.trim().toLowerCase();
      if (raw) {
        fields.push(raw);
        const base = path.basename(raw.replace(/\\/g, '/'));
        const stem = base.replace(/\.(exe|app|lnk|bat|cmd|msi|sh)$/i, '');
        if (base && base !== raw) fields.push(base);
        if (stem && stem !== base) fields.push(stem);
      }
    } else if (typeof candidate === 'object') {
      const proc = String(candidate.processName || '').trim().toLowerCase();
      const title = String(candidate.title || candidate.windowTitle || '').trim().toLowerCase();
      const target = String(candidate.target || '').trim().toLowerCase();
      if (proc) fields.push(proc);
      if (title) fields.push(title);
      if (target) {
        fields.push(target);
        const base = path.basename(target.replace(/\\/g, '/'));
        const stem = base.replace(/\.(exe|app|lnk|bat|cmd|msi|sh)$/i, '');
        if (base && base !== target) fields.push(base);
        if (stem && stem !== base) fields.push(stem);
      }
      if (Array.isArray(candidate.args)) {
        for (const a of candidate.args) {
          const rawA = String(a || '').trim().toLowerCase();
          if (!rawA) continue;
          fields.push(rawA);
          const baseA = path.basename(rawA.replace(/\\/g, '/'));
          const stemA = baseA.replace(/\.(exe|app|lnk|bat|cmd|msi|sh)$/i, '');
          if (baseA && baseA !== rawA) fields.push(baseA);
          if (stemA && stemA !== baseA) fields.push(stemA);
        }
      }
    }
    return fields;
  }

  matchAppPatterns(candidate, patterns) {
    if (!candidate || !Array.isArray(patterns) || patterns.length === 0) return null;
    const fields = this.#extractCandidateFields(candidate);
    if (fields.length === 0) return null;
    return (
      patterns.find((pattern) => {
        const pat = String(pattern || '').trim().toLowerCase();
        if (!pat) return false;
        return fields.some((val) => val === pat || val.includes(pat));
      }) || null
    );
  }

  /**
   * Match a window descriptor or launch target against configured protected app patterns.
   */
  matchProtectedCandidate(candidate) {
    return this.matchAppPatterns(candidate, this.protectedApps);
  }

  /**
   * Deterministically inspect whether a desktop action is high-stakes / irreversible
   * (e.g. clicking "Delete", "Send", "Publish", "Place Order", pressing Shift+Delete / Alt+F4,
   * or closing a window) so Live Mode or MCP callers can require explicit confirmation.
   */
  detectHighStakesAction({ tool, args = {}, element = null } = {}) {
    if (!this.highStakesConfirm) return null;
    if (args?.confirmHighStakes === true) return null;

    if (tool === 'manage_window' && String(args?.action || '').toLowerCase() === 'close') {
      return {
        matchedRule: 'window:close',
        summary: 'Close window',
        reason: 'Closing a window may discard unsaved work.',
      };
    }

    if (tool === 'press_keys') {
      const rawKeys = Array.isArray(args?.keys) ? args.keys.join('+') : String(args?.keys || '');
      const norm = rawKeys
        .toLowerCase()
        .split('+')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((k) => (k === 'del' ? 'delete' : k === 'control' ? 'ctrl' : k))
        .sort()
        .join('+');
      for (const hk of DEFAULT_HIGH_STAKES_HOTKEYS) {
        const hkNorm = hk.split('+').sort().join('+');
        if (norm === hkNorm) {
          return {
            matchedRule: `hotkey:${hk}`,
            summary: `Press ${rawKeys}`,
            reason: `Hotkey "${rawKeys}" is a high-stakes/destructive shortcut.`,
          };
        }
      }
      return null;
    }

    if (tool === 'click_by_name' || tool === 'click_element' || tool === 'click_number_badge') {
      // Editing/entering text into a field (value provided) is not a submit/delete button click.
      if (args?.value !== undefined && args?.value !== null && args?.value !== '') return null;
      const texts = [
        element?.name,
        element?.helpText,
        tool === 'click_by_name' ? args?.name : '',
      ]
        .map((s) => String(s || '').trim())
        .filter(Boolean);
      for (const txt of texts) {
        const low = txt.toLowerCase();
        for (const pat of this.highStakesPatterns) {
          const esc = pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const re = new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, 'iu');
          if (re.test(low)) {
            return {
              matchedRule: `label:${pat}`,
              summary: `Click "${txt.slice(0, 48)}"`,
              reason: `Control label "${txt.slice(0, 48)}" matches high-stakes rule "${pat}".`,
            };
          }
        }
      }
    }

    return null;
  }

  /**
   * Enforce safety guardrails before executing any mutating desktop input action.
   */
  assertInputAllowed({
    tool,
    cursor = null,
    virtualBounds = null,
    foregroundWindow = null,
    targetWindow = null,
    targetWindows = [],
    expectedWindowHandle = null,
    expectedWindowTitle = null,
    allowProtected = false,
    now = Date.now(),
  }) {
    if (this.readOnly) {
      throw new SafetyError(
        'READ_ONLY_MODE',
        `Action "${tool}" blocked because COMPUTER_USE_READ_ONLY is enabled. Only inspection tools are permitted.`,
      );
    }

    // Top-left corner fail-safe kill switch (always takes precedence over rate limits).
    if (this.failsafe && cursor && virtualBounds) {
      const triggerX = virtualBounds.x + this.failsafeMargin;
      const triggerY = virtualBounds.y + this.failsafeMargin;
      if (cursor.x <= triggerX && cursor.y <= triggerY) {
        throw new SafetyError(
          'FAILSAFE_TRIGGERED',
          `Fail-safe triggered: cursor is in the top-left corner (${cursor.x}, ${cursor.y}). Stop automation immediately and check with the user before resuming.`,
          { cursor, triggerBounds: { maxX: triggerX, maxY: triggerY } },
        );
      }
    }

    // Prevent acting blindly into a different app the user just opened or switched to.
    if (
      this.guardWindowSwitch &&
      expectedWindowHandle &&
      foregroundWindow &&
      foregroundWindow.hwnd &&
      String(foregroundWindow.hwnd).toLowerCase() !== String(expectedWindowHandle).toLowerCase()
    ) {
      throw new SafetyError(
        'WINDOW_FOCUS_CHANGED',
        `Action "${tool}" aborted to avoid interacting with the wrong window: expected "${expectedWindowTitle || expectedWindowHandle}" (${expectedWindowHandle}), but "${foregroundWindow.title || foregroundWindow.processName}" (${foregroundWindow.hwnd}) is currently in the foreground. Wait for the user, re-inspect, or explicitly focus the target window.`,
        {
          expectedWindowHandle,
          expectedWindowTitle,
          foregroundWindow,
        },
      );
    }

    // Build normalized candidate list for protected-app and per-session scope checks.
    const candidates = [];
    if (foregroundWindow) {
      candidates.push({ role: 'foreground window', window: foregroundWindow });
    }
    if (targetWindow) {
      candidates.push({ role: targetWindow.role || 'target window', window: targetWindow });
    }
    if (Array.isArray(targetWindows)) {
      for (const tw of targetWindows) {
        if (tw) {
          candidates.push({ role: tw.role || 'target window', window: tw });
        }
      }
    }

    // User-configured per-session / persistent Blocked Apps denylist (hard boundary).
    if (!allowProtected && this.blockedApps.length > 0 && candidates.length > 0) {
      for (const { role, window: win } of candidates) {
        const matched = this.matchAppPatterns(win, this.blockedApps);
        if (matched) {
          const label =
            typeof win === 'string'
              ? win
              : win.title || win.windowTitle || win.processName || win.target || win.hwnd || 'blocked app';
          throw new SafetyError(
            'APP_BLOCKED',
            `Action "${tool}" blocked because the ${role} ("${label}") matches your Blocked Apps rule "${matched}". Update App Scope in Control Center if you want to allow it.`,
            { matchedRule: matched, role, window: win, foregroundWindow },
          );
        }
      }
    }

    // User-configured per-session Allowed Apps allowlist (when non-empty, ONLY listed apps may receive mutations).
    if (!allowProtected && this.allowedApps.length > 0 && candidates.length > 0) {
      const targetOnly = candidates.filter((c) => c.role !== 'foreground window');
      const scopePool = targetOnly.length > 0 ? targetOnly : candidates;
      const anyAllowed = scopePool.some(({ window: win }) => Boolean(this.matchAppPatterns(win, this.allowedApps)));
      if (!anyAllowed) {
        const primary = scopePool[0];
        const win = primary.window;
        const label =
          typeof win === 'string'
            ? win
            : win.title || win.windowTitle || win.processName || win.target || win.hwnd || 'current window';
        throw new SafetyError(
          'APP_OUT_OF_SCOPE',
          `Action "${tool}" blocked because "${label}" is outside your Allowed Apps scope (${this.allowedApps.join(', ')}). Update App Scope in Control Center to include it.`,
          { allowedApps: [...this.allowedApps], role: primary.role, window: win, foregroundWindow },
        );
      }
    }

    // Protected / sensitive application check across foreground, target, pointer, and launch candidates.
    if (!allowProtected && this.protectedApps.length > 0) {
      for (const { role, window: win } of candidates) {
        const matched = this.matchProtectedCandidate(win);
        if (matched) {
          const label =
            typeof win === 'string'
              ? win
              : win.title || win.windowTitle || win.processName || win.target || win.hwnd || 'protected app';
          throw new SafetyError(
            'PROTECTED_WINDOW',
            `Action "${tool}" blocked because the ${role} ("${label}") matches protected app rule "${matched}". Ask the user for confirmation before passing allowProtected: true.`,
            { matchedRule: matched, role, window: win, foregroundWindow },
          );
        }
      }
    }

    // Sliding 1-second rate limiter (recorded only once all safety guards pass).
    const cutoff = now - 1000;
    while (this.actionTimestamps.length > 0 && this.actionTimestamps[0] <= cutoff) {
      this.actionTimestamps.shift();
    }
    if (this.actionTimestamps.length >= this.maxActionsPerSec) {
      throw new SafetyError(
        'RATE_LIMITED',
        `Action rate limit (${this.maxActionsPerSec}/sec) exceeded. Pause briefly and verify screen state before continuing.`,
      );
    }
    this.actionTimestamps.push(now);
  }

  /**
   * Persist screenshot bytes inside PLUGIN_DATA/screenshots and rotate old captures.
   */
  saveScreenshotBuffer(buffer, ext = 'png') {
    fs.mkdirSync(this.screenshotsDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const rand = Math.random().toString(36).slice(2, 6);
    const filename = `screenshot_${stamp}_${rand}.${ext}`;
    const filePath = path.join(this.screenshotsDir, filename);
    fs.writeFileSync(filePath, buffer);
    this.#pruneScreenshots();
    return filePath;
  }

  #pruneScreenshots() {
    try {
      const files = fs
        .readdirSync(this.screenshotsDir)
        .filter((f) => f.startsWith('screenshot_'))
        .map((name) => {
          const full = path.join(this.screenshotsDir, name);
          return { full, mtimeMs: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      for (const stale of files.slice(this.maxSavedScreenshots)) {
        try {
          fs.unlinkSync(stale.full);
        } catch {
          // Best-effort cleanup.
        }
      }
    } catch {
      // Ignore cleanup errors.
    }
  }

  /**
   * Write a privacy-preserving JSONL audit entry (redacts typed text / clipboard payloads).
   */
  writeAudit({ tool, params, ok, errorCode = null, foregroundWindow = null, durationMs = 0 }) {
    if (!this.auditEnabled) return;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      // Rotate audit log if it exceeds 5 MB.
      if (fs.existsSync(this.auditPath) && fs.statSync(this.auditPath).size > 5 * 1024 * 1024) {
        const rotated = `${this.auditPath}.1`;
        try {
          if (fs.existsSync(rotated)) fs.unlinkSync(rotated);
          fs.renameSync(this.auditPath, rotated);
        } catch {
          // Ignore rotation failure.
        }
      }
      const entry = {
        ts: new Date().toISOString(),
        tool,
        ok,
        errorCode,
        durationMs: Math.round(durationMs),
        window: foregroundWindow
          ? { title: foregroundWindow.title ?? '', processName: foregroundWindow.processName ?? '' }
          : null,
        params: sanitizeForAudit(params),
      };
      fs.appendFileSync(this.auditPath, `${JSON.stringify(entry)}\n`, 'utf8');
    } catch {
      // Audit logging must never break tool execution.
    }
  }
}

export function sanitizeForAudit(params) {
  if (Array.isArray(params)) {
    return params.map((item) => sanitizeForAudit(item));
  }
  if (!params || typeof params !== 'object') return params;
  const redactedKeys = new Set(['text', 'value', 'content', 'password', 'secret', 'token', 'apikey', 'api_key']);
  const out = {};
  for (const [k, v] of Object.entries(params)) {
    if (redactedKeys.has(k.toLowerCase()) && typeof v === 'string') {
      out[k] = `<redacted length=${v.length}>`;
    } else if (v && typeof v === 'object') {
      out[k] = sanitizeForAudit(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function parsePatternList(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean))];
  }
  if (!raw || typeof raw !== 'string') return [];
  return [...new Set(raw.split(/[\n,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

function parseBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const s = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

function parseIntOr(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number.parseInt(String(value), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}
