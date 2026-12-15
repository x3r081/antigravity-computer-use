#!/usr/bin/env node
/**
 * Antigravity Computer Use — Zero-dependency MCP stdio server.
 *
 * Exposes DPI-aware screen vision, Set-of-Mark UI Automation targeting,
 * mouse/keyboard input, window management, clipboard, and built-in safety guardrails.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { McpStdioServer, textResult } from './lib/mcp-protocol.mjs';
import { CaptureRegistry, ElementRegistry, resolvePoint } from './lib/coordinates.mjs';
import { SafetyManager } from './lib/safety.mjs';
import { createBackend } from './backends/index.mjs';

const SERVER_INSTRUCTIONS = [
  'Computer Use Desktop MCP server.',
  'Workflow: 1) Call list_windows or status to discover the desktop layout. 2) Prefer inspect_ui or screenshot(scope="active_window", annotate="ui") and act via click_element(ref="eN") / set_element_value(ref="eN") — on Windows, native UIA patterns execute in the background without stealing your mouse cursor or window focus, while showing the glowing AI cursor and click ripple on screen. 3) For custom canvases or non-UIA apps, click using coordinateSpace: "normalized" (0..1000), "screenshot", or "screen". 4) Always verify state after actions, and call overlay(action="hide") when finished with a desktop task.',
  'Safety: Moving the mouse to the top-left corner (FAILSAFE_TRIGGERED) or clicking the top-bar Stop button (USER_STOPPED) immediately halts automation. Window-scoped pointer actions and active typing abort with WINDOW_FOCUS_CHANGED if the user switched to another app. Protected credential/password-manager windows are blocked across foreground, background UIA, window-management, launch, and under-pointer targets unless explicitly confirmed.',
].join(' ');

export function createComputerUseServer(options = {}) {
  const safety = options.safety || new SafetyManager(process.env);
  const backend = options.backend || createBackend(options);
  const captures = new CaptureRegistry(16);
  const elements = new ElementRegistry();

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
   * Wrapper for mutating desktop input actions: enforces fail-safe, read-only mode,
   * rate limit, window-switch guard, multi-target protected-window guard, optional
   * pacing delay, and redacted audit logging.
   */
  async function runGuardedInput(toolName, args, fn, guardOpts = {}) {
    const started = Date.now();
    let foregroundWindow = null;
    try {
      if (safety.readOnly) {
        safety.assertInputAllowed({ tool: toolName });
      }

      const [cursor, virtualBounds, fg] = await Promise.all([
        backend.getCursor().catch(() => null),
        getVirtualBounds(false).catch(() => null),
        backend.getForegroundWindow().catch(() => null),
      ]);
      foregroundWindow = fg;

      const resolvedGuard =
        typeof guardOpts === 'function'
          ? (await guardOpts({ cursor, virtualBounds, foregroundWindow })) || {}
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

      if (safety.actionDelayMs > 0) {
        await sleep(safety.actionDelayMs);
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

      safety.writeAudit({
        tool: toolName,
        params: args,
        ok: true,
        foregroundWindow,
        durationMs: Date.now() - started,
      });

      return textResult(result);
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
    return !args?.allowProtected && safety.protectedApps.length > 0;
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

  async function resolveWindowByHandle(hwnd, foregroundWindow) {
    if (!hwnd) return null;
    const needle = String(hwnd).toLowerCase();
    if (foregroundWindow?.hwnd && String(foregroundWindow.hwnd).toLowerCase() === needle) {
      return foregroundWindow;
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

  async function resolveWindowForElement(el, foregroundWindow) {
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
      const win = await resolveWindowByHandle(el.windowHandle, foregroundWindow);
      if (win) {
        return { ...win, role: 'target UI element window' };
      }
    }
    return null;
  }

  async function resolveWindowAtPoint(x, y) {
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      return null;
    }
    const px = Math.round(x);
    const py = Math.round(y);
    if (typeof backend.getWindowAtPoint === 'function') {
      const win = await backend.getWindowAtPoint({ x: px, y: py }).catch(() => null);
      if (win) return { ...win, role: `window at (${px}, ${py})` };
    }
    const res = await backend.listWindows({ query: '' }).catch(() => null);
    if (res && Array.isArray(res.windows)) {
      const hit = res.windows.find((w) => {
        if (!w || w.isMinimized || !w.bounds) return false;
        const b = w.bounds;
        return b.width > 0 && b.height > 0 && px >= b.x && px < b.x + b.width && py >= b.y && py < b.y + b.height;
      });
      if (hit) return { ...hit, role: `window at (${px}, ${py})` };
    }
    return null;
  }

  async function resolveFocusTargets(args, foregroundWindow) {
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
      const win = await resolveWindowByHandle(args.hwnd, foregroundWindow);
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
    try {
      const result = await fn();
      safety.writeAudit({
        tool: toolName,
        params: args,
        ok: true,
        durationMs: Date.now() - started,
      });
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
            default: 120,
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
          async ({ virtualBounds }) => {
            const pt = resolvePoint({
              x: args.x,
              y: args.y,
              coordinateSpace: args.coordinateSpace ?? 'screen',
              captureId: args.captureId ?? null,
              captureRegistry: captures,
              virtualBounds,
            });
            const pointWin = needsProtectedTargetCheck(args) ? await resolveWindowAtPoint(pt.x, pt.y) : null;
            return {
              ...getCaptureWindowGuard(args),
              targetWindows: pointWin ? [pointWin] : [],
              context: { pt },
            };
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
            default: 150,
          },
          allowProtected: { type: 'boolean', default: false },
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
            const method = args.method ?? 'auto';
            const button = args.button ?? 'left';
            const clicks = args.clicks ?? 1;
            const canBgInvoke =
              safety.backgroundFirst &&
              method !== 'click' &&
              button === 'left' &&
              clicks === 1 &&
              Array.isArray(el.patterns) &&
              el.patterns.some((p) => p === 'Invoke' || p === 'Toggle' || p === 'SelectionItem');

            // Only bring the owning window to the foreground when a physical mouse click is needed.
            // When background UIA invocation is available, leave the user's active window & cursor undisturbed!
            if (!canBgInvoke && method !== 'invoke' && el.windowHandle) {
              await backend.focusWindow({ hwnd: el.windowHandle }).catch(() => {});
              await sleep(60);
            }
            return backend.clickElement({
              element: el,
              method,
              button,
              clicks,
            });
          },
          async ({ foregroundWindow }) => {
            const el = elements.get(args.ref);
            const targetWin = el && needsProtectedTargetCheck(args)
              ? await resolveWindowForElement(el, foregroundWindow)
              : null;
            return {
              targetWindows: targetWin ? [targetWin] : [],
              context: { el },
            };
          },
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
            default: 80,
          },
          allowProtected: { type: 'boolean', default: false },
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
                await sleep(60);
              }
              await backend.clickElement({ element: el, method: 'click', button: 'left', clicks: 1 });
              await sleep(80);
            }
            return backend.typeText({
              text: args.text,
              clearFirst: Boolean(args.clearFirst),
              pressEnter: Boolean(args.pressEnter),
              delayMs: args.delayMs ?? 0,
            });
          },
          async ({ foregroundWindow }) => {
            if (!args.targetRef) return {};
            const el = elements.get(args.targetRef);
            const targetWin = el && needsProtectedTargetCheck(args)
              ? await resolveWindowForElement(el, foregroundWindow)
              : null;
            return {
              targetWindows: targetWin ? [targetWin] : [],
              context: { el },
            };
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
            default: 100,
          },
          allowProtected: { type: 'boolean', default: false },
        },
        required: ['keys'],
      },
      handler: (args) =>
        runGuardedInput('press_keys', args, async () => {
          return backend.pressKeys({
            keys: args.keys,
            repeat: args.repeat ?? 1,
          });
        }),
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
          settleMs: { type: 'integer', minimum: 0, maximum: 5000, default: 150 },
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
          async ({ foregroundWindow }) => {
            if (!needsProtectedTargetCheck(args)) return {};
            const targets = await resolveFocusTargets(args, foregroundWindow);
            return { targetWindows: targets };
          },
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
        },
        required: ['action'],
      },
      handler: (args) =>
        runGuardedInput(
          'manage_window',
          args,
          async () => {
            return backend.manageWindow({
              hwnd: args.hwnd ?? null,
              action: args.action,
              x: args.x,
              y: args.y,
              width: args.width,
              height: args.height,
            });
          },
          async ({ foregroundWindow }) => {
            if (!args.hwnd || !needsProtectedTargetCheck(args)) return {};
            const targetWin = await resolveWindowByHandle(args.hwnd, foregroundWindow);
            return { targetWindows: targetWin ? [{ ...targetWin, role: 'target window' }] : [] };
          },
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
          async ({ virtualBounds }) => {
            const pt = resolvePoint({
              x: args.x,
              y: args.y,
              coordinateSpace: args.coordinateSpace ?? 'screen',
              captureId: args.captureId ?? null,
              captureRegistry: captures,
              virtualBounds,
            });
            const pointWin = needsProtectedTargetCheck(args) ? await resolveWindowAtPoint(pt.x, pt.y) : null;
            return {
              ...getCaptureWindowGuard(args),
              targetWindows: pointWin ? [pointWin] : [],
              context: { pt },
            };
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
          durationMs: { type: 'integer', minimum: 50, maximum: 5000, default: 300 },
          steps: { type: 'integer', minimum: 2, maximum: 60, default: 16 },
          settleMs: { type: 'integer', minimum: 0, maximum: 5000, default: 120 },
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
              durationMs: args.durationMs ?? 300,
              steps: args.steps ?? 16,
            });
          },
          async ({ virtualBounds }) => {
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
                resolveWindowAtPoint(start.x, start.y),
                start.x === end.x && start.y === end.y ? null : resolveWindowAtPoint(end.x, end.y),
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
          settleMs: { type: 'integer', minimum: 0, maximum: 5000, default: 100 },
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
          async ({ cursor, virtualBounds }) => {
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
              checkPt && needsProtectedTargetCheck(args) ? await resolveWindowAtPoint(checkPt.x, checkPt.y) : null;
            return {
              ...(hasPoint ? getCaptureWindowGuard(args) : {}),
              targetWindows: pointWin ? [pointWin] : [],
              context: { pt },
            };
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
          async ({ cursor, virtualBounds }) => {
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
            const pointWin = needsProtectedTargetCheck(args) ? await resolveWindowAtPoint(pt.x, pt.y) : null;
            return {
              ...(hasPoint ? getCaptureWindowGuard(args) : {}),
              targetWindows: pointWin ? [pointWin] : [],
              context: { pt },
            };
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
          settleMs: { type: 'integer', minimum: 0, maximum: 5000, default: 100 },
          allowProtected: { type: 'boolean', default: false },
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
          async ({ foregroundWindow }) => {
            const el = elements.get(args.ref);
            const targetWin = el && needsProtectedTargetCheck(args)
              ? await resolveWindowForElement(el, foregroundWindow)
              : null;
            return {
              targetWindows: targetWin ? [targetWin] : [],
              context: { el },
            };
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
            if (args.waitMs > 0) {
              await sleep(Math.min(10000, args.waitMs));
            }
            return res;
          },
          {
            targetWindows: args?.target ? [{ role: 'launch target', target: args.target }] : [],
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
            enum: ['status', 'show', 'hide', 'stop', 'resume'],
            default: 'status',
            description: '"status" reads current overlay & Stop state; "show"/"hide" toggles visibility; "stop" halts automation; "resume" clears manual stop ONLY when explicitly requested by the user.',
          },
          message: {
            type: 'string',
            description: 'Optional status message displayed on the top control pill.',
          },
        },
      },
      handler: (args) =>
        runReadOnly('overlay', args, async () => {
          if (typeof backend.overlayControl !== 'function') {
            return textResult({ ok: true, overlay: { enabled: false, visible: false, userStopped: false } });
          }
          const res = await backend.overlayControl({
            action: args.action ?? 'status',
            message: args.message ?? '',
          });
          return textResult(res);
        }),
    },
  ];

  const server = new McpStdioServer({
    name: 'computer-use-desktop',
    version: '1.0.1',
    instructions: SERVER_INSTRUCTIONS,
    tools,
    onClose: async () => {
      await backend.close();
    },
  });

  return { server, backend, safety, captures, elements };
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
  const { server, backend } = createComputerUseServer();
  const shutdown = async () => {
    await backend.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  server.start(process.stdin, process.stdout);
}
