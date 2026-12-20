#!/usr/bin/env node
/**
 * Antigravity Computer Use — Zero-dependency MCP stdio server.
 *
 * Exposes DPI-aware screen vision, Set-of-Mark UI Automation targeting,
 * mouse/keyboard input, window management, clipboard, and built-in safety guardrails.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpStdioServer, appResult, textResult } from './lib/mcp-protocol.mjs';

const __mcpDir = path.dirname(fileURLToPath(import.meta.url));
const WATCHER_SCRIPT_PATH = path.resolve(__mcpDir, 'automation-watcher.mjs');
const CONTROL_CENTER_URI = 'ui://computer-use/control-center.html';
const CONTROL_CENTER_HTML_PATH = path.resolve(__mcpDir, 'ui', 'control-center.html');
const CONTROL_CENTER_META = {
  ui: {
    resourceUri: CONTROL_CENTER_URI,
    visibility: ['model', 'app'],
  },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Computer Use' },
      { type: 'global', title: 'Computer Use' },
    ],
  },
};
import {
  CaptureRegistry,
  ElementRegistry,
  buildNumberBadgeTargets,
  findBestUiElement,
  isDirectlyEditableElement,
  isNonEditableLabelOrHeader,
  resolveEditableTargetForLabel,
  resolvePoint,
  resolveSpatialOrIconTarget,
} from './lib/coordinates.mjs';
import { LandmarkStore } from './lib/landmarks.mjs';
import { PreferencesStore, validateShortcut } from './lib/preferences.mjs';
import { SafetyError, SafetyManager } from './lib/safety.mjs';
import { LiveSessionManager } from './lib/live-manager.mjs';
import { detectOllamaStatus } from './lib/intent-gatekeeper.mjs';
import { AutomationManager } from './lib/automations.mjs';
import { createBackend } from './backends/index.mjs';

const SERVER_INSTRUCTIONS = [
  'Computer Use Desktop MCP server.',
  'Fast Workflow: 1) Orient once via status or list_windows. 2) Use inspect_ui or screenshot(scope="active_window", annotate="ui", format="jpeg") for fast vision + semantic refs (e1..eN). 3) Chain deterministic multi-step sequences in ONE turn using batch(steps=[...], observeAfter="screenshot"|"ui"), or pass observeAfter on click/click_element/type_text/press_keys to skip separate verification turns. 4) Prefer background UIA (click_element, click_by_name, set_element_value) so the user cursor stays undisturbed. 5) Light Visual Validation: check the `verification` object (`visualChanged`, `warning: "NO_VISUAL_CHANGE"`, `targetWindowFocused`) returned by mutating actions — NEVER claim success when `NO_VISUAL_CHANGE` is reported without visually verifying the screen or retrying. 6) Use annotate_screen to visually highlight elements for the user, and call overlay(action="hide") when finished.',
  'Safety: Moving the mouse to the top-left corner (FAILSAFE_TRIGGERED), clicking the top-bar Pause/End buttons, or pressing Ctrl+Alt+Esc (USER_STOPPED) immediately halts automation. Window-scoped pointer actions and active typing abort with WINDOW_FOCUS_CHANGED if the user switched to another app. Protected credential/password-manager windows are blocked across foreground, background UIA, window-management, launch, and under-pointer targets unless explicitly confirmed.',
].join(' ');

const OBSERVE_AFTER_PROPS = {
  observeAfter: {
    type: 'string',
    enum: ['none', 'ui', 'screenshot', 'screenshot_ui'],
    default: 'none',
    description:
      'Optional fast inline post-action observation to avoid a separate verification turn: "ui" refreshes UIA refs, "screenshot" attaches a fast JPEG frame, "screenshot_ui" attaches both JPEG frame and UI badges.',
  },
  observeScope: {
    type: 'string',
    enum: ['active_window', 'window', 'display', 'screen'],
    default: 'active_window',
    description: 'Capture scope when observeAfter is "screenshot" or "screenshot_ui".',
  },
  observeHwnd: {
    type: 'string',
    description: 'Optional target hwnd for post-action observation.',
  },
  observeFormat: {
    type: 'string',
    enum: ['jpeg', 'png'],
    default: 'jpeg',
    description: 'Image format for observeAfter screenshots (defaults to fast "jpeg").',
  },
};

const BATCH_ALLOWED_ACTIONS = new Set([
  'focus_window',
  'manage_window',
  'click',
  'click_element',
  'click_by_name',
  'set_element_value',
  'type_text',
  'press_keys',
  'move_mouse',
  'drag',
  'scroll',
  'mouse_button',
  'clipboard_set',
  'launch_app',
  'wait',
  'annotate_screen',
  'inspect_ui',
  'inspect_cursor',
  'click_number_badge',
  'overlay',
]);

export function createComputerUseServer(options = {}) {
  const safety = options.safety || new SafetyManager(process.env);
  const backend = options.backend || createBackend(options);
  const captures = new CaptureRegistry(16);
  const elements = new ElementRegistry();
  const resolvedDataDir = options.dataDir || safety.dataDir || process.env.PLUGIN_DATA || null;
  const preferences =
    options.preferences ||
    new PreferencesStore({
      dataDir: resolvedDataDir,
    });
  const initialPrefs = preferences.get();
  safety.applyPreferences(initialPrefs);

  const landmarks =
    options.landmarks ||
    new LandmarkStore({
      dataDir: resolvedDataDir,
    });
  let summonHotkeyStatus = {
    label: initialPrefs.summonHotkey,
    registered: false,
    conflict: false,
    error: null,
  };
  let activeNumberBadges = {
    items: [],
    byNumber: new Map(),
    windowHandle: null,
    windowTitle: '',
    processName: '',
    windowBounds: null,
    expiresAt: 0,
  };
  let toolByName = new Map();
  const liveManager =
    options.liveManager ||
    new LiveSessionManager({
      env: process.env,
      backend,
      captures,
      hasActiveBadges: () => activeNumberBadges.items.length > 0 && Date.now() < activeNumberBadges.expiresAt,
      invokeTool: async (name, args) => {
        const t = toolByName.get(name);
        if (!t) {
          throw new Error(`Unknown live desktop tool "${name}".`);
        }
        return t.handler(args || {});
      },
      onEvent: options.onLiveEvent || null,
    });
  if (typeof liveManager.setInteractionMode === 'function') {
    liveManager.interactionMode = initialPrefs.interactionMode;
  }
  if (typeof liveManager.setCustomInstructions === 'function') {
    liveManager.customInstructions = initialPrefs.customInstructions;
  }

  const automations =
    options.automations ||
    new AutomationManager({
      dataDir: resolvedDataDir,
      env: process.env,
      backend,
      landmarks,
      selfHeal: initialPrefs.selfHealAutomations !== false,
      invokeTool: async (name, args) => {
        const t = toolByName.get(name);
        if (!t) {
          throw new Error(`Unknown automation desktop tool "${name}".`);
        }
        return t.handler(args || {});
      },
      onEvent: options.onAutomationEvent || null,
    });

  function syncBackendRuntimeConfig() {
    const p = preferences.get();
    const hk = validateShortcut(p.summonHotkey);
    const cfg = {
      protectedApps: [...(safety.protectedApps || []), ...(safety.blockedApps || [])],
      interactionMode: p.interactionMode,
      actionSpeed: p.actionSpeed,
      ...(hk.ok ? { summonHotkey: { label: hk.normalized, fsModifiers: hk.fsModifiers, vk: hk.vk } } : {}),
    };
    if (typeof backend.configure === 'function') {
      backend.configure(cfg).catch(() => {});
    }
  }
  syncBackendRuntimeConfig();

  const unsubServerOverlay =
    typeof backend.onOverlayEvent === 'function'
      ? backend.onOverlayEvent((ev) => {
          if (!ev || typeof ev !== 'object') return;
          if (ev.event === 'hotkey_status') {
            summonHotkeyStatus = {
              label: String(ev.label || preferences.get().summonHotkey),
              registered: Boolean(ev.registered),
              conflict: Boolean(ev.conflict),
              error: ev.error || null,
            };
            return;
          }
          if (ev.event === 'mode_toggled') {
            const nextMode = ev.mode === 'guidance' ? 'guidance' : 'action';
            preferences.update({ interactionMode: nextMode });
            liveManager.setInteractionMode?.(nextMode, { fromOverlay: true });
            return;
          }
          if (ev.event === 'speed_changed') {
            const upd = preferences.update({ actionSpeed: ev.speed });
            safety.applyPreferences(upd);
            return;
          }
          if (ev.event === 'toggle_live') {
            if (ev.enable) {
              if (!liveManager.isRunning()) {
                const p = preferences.get();
                liveManager
                  .start({
                    interactionMode: p.interactionMode,
                    customInstructions: p.customInstructions,
                  })
                  .catch(() => {});
              }
            } else if (liveManager.isRunning()) {
              liveManager.stop().catch(() => {});
            }
            return;
          }
          if (ev.event === 'command_submit' && ev.text) {
            const cmdText = String(ev.text).trim();
            if (!cmdText) return;
            if (liveManager.isRunning()) {
              liveManager.sendText(cmdText).catch(() => {});
            } else {
              const p = preferences.get();
              liveManager
                .start({
                  interactionMode: p.interactionMode,
                  customInstructions: p.customInstructions,
                  initialPrompt: cmdText,
                })
                .catch(() => {});
            }
          }
        })
      : null;

  // Start in-session trigger watcher automatically whenever approved+enabled triggers exist
  // (skipped when launched inside standalone automation-watcher.mjs or when a standalone watcher already holds the lock)
  if (!options.skipAutoWatcher && automations.getStatus().enabledCount > 0) {
    const bgSt = getBackgroundWatcherStatus();
    if (!bgSt.running) {
      automations.startWatcher().catch(() => {});
    }
  }

  function getBgWatcherLockPath() {
    return path.join(automations.automationsDir, 'watcher.lock.json');
  }

  function getBgWatcherStopPath() {
    return path.join(automations.automationsDir, 'watcher.stop');
  }

  function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === 'EPERM';
    }
  }

  function getBackgroundWatcherStatus() {
    const lockPath = getBgWatcherLockPath();
    try {
      if (!fs.existsSync(lockPath)) return { running: false, pid: null };
      const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      const pid = Number.parseInt(String(parsed?.pid || ''), 10);
      if (!Number.isFinite(pid) || pid <= 0) return { running: false, pid: null };
      if (isPidAlive(pid)) {
        return { running: true, pid, startedAt: parsed.startedAt || null };
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {}
      return { running: false, pid: null };
    } catch {
      return { running: false, pid: null };
    }
  }

  async function startBackgroundWatcherProcess() {
    const cur = getBackgroundWatcherStatus();
    if (cur.running) return cur;
    // Pause in-session watcher so both processes never double-fire triggers concurrently
    if (automations.watcherActive) {
      automations.stopWatcher();
    }
    fs.mkdirSync(automations.automationsDir, { recursive: true, mode: 0o700 });
    const stopPath = getBgWatcherStopPath();
    try {
      if (fs.existsSync(stopPath)) fs.unlinkSync(stopPath);
    } catch {}
    const child = spawn(process.execPath, [WATCHER_SCRIPT_PATH], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, PLUGIN_DATA: path.dirname(automations.automationsDir) },
    });
    child.unref();
    // Wait briefly for the child to write watcher.lock.json so the immediate UI snapshot reflects running=true
    const deadline = Date.now() + 1800;
    while (Date.now() < deadline) {
      const st = getBackgroundWatcherStatus();
      if (st.running) return st;
      await sleep(60);
    }
    return { running: isPidAlive(child.pid), pid: child.pid };
  }

  async function stopBackgroundWatcherProcess() {
    const cur = getBackgroundWatcherStatus();
    const stopPath = getBgWatcherStopPath();
    const lockPath = getBgWatcherLockPath();
    if (cur.running && cur.pid) {
      // Write cooperative stop flag first (clean teardown on Windows & POSIX without risking PID reuse kill!)
      try {
        fs.mkdirSync(automations.automationsDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(stopPath, `${cur.pid}\n`, 'utf8');
      } catch {}
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        if (!isPidAlive(cur.pid)) break;
        await sleep(60);
      }
      if (isPidAlive(cur.pid) && process.platform !== 'win32') {
        try {
          process.kill(cur.pid, 'SIGTERM');
        } catch {}
      }
    }
    try {
      if (!cur.running && fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
    } catch {}
    return getBackgroundWatcherStatus();
  }

  let cachedVirtualBounds = null;
  async function getVirtualBounds(refresh = false) {
    if (!cachedVirtualBounds || refresh) {
      const disp = await backend.listDisplays();
      cachedVirtualBounds = disp.virtualBounds;
    }
    return cachedVirtualBounds;
  }

  async function sleep(ms) {
    if (ms > 0) {
      await new Promise((r) => setTimeout(r, ms));
    }
  }

  /**
   * Capture fast inline post-action observation (UI tree or JPEG screenshot) so agents
   * do not need an extra verification round-trip.
   */
  async function runObserveAfter(args) {
    const mode = args?.observeAfter || 'none';
    if (mode === 'none') return { meta: null, imageBlock: null };

    if (mode === 'ui') {
      const ui = await backend.inspectUi({
        hwnd: args?.observeHwnd ?? null,
        interactiveOnly: true,
        maxDepth: 10,
        maxElements: 80,
        query: '',
      });
      elements.replace(ui.elements || [], ui.windowHandle ?? args?.observeHwnd ?? null, {
        windowTitle: ui.windowTitle ?? null,
        processName: ui.processName ?? null,
      });
      return {
        meta: {
          mode: 'ui',
          windowHandle: ui.windowHandle ?? null,
          windowTitle: ui.windowTitle ?? '',
          processName: ui.processName ?? '',
          isElevated: Boolean(ui.isElevated),
          elementCount: (ui.elements || []).length,
          elements: ui.elements || [],
        },
        imageBlock: null,
      };
    }

    const fmt = args?.observeFormat ?? 'jpeg';
    const shot = await backend.screenshot({
      scope: args?.observeScope ?? (args?.observeHwnd ? 'window' : 'active_window'),
      displayIndex: 0,
      hwnd: args?.observeHwnd ?? null,
      region: null,
      maxWidth: 1440,
      maxHeight: 960,
      format: fmt,
      quality: 78,
      annotate: mode === 'screenshot_ui' ? 'ui' : 'none',
      drawCursor: false,
    });
    const record = captures.register({
      scope: shot.scope,
      originX: shot.originX,
      originY: shot.originY,
      captureWidth: shot.captureWidth,
      captureHeight: shot.captureHeight,
      imageWidth: shot.imageWidth,
      imageHeight: shot.imageHeight,
      windowHandle: shot.windowHandle ?? args?.observeHwnd ?? null,
      windowTitle: shot.windowTitle ?? null,
      processName: shot.processName ?? null,
      filePath: null,
    });
    if (Array.isArray(shot.elements) && shot.elements.length > 0) {
      elements.replace(shot.elements, shot.windowHandle ?? args?.observeHwnd ?? null, {
        windowTitle: shot.windowTitle ?? null,
        processName: shot.processName ?? null,
      });
    }
    return {
      meta: {
        mode,
        captureId: record.captureId,
        scope: record.scope,
        origin: { x: record.originX, y: record.originY },
        captureSize: { width: record.captureWidth, height: record.captureHeight },
        imageSize: { width: record.imageWidth, height: record.imageHeight },
        scale: { x: Number(record.scaleX.toFixed(4)), y: Number(record.scaleY.toFixed(4)) },
        windowTitle: shot.windowTitle ?? null,
        windowHandle: shot.windowHandle ?? null,
        ...(shot.elements?.length ? { elementCount: shot.elements.length, elements: shot.elements } : {}),
      },
      imageBlock: shot.buffer
        ? { type: 'image', data: shot.buffer.toString('base64'), mimeType: shot.mimeType || 'image/jpeg' }
        : null,
    };
  }

  function tryPreResolvePoint(x, y, coordinateSpace = 'screen', captureId = null) {
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      return null;
    }
    try {
      if (coordinateSpace === 'screen') {
        return resolvePoint({ x, y, coordinateSpace: 'screen' });
      }
      const cap = captures.get(captureId);
      if (cap || (coordinateSpace === 'normalized' && cachedVirtualBounds)) {
        return resolvePoint({
          x,
          y,
          coordinateSpace,
          captureId,
          captureRegistry: captures,
          virtualBounds: cachedVirtualBounds,
        });
      }
    } catch {
      return null;
    }
    return null;
  }

  /**
   * Wrapper for mutating desktop input actions: enforces fail-safe, read-only mode,
   * rate limit, window-switch guard, multi-target protected-window guard, single-IPC
   * preflight when supported, optional pacing delay, optional inline observeAfter,
   * and redacted audit logging.
   */
  async function runGuardedInput(toolName, args, fn, guardOpts = {}, preflightSpec = null) {
    const started = Date.now();
    let foregroundWindow = null;
    try {
      if (safety.readOnly) {
        safety.assertInputAllowed({ tool: toolName });
      }

      let cursor = null;
      let virtualBounds = null;
      let preflight = null;

      if (typeof backend.preflight === 'function') {
        const spec = typeof preflightSpec === 'function' ? (preflightSpec() || {}) : (preflightSpec || {});
        const points = needsProtectedTargetCheck(args) ? (spec.points || []) : [];
        const hwnd = needsProtectedTargetCheck(args) ? (spec.hwnd || '') : '';
        preflight = await backend.preflight({ points, hwnd }).catch(() => null);
        if (preflight) {
          cursor = preflight.cursor ?? null;
          virtualBounds = preflight.virtualBounds ?? null;
          if (virtualBounds) cachedVirtualBounds = virtualBounds;
          foregroundWindow = preflight.foregroundWindow ?? null;
        }
      }

      if (!preflight) {
        const [cur, vb, fg] = await Promise.all([
          backend.getCursor().catch(() => null),
          getVirtualBounds(false).catch(() => null),
          backend.getForegroundWindow().catch(() => null),
        ]);
        cursor = cur;
        virtualBounds = vb;
        foregroundWindow = fg;
      }

      const resolvedGuard =
        typeof guardOpts === 'function'
          ? (await guardOpts({ cursor, virtualBounds, foregroundWindow, preflight })) || {}
          : guardOpts || {};

      safety.assertInputAllowed({
        tool: toolName,
        cursor,
        virtualBounds,
        foregroundWindow,
        targetWindow: resolvedGuard.targetWindow ?? null,
        targetWindows: resolvedGuard.targetWindows ?? [],
        expectedWindowHandle: args?.ignoreFocusChange ? null : (resolvedGuard.expectedWindowHandle ?? null),
        expectedWindowTitle: resolvedGuard.expectedWindowTitle ?? null,
        allowProtected: Boolean(args?.allowProtected),
      });

      const effDelay =
        typeof safety.getEffectiveActionDelayMs === 'function'
          ? safety.getEffectiveActionDelayMs()
          : safety.actionDelayMs;
      if (effDelay > 0) {
        await sleep(effDelay);
      }

      const result = await fn({
        cursor,
        virtualBounds,
        foregroundWindow,
        guardContext: resolvedGuard.context ?? null,
      });

      if (args?.settleMs && args.settleMs > 0) {
        await sleep(Math.min(5000, args.settleMs));
      }

      let obs = { meta: null, imageBlock: null };
      if (args?.observeAfter && args.observeAfter !== 'none') {
        obs = await runObserveAfter(args);
      }

      const softFailed = result && typeof result === 'object' && result.ok === false;
      safety.writeAudit({
        tool: toolName,
        params: args,
        ok: !softFailed,
        errorCode: softFailed ? (result.error || 'ACTION_FAILED') : null,
        foregroundWindow,
        durationMs: Date.now() - started,
      });

      if (!softFailed) {
        automations.recorder.recordAction({
          source: 'ai',
          tool: toolName,
          args,
          result,
          window: foregroundWindow,
        });
      }

      const payload = obs.meta ? { ...result, observation: obs.meta } : result;
      if (obs.imageBlock) {
        return {
          content: [
            { type: 'text', text: JSON.stringify(payload, null, 2) },
            obs.imageBlock,
          ],
        };
      }
      return textResult(payload);
    } catch (err) {
      safety.writeAudit({
        tool: toolName,
        params: args,
        ok: false,
        errorCode: err?.code || err?.name || 'ERROR',
        foregroundWindow,
        durationMs: Date.now() - started,
      });
      throw err;
    }
  }

  function needsProtectedTargetCheck(args) {
    return (
      !args?.allowProtected &&
      (safety.protectedApps.length > 0 ||
        (Array.isArray(safety.blockedApps) && safety.blockedApps.length > 0) ||
        (Array.isArray(safety.allowedApps) && safety.allowedApps.length > 0))
    );
  }

  async function assertHighStakesConfirmed({ tool, args, element = null }) {
    if (args?.confirmHighStakes === true) return;
    if (typeof safety.detectHighStakesAction !== 'function') return;
    const hit = safety.detectHighStakesAction({ tool, args, element });
    if (!hit) return;

    if (liveManager.isRunning() && typeof backend.confirmAction === 'function') {
      const res = await backend.confirmAction({
        id: `hs-${Date.now()}`,
        summary: hit.summary,
        reason: hit.reason,
        timeoutMs: 15000,
      });
      if (res?.approved === true) return;
      throw new SafetyError(
        'HIGH_STAKES_CANCELLED',
        `HIGH_STAKES_CANCELLED: High-stakes action "${hit.summary}" was not approved (${res?.reason || 'USER_CANCELLED'}).`,
        { summary: hit.summary, reason: res?.reason || 'USER_CANCELLED' },
      );
    }

    throw new SafetyError(
      'HIGH_STAKES_CONFIRMATION_REQUIRED',
      `HIGH_STAKES_CONFIRMATION_REQUIRED: "${hit.summary}" looks destructive or externally visible (${hit.reason}). Ask the user for explicit confirmation, then retry with confirmHighStakes: true.`,
      { summary: hit.summary, reason: hit.reason },
    );
  }

  function getCaptureWindowGuard(args) {
    const space = args?.coordinateSpace ?? 'screen';
    if (space !== 'screenshot' && space !== 'normalized') return {};
    const cap = captures.get(args?.captureId ?? null);
    if (cap && (cap.scope === 'window' || cap.scope === 'active_window') && cap.windowHandle) {
      return { expectedWindowHandle: cap.windowHandle, expectedWindowTitle: cap.windowTitle };
    }
    return {};
  }

  async function resolveWindowByHandle(hwnd, foregroundWindow, preflight = null) {
    if (!hwnd) return null;
    const needle = String(hwnd).toLowerCase();
    if (foregroundWindow?.hwnd && String(foregroundWindow.hwnd).toLowerCase() === needle) {
      return foregroundWindow;
    }
    if (preflight?.targetWindow?.hwnd && String(preflight.targetWindow.hwnd).toLowerCase() === needle) {
      return preflight.targetWindow;
    }
    if (typeof backend.describeWindow === 'function') {
      const desc = await backend.describeWindow({ hwnd }).catch(() => null);
      if (desc) return desc;
    }
    const res = await backend.listWindows({ query: '' }).catch(() => null);
    if (res && Array.isArray(res.windows)) {
      return res.windows.find((w) => w?.hwnd && String(w.hwnd).toLowerCase() === needle) || null;
    }
    return null;
  }

  async function resolveWindowForElement(el, foregroundWindow, preflight = null) {
    if (!el) return null;
    if (el.processName || el.windowTitle) {
      return {
        role: 'target UI element window',
        hwnd: el.windowHandle ?? null,
        title: el.windowTitle ?? '',
        processName: el.processName ?? '',
      };
    }
    if (el.windowHandle) {
      const win = await resolveWindowByHandle(el.windowHandle, foregroundWindow, preflight);
      if (win) {
        return { ...win, role: 'target UI element window' };
      }
    }
    return null;
  }

  async function resolveWindowAtPoint(x, y, preflight = null) {
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      return null;
    }
    const px = Math.round(x);
    const py = Math.round(y);
    if (preflight && Array.isArray(preflight.pointWindows)) {
      const cached = preflight.pointWindows.find((item) => item && item.x === px && item.y === py);
      if (cached?.window) {
        return { ...cached.window, role: `window at (${px}, ${py})` };
      }
    }
    if (typeof backend.getWindowAtPoint === 'function') {
      const win = await backend.getWindowAtPoint({ x: px, y: py }).catch(() => null);
      if (win) return { ...win, role: `window at (${px}, ${py})` };
    }
    if (typeof backend.listWindows === 'function') {
      const res = await backend.listWindows({ query: '' }).catch(() => null);
      if (res && Array.isArray(res.windows)) {
        const hit = res.windows.find((w) => {
          if (!w || w.isMinimized || !w.bounds) return false;
          const b = w.bounds;
          return b.width > 0 && b.height > 0 && px >= b.x && px < b.x + b.width && py >= b.y && py < b.y + b.height;
        });
        if (hit) return { ...hit, role: `window at (${px}, ${py})` };
      }
    }
    return null;
  }

  async function resolveFocusTargets(args, foregroundWindow, preflight = null) {
    const targets = [];
    if (args.titleContains || args.processName || args.hwnd) {
      targets.push({
        role: 'target window',
        hwnd: args.hwnd ?? null,
        title: args.titleContains ?? '',
        processName: args.processName ?? '',
      });
    }
    if (args.hwnd) {
      const win = await resolveWindowByHandle(args.hwnd, foregroundWindow, preflight);
      if (win) targets.push({ ...win, role: 'target window' });
    } else if (args.titleContains || args.processName) {
      const res = await backend.listWindows({ query: '' }).catch(() => null);
      if (res && Array.isArray(res.windows)) {
        const tq = String(args.titleContains || '').trim().toLowerCase();
        const pq = String(args.processName || '').trim().toLowerCase();
        const match = res.windows.find((w) => {
          const tOk = !tq || String(w.title || '').toLowerCase().includes(tq);
          const proc = String(w.processName || '').toLowerCase();
          const pOk = !pq || proc === pq || proc.includes(pq);
          return tOk && pOk;
        });
        if (match) targets.push({ ...match, role: 'target window' });
      }
    }
    return targets;
  }

  async function runReadOnly(toolName, args, fn) {
    const started = Date.now();
    // Skip flooding audit.jsonl with background UI/live status polling ticks (keep errors audited!)
    const isStatusPoll =
      (toolName === 'control_center_action' || toolName === 'live_session') &&
      String(args?.action || 'status').toLowerCase() === 'status';
    try {
      const result = await fn();
      if (!isStatusPoll) {
        safety.writeAudit({
          tool: toolName,
          params: args,
          ok: true,
          durationMs: Date.now() - started,
        });
      }
      return result;
    } catch (err) {
      safety.writeAudit({
        tool: toolName,
        params: args,
        ok: false,
        errorCode: err?.code || err?.name || 'ERROR',
        durationMs: Date.now() - started,
      });
      throw err;
    }
  }

  const tools = [
    // =========================================================================
    // 1. VISION & UI INSPECTION (Eager core tools)
    // =========================================================================
    {
      name: 'screenshot',
      description:
        'Capture a DPI-aware screenshot of the desktop, a specific display, the active window, a specific window handle (hwnd), or a physical pixel region. Supports Set-of-Mark UI Automation badges (annotate="ui") and coordinate grids (annotate="grid"). Returns both structured capture metadata (captureId, origin, scale, UI element refs) and the image.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          scope: {
            type: 'string',
            enum: ['screen', 'display', 'active_window', 'window', 'region'],
            default: 'screen',
            description: 'What area to capture. On ultrawide or multi-monitor setups, prefer "active_window", "window", or "region" for sharper text.',
          },
          displayIndex: {
            type: 'integer',
            minimum: 0,
            default: 0,
            description: 'Monitor index from list_displays (used when scope="display").',
          },
          hwnd: {
            type: 'string',
            description: 'Window handle from list_windows (used when scope="window").',
          },
          region: {
            type: 'object',
            description: 'Physical desktop pixel rectangle (required when scope="region").',
            properties: {
              x: { type: 'integer' },
              y: { type: 'integer' },
              width: { type: 'integer', minimum: 1 },
              height: { type: 'integer', minimum: 1 },
            },
            required: ['x', 'y', 'width', 'height'],
          },
          maxWidth: {
            type: 'integer',
            minimum: 320,
            maximum: 3840,
            default: 1600,
            description: 'Maximum width in pixels for the returned image (aspect ratio preserved).',
          },
          maxHeight: {
            type: 'integer',
            minimum: 240,
            maximum: 2160,
            default: 1080,
            description: 'Maximum height in pixels for the returned image (aspect ratio preserved).',
          },
          format: {
            type: 'string',
            enum: ['png', 'jpeg'],
            default: 'png',
            description: 'Image format. Use "png" for sharp UI text or "jpeg" for smaller payloads.',
          },
          quality: {
            type: 'integer',
            minimum: 40,
            maximum: 100,
            default: 85,
            description: 'JPEG quality (40-100) when format="jpeg".',
          },
          annotate: {
            type: 'string',
            enum: ['none', 'ui', 'grid', 'both'],
            default: 'none',
            description: 'Overlay annotations: "ui" draws Set-of-Mark badges (e1, e2, ...) over interactive UI elements; "grid" draws a 0..1000 normalized coordinate grid; "both" draws both.',
          },
          drawCursor: {
            type: 'boolean',
            default: true,
            description: 'Draw a high-contrast indicator showing the current mouse cursor position.',
          },
          saveToDisk: {
            type: 'boolean',
            default: true,
            description: 'Save a rotating copy under PLUGIN_DATA/screenshots and return its path.',
          },
          includeImage: {
            type: 'boolean',
            default: true,
            description: 'Include inline base64 MCP image content block in the tool response.',
          },
        },
      },
      handler: (args) =>
        runReadOnly('screenshot', args, async () => {
          const shot = await backend.screenshot({
            scope: args.scope ?? 'screen',
            displayIndex: args.displayIndex ?? 0,
            hwnd: args.hwnd ?? null,
            region: args.region ?? null,
            maxWidth: args.maxWidth ?? 1600,
            maxHeight: args.maxHeight ?? 1080,
            format: args.format ?? 'png',
            quality: args.quality ?? 85,
            annotate: args.annotate ?? 'none',
            drawCursor: args.drawCursor !== false,
          });

          let filePath = null;
          if (args.saveToDisk !== false && shot.buffer) {
            filePath = safety.saveScreenshotBuffer(shot.buffer, shot.ext || 'png');
          }

          const record = captures.register({
            scope: shot.scope,
            originX: shot.originX,
            originY: shot.originY,
            captureWidth: shot.captureWidth,
            captureHeight: shot.captureHeight,
            imageWidth: shot.imageWidth,
            imageHeight: shot.imageHeight,
            windowHandle: shot.windowHandle ?? args.hwnd ?? null,
            windowTitle: shot.windowTitle ?? null,
            processName: shot.processName ?? null,
            filePath,
          });

          if (Array.isArray(shot.elements) && shot.elements.length > 0) {
            elements.replace(shot.elements, shot.windowHandle ?? args.hwnd ?? null, {
              windowTitle: shot.windowTitle ?? null,
              processName: shot.processName ?? null,
            });
          }

          const meta = {
            ok: true,
            captureId: record.captureId,
            scope: record.scope,
            origin: { x: record.originX, y: record.originY },
            captureSize: { width: record.captureWidth, height: record.captureHeight },
            imageSize: { width: record.imageWidth, height: record.imageHeight },
            scale: { x: Number(record.scaleX.toFixed(4)), y: Number(record.scaleY.toFixed(4)) },
            cursor: shot.cursor ?? null,
            windowTitle: shot.windowTitle ?? null,
            windowHandle: shot.windowHandle ?? null,
            filePath,
            byteSize: shot.buffer ? shot.buffer.length : 0,
            coordinateHint:
              'Click using coordinateSpace: "normalized" (0..1000 relative to this image), "screenshot" (pixels 0..imageWidth/imageHeight), or "screen" (physical desktop pixels).',
            ...(shot.elements?.length ? { elementCount: shot.elements.length, elements: shot.elements } : {}),
          };

          const content = [{ type: 'text', text: JSON.stringify(meta, null, 2) }];
          if (args.includeImage !== false && shot.buffer) {
            content.push({
              type: 'image',
              data: shot.buffer.toString('base64'),
              mimeType: shot.mimeType || 'image/png',
            });
          }
          return { content };
        }),
    },

    {
      name: 'inspect_ui',
      description:
        'Inspect the OS UI Automation / accessibility tree of the foreground window (or a target hwnd). Assigns ref IDs (e1, e2, ...) usable with click_element and set_element_value, and masks password fields automatically.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          hwnd: {
            type: 'string',
            description: 'Target window handle from list_windows. Defaults to the current foreground window.',
          },
          interactiveOnly: {
            type: 'boolean',
            default: true,
            description: 'When true, returns interactive controls (buttons, inputs, links, tabs, checkboxes, menus, list items). Set false to also include static text labels.',
          },
          maxDepth: {
            type: 'integer',
            minimum: 1,
            maximum: 20,
            default: 10,
            description: 'Maximum UI tree traversal depth.',
          },
          maxElements: {
            type: 'integer',
            minimum: 1,
            maximum: 300,
            default: 100,
            description: 'Maximum number of elements to return.',
          },
          query: {
            type: 'string',
            description: 'Optional case-insensitive filter matching element name, controlType, or automationId.',
          },
        },
      },
      handler: (args) =>
        runReadOnly('inspect_ui', args, async () => {
          const result = await backend.inspectUi({
            hwnd: args.hwnd ?? null,
            interactiveOnly: args.interactiveOnly !== false,
            maxDepth: args.maxDepth ?? 10,
            maxElements: args.maxElements ?? 100,
            query: args.query ?? '',
          });
          elements.replace(result.elements || [], result.windowHandle ?? args.hwnd ?? null, {
            windowTitle: result.windowTitle ?? null,
            processName: result.processName ?? null,
          });
          return textResult({
            ok: true,
            windowHandle: result.windowHandle ?? null,
            windowTitle: result.windowTitle ?? '',
            processName: result.processName ?? '',
            isElevated: Boolean(result.isElevated),
            elementCount: (result.elements || []).length,
            elements: result.elements || [],
            ...(result.note ? { note: result.note } : {}),
          });
        }),
    },

    // =========================================================================
    // 2. CORE INPUT ACTIONS (Eager core tools)
    // =========================================================================
    {
      name: 'click',
      description:
        'Click the mouse at (x, y) in physical "screen", "screenshot", or "normalized" (0..1000) coordinates. Supports left/right/middle buttons, single/double/triple click, and held modifier keys.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          x: { type: 'number', description: 'X coordinate in the chosen coordinateSpace.' },
          y: { type: 'number', description: 'Y coordinate in the chosen coordinateSpace.' },
          coordinateSpace: {
            type: 'string',
            enum: ['screen', 'screenshot', 'normalized'],
            default: 'screen',
            description: '"screen" = physical desktop pixels; "screenshot" = pixels in the referenced/latest screenshot; "normalized" = 0..1000 relative to the referenced/latest screenshot.',
          },
          captureId: {
            type: 'string',
            description: 'Optional captureId from screenshot (defaults to latest screenshot when using "screenshot" or "normalized").',
          },
          button: {
            type: 'string',
            enum: ['left', 'right', 'middle'],
            default: 'left',
          },
          clicks: {
            type: 'integer',
            minimum: 1,
            maximum: 3,
            default: 1,
            description: 'Number of clicks (1=single, 2=double, 3=triple).',
          },
          modifiers: {
            type: 'array',
            items: { type: 'string', enum: ['ctrl', 'shift', 'alt', 'meta'] },
            description: 'Optional modifier keys held during the click.',
          },
          settleMs: {
            type: 'integer',
            minimum: 0,
            maximum: 5000,
            default: 60,
            description: 'Optional delay in ms after clicking for UI animations to settle.',
          },
          allowProtected: {
            type: 'boolean',
            default: false,
            description: 'Set true ONLY after explicit user confirmation to interact with a protected app.',
          },
          ignoreFocusChange: {
            type: 'boolean',
            default: false,
            description: 'Set true to bypass WINDOW_FOCUS_CHANGED protection when clicking relative to a window-scoped screenshot.',
          },
          ...OBSERVE_AFTER_PROPS,
        },
        required: ['x', 'y'],
      },
      handler: (args) =>
        runGuardedInput(
          'click',
          args,
          async ({ guardContext }) => {
            const pt = guardContext.pt;
            const res = await backend.click({
              x: pt.x,
              y: pt.y,
              button: args.button ?? 'left',
              clicks: args.clicks ?? 1,
              modifiers: args.modifiers ?? [],
            });
            return { ...res, resolved: pt };
          },
          async ({ virtualBounds, preflight }) => {
            const pt = resolvePoint({
              x: args.x,
              y: args.y,
              coordinateSpace: args.coordinateSpace ?? 'screen',
              captureId: args.captureId ?? null,
              captureRegistry: captures,
              virtualBounds,
            });
            const pointWin = needsProtectedTargetCheck(args) ? await resolveWindowAtPoint(pt.x, pt.y, preflight) : null;
            return {
              ...getCaptureWindowGuard(args),
              targetWindows: pointWin ? [pointWin] : [],
              context: { pt },
            };
          },
          () => {
            const pre = tryPreResolvePoint(args.x, args.y, args.coordinateSpace ?? 'screen', args.captureId ?? null);
            return pre ? { points: [pre] } : {};
          },
        ),
    },

    {
      name: 'click_element',
      description:
        'Interact with a UI element by its ref ID (e.g. "e5") returned by inspect_ui or screenshot(annotate="ui"). Uses live UI Automation patterns (Invoke/Toggle/SelectionItem) or clicks the live center of the element.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          ref: {
            type: 'string',
            description: 'Element reference ID (e.g. "e1", "e12") from the latest inspect_ui or UI-annotated screenshot.',
          },
          method: {
            type: 'string',
            enum: ['auto', 'click', 'invoke'],
            default: 'auto',
            description: '"auto" prefers background native UIA Invoke/Toggle/SelectionItem patterns (when COMPUTER_USE_BACKGROUND_FIRST is enabled) and falls back to physical mouse click; "click" always moves mouse and clicks; "invoke" uses UI Automation Invoke/Toggle/SelectionItem pattern directly.',
          },
          button: {
            type: 'string',
            enum: ['left', 'right', 'middle'],
            default: 'left',
          },
          clicks: {
            type: 'integer',
            minimum: 1,
            maximum: 3,
            default: 1,
          },
          settleMs: {
            type: 'integer',
            minimum: 0,
            maximum: 5000,
            default: 60,
          },
          allowProtected: { type: 'boolean', default: false },
          confirmHighStakes: {
            type: 'boolean',
            default: false,
            description: 'Set true ONLY after explicit user confirmation for destructive or externally visible actions (Delete, Send, Publish, Purchase).',
          },
          ...OBSERVE_AFTER_PROPS,
        },
        required: ['ref'],
      },
      handler: (args) =>
        runGuardedInput(
          'click_element',
          args,
          async ({ guardContext }) => {
            const el = guardContext?.el ?? elements.get(args.ref);
            if (!el) {
              throw new Error(
                `Unknown element ref "${args.ref}". Run inspect_ui or screenshot(annotate="ui") first to refresh refs.`,
              );
            }
            await assertHighStakesConfirmed({ tool: 'click_element', args, element: el });
            await assertHighStakesConfirmed({ tool: 'click_by_name', args, element: el });

            const method = args.method ?? 'auto';
            const button = args.button ?? 'left';
            const clicks = args.clicks ?? 1;
            const canBgInvoke =
              safety.backgroundFirst &&
              method !== 'click' &&
              button === 'left' &&
              clicks === 1 &&
              Array.isArray(el.patterns) &&
              el.patterns.some((p) => p === 'Invoke' || p === 'Toggle' || p === 'SelectionItem' || p === 'ExpandCollapse');

            // Only bring the owning window to the foreground when a physical mouse click is needed.
            // When background UIA invocation is available, leave the user's active window & cursor undisturbed!
            if (!canBgInvoke && method !== 'invoke' && el.windowHandle) {
              await backend.focusWindow({ hwnd: el.windowHandle }).catch(() => {});
              await sleep(25);
            }
            return backend.clickElement({
              element: el,
              method,
              button,
              clicks,
            });
          },
          async ({ foregroundWindow, preflight }) => {
            const el = elements.get(args.ref);
            const targetWin = el && needsProtectedTargetCheck(args)
              ? await resolveWindowForElement(el, foregroundWindow, preflight)
              : null;
            return {
              targetWindows: targetWin ? [targetWin] : [],
              context: { el },
            };
          },
          () => {
            const el = elements.get(args.ref);
            return el?.windowHandle && !el.processName && !el.windowTitle ? { hwnd: el.windowHandle } : {};
          },
        ),
    },

    {
      name: 'click_by_name',
      description:
        'Find an interactive UI control in the active (or target) window by its visible label, localized alias (e.g. "2"/"Two"/"Två", "×"/"Multiply", "Save", or a filename in Word/Explorer), or AutomationId and click/invoke it with zero-pixel coordinate error. Prefers background UIA Invoke/Toggle/SelectionItem and falls back to physical click on the exact live center.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Visible label, partial name, AutomationId, or button symbol (e.g. "2", "Multiply", "Equals", "Save", "Report.docx").',
          },
          controlType: {
            type: 'string',
            description: 'Optional control type hint (e.g. "Button", "ListItem", "MenuItem", "TabItem", "Edit").',
          },
          hwnd: {
            type: 'string',
            description: 'Optional window handle (omit to target the active foreground window).',
          },
          method: {
            type: 'string',
            enum: ['auto', 'click', 'invoke'],
            default: 'auto',
          },
          clicks: {
            type: 'integer',
            minimum: 1,
            maximum: 3,
            default: 1,
          },
          value: {
            type: 'string',
            description: 'Optional text/value to type into this named field after focus verification (e.g. name="Font Size", value="16", pressEnter=true). Refuses to type if keyboard focus did not land on the target control, preventing accidental overwrites.',
          },
          clearFirst: {
            type: 'boolean',
            default: true,
            description: 'When value is set, clear existing field contents first (default true).',
          },
          pressEnter: {
            type: 'boolean',
            default: true,
            description: 'When value is set, press Enter afterward to commit (default true).',
          },
          settleMs: {
            type: 'integer',
            minimum: 0,
            maximum: 5000,
            default: 0,
          },
          allowProtected: { type: 'boolean', default: false },
          confirmHighStakes: {
            type: 'boolean',
            default: false,
            description: 'Set true ONLY after explicit user confirmation for destructive or externally visible actions (Delete, Send, Publish, Purchase).',
          },
          ...OBSERVE_AFTER_PROPS,
        },
        required: ['name'],
      },
      handler: (args) =>
        runGuardedInput(
          'click_by_name',
          args,
          async ({ guardContext }) => {
            let ui = guardContext?.ui;
            if (!ui) {
              throw new Error('Unable to inspect UI Automation tree for the active window.');
            }
            const wantsValue = args.value !== undefined && args.value !== null;
            let matchedLandmark = null;
            let spatialIconHit = null;

            // 1. Check user-taught UI Landmarks ("App Launcher", "Product Dropdown", etc.) first!
            const savedLm = landmarks.findMatching(args.name, {
              processName: ui.processName || '',
              windowTitle: ui.windowTitle || '',
            });
            let matched = null;
            if (savedLm) {
              const resolvedLm = landmarks.resolveInUi(savedLm, ui.elements || [], ui.windowBounds || null);
              if (resolvedLm?.element) {
                matchedLandmark = { id: savedLm.id, nickname: savedLm.nickname, strategy: resolvedLm.strategy };
                matched = resolvedLm.element;
              } else if (resolvedLm?.clickPoint && !wantsValue) {
                matchedLandmark = { id: savedLm.id, nickname: savedLm.nickname, strategy: resolvedLm.strategy };
                if (needsProtectedTargetCheck(args)) {
                  const ptWin = await resolveWindowAtPoint(resolvedLm.clickPoint.x, resolvedLm.clickPoint.y);
                  if (ptWin && safety.matchProtectedCandidate(ptWin)) {
                    safety.assertInputAllowed({
                      tool: 'click_by_name',
                      targetWindows: [ptWin],
                      allowProtected: Boolean(args.allowProtected),
                    });
                  }
                }
                if (ui.windowHandle) {
                  await backend.focusWindow({ hwnd: ui.windowHandle }).catch(() => {});
                  await sleep(20);
                }
                await assertHighStakesConfirmed({
                  tool: 'click_by_name',
                  args,
                  element: { name: savedLm.nickname },
                });
                const ptRes = await backend.click({
                  x: resolvedLm.clickPoint.x,
                  y: resolvedLm.clickPoint.y,
                  button: 'left',
                  clicks: args.clicks ?? 1,
                });
                return {
                  ...ptRes,
                  landmark: matchedLandmark,
                  resolved: resolvedLm.clickPoint,
                };
              }
            }

            if (!matched) {
              matched = findBestUiElement(ui.elements || [], args.name, args.controlType || '', {
                expectEditable: wantsValue,
              });
            }
            if (!matched && wantsValue) {
              // Allow matching a partial column header / static form label so spatial resolution can find its cell/input
              matched = findBestUiElement(ui.elements || [], args.name, '', { expectEditable: false });
            }
            if (!matched && !wantsValue) {
              // Universal spatial/icon fallback ("dropdown arrow next to Search a product", "tiled box in the upper left")
              spatialIconHit = resolveSpatialOrIconTarget(ui.elements || [], args.name, ui.windowBounds || null);
              if (spatialIconHit?.element) {
                matched = spatialIconHit.element;
              }
            }
            let el = matched ? (elements.get(matched.ref) || matched) : null;

            // Phase 2 deep targeted lookup: on deep web apps / ERPs (Odoo, Dynamics, Chrome/Edge)
            // or stale cache, run one deep filtered query directly for args.name before failing!
            if (!el && typeof backend.inspectUi === 'function') {
              const deepQueries = [String(args.name || '').trim()];
              const lowQ = deepQueries[0].toLowerCase();
              if (lowQ === 'create') deepQueries.push('New');
              else if (lowQ === 'new') deepQueries.push('Create');
              for (const dq of deepQueries) {
                if (!dq) continue;
                const deepUi = await backend.inspectUi({
                  hwnd: args.hwnd ?? null,
                  interactiveOnly: !wantsValue,
                  maxDepth: 28,
                  maxElements: 80,
                  query: dq,
                }).catch(() => null);
                if (deepUi && Array.isArray(deepUi.elements) && deepUi.elements.length > 0) {
                  elements.replace(deepUi.elements, deepUi.windowHandle ?? args.hwnd ?? null, {
                    windowTitle: deepUi.windowTitle ?? null,
                    processName: deepUi.processName ?? null,
                  });
                  matched =
                    findBestUiElement(deepUi.elements, args.name, args.controlType || '', { expectEditable: wantsValue }) ||
                    (wantsValue ? findBestUiElement(deepUi.elements, args.name, '', { expectEditable: false }) : null);
                  el = matched ? (elements.get(matched.ref) || matched) : null;
                  if (el) {
                    ui = deepUi;
                    break;
                  }
                }
              }
            }

            if (!el) {
              // Final spatial/icon retry on the latest UI tree (e.g. if a deep query refreshed elements)
              if (!wantsValue) {
                spatialIconHit = resolveSpatialOrIconTarget(ui.elements || [], args.name, ui.windowBounds || null);
                if (spatialIconHit?.element) {
                  el = elements.get(spatialIconHit.element.ref) || spatialIconHit.element;
                }
              }
            }
            if (!el) {
              const available = (ui.elements || [])
                .filter((e) => e.name || e.helpText)
                .slice(0, 30)
                .map((e) => `${e.controlType}: "${e.name || e.helpText}" (${e.ref})`);
              return {
                ok: false,
                error: 'ELEMENT_NOT_FOUND',
                message: `No UI element matching "${args.name}" was found in "${ui.windowTitle || ui.processName}".`,
                windowTitle: ui.windowTitle ?? '',
                availableControls: available,
              };
            }

            if (wantsValue) {
              // Universal table-header & form-label resolution:
              // If the user asked to edit a field by its column header or static label
              // (e.g. HeaderItem "Quantity" above data cell "1.00", or Text "Customer" beside an input),
              // resolve to the actual adjacent editable cell/input instead of clicking the sort header!
              let resolvedFromLabel = null;
              if (!isDirectlyEditableElement(el) && isNonEditableLabelOrHeader(el)) {
                let spatial = resolveEditableTargetForLabel(ui.elements || [], el);
                if (!spatial && typeof backend.inspectUi === 'function') {
                  // Include non-interactive elements (table cells exposed as Text/DataItem) to map header -> cell!
                  const fullUi = await backend.inspectUi({
                    hwnd: args.hwnd ?? null,
                    interactiveOnly: false,
                    maxDepth: 28,
                    maxElements: 220,
                    query: '',
                  }).catch(() => null);
                  if (fullUi && Array.isArray(fullUi.elements) && fullUi.elements.length > 0) {
                    elements.replace(fullUi.elements, fullUi.windowHandle ?? args.hwnd ?? null, {
                      windowTitle: fullUi.windowTitle ?? null,
                      processName: fullUi.processName ?? null,
                    });
                    const freshLabel = findBestUiElement(fullUi.elements, args.name, '', { expectEditable: false }) || el;
                    spatial = resolveEditableTargetForLabel(fullUi.elements, freshLabel);
                    if (spatial) {
                      ui = fullUi;
                      el = freshLabel;
                    }
                  }
                }
                if (spatial?.element) {
                  resolvedFromLabel = {
                    label: el.name,
                    labelType: el.controlType,
                    strategy: spatial.strategy,
                  };
                  el = elements.get(spatial.element.ref) || spatial.element;
                } else {
                  return {
                    ok: false,
                    error: 'NON_EDITABLE_CONTROL',
                    message:
                      `Matched "${el.name}" (${el.controlType}), which is a column header or static label — NOT an editable input field — and no aligned data cell or input was found beside/under it. ` +
                      'Do NOT click column headers to edit values; target the actual value cell (e.g. click the cell value directly using 0..1000 grid coordinates).',
                    matched: {
                      ref: el.ref,
                      name: el.name,
                      controlType: el.controlType,
                      center: el.center,
                    },
                  };
                }
              }

              if (el.windowHandle) {
                await backend.focusWindow({ hwnd: el.windowHandle }).catch(() => {});
                await sleep(25);
              }
              const res = await backend.setElementValue({
                element: el,
                value: String(args.value),
                clearFirst: args.clearFirst !== false,
                pressEnter: args.pressEnter !== false,
              });
              return {
                ...res,
                ...(resolvedFromLabel ? { resolvedFromLabel } : {}),
                matched: {
                  ref: el.ref,
                  name: el.name,
                  controlType: el.controlType,
                  center: el.center,
                },
              };
            }
            // If spatial icon resolver targeted a field's right-edge dropdown caret (e.g. "dropdown arrow next to Search a product"),
            // click the right edge of the input/ComboBox and press ArrowDown if needed to open the dropdown list cleanly!
            if (spatialIconHit?.strategy === 'dropdown_right_edge' && spatialIconHit.clickPoint) {
              if (el.windowHandle) {
                await backend.focusWindow({ hwnd: el.windowHandle }).catch(() => {});
                await sleep(20);
              }
              const clickRes = await backend.click({
                x: spatialIconHit.clickPoint.x,
                y: spatialIconHit.clickPoint.y,
                button: 'left',
                clicks: 1,
              });
              if (spatialIconHit.openViaKey && clickRes?.verification?.warning === 'NO_VISUAL_CHANGE' && typeof backend.pressKeys === 'function') {
                await backend.pressKeys({ keys: [spatialIconHit.openViaKey], repeat: 1 }).catch(() => {});
              }
              return {
                ...clickRes,
                spatialStrategy: spatialIconHit.strategy,
                resolved: spatialIconHit.clickPoint,
                matched: {
                  ref: el.ref,
                  name: el.name,
                  controlType: el.controlType,
                  center: el.center,
                },
              };
            }

            await assertHighStakesConfirmed({ tool: 'click_by_name', args, element: el });

            const method = args.method ?? 'auto';
            const clicks = args.clicks ?? 1;
            const canBgInvoke =
              safety.backgroundFirst &&
              method !== 'click' &&
              clicks === 1 &&
              Array.isArray(el.patterns) &&
              el.patterns.some((p) => p === 'Invoke' || p === 'Toggle' || p === 'SelectionItem' || p === 'ExpandCollapse');

            if (!canBgInvoke && method !== 'invoke' && el.windowHandle) {
              await backend.focusWindow({ hwnd: el.windowHandle }).catch(() => {});
              await sleep(20);
            }
            let res;
            try {
              res = await backend.clickElement({
                element: el,
                method,
                button: 'left',
                clicks,
              });
            } catch (err) {
              // If a cached UIA handle became stale mid-session, refresh once and retry cleanly.
              if (guardContext?.fromCache && !/USER_STOPPED|USER_ACTIVE|WINDOW_FOCUS_CHANGED/.test(err?.code || err?.message || '')) {
                const freshUi = await backend.inspectUi({
                  hwnd: args.hwnd ?? null,
                  interactiveOnly: true,
                  maxDepth: 12,
                  maxElements: 120,
                  query: '',
                });
                elements.replace(freshUi.elements || [], freshUi.windowHandle ?? args.hwnd ?? null, {
                  windowTitle: freshUi.windowTitle ?? null,
                  processName: freshUi.processName ?? null,
                });
                const freshMatch = findBestUiElement(freshUi.elements || [], args.name, args.controlType || '');
                const freshEl = freshMatch ? (elements.get(freshMatch.ref) || freshMatch) : null;
                if (!freshEl) throw err;
                res = await backend.clickElement({ element: freshEl, method, button: 'left', clicks });
              } else {
                throw err;
              }
            }
            return {
              ...res,
              cacheHit: Boolean(guardContext?.fromCache),
              ...(matchedLandmark ? { landmark: matchedLandmark } : {}),
              ...(spatialIconHit ? { spatialStrategy: spatialIconHit.strategy } : {}),
              matched: {
                ref: el.ref,
                name: el.name,
                controlType: el.controlType,
                center: el.center,
              },
            };
          },
          async ({ foregroundWindow, preflight }) => {
            // Fast-path (<0.5ms): reuse cached UIA elements if the target window handle matches
            // our fresh cache (<5s old) AND the requested control is already in cache!
            // Eliminates 200-450ms COM UIA tree walks on every consecutive Calculator/Ribbon click!
            const targetHwnd = args.hwnd ?? foregroundWindow?.hwnd ?? null;
            const cacheFresh =
              targetHwnd &&
              elements.windowHandle &&
              String(elements.windowHandle).toLowerCase() === String(targetHwnd).toLowerCase() &&
              elements.count() > 0 &&
              Date.now() - (elements.updatedAtMs || 0) < 5000;

            let ui = null;
            let fromCache = false;
            if (cacheFresh) {
              const cachedList = elements.list();
              const wantsVal = args.value !== undefined && args.value !== null;
              const hasLm = Boolean(
                landmarks.findMatching(args.name, {
                  processName: elements.processName ?? foregroundWindow?.processName ?? '',
                  windowTitle: elements.windowTitle ?? foregroundWindow?.title ?? '',
                }),
              );
              const hit = !hasLm ? findBestUiElement(cachedList, args.name, args.controlType || '', { expectEditable: wantsVal }) : null;
              if (hit && (!wantsVal || isDirectlyEditableElement(hit))) {
                fromCache = true;
                ui = {
                  windowHandle: elements.windowHandle,
                  windowTitle: elements.windowTitle ?? foregroundWindow?.title ?? '',
                  processName: elements.processName ?? foregroundWindow?.processName ?? '',
                  windowBounds: foregroundWindow?.bounds ?? null,
                  elements: cachedList,
                };
              }
            }

            if (!ui) {
              ui = await backend.inspectUi({
                hwnd: args.hwnd ?? null,
                interactiveOnly: true,
                maxDepth: 12,
                maxElements: 120,
                query: '',
              });
              elements.replace(ui.elements || [], ui.windowHandle ?? args.hwnd ?? null, {
                windowTitle: ui.windowTitle ?? null,
                processName: ui.processName ?? null,
              });
            }
            const targetWindows = [];
            if (needsProtectedTargetCheck(args)) {
              targetWindows.push({
                role: 'target UI element window',
                hwnd: ui.windowHandle ?? args.hwnd ?? null,
                title: ui.windowTitle ?? '',
                processName: ui.processName ?? '',
              });
              if (args.hwnd) {
                const win = await resolveWindowByHandle(args.hwnd, foregroundWindow, preflight);
                if (win) targetWindows.push({ ...win, role: 'target window' });
              }
            }
            return {
              targetWindows,
              context: { ui, fromCache },
            };
          },
          () => (args.hwnd ? { hwnd: args.hwnd } : {}),
        ),
    },

    {
      name: 'type_text',
      description:
        'Type Unicode text into the currently focused control (or into a specific UI element via targetRef). Handles international characters cleanly regardless of OS keyboard layout.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          text: {
            type: 'string',
            description: 'Text to type. Newlines ("\\n") are sent as Enter keys.',
          },
          targetRef: {
            type: 'string',
            description: 'Optional element ref from inspect_ui to click/focus before typing.',
          },
          clearFirst: {
            type: 'boolean',
            default: false,
            description: 'If true, sends Select All + Backspace before typing.',
          },
          pressEnter: {
            type: 'boolean',
            default: false,
            description: 'If true, presses Enter after typing.',
          },
          delayMs: {
            type: 'integer',
            minimum: 0,
            maximum: 100,
            default: 0,
            description: 'Optional per-character typing delay in ms (useful for slow legacy apps).',
          },
          settleMs: {
            type: 'integer',
            minimum: 0,
            maximum: 5000,
            default: 0,
          },
          allowProtected: { type: 'boolean', default: false },
          ...OBSERVE_AFTER_PROPS,
        },
        required: ['text'],
      },
      handler: (args) =>
        runGuardedInput(
          'type_text',
          args,
          async ({ guardContext }) => {
            if (args.targetRef) {
              const el = guardContext?.el ?? elements.get(args.targetRef);
              if (!el) {
                throw new Error(`Unknown targetRef "${args.targetRef}". Run inspect_ui first.`);
              }
              if (el.windowHandle) {
                await backend.focusWindow({ hwnd: el.windowHandle }).catch(() => {});
                await sleep(25);
              }
              await backend.clickElement({ element: el, method: 'click', button: 'left', clicks: 1 });
              await sleep(30);
            }
            return backend.typeText({
              text: args.text,
              clearFirst: Boolean(args.clearFirst),
              pressEnter: Boolean(args.pressEnter),
              delayMs: args.delayMs ?? 0,
            });
          },
          async ({ foregroundWindow, preflight }) => {
            if (!args.targetRef) return {};
            const el = elements.get(args.targetRef);
            const targetWin = el && needsProtectedTargetCheck(args)
              ? await resolveWindowForElement(el, foregroundWindow, preflight)
              : null;
            return {
              targetWindows: targetWin ? [targetWin] : [],
              context: { el },
            };
          },
          () => {
            const el = args.targetRef ? elements.get(args.targetRef) : null;
            return el?.windowHandle && !el.processName && !el.windowTitle ? { hwnd: el.windowHandle } : {};
          },
        ),
    },

    {
      name: 'press_keys',
      description:
        'Press a single key or key combination (e.g. "ctrl+s", "alt+tab", "win+r", "ctrl+shift+p", "enter", "escape", "arrowdown", "f5").',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          keys: {
            type: 'string',
            description: 'Key or "+"-separated key combo (e.g. "ctrl+c", "alt+f4", "win+d", "enter", "tab", "escape", "f2").',
          },
          repeat: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            default: 1,
            description: 'Number of times to repeat the key press.',
          },
          settleMs: {
            type: 'integer',
            minimum: 0,
            maximum: 5000,
            default: 50,
          },
          allowProtected: { type: 'boolean', default: false },
          confirmHighStakes: {
            type: 'boolean',
            default: false,
            description: 'Set true ONLY after explicit user confirmation for destructive hotkeys (e.g. Shift+Delete, Alt+F4, Ctrl+Shift+Delete).',
          },
          ...OBSERVE_AFTER_PROPS,
        },
        required: ['keys'],
      },
      handler: (args) =>
        runGuardedInput('press_keys', args, async () => {
          await assertHighStakesConfirmed({ tool: 'press_keys', args });
          return backend.pressKeys({
            keys: args.keys,
            repeat: args.repeat ?? 1,
          });
        }),
    },

    {
      name: 'batch',
      description:
        'Execute an ordered sequence of 1..15 desktop actions in a SINGLE turn (dramatically faster than separate tool calls). Runs all safety guardrails before every step, stops immediately on the first error, and supports inline observeAfter ("screenshot", "screenshot_ui", or "ui") so you can act and verify in one round-trip.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            minItems: 1,
            maxItems: 15,
            description: 'Ordered actions to execute. Each item must include "action" (e.g. "focus_window", "click_element", "set_element_value", "type_text", "press_keys", "click", "scroll", "drag", "wait", "manage_window", "launch_app", "clipboard_set", "annotate_screen") plus that tool\'s arguments.',
            items: {
              type: 'object',
              additionalProperties: true,
              properties: {
                action: {
                  type: 'string',
                  enum: Array.from(BATCH_ALLOWED_ACTIONS),
                  description: 'Desktop tool name to execute for this step.',
                },
              },
              required: ['action'],
            },
          },
          stepDelayMs: {
            type: 'integer',
            minimum: 0,
            maximum: 2000,
            default: 10,
            description: 'Default settle delay (ms) between steps unless a step specifies its own settleMs.',
          },
          allowProtected: {
            type: 'boolean',
            default: false,
            description: 'Set true ONLY after explicit user confirmation to interact with a protected app.',
          },
          confirmHighStakes: {
            type: 'boolean',
            default: false,
            description: 'Set true ONLY after explicit user confirmation for destructive or externally visible batch steps.',
          },
          ...OBSERVE_AFTER_PROPS,
        },
        required: ['steps'],
      },
      handler: async (args) => {
        const started = Date.now();
        const steps = Array.isArray(args?.steps) ? args.steps : [];
        if (steps.length === 0 || steps.length > 15) {
          throw new Error('batch requires between 1 and 15 steps.');
        }

        if (safety.readOnly) {
          safety.assertInputAllowed({ tool: 'batch' });
        }

        const stepDelay = Math.max(0, Math.min(2000, args?.stepDelayMs ?? 10));
        const results = [];

        for (let i = 0; i < steps.length; i++) {
          const rawStep = steps[i];
          const action = rawStep?.action;
          if (!action || !BATCH_ALLOWED_ACTIONS.has(action)) {
            const errMsg = `Unsupported batch step action "${action}" at index ${i}.`;
            safety.writeAudit({
              tool: 'batch',
              params: args,
              ok: false,
              errorCode: 'INVALID_BATCH_STEP',
              durationMs: Date.now() - started,
            });
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      ok: false,
                      error: 'INVALID_BATCH_STEP',
                      message: errMsg,
                      completedSteps: i,
                      totalSteps: steps.length,
                      failedStepIndex: i,
                      failedAction: action ?? null,
                      results,
                    },
                    null,
                    2,
                  ),
                },
              ],
            };
          }

          const stepTool = toolByName.get(action);
          const { action: _ignored, ...stepParams } = rawStep;
          const stepArgs = {
            ...stepParams,
            observeAfter: 'none',
            ...(stepParams.settleMs === undefined ? { settleMs: stepDelay } : {}),
            ...(stepParams.allowProtected === undefined && args?.allowProtected ? { allowProtected: true } : {}),
            ...(stepParams.confirmHighStakes === undefined && args?.confirmHighStakes ? { confirmHighStakes: true } : {}),
          };

          try {
            const res = await stepTool.handler(stepArgs);
            let parsed = null;
            try {
              parsed = res?.content?.[0]?.text ? JSON.parse(res.content[0].text) : res;
            } catch {
              parsed = res;
            }
            const stepSoftFailed = parsed && typeof parsed === 'object' && parsed.ok === false;
            if (res?.isError || stepSoftFailed) {
              const errCode = parsed?.error || 'STEP_FAILED';
              const errMessage = parsed?.message || `Batch step ${i} (${action}) failed.`;
              safety.writeAudit({
                tool: 'batch',
                params: args,
                ok: false,
                errorCode: errCode,
                durationMs: Date.now() - started,
              });
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify(
                      {
                        ok: false,
                        error: errCode,
                        message: errMessage,
                        completedSteps: i,
                        totalSteps: steps.length,
                        failedStepIndex: i,
                        failedAction: action,
                        results,
                      },
                      null,
                      2,
                    ),
                  },
                ],
              };
            }
            results.push({ step: i, action, ok: true, result: parsed });
          } catch (err) {
            const errCode = err?.code || err?.name || 'STEP_ERROR';
            safety.writeAudit({
              tool: 'batch',
              params: args,
              ok: false,
              errorCode: errCode,
              durationMs: Date.now() - started,
            });
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      ok: false,
                      error: errCode,
                      message: err?.message || String(err),
                      completedSteps: i,
                      totalSteps: steps.length,
                      failedStepIndex: i,
                      failedAction: action,
                      results,
                    },
                    null,
                    2,
                  ),
                },
              ],
            };
          }
        }

        let obs = { meta: null, imageBlock: null };
        if (args?.observeAfter && args.observeAfter !== 'none') {
          obs = await runObserveAfter(args);
        }

        safety.writeAudit({
          tool: 'batch',
          params: args,
          ok: true,
          durationMs: Date.now() - started,
        });

        // Hoist visual verification across mutating steps so NO_VISUAL_CHANGE inside a batch is never silently swallowed
        const mutatingStepVerifications = results
          .map((r) => r?.result?.verification)
          .filter((v) => v && typeof v === 'object' && v.checked);
        let batchVerification = null;
        if (mutatingStepVerifications.length > 0) {
          const anyChanged = mutatingStepVerifications.some((v) => v.visualChanged);
          const lastWarn = [...mutatingStepVerifications].reverse().find((v) => v.warning === 'NO_VISUAL_CHANGE');
          batchVerification = anyChanged
            ? { checked: true, verified: true, visualChanged: true }
            : {
                checked: true,
                verified: false,
                visualChanged: false,
                warning: 'NO_VISUAL_CHANGE',
                hint: lastWarn?.hint || 'NO_VISUAL_CHANGE: None of the batch steps caused a visible change on screen.',
              };
        }

        const payload = {
          ok: true,
          completedSteps: results.length,
          totalSteps: steps.length,
          durationMs: Date.now() - started,
          ...(batchVerification ? { verification: batchVerification } : {}),
          results,
          ...(obs.meta ? { observation: obs.meta } : {}),
        };
        const content = [{ type: 'text', text: JSON.stringify(payload, null, 2) }];
        if (obs.imageBlock) content.push(obs.imageBlock);
        return { content };
      },
    },

    // =========================================================================
    // 3. DISPLAYS, WINDOWS & STATUS (Lazy tools)
    // =========================================================================
    {
      name: 'status',
      description:
        'Return Computer Use backend health, OS platform, display virtual bounds, DPI awareness, live cursor coordinates, active foreground window, and active safety guardrails.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { type: 'object', properties: {} },
      handler: (args) =>
        runReadOnly('status', args, async () => {
          const st = await backend.getStatus();
          return textResult({
            ok: true,
            ...st,
            safety: safety.getConfig(),
            registries: {
              recentCaptures: captures.count(),
              cachedUiElements: elements.count(),
            },
          });
        }),
    },

    {
      name: 'list_displays',
      description:
        'List all connected monitors with physical bounds, work area, DPI scale factor, primary flag, and total virtual desktop bounding rectangle.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { type: 'object', properties: {} },
      handler: (args) =>
        runReadOnly('list_displays', args, async () => {
          const disp = await backend.listDisplays();
          cachedVirtualBounds = disp.virtualBounds;
          return textResult({ ok: true, ...disp });
        }),
    },

    {
      name: 'list_windows',
      description:
        'List visible top-level desktop windows with handle (hwnd), title, processName, pid, bounds, foreground/minimized/maximized state, and whether the window is UAC-elevated.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Optional case-insensitive substring filter matched against window title or process name.',
          },
        },
      },
      handler: (args) =>
        runReadOnly('list_windows', args, async () => {
          const res = await backend.listWindows({ query: args.query ?? '' });
          return textResult({ ok: true, count: res.windows.length, windows: res.windows });
        }),
    },

    {
      name: 'focus_window',
      description:
        'Restore (if minimized) and bring a desktop window to the foreground by hwnd, titleContains, or processName.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          hwnd: { type: 'string', description: 'Exact window handle from list_windows.' },
          titleContains: { type: 'string', description: 'Case-insensitive substring of the window title.' },
          processName: { type: 'string', description: 'Case-insensitive process name (e.g. "notepad", "code").' },
          settleMs: { type: 'integer', minimum: 0, maximum: 5000, default: 60 },
          allowProtected: { type: 'boolean', default: false },
        },
      },
      handler: (args) =>
        runGuardedInput(
          'focus_window',
          args,
          async () => {
            if (!args.hwnd && !args.titleContains && !args.processName) {
              throw new Error('Provide at least one of hwnd, titleContains, or processName.');
            }
            return backend.focusWindow({
              hwnd: args.hwnd ?? null,
              titleContains: args.titleContains ?? null,
              processName: args.processName ?? null,
            });
          },
          async ({ foregroundWindow, preflight }) => {
            if (!needsProtectedTargetCheck(args)) return {};
            const targets = await resolveFocusTargets(args, foregroundWindow, preflight);
            return { targetWindows: targets };
          },
          () => (args.hwnd ? { hwnd: args.hwnd } : {}),
        ),
    },

    {
      name: 'manage_window',
      description: 'Minimize, maximize, restore, close, or move/resize a desktop window.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          hwnd: { type: 'string', description: 'Window handle from list_windows. Defaults to foreground window.' },
          action: {
            type: 'string',
            enum: ['minimize', 'maximize', 'restore', 'close', 'move_resize'],
            description: 'Window management action to perform.',
          },
          x: { type: 'integer', description: 'New X position (for move_resize).' },
          y: { type: 'integer', description: 'New Y position (for move_resize).' },
          width: { type: 'integer', minimum: 50, description: 'New width in pixels (for move_resize).' },
          height: { type: 'integer', minimum: 50, description: 'New height in pixels (for move_resize).' },
          allowProtected: { type: 'boolean', default: false },
          confirmHighStakes: {
            type: 'boolean',
            default: false,
            description: 'Set true ONLY after explicit user confirmation when action="close".',
          },
        },
        required: ['action'],
      },
      handler: (args) =>
        runGuardedInput(
          'manage_window',
          args,
          async () => {
            await assertHighStakesConfirmed({ tool: 'manage_window', args });
            return backend.manageWindow({
              hwnd: args.hwnd ?? null,
              action: args.action,
              x: args.x,
              y: args.y,
              width: args.width,
              height: args.height,
            });
          },
          async ({ foregroundWindow, preflight }) => {
            if (!args.hwnd || !needsProtectedTargetCheck(args)) return {};
            const targetWin = await resolveWindowByHandle(args.hwnd, foregroundWindow, preflight);
            return { targetWindows: targetWin ? [{ ...targetWin, role: 'target window' }] : [] };
          },
          () => (args.hwnd ? { hwnd: args.hwnd } : {}),
        ),
    },

    // =========================================================================
    // 4. ADVANCED MOUSE, UI VALUE, CLIPBOARD & APP LAUNCH (Lazy tools)
    // =========================================================================
    {
      name: 'move_mouse',
      description: 'Move the mouse cursor to (x, y) without clicking (useful for hover states and tooltips).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          coordinateSpace: {
            type: 'string',
            enum: ['screen', 'screenshot', 'normalized'],
            default: 'screen',
          },
          captureId: { type: 'string' },
          durationMs: { type: 'integer', minimum: 0, maximum: 3000, default: 0 },
          allowProtected: { type: 'boolean', default: false },
          ignoreFocusChange: { type: 'boolean', default: false },
        },
        required: ['x', 'y'],
      },
      handler: (args) =>
        runGuardedInput(
          'move_mouse',
          args,
          async ({ guardContext }) => {
            const pt = guardContext.pt;
            const res = await backend.moveMouse({ x: pt.x, y: pt.y, durationMs: args.durationMs ?? 0 });
            return { ...res, resolved: pt };
          },
          async ({ virtualBounds, preflight }) => {
            const pt = resolvePoint({
              x: args.x,
              y: args.y,
              coordinateSpace: args.coordinateSpace ?? 'screen',
              captureId: args.captureId ?? null,
              captureRegistry: captures,
              virtualBounds,
            });
            const pointWin = needsProtectedTargetCheck(args) ? await resolveWindowAtPoint(pt.x, pt.y, preflight) : null;
            return {
              ...getCaptureWindowGuard(args),
              targetWindows: pointWin ? [pointWin] : [],
              context: { pt },
            };
          },
          () => {
            const pre = tryPreResolvePoint(args.x, args.y, args.coordinateSpace ?? 'screen', args.captureId ?? null);
            return pre ? { points: [pre] } : {};
          },
        ),
    },

    {
      name: 'drag',
      description: 'Smoothly drag the mouse from (startX, startY) to (endX, endY) while holding a mouse button.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          startX: { type: 'number' },
          startY: { type: 'number' },
          endX: { type: 'number' },
          endY: { type: 'number' },
          coordinateSpace: {
            type: 'string',
            enum: ['screen', 'screenshot', 'normalized'],
            default: 'screen',
          },
          captureId: { type: 'string' },
          button: { type: 'string', enum: ['left', 'right', 'middle'], default: 'left' },
          durationMs: { type: 'integer', minimum: 50, maximum: 5000, default: 220 },
          steps: { type: 'integer', minimum: 2, maximum: 60, default: 14 },
          settleMs: { type: 'integer', minimum: 0, maximum: 5000, default: 60 },
          allowProtected: { type: 'boolean', default: false },
          ignoreFocusChange: { type: 'boolean', default: false },
        },
        required: ['startX', 'startY', 'endX', 'endY'],
      },
      handler: (args) =>
        runGuardedInput(
          'drag',
          args,
          async ({ guardContext }) => {
            const { start, end } = guardContext;
            return backend.drag({
              startX: start.x,
              startY: start.y,
              endX: end.x,
              endY: end.y,
              button: args.button ?? 'left',
              durationMs: args.durationMs ?? 220,
              steps: args.steps ?? 14,
            });
          },
          async ({ virtualBounds, preflight }) => {
            const start = resolvePoint({
              x: args.startX,
              y: args.startY,
              coordinateSpace: args.coordinateSpace ?? 'screen',
              captureId: args.captureId ?? null,
              captureRegistry: captures,
              virtualBounds,
            });
            const end = resolvePoint({
              x: args.endX,
              y: args.endY,
              coordinateSpace: args.coordinateSpace ?? 'screen',
              captureId: args.captureId ?? null,
              captureRegistry: captures,
              virtualBounds,
            });
            const targetWindows = [];
            if (needsProtectedTargetCheck(args)) {
              const [startWin, endWin] = await Promise.all([
                resolveWindowAtPoint(start.x, start.y, preflight),
                start.x === end.x && start.y === end.y ? null : resolveWindowAtPoint(end.x, end.y, preflight),
              ]);
              if (startWin) targetWindows.push(startWin);
              if (endWin) targetWindows.push(endWin);
            }
            return {
              ...getCaptureWindowGuard(args),
              targetWindows,
              context: { start, end },
            };
          },
          () => {
            const space = args.coordinateSpace ?? 'screen';
            const s = tryPreResolvePoint(args.startX, args.startY, space, args.captureId ?? null);
            const e = tryPreResolvePoint(args.endX, args.endY, space, args.captureId ?? null);
            const pts = [s, e].filter(Boolean);
            return pts.length ? { points: pts } : {};
          },
        ),
    },

    {
      name: 'scroll',
      description:
        'Scroll the mouse wheel vertically (deltaY: positive = up, negative = down) and/or horizontally (deltaX: positive = right, negative = left), optionally moving to (x, y) first.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          deltaY: {
            type: 'number',
            default: 0,
            description: 'Vertical wheel notches. Positive scrolls UP; negative scrolls DOWN (e.g. -5 to scroll down).',
          },
          deltaX: {
            type: 'number',
            default: 0,
            description: 'Horizontal wheel notches. Positive scrolls RIGHT; negative scrolls LEFT.',
          },
          x: { type: 'number', description: 'Optional X position to hover before scrolling.' },
          y: { type: 'number', description: 'Optional Y position to hover before scrolling.' },
          coordinateSpace: {
            type: 'string',
            enum: ['screen', 'screenshot', 'normalized'],
            default: 'screen',
          },
          captureId: { type: 'string' },
          settleMs: { type: 'integer', minimum: 0, maximum: 5000, default: 40 },
          allowProtected: { type: 'boolean', default: false },
          ignoreFocusChange: { type: 'boolean', default: false },
        },
      },
      handler: (args) =>
        runGuardedInput(
          'scroll',
          args,
          async ({ guardContext }) => {
            const pt = guardContext?.pt ?? null;
            return backend.scroll({
              x: pt?.x,
              y: pt?.y,
              deltaY: args.deltaY ?? 0,
              deltaX: args.deltaX ?? 0,
            });
          },
          async ({ cursor, virtualBounds, preflight }) => {
            let pt = null;
            const hasPoint = args.x !== undefined && args.y !== undefined;
            if (hasPoint) {
              pt = resolvePoint({
                x: args.x,
                y: args.y,
                coordinateSpace: args.coordinateSpace ?? 'screen',
                captureId: args.captureId ?? null,
                captureRegistry: captures,
                virtualBounds,
              });
            }
            const checkPt = pt ?? cursor;
            const pointWin =
              checkPt && needsProtectedTargetCheck(args) ? await resolveWindowAtPoint(checkPt.x, checkPt.y, preflight) : null;
            return {
              ...(hasPoint ? getCaptureWindowGuard(args) : {}),
              targetWindows: pointWin ? [pointWin] : [],
              context: { pt },
            };
          },
          () => {
            if (args.x === undefined || args.y === undefined) return {};
            const pre = tryPreResolvePoint(args.x, args.y, args.coordinateSpace ?? 'screen', args.captureId ?? null);
            return pre ? { points: [pre] } : {};
          },
        ),
    },

    {
      name: 'mouse_button',
      description: 'Low-level press ("down") or release ("up") of a mouse button at (x, y) or the current cursor position.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['down', 'up'] },
          button: { type: 'string', enum: ['left', 'right', 'middle'], default: 'left' },
          x: { type: 'number' },
          y: { type: 'number' },
          coordinateSpace: { type: 'string', enum: ['screen', 'screenshot', 'normalized'], default: 'screen' },
          captureId: { type: 'string' },
          allowProtected: { type: 'boolean', default: false },
          ignoreFocusChange: { type: 'boolean', default: false },
        },
        required: ['action'],
      },
      handler: (args) =>
        runGuardedInput(
          'mouse_button',
          args,
          async ({ guardContext }) => {
            const pt = guardContext.pt;
            return backend.mouseButton({
              x: pt.x,
              y: pt.y,
              button: args.button ?? 'left',
              action: args.action,
            });
          },
          async ({ cursor, virtualBounds, preflight }) => {
            const hasPoint = args.x !== undefined && args.y !== undefined;
            const pt = hasPoint
              ? resolvePoint({
                  x: args.x,
                  y: args.y,
                  coordinateSpace: args.coordinateSpace ?? 'screen',
                  captureId: args.captureId ?? null,
                  captureRegistry: captures,
                  virtualBounds,
                })
              : cursor || { x: 0, y: 0 };
            const pointWin = needsProtectedTargetCheck(args) ? await resolveWindowAtPoint(pt.x, pt.y, preflight) : null;
            return {
              ...(hasPoint ? getCaptureWindowGuard(args) : {}),
              targetWindows: pointWin ? [pointWin] : [],
              context: { pt },
            };
          },
          () => {
            if (args.x === undefined || args.y === undefined) return {};
            const pre = tryPreResolvePoint(args.x, args.y, args.coordinateSpace ?? 'screen', args.captureId ?? null);
            return pre ? { points: [pre] } : {};
          },
        ),
    },

    {
      name: 'set_element_value',
      description:
        'Set the text value of a UI element by ref ID (from inspect_ui). Uses native UI Automation ValuePattern when supported, or clicks, clears, and types automatically.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: 'Element ref ID from inspect_ui.' },
          value: { type: 'string', description: 'New text value to enter.' },
          clearFirst: { type: 'boolean', default: true },
          pressEnter: { type: 'boolean', default: false },
          settleMs: { type: 'integer', minimum: 0, maximum: 5000, default: 40 },
          allowProtected: { type: 'boolean', default: false },
          ...OBSERVE_AFTER_PROPS,
        },
        required: ['ref', 'value'],
      },
      handler: (args) =>
        runGuardedInput(
          'set_element_value',
          args,
          async ({ guardContext }) => {
            const el = guardContext?.el ?? elements.get(args.ref);
            if (!el) {
              throw new Error(`Unknown element ref "${args.ref}". Run inspect_ui first.`);
            }
            return backend.setElementValue({
              element: el,
              value: args.value,
              clearFirst: args.clearFirst !== false,
              pressEnter: Boolean(args.pressEnter),
            });
          },
          async ({ foregroundWindow, preflight }) => {
            const el = elements.get(args.ref);
            const targetWin = el && needsProtectedTargetCheck(args)
              ? await resolveWindowForElement(el, foregroundWindow, preflight)
              : null;
            return {
              targetWindows: targetWin ? [targetWin] : [],
              context: { el },
            };
          },
          () => {
            const el = elements.get(args.ref);
            return el?.windowHandle && !el.processName && !el.windowTitle ? { hwnd: el.windowHandle } : {};
          },
        ),
    },

    {
      name: 'clipboard_get',
      description: 'Read plain text currently on the OS clipboard.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          maxLength: { type: 'integer', minimum: 1, maximum: 100000, default: 20000 },
        },
      },
      handler: (args) =>
        runReadOnly('clipboard_get', args, async () => {
          const res = await backend.clipboardGet({ maxLength: args.maxLength ?? 20000 });
          return textResult({ ok: true, ...res });
        }),
    },

    {
      name: 'clipboard_set',
      description: 'Set plain text on the OS clipboard (useful for pasting large blocks of text via Ctrl+V / Cmd+V).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Plain text to copy to the clipboard.' },
          allowProtected: { type: 'boolean', default: false },
        },
        required: ['text'],
      },
      handler: (args) =>
        runGuardedInput('clipboard_set', args, async () => {
          return backend.clipboardSet({ text: args.text });
        }),
    },

    {
      name: 'launch_app',
      description: 'Launch a desktop application executable, document, or URI using the OS shell.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: 'Executable name, full path, or URI (e.g. "notepad", "calc", "ms-settings:display").',
          },
          args: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional command-line arguments.',
          },
          waitMs: {
            type: 'integer',
            minimum: 0,
            maximum: 10000,
            default: 500,
            description: 'Time to wait in ms after launching before returning.',
          },
          allowProtected: { type: 'boolean', default: false },
        },
        required: ['target'],
      },
      handler: (args) =>
        runGuardedInput(
          'launch_app',
          args,
          async () => {
            const res = await backend.launchApp({
              target: args.target,
              args: args.args ?? [],
            });
            const waitDur = args.waitMs === undefined || args.waitMs === null ? 500 : Number(args.waitMs);
            if (waitDur > 0) {
              await sleep(Math.min(10000, waitDur));
            }
            return res;
          },
          {
            targetWindows: args?.target ? [{ role: 'launch target', target: args.target, args: args.args ?? [] }] : [],
          },
        ),
    },

    {
      name: 'wait',
      description:
        'Wait for a fixed duration in milliseconds, or poll until a desktop window matching windowTitleContains or processName appears.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          ms: {
            type: 'integer',
            minimum: 50,
            maximum: 30000,
            default: 500,
            description: 'Duration to wait in ms (or max timeout when waiting for a window).',
          },
          windowTitleContains: {
            type: 'string',
            description: 'Optional: return early as soon as a window whose title contains this substring appears.',
          },
          processName: {
            type: 'string',
            description: 'Optional: return early as soon as a window with this process name appears.',
          },
        },
      },
      handler: (args) =>
        runReadOnly('wait', args, async () => {
          const timeoutMs = Math.max(50, Math.min(30000, args.ms ?? 500));
          const titleQ = args.windowTitleContains?.toLowerCase() || '';
          const procQ = args.processName?.toLowerCase() || '';
          if (!titleQ && !procQ) {
            await sleep(timeoutMs);
            return textResult({ ok: true, waitedMs: timeoutMs });
          }

          const started = Date.now();
          while (Date.now() - started < timeoutMs) {
            const { windows } = await backend.listWindows();
            const match = windows.find((w) => {
              const titleOk = !titleQ || (w.title || '').toLowerCase().includes(titleQ);
              const procOk = !procQ || (w.processName || '').toLowerCase().includes(procQ);
              return titleOk && procOk;
            });
            if (match) {
              return textResult({ ok: true, found: true, elapsedMs: Date.now() - started, window: match });
            }
            await sleep(200);
          }
          return textResult({ ok: true, found: false, elapsedMs: Date.now() - started });
        }),
    },

    {
      name: 'overlay',
      description:
        'Inspect or control the on-screen Computer Use visual overlay (glowing screen border frame, top-center Stop/Resume bar, artificial AI mouse pointer, and click ripples). Use action="hide" when finished with a desktop task, or action="status" to check whether the user clicked Stop.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'show', 'hide', 'stop', 'resume', 'end', 'summon'],
            default: 'status',
            description: '"status" reads current overlay & Stop state; "show"/"hide" toggles visibility; "stop" pauses automation while keeping the Resume bar visible; "resume" clears manual stop ONLY when explicitly requested by the user; "end" stops completely (halts automation, ends any active Live session, and dismisses the overlay); "summon" toggles the floating desktop Command Bar.',
          },
          message: {
            type: 'string',
            description: 'Optional status message displayed on the top control pill.',
          },
        },
      },
      handler: (args) =>
        runReadOnly('overlay', args, async () => {
          const act = String(args.action ?? 'status').toLowerCase();
          if (act === 'end') {
            await liveManager.stop().catch(() => {});
          }
          if (typeof backend.overlayControl !== 'function') {
            return textResult({
              ok: true,
              overlay: {
                enabled: false,
                visible: false,
                userStopped: act === 'stop' || act === 'end',
                endRequested: act === 'end',
              },
            });
          }
          const res = await backend.overlayControl({
            action: act,
            message: args.message ?? '',
          });
          return textResult(res);
        }),
    },
    {
      name: 'annotate_screen',
      description:
        'Draw temporary click-through visual highlights (boxes, callout arrows, or floating labels) directly on the user\'s screen to guide them or point out UI elements. Supports UIA element refs (e.g. ref="e5") or coordinates ("screen", "screenshot", "normalized"). Automatically clears after durationMs (or when clear=true).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          annotations: {
            type: 'array',
            maxItems: 24,
            description: 'Visual callouts to render on screen.',
            items: {
              type: 'object',
              properties: {
                type: { type: 'string', enum: ['box', 'arrow', 'label'] },
                ref: { type: 'string', description: 'Optional UI element ref from inspect_ui to highlight its live bounding box.' },
                x: { type: 'number' },
                y: { type: 'number' },
                width: { type: 'number' },
                height: { type: 'number' },
                toX: { type: 'number' },
                toY: { type: 'number' },
                coordinateSpace: { type: 'string', enum: ['screen', 'screenshot', 'normalized'], default: 'screen' },
                captureId: { type: 'string' },
                label: { type: 'string', description: 'Short callout label text.' },
                text: { type: 'string', description: 'Alias for label.' },
                color: { type: 'string', description: 'Color name (cyan, green, amber, red, purple, white) or #RRGGBB hex.' },
              },
            },
          },
          durationMs: {
            type: 'integer',
            minimum: 0,
            maximum: 30000,
            default: 4000,
            description: 'Auto-clear timeout in ms (0 = keep visible until cleared or overlay hidden).',
          },
          clear: {
            type: 'boolean',
            default: false,
            description: 'Set true to clear all active on-screen annotations immediately.',
          },
        },
      },
      handler: (args) =>
        runReadOnly('annotate_screen', args, async () => {
          if (typeof backend.annotateScreen !== 'function') {
            return textResult({ ok: true, supported: false, count: 0 });
          }
          if (args.clear || !Array.isArray(args.annotations) || args.annotations.length === 0) {
            const res = await backend.annotateScreen({ annotations: [], durationMs: 0, clear: true });
            return textResult(res);
          }

          const vb = await getVirtualBounds(false).catch(() => null);
          const resolved = [];
          for (const raw of args.annotations.slice(0, 24)) {
            if (!raw || typeof raw !== 'object') continue;
            if (raw.ref) {
              const el = elements.get(raw.ref);
              if (el?.bounds) {
                resolved.push({
                  type: 'box',
                  x: el.bounds.x,
                  y: el.bounds.y,
                  width: el.bounds.width,
                  height: el.bounds.height,
                  label: raw.label || raw.text || el.name || raw.ref,
                  color: raw.color || 'cyan',
                });
              }
              continue;
            }
            const space = raw.coordinateSpace ?? 'screen';
            const pt = resolvePoint({
              x: raw.x ?? 0,
              y: raw.y ?? 0,
              coordinateSpace: space,
              captureId: raw.captureId ?? null,
              captureRegistry: captures,
              virtualBounds: vb,
            });
            const item = {
              type: raw.type,
              x: pt.x,
              y: pt.y,
              label: raw.label || raw.text || '',
              color: raw.color || 'cyan',
            };
            if (raw.width !== undefined && raw.height !== undefined) {
              if (space === 'screen') {
                item.width = Math.round(raw.width);
                item.height = Math.round(raw.height);
              } else {
                const pt2 = resolvePoint({
                  x: (raw.x ?? 0) + raw.width,
                  y: (raw.y ?? 0) + raw.height,
                  coordinateSpace: space,
                  captureId: raw.captureId ?? null,
                  captureRegistry: captures,
                  virtualBounds: vb,
                });
                item.width = Math.max(8, pt2.x - pt.x);
                item.height = Math.max(8, pt2.y - pt.y);
              }
            }
            if (raw.toX !== undefined && raw.toY !== undefined) {
              const toPt = resolvePoint({
                x: raw.toX,
                y: raw.toY,
                coordinateSpace: space,
                captureId: raw.captureId ?? null,
                captureRegistry: captures,
                virtualBounds: vb,
              });
              item.toX = toPt.x;
              item.toY = toPt.y;
            }
            resolved.push(item);
          }

          const res = await backend.annotateScreen({
            annotations: resolved,
            durationMs: args.durationMs ?? 4000,
            clear: false,
          });
          return textResult(res);
        }),
    },
    {
      name: 'inspect_cursor',
      description:
        'Point & Speak: inspect the user\'s live mouse cursor position and the exact UI Automation control directly underneath it (registering ref "cursor_0" so you can immediately invoke it via click_element(ref="cursor_0") or save it as a teachable landmark).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          x: { type: 'integer', description: 'Optional physical screen X (omit to read live user cursor).' },
          y: { type: 'integer', description: 'Optional physical screen Y (omit to read live user cursor).' },
        },
      },
      handler: (args) =>
        runReadOnly('inspect_cursor', args, async () => {
          if (typeof backend.inspectPoint !== 'function') {
            const cur = await backend.getCursor();
            return textResult({ ok: true, cursor: cur, element: null });
          }
          const info = await backend.inspectPoint({
            x: args?.x ?? null,
            y: args?.y ?? null,
          });
          if (info?.element?.ref) {
            const ownerHwnd = info.window?.hwnd ?? null;
            elements.upsert(info.element, ownerHwnd, {
              windowTitle: info.window?.title ?? null,
              processName: info.window?.processName ?? null,
            });
          }
          return textResult(info);
        }),
    },
    {
      name: 'show_number_badges',
      description:
        'Hands-Free Number Badges: overlay crisp numbered pills [1], [2], [3]... directly onto every clickable button, icon, dropdown, and input in the active window so the user can simply say a number (then call click_number_badge). Pass clear=true to hide them.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          hwnd: { type: 'string', description: 'Optional target window handle; defaults to foreground window.' },
          region: {
            type: 'string',
            enum: ['', 'top', 'toolbar', 'bottom', 'left', 'sidebar', 'right', 'top_left', 'top_right'],
            default: '',
            description: 'Optional region filter (e.g. "toolbar", "top_left") to number only one area of a dense screen.',
          },
          query: { type: 'string', description: 'Optional text filter.' },
          maxBadges: { type: 'integer', minimum: 5, maximum: 60, default: 45 },
          durationMs: { type: 'integer', minimum: 2000, maximum: 60000, default: 20000 },
          clear: { type: 'boolean', default: false, description: 'Set true to dismiss active number badges.' },
        },
      },
      handler: (args) =>
        runReadOnly('show_number_badges', args, async () => {
          if (args?.clear) {
            activeNumberBadges = {
              items: [],
              byNumber: new Map(),
              windowHandle: null,
              windowTitle: '',
              processName: '',
              windowBounds: null,
              expiresAt: 0,
            };
            if (typeof backend.annotateScreen === 'function') {
              await backend.annotateScreen({ annotations: [], durationMs: 0, clear: true }).catch(() => {});
            }
            return textResult({ ok: true, cleared: true, count: 0 });
          }

          const ui = await backend.inspectUi({
            hwnd: args?.hwnd ?? null,
            interactiveOnly: true,
            maxDepth: 28,
            maxElements: 180,
            query: args?.query ?? '',
          });
          elements.replace(ui.elements || [], ui.windowHandle ?? args?.hwnd ?? null, {
            windowTitle: ui.windowTitle ?? null,
            processName: ui.processName ?? null,
          });

          const fg = !ui.windowBounds && typeof backend.getForegroundWindow === 'function'
            ? await backend.getForegroundWindow().catch(() => null)
            : null;
          const winBounds = ui.windowBounds || fg?.bounds || null;

          const targets = buildNumberBadgeTargets(ui.elements || [], {
            windowBounds: winBounds,
            region: args?.region || '',
            maxBadges: args?.maxBadges ?? 45,
          });

          const durationMs = Math.max(2000, Math.min(60000, Number(args?.durationMs ?? 20000)));
          const byNum = new Map();
          const annotations = [];
          for (const t of targets) {
            byNum.set(t.number, t);
            annotations.push({
              type: 'badge',
              x: t.bounds.x,
              y: t.bounds.y,
              width: t.bounds.width,
              height: t.bounds.height,
              label: String(t.number),
              color: 'amber',
            });
          }

          activeNumberBadges = {
            items: targets,
            byNumber: byNum,
            windowHandle: ui.windowHandle ?? null,
            windowTitle: ui.windowTitle ?? '',
            processName: ui.processName ?? '',
            windowBounds: winBounds,
            expiresAt: Date.now() + durationMs,
          };

          if (typeof backend.annotateScreen === 'function' && annotations.length > 0) {
            await backend.annotateScreen({ annotations, durationMs, clear: false });
          }

          return textResult({
            ok: true,
            count: targets.length,
            windowTitle: ui.windowTitle ?? '',
            processName: ui.processName ?? '',
            durationMs,
            badges: targets.map((t) => ({
              number: t.number,
              ref: t.ref,
              controlType: t.controlType,
              name: t.name,
              ...(t.helpText && t.helpText !== t.name ? { helpText: t.helpText } : {}),
            })),
          });
        }),
    },
    {
      name: 'click_number_badge',
      description:
        'Click (or type a value into) a control chosen by its displayed Number Badge (1..N) from show_number_badges, automatically dismissing the overlay pills. Optionally saves it permanently as a UI Landmark via rememberAs.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          number: { type: 'integer', minimum: 1, maximum: 60, description: 'Badge number spoken/chosen by the user.' },
          value: { type: 'string', description: 'Optional text to type into the chosen field.' },
          pressEnter: { type: 'boolean', default: true },
          clicks: { type: 'integer', minimum: 1, maximum: 3, default: 1 },
          method: { type: 'string', enum: ['auto', 'click', 'invoke'], default: 'auto' },
          rememberAs: { type: 'string', description: 'Optional nickname to save this control permanently as a UI Landmark.' },
          allowProtected: { type: 'boolean', default: false },
          confirmHighStakes: {
            type: 'boolean',
            default: false,
            description: 'Set true ONLY after explicit user confirmation for destructive or externally visible badge targets.',
          },
          ...OBSERVE_AFTER_PROPS,
        },
        required: ['number'],
      },
      handler: (args) =>
        runGuardedInput(
          'click_number_badge',
          args,
          async ({ guardContext }) => {
            const target = guardContext?.target;
            if (!target) {
              throw new Error(
                `Badge #${args.number} is not active. Call show_number_badges first to display numbered badges.`,
              );
            }
            const el = elements.get(target.ref) || {
              ...target.element,
              windowHandle: activeNumberBadges.windowHandle,
              windowTitle: activeNumberBadges.windowTitle,
              processName: activeNumberBadges.processName,
            };

            let savedLandmark = null;
            if (args.rememberAs && String(args.rememberAs).trim()) {
              savedLandmark = landmarks.save({
                nickname: String(args.rememberAs).trim(),
                processName: activeNumberBadges.processName,
                windowTitle: activeNumberBadges.windowTitle,
                windowBounds: activeNumberBadges.windowBounds,
                element: target.element,
              });
            }

            // Dismiss overlay pills cleanly right before acting
            if (typeof backend.annotateScreen === 'function') {
              await backend.annotateScreen({ annotations: [], durationMs: 0, clear: true }).catch(() => {});
            }
            activeNumberBadges.expiresAt = 0;

            let res;
            if (args.value !== undefined && args.value !== null) {
              if (el.windowHandle) {
                await backend.focusWindow({ hwnd: el.windowHandle }).catch(() => {});
                await sleep(20);
              }
              res = await backend.setElementValue({
                element: el,
                value: String(args.value),
                clearFirst: true,
                pressEnter: args.pressEnter !== false,
              });
            } else {
              await assertHighStakesConfirmed({ tool: 'click_number_badge', args, element: el });
              res = await backend.clickElement({
                element: el,
                method: args.method ?? 'auto',
                button: 'left',
                clicks: args.clicks ?? 1,
              });
            }

            return {
              ...res,
              badgeNumber: target.number,
              matched: {
                ref: el.ref,
                name: el.name || target.name,
                controlType: el.controlType,
                center: el.center,
              },
              ...(savedLandmark ? { savedLandmark: { id: savedLandmark.id, nickname: savedLandmark.nickname } } : {}),
            };
          },
          () => {
            const num = Number(args?.number);
            const isExpired = !activeNumberBadges.expiresAt || Date.now() > activeNumberBadges.expiresAt + 15000;
            const target = isExpired ? null : (activeNumberBadges.byNumber.get(num) || null);
            const targetWindows = [];
            if (target && needsProtectedTargetCheck(args)) {
              targetWindows.push({
                role: `badge #${num} window`,
                hwnd: activeNumberBadges.windowHandle,
                title: activeNumberBadges.windowTitle,
                processName: activeNumberBadges.processName,
              });
            }
            return {
              ...(target && activeNumberBadges.windowHandle
                ? {
                    expectedWindowHandle: activeNumberBadges.windowHandle,
                    expectedWindowTitle: activeNumberBadges.windowTitle,
                  }
                : {}),
              targetWindows,
              context: { target },
            };
          },
          () => (activeNumberBadges.windowHandle ? { hwnd: activeNumberBadges.windowHandle } : {}),
        ),
    },
    {
      name: 'manage_landmarks',
      description:
        'Teachable Per-App UI Nicknames / Landmarks: save any hard-to-describe icon or dropdown (under the user cursor, from an active Number Badge, or by UI ref) under a memorable nickname like "App Launcher" or "Product Dropdown" so click_by_name recognizes it forever.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['save', 'list', 'delete'], default: 'list' },
          nickname: { type: 'string', description: 'Memorable nickname (e.g. "App Launcher", "Product Dropdown").' },
          aliases: { type: 'array', items: { type: 'string' }, description: 'Optional alternate names.' },
          source: {
            type: 'string',
            enum: ['cursor', 'badge', 'ref'],
            default: 'cursor',
            description: 'Where to learn the UI element from: "cursor" (under user mouse), "badge" (active number badge), or "ref" (inspect_ui ref).',
          },
          badgeNumber: { type: 'integer', minimum: 1, maximum: 60 },
          ref: { type: 'string' },
          processName: { type: 'string', description: 'Optional process filter when listing.' },
          idOrNickname: { type: 'string', description: 'Landmark id or nickname to delete.' },
        },
      },
      handler: (args) =>
        runReadOnly('manage_landmarks', args, async () => {
          const act = String(args?.action || 'list').toLowerCase();
          if (act === 'list') {
            const list = landmarks.list({ processName: args?.processName || '' });
            return textResult({ ok: true, count: list.length, landmarks: list });
          }
          if (act === 'delete') {
            if (safety.readOnly) {
              safety.assertInputAllowed({ tool: 'manage_landmarks' });
            }
            return textResult(landmarks.remove(args?.idOrNickname || args?.nickname || '', { processName: args?.processName || '' }));
          }
          if (act === 'save') {
            if (safety.readOnly) {
              safety.assertInputAllowed({ tool: 'manage_landmarks' });
            }
            const nick = String(args?.nickname || '').trim();
            if (!nick) throw new Error('Provide "nickname" when saving a UI landmark.');
            const src = String(args?.source || (args?.badgeNumber ? 'badge' : args?.ref ? 'ref' : 'cursor')).toLowerCase();

            let element = null;
            let processName = '';
            let windowTitle = '';
            let windowBounds = null;
            let relativePos = null;
            let cursor = null;

            if (src === 'badge') {
              const target = activeNumberBadges.byNumber.get(Number(args?.badgeNumber));
              if (!target) {
                throw new Error(`Number badge #${args?.badgeNumber} is not active. Call show_number_badges first.`);
              }
              element = target.element;
              processName = activeNumberBadges.processName;
              windowTitle = activeNumberBadges.windowTitle;
              windowBounds = activeNumberBadges.windowBounds;
            } else if (src === 'ref') {
              const el = elements.get(args?.ref);
              if (!el) throw new Error(`Unknown UI ref "${args?.ref}". Run inspect_ui first.`);
              element = el;
              processName = el.processName || elements.processName || '';
              windowTitle = el.windowTitle || elements.windowTitle || '';
              if (typeof backend.getForegroundWindow === 'function') {
                const fg = await backend.getForegroundWindow().catch(() => null);
                windowBounds = fg?.bounds || null;
              }
            } else {
              // Default: under user's live mouse cursor!
              if (typeof backend.inspectPoint !== 'function') {
                throw new Error('inspectPoint is not supported by the active backend.');
              }
              const pt = await backend.inspectPoint({});
              element = pt?.element || null;
              cursor = pt?.cursor || null;
              relativePos = pt?.relativePos || null;
              processName = pt?.window?.processName || '';
              windowTitle = pt?.window?.title || '';
              windowBounds = pt?.window?.bounds || null;
            }

            if (safety.matchProtectedCandidate({ processName, title: windowTitle })) {
              safety.assertInputAllowed({
                tool: 'manage_landmarks',
                targetWindows: [{ role: 'landmark window', processName, title: windowTitle }],
                allowProtected: false,
              });
            }
            if (element?.isPassword) {
              throw new Error('Refusing to save a password input control as a UI landmark.');
            }
            const saved = landmarks.save({
              nickname: nick,
              aliases: args?.aliases || [],
              processName,
              windowTitle,
              windowBounds,
              element,
              relativePos,
              cursor,
            });
            return textResult({
              ok: true,
              landmark: saved,
              message: `Remembered "${saved.nickname}" for ${saved.appScope.processName || 'this app'}. You can now say "${saved.nickname}" anytime.`,
            });
          }
          throw new Error(`Unsupported manage_landmarks action: ${act}`);
        }),
    },
    {
      name: 'live_session',
      description:
        'Start, inspect, steer, mute/unmute, or stop a real-time Gemini 4 Live voice + live-video desktop session (requires GEMINI_API_KEY in environment; use action="dry_run" to verify local audio/video setup without an API key). Streams continuous adaptive desktop video + bidirectional 16kHz/24kHz voice with NON_BLOCKING desktop tools, instant barge-in, Stop/Mic/End HUD bar, and Ctrl+Alt+Esc emergency kill switch.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'start', 'stop', 'send_text', 'mute', 'unmute', 'set_talkback', 'set_mode', 'reset_memory', 'dry_run'],
            default: 'status',
            description: '"status" shows session state & recent transcripts; "start" launches real-time voice+video mode; "send_text" sends a text instruction into the live session; "mute"/"unmute" toggles mic; "set_talkback" switches spoken voice replies live; "set_mode" switches between "action" and read-only "guidance" coaching mode; "reset_memory" wipes current Live session memory/context; "stop" closes the session; "dry_run" validates local readiness.',
          },
          model: {
            type: 'string',
            default: 'gemini-4-live',
            description: 'Gemini Live model ID (defaults to "gemini-4-live").',
          },
          voice: {
            type: 'string',
            description: 'Optional Gemini 4 Live prebuilt voice name (e.g. "Aoede", "Kore", "Puck", "Charon", "Fenrir").',
          },
          thinkingLevel: {
            type: 'string',
            enum: ['minimal', 'low', 'medium', 'high'],
            default: 'minimal',
            description: '"minimal" gives lowest latency; "low"/"medium"/"high" enables deeper background reasoning while speaking updates.',
          },
          proactiveVideo: {
            type: 'boolean',
            default: false,
            description: 'When true, lets Gemini proactively speak when notable visual changes appear on screen.',
          },
          fps: {
            type: 'number',
            minimum: 0.2,
            maximum: 1.0,
            default: 1.0,
            description: 'Maximum adaptive desktop video frame rate (0.2..1.0 FPS; static screens automatically skip redundant frames).',
          },
          displayIndex: {
            type: 'integer',
            minimum: 0,
            default: 0,
            description: 'Monitor index from list_displays to stream.',
          },
          enableAudio: {
            type: 'boolean',
            default: true,
            description: 'Enable real-time microphone input and speaker playback (set false for text + live video mode).',
          },
          viewScope: {
            type: 'string',
            enum: ['auto', 'active_window', 'display'],
            default: 'auto',
            description: '"auto" zooms onto the active app window on ultrawide displays (>2.2 aspect) for crisp accuracy; "active_window" always zooms onto the active window; "display" streams the entire monitor.',
          },
          showGrid: {
            type: 'boolean',
            default: true,
            description: 'Draw a subtle labeled 0..1000 cyan grid and magenta last-click crosshair on streamed Live video frames for visual click calibration.',
          },
          talkbackMode: {
            type: 'string',
            enum: ['full', 'questions_only', 'off'],
            default: 'full',
            description: 'Spoken voice reply mode: "full" speaks normally, "questions_only" executes actions silently and speaks only when answering questions or errors, "off" mutes all spoken talkback.',
          },
          interactionMode: {
            type: 'string',
            enum: ['action', 'guidance'],
            description: '"action" lets Nova operate mouse/keyboard/UIA directly; "guidance" locks mutating tools and coaches you step-by-step using on-screen arrows and highlight boxes.',
          },
          listenMode: {
            type: 'string',
            enum: ['smart_local', 'smart_cloud_lite', 'always_on'],
            default: 'always_on',
            description: '"smart_local" uses local VAD + faster-whisper + local Ollama intent classifier ($0 cloud tokens while idle or having side conversations, no wake word); "smart_cloud_lite" uses local VAD + Gemini 3.5 Flash-Lite gatekeeper for machines without Ollama; "always_on" streams mic & video continuously to Gemini 4 Live.',
          },
          ollamaModel: {
            type: 'string',
            description: 'Optional local Ollama model for smart_local intent gating (auto-selects fastest compact model like llama3.2:3b if omitted).',
          },
          whisperModel: {
            type: 'string',
            description: 'Optional faster-whisper model size for smart_local STT ("tiny", "base", "small"; default "base").',
          },
          wakeWord: {
            type: 'string',
            default: 'Nova',
            description: 'Optional force-wake name (default "Nova"). Saying "Nova, <command>" skips the intent filter immediately; saying "Nova" alone arms a 15-second forced-listen window for your next statement/question.',
          },
          language: {
            type: 'string',
            default: 'auto',
            description: 'Spoken reply language: "auto" (default — automatically mirrors whatever language you speak each turn, ignoring OS/screen UI language) or an ISO-639-1 code like "en", "sv", "de" to pin a specific language.',
          },
          initialPrompt: {
            type: 'string',
            description: 'Optional initial instruction sent immediately once the Live session connects.',
          },
          text: {
            type: 'string',
            description: 'Text message to inject into the active Live session (used with action="send_text").',
          },
        },
      },
      handler: (args) =>
        runReadOnly('live_session', args, async () => {
          const act = String(args?.action || 'status').toLowerCase();
          if (act === 'status') {
            return textResult(liveManager.getStatus());
          }
          if (act === 'start' || act === 'dry_run') {
            const curPrefs = preferences.get();
            const res = await liveManager.start({
              model: args.model,
              voice: args.voice,
              thinkingLevel: args.thinkingLevel,
              proactiveVideo: Boolean(args.proactiveVideo),
              talkbackMode: args.talkbackMode,
              interactionMode: args.interactionMode ?? curPrefs.interactionMode,
              customInstructions: curPrefs.customInstructions,
              listenMode: args.listenMode,
              ollamaModel: args.ollamaModel,
              whisperModel: args.whisperModel,
              wakeWord: args.wakeWord,
              language: args.language,
              fps: args.fps,
              displayIndex: args.displayIndex,
              enableAudio: args.enableAudio !== false,
              viewScope: args.viewScope ?? 'auto',
              showGrid: args.showGrid !== false,
              initialPrompt: args.initialPrompt,
              dryRun: act === 'dry_run',
            });
            return textResult(res);
          }
          if (act === 'stop') {
            return textResult(await liveManager.stop());
          }
          if (act === 'send_text') {
            if (!args.text) throw new Error('Provide "text" when using live_session(action="send_text").');
            return textResult(await liveManager.sendText(args.text));
          }
          if (act === 'mute' || act === 'unmute') {
            return textResult(liveManager.setMuted(act === 'mute'));
          }
          if (act === 'set_talkback') {
            return textResult(liveManager.setTalkbackMode(args.talkbackMode || 'full'));
          }
          if (act === 'set_mode') {
            const nextMode = args.interactionMode === 'guidance' ? 'guidance' : 'action';
            preferences.update({ interactionMode: nextMode });
            return textResult(liveManager.setInteractionMode(nextMode));
          }
          if (act === 'reset_memory') {
            return textResult(await liveManager.resetMemory());
          }
          throw new Error(`Unsupported live_session action: ${act}`);
        }),
    },
    {
      name: 'manage_automations',
      description:
        'Draft, inspect, update, disable, run, record, or delete reusable .mjs desktop workflow automations with optional triggers (app_opened, window_title, schedule, or manual). Newly drafted or model-edited automations ALWAYS start as pending_approval; explicit approval & enabling is restricted to the user clicking Approve & Enable in the Control Center UI.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'list',
              'get',
              'create',
              'update_code',
              'disable',
              'run',
              'delete',
              'start_recording',
              'stop_recording',
              'watcher_start',
              'watcher_stop',
            ],
            default: 'list',
          },
          id: { type: 'string', description: 'Automation id or name.' },
          name: { type: 'string', description: 'Human-friendly automation name.' },
          description: { type: 'string', description: 'Short summary of what the automation does.' },
          instructions: { type: 'string', description: 'Natural-language workflow goal (used with recent action trace to synthesize clean .mjs code).' },
          code: { type: 'string', description: 'Explicit or edited ESM .mjs code exporting default async function run(desktop, ctx).' },
          useRecentTrace: { type: 'boolean', default: true },
          trigger: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['app_opened', 'window_title', 'manual', 'schedule'] },
              processName: { type: 'string' },
              titleContains: { type: 'string' },
              cooldownMs: { type: 'integer' },
              intervalSec: { type: 'integer' },
            },
          },
        },
      },
      handler: (args) =>
        runReadOnly('manage_automations', args, async () => {
          const act = String(args?.action || 'list').toLowerCase();
          if (act === 'list') {
            return textResult({ ...automations.getStatus(), backgroundWatcher: getBackgroundWatcherStatus() });
          }
          if (act === 'get') {
            const item = automations.get(args.id);
            if (!item) throw new Error(`Automation "${args.id}" not found.`);
            return textResult({ ok: true, automation: item });
          }
          // Enforce COMPUTER_USE_READ_ONLY on all mutating automation actions
          if (safety.readOnly) {
            safety.assertInputAllowed({ tool: 'manage_automations' });
          }
          if (act === 'approve' || act === 'enable' || act === 'bg_watcher_start' || act === 'bg_watcher_stop') {
            const err = new Error(
              `Action "${act}" requires explicit user interaction in the Computer Use Control Center UI and cannot be self-approved by the model.`,
            );
            err.code = 'USER_APPROVAL_REQUIRED';
            throw err;
          }
          if (act === 'create') {
            let apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
            if (!apiKey) {
              try {
                const cfgPath = path.resolve(__mcpDir, '..', 'mcp_config.json');
                if (fs.existsSync(cfgPath)) {
                  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
                  apiKey = cfg?.mcpServers?.desktop?.env?.GEMINI_API_KEY || '';
                }
              } catch {}
            }
            const created = await automations.create({
              name: args.name,
              description: args.description,
              instructions: args.instructions,
              trigger: args.trigger,
              code: args.code,
              useRecentTrace: args.useRecentTrace !== false,
              apiKey,
            });
            return textResult({
              ok: true,
              automation: created,
              message: `Drafted "${created.name}" (${created.id}) as pending_approval. Review the .mjs script and click Approve & Enable in the Control Center.`,
            });
          }
          if (act === 'update_code') {
            // Model-initiated code/trigger edits reset status to pending_approval so user must re-approve!
            const updated = automations.updateCode(args.id, {
              code: args.code,
              name: args.name,
              description: args.description,
              trigger: args.trigger,
              trustedUserEdit: false,
            });
            return textResult({
              ok: true,
              automation: updated,
              message: `Updated "${updated.name}" — status reset to pending_approval until reviewed and approved in Control Center.`,
            });
          }
          if (act === 'disable') {
            const updated = automations.setEnabled(args.id, false);
            return textResult({ ok: true, automation: updated });
          }
          if (act === 'run') {
            const res = await automations.run(args.id);
            return textResult(res);
          }
          if (act === 'delete') {
            return textResult(automations.remove(args.id));
          }
          if (act === 'start_recording') {
            return textResult(await automations.startRecording());
          }
          if (act === 'stop_recording') {
            return textResult(await automations.stopRecording());
          }
          if (act === 'watcher_start') {
            return textResult(await automations.startWatcher());
          }
          if (act === 'watcher_stop') {
            return textResult(automations.stopWatcher());
          }
          throw new Error(`Unsupported manage_automations action: ${act}`);
        }),
    },
    {
      name: 'open_control_center',
      title: 'Computer Use',
      description:
        'Open the interactive Computer Use Control Center UI (available from the Antigravity sidebar, side pane "+" menu, or inline in chat) for one-click Start Live Voice + Video, Pause/Resume, Stop Completely, overlay toggle, and live transcripts.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: CONTROL_CENTER_META,
      inputSchema: {
        type: 'object',
        properties: {
          tab: {
            type: 'string',
            enum: ['live', 'desktop'],
            description: 'Optional initial section focus (all arguments optional for one-click sidebar/side-pane launch).',
          },
        },
      },
      handler: (args) =>
        runReadOnly('open_control_center', args, async () => {
          const snap = await buildControlCenterSnapshot();
          return appResult(snap);
        }),
    },
    {
      name: 'control_center_action',
      title: 'Computer Use Control Center Action',
      description: 'App-only action bridge backing the Computer Use Control Center UI.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      _meta: { ui: { visibility: ['app'] } },
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'status',
              'start_live',
              'stop_live',
              'mute',
              'unmute',
              'set_talkback',
              'set_mode',
              'set_action_speed',
              'set_summon_hotkey',
              'set_custom_instructions',
              'reset_live_memory',
              'set_safety_prefs',
              'summon_command_bar',
              'send_text',
              'pause',
              'resume',
              'stop_completely',
              'show_overlay',
              'hide_overlay',
              'dry_run',
              'auto_create',
              'auto_update_code',
              'auto_approve',
              'auto_enable',
              'auto_disable',
              'auto_run',
              'auto_delete',
              'auto_apply_repair',
              'auto_dismiss_repair',
              'auto_record_start',
              'auto_record_stop',
              'auto_watcher_start',
              'auto_watcher_stop',
              'auto_bg_watcher_start',
              'auto_bg_watcher_stop',
              'landmark_delete',
            ],
            default: 'status',
          },
          voice: { type: 'string' },
          thinkingLevel: { type: 'string', enum: ['minimal', 'low', 'medium', 'high'] },
          viewScope: { type: 'string', enum: ['auto', 'active_window', 'display'] },
          showGrid: { type: 'boolean' },
          enableAudio: { type: 'boolean' },
          proactiveVideo: { type: 'boolean' },
          talkbackMode: { type: 'string', enum: ['full', 'questions_only', 'off'] },
          interactionMode: { type: 'string', enum: ['action', 'guidance'] },
          actionSpeed: { type: 'string', enum: ['fast', 'balanced', 'deliberate'] },
          summonHotkey: { type: 'string' },
          customInstructions: { type: 'string' },
          highStakesConfirm: { type: 'boolean' },
          allowedApps: { type: 'array', items: { type: 'string' } },
          blockedApps: { type: 'array', items: { type: 'string' } },
          selfHealAutomations: { type: 'boolean' },
          listenMode: { type: 'string', enum: ['smart_local', 'smart_cloud_lite', 'always_on'] },
          ollamaModel: { type: 'string' },
          whisperModel: { type: 'string' },
          wakeWord: { type: 'string' },
          language: { type: 'string' },
          initialPrompt: { type: 'string' },
          text: { type: 'string' },
          automationId: { type: 'string' },
          automationName: { type: 'string' },
          instructions: { type: 'string' },
          code: { type: 'string' },
          trigger: { type: 'object' },
          landmarkId: { type: 'string' },
        },
      },
      handler: (args) =>
        runReadOnly('control_center_action', args, async () => {
          const act = String(args?.action || 'status').toLowerCase();
          let notice = '';
          let noticeKind = 'info';

          if (act === 'start_live') {
            if (typeof backend.overlayControl === 'function') {
              await backend.overlayControl({ action: 'resume', message: 'Starting Live…' }).catch(() => {});
            }
            const curPrefs = preferences.get();
            const startedRes = await liveManager.start({
              voice: args.voice,
              thinkingLevel: args.thinkingLevel || 'minimal',
              viewScope: args.viewScope || 'auto',
              showGrid: args.showGrid !== false,
              enableAudio: args.enableAudio !== false,
              proactiveVideo: Boolean(args.proactiveVideo),
              talkbackMode: args.talkbackMode,
              interactionMode: args.interactionMode ?? curPrefs.interactionMode,
              customInstructions: curPrefs.customInstructions,
              listenMode: args.listenMode || 'always_on',
              ollamaModel: args.ollamaModel,
              whisperModel: args.whisperModel,
              wakeWord: args.wakeWord,
              language: args.language,
              initialPrompt: args.initialPrompt,
            });
            notice = startedRes?.message || 'Gemini 4 Live session connected — speak naturally or click End to stop.';
          } else if (act === 'stop_live') {
            await liveManager.stop();
            notice = 'Gemini 4 Live session ended.';
          } else if (act === 'mute' || act === 'unmute') {
            liveManager.setMuted(act === 'mute');
            notice = act === 'mute' ? 'Microphone muted.' : 'Microphone unmuted.';
          } else if (act === 'set_talkback') {
            const res = liveManager.setTalkbackMode(args.talkbackMode || 'full');
            notice =
              res.talkbackMode === 'off'
                ? 'Talkback OFF — executing silently.'
                : res.talkbackMode === 'questions_only'
                  ? 'Talkback set to Questions Only — silent on actions, speaks answers.'
                  : 'Talkback set to Full Voice.';
          } else if (act === 'set_mode') {
            const nextMode = args.interactionMode === 'guidance' ? 'guidance' : 'action';
            preferences.update({ interactionMode: nextMode });
            liveManager.setInteractionMode(nextMode);
            syncBackendRuntimeConfig();
            notice =
              nextMode === 'guidance'
                ? 'Guidance Mode active — Nova highlights controls with arrows/boxes without clicking.'
                : 'Action Mode active — Nova can operate your desktop directly.';
          } else if (act === 'set_action_speed') {
            const upd = preferences.update({ actionSpeed: args.actionSpeed || 'balanced' });
            safety.applyPreferences(upd);
            syncBackendRuntimeConfig();
            notice = `Action speed set to ${upd.actionSpeed} (${safety.getEffectiveActionDelayMs()}ms pacing).`;
          } else if (act === 'set_summon_hotkey') {
            const check = validateShortcut(args.summonHotkey);
            if (!check.ok) {
              notice = `Invalid shortcut: ${check.errors.join(' ')}`;
              noticeKind = 'warn';
            } else {
              preferences.update({ summonHotkey: check.normalized });
              summonHotkeyStatus = {
                label: check.normalized,
                registered: false,
                conflict: false,
                error: null,
              };
              if (typeof backend.setSummonHotkey === 'function') {
                await backend
                  .setSummonHotkey({
                    label: check.normalized,
                    fsModifiers: check.fsModifiers,
                    vk: check.vk,
                  })
                  .catch(() => {});
                await sleep(140);
              }
              if (summonHotkeyStatus.conflict) {
                notice = `Saved "${check.normalized}", but Windows reported it is already registered by another app (${summonHotkeyStatus.error || 'HOTKEY_IN_USE'}). Pick another shortcut to avoid collisions.`;
                noticeKind = 'warn';
              } else if (check.warnings.length > 0) {
                const warnText = check.warnings.map((w) => (typeof w === 'string' ? w : w?.message || '')).filter(Boolean).join(' ');
                notice = `Shortcut set to "${check.normalized}". Warning: ${warnText}`;
                noticeKind = 'warn';
              } else {
                notice = `Desktop Command Bar shortcut updated to "${check.normalized}".`;
              }
            }
          } else if (act === 'set_custom_instructions') {
            const upd = preferences.update({ customInstructions: args.customInstructions ?? '' });
            liveManager.setCustomInstructions(upd.customInstructions);
            notice = upd.customInstructions
              ? `Saved custom instructions (${upd.customInstructions.length} chars).`
              : 'Cleared custom instructions.';
          } else if (act === 'reset_live_memory') {
            await liveManager.resetMemory();
            notice = 'Live session memory cleared — Nova now starts from a fresh context.';
          } else if (act === 'set_safety_prefs') {
            const patch = {};
            if (args.highStakesConfirm !== undefined) patch.highStakesConfirm = Boolean(args.highStakesConfirm);
            if (args.allowedApps !== undefined) patch.allowedApps = args.allowedApps;
            if (args.blockedApps !== undefined) patch.blockedApps = args.blockedApps;
            if (args.selfHealAutomations !== undefined) patch.selfHealAutomations = Boolean(args.selfHealAutomations);
            const upd = preferences.update(patch);
            safety.applyPreferences(upd);
            automations.setSelfHealEnabled?.(upd.selfHealAutomations);
            syncBackendRuntimeConfig();
            notice = 'Updated safety guardrails & app scope preferences.';
          } else if (act === 'summon_command_bar') {
            if (typeof backend.overlayControl === 'function') {
              await backend.overlayControl({ action: 'summon', message: 'open' }).catch(() => {});
            }
            notice = 'Opened floating desktop Command Bar.';
          } else if (act === 'send_text') {
            if (!args.text) throw new Error('Enter a message to send to the Live session.');
            await liveManager.sendText(args.text);
            notice = 'Sent steering instruction to Live session.';
          } else if (act === 'pause') {
            if (typeof backend.overlayControl === 'function') {
              await backend.overlayControl({ action: 'stop', message: 'Paused via Control Center' });
            }
            notice = 'Automation paused. Click Resume Automation when ready to continue.';
            noticeKind = 'warn';
          } else if (act === 'resume') {
            if (typeof backend.overlayControl === 'function') {
              await backend.overlayControl({ action: 'resume', message: 'Computer Use • Active' });
            }
            notice = 'Automation resumed.';
          } else if (act === 'stop_completely') {
            await liveManager.stop().catch(() => {});
            if (typeof backend.overlayControl === 'function') {
              await backend.overlayControl({ action: 'end', message: 'Stopped completely' });
            }
            notice = 'Stopped completely — automation halted, Live session ended, and overlay dismissed.';
            noticeKind = 'warn';
          } else if (act === 'show_overlay') {
            if (typeof backend.overlayControl === 'function') {
              await backend.overlayControl({ action: 'show', message: 'Computer Use • Active' });
            }
          } else if (act === 'hide_overlay') {
            if (typeof backend.overlayControl === 'function') {
              await backend.overlayControl({ action: 'hide' });
            }
          } else if (act === 'dry_run') {
            const dry = await liveManager.start({
              voice: args.voice,
              thinkingLevel: args.thinkingLevel || 'minimal',
              listenMode: args.listenMode || 'always_on',
              wakeWord: args.wakeWord,
              language: args.language,
              enableAudio: args.enableAudio !== false,
              dryRun: true,
            });
            const ad = dry?.ready?.audioDevices;
            notice = `Setup OK — ${dry?.ready?.model || 'gemini-4-live'}, ${dry?.ready?.toolCount || 25} tools, ${ad?.inputCount ?? 0} mic(s), ${ad?.outputCount ?? 0} speaker(s).`;
          } else if (act === 'auto_create') {
            let apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
            if (!apiKey) {
              try {
                const cfgPath = path.resolve(__mcpDir, '..', 'mcp_config.json');
                if (fs.existsSync(cfgPath)) {
                  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
                  apiKey = cfg?.mcpServers?.desktop?.env?.GEMINI_API_KEY || '';
                }
              } catch {}
            }
            const created = await automations.create({
              name: args.automationName || '',
              instructions: args.instructions || '',
              trigger: args.trigger || {},
              code: args.code || '',
              useRecentTrace: true,
              apiKey,
            });
            notice = `Drafted "${created.name}" — inspect its .mjs code below and click Approve & Enable when ready.`;
          } else if (act === 'auto_update_code') {
            const upd = automations.updateCode(args.automationId, {
              code: args.code,
              name: args.automationName,
              trigger: args.trigger,
              trustedUserEdit: true,
            });
            notice = `Saved updated code for "${upd.name}".`;
          } else if (act === 'auto_approve') {
            const app = automations.approve(args.automationId, { enable: true });
            notice = `Approved and enabled "${app.name}".`;
          } else if (act === 'auto_enable' || act === 'auto_disable') {
            const upd = automations.setEnabled(args.automationId, act === 'auto_enable');
            notice = `${upd.enabled ? 'Enabled' : 'Disabled'} automation "${upd.name}".`;
          } else if (act === 'auto_run') {
            const runRes = await automations.run(args.automationId);
            notice = `Ran "${runRes.name}" in ${runRes.durationMs}ms.`;
          } else if (act === 'auto_delete') {
            const del = automations.remove(args.automationId);
            notice = `Deleted automation "${del.name}".`;
          } else if (act === 'auto_apply_repair') {
            const repaired = automations.applyRepair(args.automationId, { trustedUserEdit: true });
            notice = `Applied self-healing fix to "${repaired.name}"!`;
          } else if (act === 'auto_dismiss_repair') {
            const dismissed = automations.dismissRepair(args.automationId);
            notice = `Dismissed suggested repair for "${dismissed.name}".`;
          } else if (act === 'auto_record_start') {
            const recSt = await automations.startRecording();
            notice = recSt?.warning || 'Recording your desktop clicks — perform your workflow, then click Stop & Draft.';
          } else if (act === 'auto_record_stop') {
            const stopped = await automations.stopRecording();
            const count = stopped.capturedSteps?.length || 0;
            if (count > 0) {
              const created = await automations.create({
                name: args.automationName || '',
                instructions: args.instructions || '',
                steps: stopped.capturedSteps,
                trigger: args.trigger || {},
              });
              notice = `Captured ${count} step(s) and drafted "${created.name}" — review & click Approve & Enable.`;
            } else {
              notice = 'Recording stopped (no clicks captured).';
              noticeKind = 'warn';
            }
          } else if (act === 'auto_watcher_start') {
            await automations.startWatcher();
            notice = 'In-session trigger watcher active.';
          } else if (act === 'auto_watcher_stop') {
            automations.stopWatcher();
            notice = 'In-session trigger watcher paused.';
            noticeKind = 'warn';
          } else if (act === 'auto_bg_watcher_start') {
            const bg = await startBackgroundWatcherProcess();
            notice = `Background trigger watcher started (PID ${bg.pid}) — runs even when Antigravity is closed.`;
          } else if (act === 'auto_bg_watcher_stop') {
            await stopBackgroundWatcherProcess();
            notice = 'Background trigger watcher stopped.';
            noticeKind = 'warn';
          } else if (act === 'landmark_delete') {
            const delLm = landmarks.remove(args.landmarkId || '');
            notice = delLm.removed ? `Forgot UI landmark "${delLm.landmark?.nickname}".` : (delLm.message || 'Landmark not found.');
            if (!delLm.removed) noticeKind = 'warn';
          } else if (act !== 'status') {
            throw new Error(`Unsupported control_center_action: ${act}`);
          }

          const snap = await buildControlCenterSnapshot(notice ? { notice, noticeKind } : {});
          return appResult(snap);
        }),
    },
  ];

  let cachedOllama = null;
  let cachedOllamaTs = 0;

  async function getCachedOllamaStatus() {
    if (cachedOllama && Date.now() - cachedOllamaTs < 15000) {
      return cachedOllama;
    }
    try {
      cachedOllama = await detectOllamaStatus({
        host: process.env.COMPUTER_USE_OLLAMA_HOST,
        preferredModel: process.env.COMPUTER_USE_OLLAMA_MODEL || '',
        timeoutMs: 900,
      });
    } catch {
      cachedOllama = { available: false, models: [], selectedModel: '' };
    }
    cachedOllamaTs = Date.now();
    return cachedOllama;
  }

  async function buildControlCenterSnapshot(extra = {}) {
    const live = liveManager.getStatus();
    const ollama = await getCachedOllamaStatus();
    let desktopStatus = null;
    try {
      if (typeof backend.getStatus === 'function') {
        desktopStatus = await backend.getStatus();
      }
    } catch {}
    let overlay = desktopStatus?.overlay || null;
    if (!overlay && typeof backend.overlayControl === 'function') {
      try {
        const ovRes = await backend.overlayControl({ action: 'status' });
        overlay = ovRes?.overlay || null;
      } catch {}
    }
    const safetyCfg = typeof safety.getConfig === 'function' ? safety.getConfig() : {};
    const curPrefs = preferences.get();
    const shortcutValidation = validateShortcut(curPrefs.summonHotkey);
    const activeHotkeyStatus = overlay?.summonHotkeyStatus || summonHotkeyStatus;
    return {
      ok: true,
      live,
      ollama,
      preferences: curPrefs,
      shortcutValidation: {
        ok: shortcutValidation.ok,
        normalized: shortcutValidation.normalized,
        warnings: shortcutValidation.warnings,
        errors: shortcutValidation.errors,
      },
      hotkeyStatus: activeHotkeyStatus,
      automations: {
        ...automations.getStatus(),
        backgroundWatcher: getBackgroundWatcherStatus(),
      },
      landmarks: landmarks.list(),
      overlay: overlay || { enabled: false, visible: false, userStopped: false, endRequested: false },
      desktop: desktopStatus
        ? {
            platform: desktopStatus.platform,
            backend: desktopStatus.backend,
            dpiMode: desktopStatus.dpiMode,
            displayCount: desktopStatus.displayCount,
            virtualBounds: desktopStatus.virtualBounds,
            foregroundWindow: desktopStatus.foregroundWindow,
            capabilities: desktopStatus.capabilities || null,
          }
        : { platform: process.platform },
      safety: {
        readOnly: Boolean(safetyCfg.readOnly),
        failsafe: safetyCfg.failsafe !== false,
        protectedAppsCount: Array.isArray(safetyCfg.protectedApps) ? safetyCfg.protectedApps.length : 0,
        maxActionsPerSec: safetyCfg.maxActionsPerSec ?? 20,
        actionSpeed: safetyCfg.actionSpeed || curPrefs.actionSpeed,
        effectiveActionDelayMs: safetyCfg.effectiveActionDelayMs ?? 0,
        highStakesConfirm: safetyCfg.highStakesConfirm !== false,
        allowedApps: safetyCfg.allowedApps || [],
        blockedApps: safetyCfg.blockedApps || [],
      },
      ...extra,
    };
  }

  toolByName = new Map(tools.map((t) => [t.name, t]));

  const resources = [
    {
      uri: CONTROL_CENTER_URI,
      name: 'Computer Use Control Center',
      description: 'Interactive Antigravity MCP App for starting, pausing, resuming, and completely stopping Computer Use and Gemini 4 Live.',
      mimeType: 'text/html;profile=mcp-app',
      _meta: { ui: { prefersBorder: false } },
      read: () => {
        const htmlPath = process.env.COMPUTER_USE_APP_HTML || CONTROL_CENTER_HTML_PATH;
        return fs.readFileSync(htmlPath, 'utf8');
      },
    },
  ];

  const server = new McpStdioServer({
    name: 'computer-use-desktop',
    version: '2.3.0',
    instructions: SERVER_INSTRUCTIONS,
    tools,
    resources,
    onClose: async () => {
      unsubServerOverlay?.();
      await automations.close().catch(() => {});
      await liveManager.close().catch(() => {});
      await backend.close();
    },
  });

  return { server, backend, safety, captures, elements, liveManager, automations, preferences, landmarks };
}

// Run directly when executed as the MCP stdio server entrypoint.
function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  }
}

if (isDirectEntrypoint()) {
  const { server, backend, automations, liveManager } = createComputerUseServer();
  const shutdown = async () => {
    await automations.close().catch(() => {});
    await liveManager.close().catch(() => {});
    await backend.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  server.start(process.stdin, process.stdout);
}
