# Computer Use

Give Antigravity DPI-aware desktop vision, OS UI Automation element targeting, mouse and keyboard input, window management, and built-in safety guardrails — packaged as a ready-to-run local MCP plugin.

## Key Capabilities

- **DPI-Aware Screen Vision (`screenshot`)**: Capture the full virtual desktop, a specific monitor, the active window, a target window handle (`hwnd`), or a custom pixel region. Supports PNG/JPEG encoding, automatic aspect-preserving scaling for ultrawide and 4K displays, live cursor crosshair, **Set-of-Mark UI Automation badges (`annotate: "ui"`)**, and **0–1000 coordinate grids (`annotate: "grid"`)**.
- **Semantic UI Automation (`inspect_ui`, `click_element`, `set_element_value`)**: Traverse native window controls with short ref IDs (`e1`, `e2`, ...), exact bounding boxes, supported patterns (`Invoke`, `Value`, `Toggle`, `SelectionItem`), and automatic password-field masking (`<password>`).
- **Three Coordinate Spaces**: Every pointer action supports `"screen"` (physical virtual-desktop pixels), `"screenshot"` (pixel coordinates inside the latest or referenced `captureId`), and `"normalized"` (`0..1000` relative coordinates) — eliminating DPI and multi-monitor offset errors.
- **Reliable Input & Window Control**: Hardware-level mouse clicking, double/triple clicks, smooth drags, vertical/horizontal scrolling, Unicode keyboard typing (works across international keyboard layouts), key chords (`ctrl+shift+p`, `win+r`, `alt+tab`), window focus/resize/minimize/maximize/close, clipboard read/write, and app launching.
- **Built-In Safety Guardrails**:
  - **Top-left corner fail-safe**: Move the cursor to the top-left corner of the virtual desktop to immediately abort all automated input (`FAILSAFE_TRIGGERED`).
  - **Protected app guard**: Blocks input into password managers and OS credential dialogs by default unless the user explicitly confirms.
  - **Read-only mode**: Set `COMPUTER_USE_READ_ONLY=true` to allow screen and UI inspection while blocking all input mutations.
  - **Privacy-preserving audit log**: Records tool activity in `${PLUGIN_DATA}/audit.jsonl` while redacting typed text and clipboard contents.
  - **Zero `npm install` required**: The MCP server uses pure Node.js 18+ built-ins; on Windows, its Python worker automatically resolves cached isolated dependencies (`mss`, `pillow`, `uiautomation`, `pynput`, `pyperclip`, `psutil`) via `uv` or `${PLUGIN_DATA}/venv`.

## Platform Support & Prerequisites

| OS | Runtime Requirements | Capabilities |
| --- | --- | --- |
| **Windows 10 / 11** | Node.js 18+ and `uv` (recommended, auto-cached PEP 723 dependencies) or Python 3.10+ (auto-bootstraps isolated venv in `${PLUGIN_DATA}/venv`) | Per-Monitor DPI, `mss` + `Pillow` screenshots with Set-of-Mark & grid overlays, Microsoft UI Automation (`uiautomation`), `pynput` Unicode input & mouse control, UAC elevation detection, clipboard |
| **macOS** | Node.js 18+ + **Screen Recording** & **Accessibility** permissions granted in System Settings | `screencapture` + `sips`, CoreGraphics `CGEvent` mouse/keyboard, `System Events` accessibility tree & windows, `pbcopy`/`pbpaste` |
| **Linux** | Node.js 18+ + `xdotool`, `wmctrl`, `scrot` (or `grim` on Wayland), `xclip` (or `wl-clipboard`) | Multi-monitor `xrandr`, screenshots, mouse/keyboard/window control, clipboard |

## Bundled Components

| Component | Name / Path | Purpose |
| --- | --- | --- |
| **MCP Server** | `computer-use_desktop` (`mcp_config.json`) | Local stdio MCP server exposing 20 desktop tools (6 core tools loaded eagerly; 14 secondary tools loaded lazily). |
| **Skill** | `/computer-use` (`skills/computer-use/SKILL.md`) | Teaches the *Orient → Inspect → Act → Verify* loop, coordinate spaces, shortcuts, and troubleshooting. |
| **Custom Agent** | `desktop-operator` (`agents/desktop-operator.md`) | Dedicated primary/subagent persona for multi-step native desktop GUI tasks. |
| **Rules** | `rules/AGENTS.md` | Always-on safety guardrails while the plugin is enabled. |

