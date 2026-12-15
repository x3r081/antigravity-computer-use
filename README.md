# Computer Use

Give Antigravity DPI-aware desktop vision, OS UI Automation element targeting, mouse and keyboard input, window management, and built-in safety guardrails — packaged as a ready-to-run local MCP plugin.

## Key Capabilities

- **DPI-Aware Screen Vision (`screenshot`)**: Capture the full virtual desktop, a specific monitor, the active window, a target window handle (`hwnd`), or a custom pixel region. Supports PNG/JPEG encoding, automatic aspect-preserving scaling for ultrawide and 4K displays, live cursor crosshair, **Set-of-Mark UI Automation badges (`annotate: "ui"`)**, and **0–1000 coordinate grids (`annotate: "grid"`)**.
- **Semantic UI Automation (`inspect_ui`, `click_element`, `set_element_value`)**: Traverse native window controls with short ref IDs (`e1`, `e2`, ...), exact bounding boxes, supported patterns (`Invoke`, `Value`, `Toggle`, `SelectionItem`), and automatic password-field masking (`<password>`).
- **Three Coordinate Spaces**: Every pointer action supports `"screen"` (physical virtual-desktop pixels), `"screenshot"` (pixel coordinates inside the latest or referenced `captureId`), and `"normalized"` (`0..1000` relative coordinates) — eliminating DPI and multi-monitor offset errors.
- **Reliable Input & Window Control**: Hardware-level mouse clicking, double/triple clicks, smooth drags, vertical/horizontal scrolling, Unicode keyboard typing (works across international keyboard layouts), key chords (`ctrl+shift+p`, `win+r`, `alt+tab`), window focus/resize/minimize/maximize/close, clipboard read/write, and app launching.
- **Light Visual Validation (`verification`)**: Every mutating action on Windows (`click`, `drag`, `click_element`, `click_by_name`, `set_element_value`, `type_text`, `press_keys`) performs a ~12ms in-RAM before/after pixel-diff & focus check (`verification.visualChanged`, `changedPct`, `targetWindowFocused`). If nothing visibly changed (`NO_VISUAL_CHANGE`), the tool explicitly warns the agent not to claim success until it inspects and fixes the issue.
- **Real-Time Voice + Live Video Mode (`live_session` / `scripts/live-cli.mjs`)**:
  - Powered by **Gemini 4 Live (`gemini-4-live`, Live API `v1beta`)** over a zero-dependency Node.js 22+ native WebSocket client (`scripts/lib/gemini-live-ws.mjs`) paired with a tiny local-only PortAudio PCM pipe (`scripts/live/pcm_audio_io.py`, zero network or desktop APIs, built-in soft acoustic echo ducking) — connects in ~200ms with no `google-genai` Python install required. Speak naturally while the agent continuously watches an adaptive frame-diffed live video stream (auto-zooming onto the active window on ultrawide monitors with a subtle `0..1000` cyan grid + magenta last-click crosshair, zero disk retention), executes `NON_BLOCKING` tool batches sequentially with `WHEN_IDLE` scheduling and transcript deduplication (preventing repeated talk-back), and streams the post-action frame before returning tool responses.
  - Prioritizes zero-pixel-error **`click_by_name`** (semantic UIA matching across English/localized labels, Calculator buttons, and Word/Explorer filenames) before falling back to calibrated grid coordinates.
  - Supports instant spoken barge-in interruption (flushes queued audio immediately), sliding-window context compression for unlimited sessions, transparent `GoAway` session resumption, and a floating Live HUD bar with **Mic On/Off**, **Stop**, **End**, and **`Ctrl+Alt+Esc`** emergency kill switch.
  - Routes every tool call directly through our cross-platform MCP tools and `SafetyManager` (fail-safe corner, multi-target protected-app guard, read-only mode, rate limiting, and redacted audit logging — works on Windows, macOS, and Linux!). Requires `GEMINI_API_KEY` in your environment (headphones recommended to avoid speaker echo).
