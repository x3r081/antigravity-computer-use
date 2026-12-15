---
name: computer-use
description: >-
  Operate native desktop applications visually and semantically using DPI-aware
  screenshots, Set-of-Mark UI Automation targeting, mouse and keyboard input,
  window management, and clipboard tools. Use when the user asks to inspect,
  click, type into, or automate native desktop applications or OS UI outside
  the terminal and built-in web browser.
license: MIT
compatibility: >-
  Requires Node.js 18+. On Windows 10/11 uses `uv` (or Python 3.10+ auto-venv)
  with mss, Pillow, uiautomation, pynput, pyperclip, and psutil. On macOS
  requires Screen Recording and Accessibility permissions. On Linux requires
  xdotool/wmctrl and scrot or grim.
---

# Computer Use

Use the bundled `computer-use_desktop` MCP server to inspect and operate the user's desktop reliably and safely.

## When to Use Desktop Automation

- Use `computer-use` for native desktop apps (IDE UI, design tools, Office/PDF viewers, OS settings, installers, audio/video apps, Electron desktop apps) or whenever visual desktop interaction is explicitly requested.
- Prefer direct filesystem, shell, or built-in browser tools whenever they can accomplish the task faster and more deterministically than clicking through GUI windows.

## Fast Operating Loop (Orient → Batch Act + Observe → Verify)

Minimize LLM round-trips so desktop automation feels immediate and fluid:

### 1. Orient once

1. Call `status` (or `list_windows` and `list_displays`) to inspect the OS, screen geometry, active foreground window, and safety configuration.
2. Check `isElevated` on Windows: if a target window has `isElevated: true`, Windows UIPI prevents standard-privilege input from reaching it. Inform the user rather than retrying clicks silently.

### 2. Inspect smartly (prefer semantic UIA + fast JPEG)

- **Best accuracy & lowest latency (native apps, dialogs, forms, menus):** Call `inspect_ui` (pass `query` to filter fast!) or `screenshot(scope="active_window", annotate="ui", format="jpeg")`.
  - This returns live element refs (`e1`, `e2`, ...) with control types, names, values, states, and exact bounding boxes — and draws numbered badges directly onto the image.
- **Fast vision format:** Prefer `format="jpeg"` (`quality: 78–85`) for rapid navigation and state checks; reserve `format="png"` for tiny dense text.
- **Ultrawide & multi-monitor tip:** Avoid `scope="screen"` for reading small UI text on ultrawide (e.g. 32:9) or multi-display setups. Capture `scope="active_window"`, `scope="window"`, `scope="display"`, or a focused `scope="region"` so text remains crisp.
- **Custom canvases / games / non-UIA apps:** Use `screenshot(scope="active_window", annotate="grid", format="jpeg")` and click with `coordinateSpace: "normalized"` (`0..1000`) or `coordinateSpace: "screenshot"` (image pixels). See [Coordinate System Guide](references/coordinate-system.md).

### 3. Act fast & deliberately (batch deterministic steps + inline observation)

- **Batch deterministic sequences in ONE turn (`batch`):** Whenever you already know 2–10 consecutive actions (e.g. `focus_window` → `set_element_value` → `click_element` → `press_keys`), dispatch them together via `batch(steps=[...], observeAfter="screenshot" | "ui")` instead of burning 4–6 separate model turns!
  - Every step in `batch` enforces all safety guardrails (`PROTECTED_WINDOW`, `USER_STOPPED`, `USER_ACTIVE`, `WINDOW_FOCUS_CHANGED`, `FAILSAFE_TRIGGERED`) and halts immediately on the first error.
- **Skip extra verification turns with `observeAfter`:** Pass `observeAfter: "screenshot"`, `"screenshot_ui"`, or `"ui"` directly on `batch`, `click`, `click_element`, `type_text`, `press_keys`, or `set_element_value` to get the updated screen or UIA refs in the same response.
- **Click semantic controls by ref:** Prefer `click_element(ref="e7")` and `set_element_value(ref="e4", value="...")` over raw pixel clicks whenever a control appears in `inspect_ui` or a UI-annotated screenshot.
  - On Windows (`COMPUTER_USE_BACKGROUND_FIRST=true`), `click_element(method="auto")` and `set_element_value` invoke native UI Automation patterns (`Toggle`, `SelectionItem`, `Invoke`, `Value`) in the background **without moving the user's real mouse cursor or stealing window focus**, while still gliding the glowing artificial AI pointer and flashing an emerald ripple on screen.
  - Use `method="click"` only when a custom control (Electron/web canvas/game) requires physical pointer events.
- **Enter text:**
  - Prefer `set_element_value(ref="e4", value="...")` for native input controls, or `type_text(targetRef="e4", text="...", clearFirst=true)` when keystroke events are required.
  - For long multi-line text, batch `clipboard_set` + `press_keys(keys="ctrl+v")` (or `meta+v` on macOS).
- **Use keyboard shortcuts** when cleaner than multi-click menu navigation (see [Keyboard Shortcuts Reference](references/keyboard-shortcuts.md)).

### 4. Guide visually, verify milestones & hide overlay when done

- Use `annotate_screen` to draw temporary highlight boxes, callout arrows, or labels directly on the user's screen (by `ref` or coordinates) when guiding them through manual steps or pointing out UI elements.
- For hands-free real-time spoken desktop control with continuous live video (when `GEMINI_API_KEY` is configured), use `live_session(action="start")` (or `action="dry_run"` to verify setup without an API key) and `live_session(action="stop")` when done.
- Use `wait(windowTitleContains="...", ms=5000)` (standalone or inside `batch`) when launching apps or waiting for a slow dialog to appear.
- When the desktop task is complete, call `overlay(action="hide")` so the glowing screen border, annotations, and AI pointer disappear cleanly.

## Visual HUD, Safety & Anti-Interference

- **Active HUD & instant Stop (`USER_STOPPED`):** On Windows, a subtle glowing border frames the screen, an artificial **AI pointer** + animated click ripples show where the agent is working, and you can halt all automation immediately via the top-center **Stop** button or the **`Ctrl+Alt+Esc`** global emergency hotkey. If any tool returns `USER_STOPPED`, halt immediately and do not call `overlay(action="resume")` until the user explicitly asks.
- **Top-left corner fail-safe (`FAILSAFE_TRIGGERED`):** Moving the cursor to the top-left corner of the virtual desktop aborts all input immediately.
- **Anti-interference (`WINDOW_FOCUS_CHANGED` & `USER_ACTIVE`):** Window-scoped pointer actions and active typing abort if the user brought a different app to the foreground, and mouse/keyboard actions yield automatically if the user is actively moving the mouse or typing. Never fight the user for cursor or focus control.
- **Protected apps (`PROTECTED_WINDOW`):** Password managers and OS credential dialogs are blocked across foreground, background UIA, window-control, launch, and under-pointer targets by default. Never pass `allowProtected: true` without explicit confirmation from the user.
- **Read-only mode (`READ_ONLY_MODE`):** When `COMPUTER_USE_READ_ONLY=true`, only inspection tools (`screenshot`, `inspect_ui`, `list_windows`, `list_displays`, `status`) work; report the state cleanly.
- For troubleshooting blank screenshots, UAC windows, macOS permissions, or Linux tool setup, read [Safety and Troubleshooting](references/safety-and-troubleshooting.md).
