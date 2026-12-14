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

## Standard Operating Loop (Orient → Inspect → Act → Verify)

### 1. Orient first

1. Call `status` (or `list_windows` and `list_displays`) to inspect the OS, screen geometry, active foreground window, and safety configuration.
2. Focus the target app with `focus_window` (`hwnd`, `titleContains`, or `processName`) before inspecting or sending input.
3. Check `isElevated` on Windows: if a target window has `isElevated: true`, Windows UIPI prevents standard-privilege input from reaching it. Inform the user rather than retrying clicks silently.

### 2. Inspect before acting (prefer semantic UI Automation)

- **Best accuracy (native apps, dialogs, forms, menus):** Call `inspect_ui` or `screenshot(scope="active_window", annotate="ui")`.
  - This returns live element refs (`e1`, `e2`, ...) with control types, names, values, states, and exact bounding boxes — and draws numbered badges directly onto the image.
- **Ultrawide & multi-monitor tip:** Avoid `scope="screen"` for reading small UI text on ultrawide (e.g. 32:9) or multi-display setups. Capture `scope="active_window"`, `scope="window"`, `scope="display"`, or a focused `scope="region"` so text remains crisp.
- **Custom canvases / games / non-UIA apps:** Use `screenshot(scope="active_window", annotate="grid")` and click with `coordinateSpace: "normalized"` (`0..1000`) or `coordinateSpace: "screenshot"` (image pixels). See [Coordinate System Guide](references/coordinate-system.md).

### 3. Act deliberately

- **Click semantic controls by ref:** Prefer `click_element(ref="e7")` over raw pixel clicks whenever a control appears in `inspect_ui` or a UI-annotated screenshot.
  - Use `method="auto"` (physical click on live center) by default, or `method="invoke"` for pure UI Automation `Invoke`/`Toggle`/`SelectionItem` patterns.
- **Enter text:**
  - Prefer `set_element_value(ref="e4", value="...")` or `type_text(targetRef="e4", text="...", clearFirst=true)` for form fields.
  - For long multi-line text, write it with `clipboard_set` and paste with `press_keys(keys="ctrl+v")` (or `meta+v` on macOS).
- **Use keyboard shortcuts** when cleaner than multi-click menu navigation (see [Keyboard Shortcuts Reference](references/keyboard-shortcuts.md)).
- Keep batches short (1–3 deterministic actions), then pause or re-inspect before continuing.

### 4. Verify state transitions

- After clicking a button, submitting a form, switching tabs, or opening a modal, call `inspect_ui` or `screenshot(scope="active_window")` to confirm the expected UI change actually occurred before taking the next step.
- Use `wait(windowTitleContains="...", ms=5000)` when launching apps or waiting for a slow dialog to appear.

## Safety & Error Recovery

- **Top-left corner fail-safe (`FAILSAFE_TRIGGERED`):** If the user moves the mouse to the top-left corner of the virtual desktop, all input tools immediately abort. Stop immediately and check in with the user before resuming.
- **Protected apps (`PROTECTED_WINDOW`):** Password managers and OS credential dialogs are blocked by default. Never pass `allowProtected: true` without explicit confirmation from the user.
- **Read-only mode (`READ_ONLY_MODE`):** When `COMPUTER_USE_READ_ONLY=true`, only inspection tools (`screenshot`, `inspect_ui`, `list_windows`, `list_displays`, `status`) work; report the state cleanly.
- For troubleshooting blank screenshots, UAC windows, macOS permissions, or Linux tool setup, read [Safety and Troubleshooting](references/safety-and-troubleshooting.md).