- **Low-Latency Turbo Execution (`batch` + `observeAfter` + Single-IPC Preflight)**:
  - **Compound `batch` tool**: Execute 1–15 ordered desktop actions in a **single LLM turn** with per-step safety enforcement and instant halt on the first error — slashing multi-step round-trip latency by 3×–5×.
  - **Inline post-action observation (`observeAfter`)**: Pass `observeAfter: "screenshot"`, `"screenshot_ui"`, or `"ui"` directly on `batch`, `click`, `click_element`, `type_text`, `press_keys`, or `set_element_value` to receive the updated JPEG frame or refreshed UIA refs in the same tool response.
  - **Fast local Windows pipeline**: Persistent `mss` capture handle, fast `compress_level=1` PNG / compact JPEG encoding, PID metadata caching, single-IPC `preflight` checks, and targeted COM UIA pattern queries.
- **Native Antigravity Control Center UI (`open_control_center` — Sidebar & Side Pane MCP App)**:
  - Open **Computer Use** directly from Antigravity's **left sidebar** or **side pane `+` menu** — no prompt required!
  - One-click **Start Live Voice + Video**, **End Live Session**, **Mute / Unmute Mic**, **Pause / Resume**, **Stop Completely**, **Show / Hide Screen Frame**, quick text steering, and a real-time transcript & tool activity feed themed natively to Antigravity light/dark mode.
- **Visual Overlay, Artificial AI Pointer, On-Screen Annotations & Instant Stop (Windows)**:
  - **Subtle glowing screen frame** around your monitor whenever Computer Use is active (cyan = active, emerald = background UIA, amber = yielding to your input, red = paused/stopped).
  - **Top-center control bar + `Ctrl+Alt+Esc` emergency hotkey** (`Computer Use • Active | [⏸ Pause] [✕ End]`, plus `[Mic On/Off]` during Live Mode):
    - **`⏸ Pause` / `▶ Resume`**: halts automation immediately (`USER_STOPPED`) while keeping the bar ready to resume.
    - **`✕ End` (Stop Completely)**: halts automation, terminates any active Gemini 4 Live session (closing WebSocket & audio immediately), and dismisses the entire screen overlay.
    - **`Ctrl+Alt+Esc`** registered via Win32 `RegisterHotKey` — zero global keyboard hooks.
  - **Artificial AI mouse pointer, click ripples & `annotate_screen` callouts**: Show exactly where the agent is pointing/clicking, and draw temporary highlight boxes, arrows, or labels directly on your screen (automatically excluded from agent screenshots via `WDA_EXCLUDEFROMCAPTURE`).
- **Non-Intrusive Background Mode & Anti-Interference Safeguards**:
  - **Background UIA-first**: On Windows, `click_element(method="auto")` and `set_element_value` prefer native UI Automation patterns (`Invoke`, `Toggle`, `SelectionItem`, `Value`) that act on native apps **without moving your real mouse cursor or stealing focus**.
  - **Cursor restoration & human input yield**: When physical pointer or keyboard input is needed, your real cursor position is saved and restored immediately afterward, and both mouse and keyboard actions automatically yield if you are actively using your mouse or keyboard (`USER_ACTIVE`).
  - **Window-switch protection**: Window-scoped pointer actions (`click`, `drag`, `scroll`, `move_mouse`, `mouse_button`) and active typing (`type_text`) abort with `WINDOW_FOCUS_CHANGED` if you opened or switched to another app, preventing accidental input in the wrong application.
  - *(OS note: Windows has a single hardware cursor and foreground input focus per desktop session. UIA-first + cursor restoration + focus guards eliminate most interference; for 100% independent raw-mouse automation in arbitrary non-UIA apps while you work simultaneously, run the target workload inside Windows Sandbox or a VM.)*