## Tool Reference

### Core Eager Tools
- `screenshot` — Capture screen, monitor, active/target window, or region with optional `"ui"` Set-of-Mark badges and `"grid"` overlays.
- `inspect_ui` — Inspect native UI Automation controls and assign element refs (`e1`, `e2`, ...).
- `click` — Click at `(x, y)` in `"screen"`, `"screenshot"`, or `"normalized"` coordinates with optional button, click count, and modifiers.
- `click_element` — Click or natively invoke a control by ref ID (`e1`..`eN`).
- `type_text` — Type Unicode text into the active control or a specific `targetRef`.
- `press_keys` — Send single keys or key combos (`"ctrl+s"`, `"alt+tab"`, `"win+r"`, `"enter"`).

### On-Demand Lazy Tools
- `status` — Backend health, DPI mode, virtual bounds, cursor, active window, and safety config.
- `list_displays` — Connected monitors, DPI scales, work areas, and virtual bounds.
- `list_windows` — Visible top-level windows with handles, titles, process names, shadow-free bounds, and UAC `isElevated` status.
- `focus_window` — Restore and bring a window to the foreground.
- `manage_window` — Minimize, maximize, restore, move/resize, or close a window.
- `move_mouse` — Move/hover the cursor (instant or smooth).
- `drag` — Smooth interpolated drag-and-drop between two points.
- `scroll` — Vertical and horizontal wheel scrolling.
- `mouse_button` — Low-level button press (`down`) / release (`up`).
- `set_element_value` — Set control value via UI Automation `ValuePattern` or click-and-type fallback.
- `clipboard_get` / `clipboard_set` — Read or write plain clipboard text.
- `launch_app` — Launch an executable, file, or OS URI.
- `wait` — Sleep or poll until a target window appears.

## Safety Configuration

Configure guardrails via environment variables in `mcp_config.json` or your shell environment:

| Variable | Default | Description |
| --- | --- | --- |
| `COMPUTER_USE_FAILSAFE` | `true` | Abort input if the cursor is in the top-left corner of the virtual desktop. |
| `COMPUTER_USE_FAILSAFE_MARGIN` | `2` | Fail-safe corner zone in pixels (`0..32`). |
| `COMPUTER_USE_READ_ONLY` | `false` | Allow inspection tools only; block all input mutations. |
| `COMPUTER_USE_PROTECTED_APPS` | Password managers & OS credential dialogs | Comma-separated lowercase process/title substrings blocked without `allowProtected: true`. |
| `COMPUTER_USE_MAX_ACTIONS_PER_SEC` | `20` | Sliding 1-second input rate limit. |
| `COMPUTER_USE_ACTION_DELAY_MS` | `0` | Optional delay (ms) before every input action. |
| `COMPUTER_USE_AUDIT_LOG` | `true` | Write redacted JSONL audit entries to `${PLUGIN_DATA}/audit.jsonl`. |
| `COMPUTER_USE_MAX_SAVED_SCREENSHOTS` | `20` | Rotating cap on screenshots stored in `${PLUGIN_DATA}/screenshots/`. |

## Installation

### From Antigravity CLI
```bash
# Install from a local clone
agy plugin install ./computer-use

# Or install directly from a GitHub repository
agy plugin install https://github.com/<owner>/<repo>
```

### Manual Global Install
Copy this plugin directory to `~/.gemini/config/plugins/computer-use/`. Toggle it on or off anytime under **Customizations → Installed** in Antigravity.

## Testing & Validation

```bash
# Validate manifest, skill, agent, rules, and Marketplace requirements
node tests/validate-plugin.mjs

# Run cross-platform unit & MCP protocol tests
node --test tests/unit.test.mjs

# Run live isolated Windows desktop end-to-end verification
node tests/e2e-windows.mjs

# Validate with Antigravity CLI (when installed)
agy plugin validate --strict .
```

## License

MIT — see [LICENSE](./LICENSE). For security disclosures and trust boundaries, see [SECURITY.md](./SECURITY.md).