- **Built-In Safety Guardrails**:
  - **Top-left corner fail-safe**: Move the cursor to the top-left corner of the virtual desktop to immediately abort all automated input (`FAILSAFE_TRIGGERED`).
  - **Protected app guard**: Blocks mutating input targeting password managers and OS credential dialogs — whether in the foreground, targeted via background UIA (`click_element`, `set_element_value`), focused/managed/launched directly, or sitting side-by-side under target coordinates — unless the user explicitly confirms.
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
| **MCP Server** | `computer-use_desktop` (`mcp_config.json`) | Local stdio MCP server exposing 27 desktop & UI tools (7 core tools loaded eagerly; Control Center MCP App accessible from sidebar & side pane `+` menu). |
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
- `batch` — Execute 1–15 ordered desktop actions in a single turn with per-step safety guardrails and optional inline `observeAfter` screenshot/UI capture.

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
- `click_by_name` — Find and click/invoke an interactive control in the active window by visible label, localized alias (e.g. `"2"`/`"Två"`, `"×"`/`"Multiply"`, filenames), or AutomationId with zero-pixel coordinate error.
- `clipboard_get` / `clipboard_set` — Read or write plain clipboard text.
- `launch_app` — Launch an executable, file, or OS URI.
- `wait` — Sleep or poll until a target window appears.
- `overlay` — Inspect or control the on-screen active border, top Pause/Resume/End bar, and artificial AI mouse pointer (`status`, `show`, `hide`, `stop`, `resume`, `end`).
- `annotate_screen` — Draw temporary click-through highlight boxes, callout arrows, or floating labels on the user's screen (by UI element `ref` or coordinates).
- `live_session` — Launch, steer, mute/unmute, dry-run verify, or stop a real-time **Gemini 4 Live** voice + live-video desktop session (`status`, `start`, `send_text`, `mute`, `unmute`, `stop`, `dry_run`).
- `open_control_center` — Open the interactive **Computer Use Control Center** MCP App (also pinned in Antigravity's left sidebar and side pane `+` menu for one-click Start Live, Pause/Resume, and Stop Completely).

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
| `COMPUTER_USE_OVERLAY` | `true` | (Windows) Show glowing monitor border, top Stop/Resume pill, artificial AI pointer, and click ripples. |
| `COMPUTER_USE_BACKGROUND_FIRST` | `true` | (Windows) Prefer background UIA patterns on native controls before physical mouse clicks. |
| `COMPUTER_USE_RESTORE_CURSOR` | `true` | (Windows) Restore your real physical cursor position after synthetic mouse clicks/drags/scrolls. |
| `COMPUTER_USE_USER_YIELD_MS` | `1200` | (Windows) Yield synthetic mouse and keyboard input while you are actively moving your mouse or typing. |
| `COMPUTER_USE_GUARD_WINDOW_SWITCH` | `true` | Abort window-scoped pointer actions and mid-flight typing (`WINDOW_FOCUS_CHANGED`) if you switched to a different app. |
| `GEMINI_API_KEY` | *(unset)* | Required only for optional Tier 2 **Live Mode** (`live_session` / `scripts/live-cli.mjs`) to stream voice & live video to `gemini-4-live`. Never passed as a tool parameter. |
| `COMPUTER_USE_LIVE_MODEL` | `gemini-4-live` | Default Gemini Live model used by `live_session` and `scripts/live-cli.mjs`. |
| `COMPUTER_USE_LIVE_VOICE` | *(default)* | Optional prebuilt Gemini 4 Live voice name (e.g. `Aoede`, `Kore`, `Puck`, `Charon`, `Fenrir`). |

## Real-Time Voice + Live Video Mode (Quick Start)

```bash
# 1. Verify local audio devices, capture, WebSocket setup, and safety config (no API key needed)
node scripts/live-cli.mjs --dry-run

# 2. Launch real-time voice + live desktop video control (headphones recommended)
export GEMINI_API_KEY="your-key"   # PowerShell: $env:GEMINI_API_KEY="your-key"
node scripts/live-cli.mjs --voice Aoede
```

You can also start or control Live Mode directly inside Antigravity via the `live_session` MCP tool (`action: "start"`, `"status"`, `"send_text"`, `"mute"`, `"unmute"`, `"stop"`).

## Installation

### From Antigravity CLI
```bash
# Install from a local clone
agy plugin install ./computer-use

# Or install directly from GitHub
agy plugin install https://github.com/x3r081/antigravity-computer-use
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
