# Computer Use

Give Antigravity DPI-aware desktop vision, OS UI Automation element targeting, real-time Gemini 4 Live voice + video (**Nova**), Point & Speak, Hands-Free Number Badges, Teachable UI Landmarks, and sandboxed `.mjs` workflow automations — packaged as a ready-to-run local MCP plugin.

## Key Capabilities

- **DPI-Aware Screen Vision (`screenshot`)**: Capture the full virtual desktop, a specific monitor, the active window, a target window handle (`hwnd`), or a custom pixel region. Supports PNG/JPEG encoding, automatic aspect-preserving scaling for ultrawide and 4K displays, live cursor crosshair, **Set-of-Mark UI Automation badges (`annotate: "ui"`)**, and **0–1000 coordinate grids (`annotate: "grid"`)**.
- **Semantic UI Automation & Smart Targeting (`inspect_ui`, `click_by_name`, `click_element`, `set_element_value`)**:
  - Traverse native desktop & web-app/ERP DOM controls (Chrome, Edge, Electron, Office, Calculator, Paint, Explorer) with short ref IDs (`e1`, `e2`, ...), exact bounding boxes, supported patterns (`Invoke`, `Value`, `Toggle`, `SelectionItem`, `ExpandCollapse`), and unconditional password-field masking (`<password>`).
  - **Universal Table & Form Resolution**: Automatically maps column headers (e.g. `"Quantity"`) and form labels to the adjacent editable cell/input and refuses to send `Ctrl+A` or text to non-editable headers/buttons.
  - **Universal Icon & Dropdown Intelligence**: Resolves hidden tooltips (`HelpText`), CSS/class hints (`ClassName`), dropdown arrows adjacent to named fields (`"dropdown arrow next to Search a product"`), and spatial corner cues (`"tiled box in the upper left"`).
- **Point & Speak, Hands-Free Number Badges & Teachable UI Landmarks**:
  - **Point & Speak (`inspect_cursor`)**: Point your mouse at any tricky icon or unlabeled control and say *"click this"*, *"open this arrow"*, or *"what is this?"* to target the exact UIA control underneath (`ref="cursor_0"`).
  - **Hands-Free Number Badges (`show_number_badges`, `click_number_badge`)**: Overlay crisp numbered pills `[1]..[N]` across all monitors (full virtual desktop) so you can simply say a number (`"12"` or `"click 4"`) to click or type into it hands-free.
  - **Teachable UI Landmarks (`manage_landmarks`)**: Permanently nickname hard-to-describe controls (*"remember this as Main Menu"* or *"call number 12 Product Dropdown"*) per app in `${PLUGIN_DATA}/landmarks.json` so future voice commands and automations invoke them natively via `click_by_name`.
- **Three Coordinate Spaces**: Every pointer action supports `"screen"` (physical virtual-desktop pixels), `"screenshot"` (pixel coordinates inside the latest or referenced `captureId`), and `"normalized"` (`0..1000` relative coordinates) — eliminating DPI and multi-monitor offset errors.
- **Light Visual Validation (`verification`)**: Every mutating action on Windows (`click`, `drag`, `click_element`, `click_by_name`, `set_element_value`, `type_text`, `press_keys`) performs a ~12ms in-RAM before/after pixel-diff & focus check (`verification.visualChanged`, `changedPct`, `targetWindowFocused`). If nothing visibly changed (`NO_VISUAL_CHANGE`), the tool explicitly warns the agent not to claim success until it inspects and fixes the issue.
- **Real-Time Voice + Live Video Mode — "Nova" (`live_session` / `scripts/live-cli.mjs`)**:
  - Powered by **Gemini 4 Live (`gemini-4-live`, Live API `v1beta`)** over a zero-dependency Node.js 22+ native WebSocket client (`scripts/lib/gemini-live-ws.mjs`) paired with an isolated local-only PortAudio PCM pipe (`scripts/live/pcm_audio_io.py`, zero network or desktop APIs, non-blocking callback queue, soft acoustic echo ducking).
  - **Ambient Smart Listener (`smart_local` / `smart_cloud_lite` / `always_on`)**: Ignores unrelated human-to-human side conversations locally at **$0 idle cloud cost** using local VAD + `faster-whisper` STT (`scripts/live/local_stt.py`) + local Ollama (`llama3.2:3b`, etc.), or falls back cleanly to single-shot Cloud Lite (`gemini-3.5-flash-lite`) when Ollama is unavailable. Say the customizable force-wake name (**`"Nova"`** by default) standalone or inline to force-accept any command.
  - **Automatic Per-Turn Language Matching (`language: "auto"`)**: Mirrors whichever language you speak on each turn (English, Swedish, German, French, Spanish, etc.) regardless of on-screen app/ERP text or OS locale, or pin a specific language in Control Center / CLI.
  - **Guidance Mode (Read-Only Visual Coaching)**: Switch live between **Action Mode** (direct mouse/keyboard/UIA control) and **Guidance Mode** (runtime-locked read-only coaching where Nova highlights the next control with `annotate_screen` arrows/boxes and watches you click without ever taking over your cursor).
  - **Adaptive Motion-Burst FPS & Speculative Pre-Wake**: Streams at up to ~2.8 fps during brief 2.5s activity bursts (after speech, commands, or actions) while dropping back to calm idle cadence with frame-diff deduplication, and speculatively pre-warms the Gemini Live WebSocket during armed/latched speech for near-instant response.
  - **Custom Instructions, Reset Memory & Prompt-Injection Defense**: Save persistent preferences for Nova in `${PLUGIN_DATA}/preferences.json`, wipe Live session context anytime with one click (`Reset Memory`), and enforce strict untrusted-screen-content guardrails so text inside webpages/emails can never hijack tool calls.
  - **Live-Switchable Voice Talkback (`full` / `questions_only` / `off`)**: Switch mid-session from the top HUD bar, Control Center, or voice (*"stop talking back"* / *"only answer questions"*).
  - **Instant Barge-In & Anti-Repetition**: Loud user speech immediately cuts off and suppresses the current AI turn; synchronous `BLOCKING` tools in fast (`minimal`) mode plus an unprompted repeat brake prevent duplicate answers.
- **Sandboxed Workflow Automations with Self-Healing Proposals (`manage_automations` / `scripts/automation-watcher.mjs`)**:
  - Turn recent actions, on-demand recorded clicks, or natural-language descriptions (*"every time I open Word, set Font Size to 16"*) into editable `.mjs` scripts with triggers (`app_opened`, `window_title`, `schedule`, `manual`).
  - **Hybrid Self-Healing Proposals**: If an app or web UI renames a button (`ELEMENT_NOT_FOUND`), the runner runs a single read-only UIA inspection to find the renamed control and surfaces a reviewable `"Old Label" → "New Label"` repair proposal in Control Center (**never** silently mutating approved code!).
  - **Human-in-the-Loop Approval Gate & Child-Process Sandbox**: AI models can only draft scripts as `pending_approval` (and any model edit resets approval). Only the user can **Approve & Enable** scripts or start/stop the standalone background watcher in the **Control Center UI**. Approved scripts execute in an isolated Node.js child process (`scripts/lib/automation-runner.mjs`) with stripped environment variables (zero API keys), disabled network globals, Node 22+ `--permission` read-only confinement, static validation, hard timeout kill, and a frozen IPC `desktop` SDK that strips `allowProtected`/`ignoreFocusChange`/`confirmHighStakes` and blocks shell interpreters.
- **Low-Latency Turbo Execution (`batch` + `observeAfter` + Single-IPC Preflight)**:
  - **Compound `batch` tool**: Execute 1–15 ordered desktop actions in a single LLM turn with per-step safety enforcement and instant halt on the first error or soft failure (`ok: false`).
  - **Inline post-action observation (`observeAfter`)**: Pass `observeAfter: "screenshot"`, `"screenshot_ui"`, or `"ui"` directly on `batch`, `click`, `click_element`, `type_text`, `press_keys`, or `set_element_value`.
- **Native Antigravity Control Center UI (`open_control_center` — Sidebar & Side Pane MCP App)**:
  - Open **Computer Use** directly from Antigravity's **left sidebar** or **side pane `+` menu** for one-click **Start/End Live**, **Action vs Guidance Mode**, **Action Speed** (`Fast`/`Balanced`/`Deliberate`), **Customizable Desktop Shortcut** (with live static + Windows OS collision warnings), **Reset Memory**, **High-Stakes Confirmation Gate**, **Per-Session App Allowlist/Denylist**, **Custom Instructions**, **Workflow Automations** (review, edit, approve, apply self-healing repairs, record, background watcher), **Saved UI Landmarks**, and live activity transcripts.
- **Floating Desktop Command Bar, Inline Confirmation HUD & Anti-Interference Safeguards (Windows)**:
  - Subtle glowing monitor border (cyan = Action, indigo = Guidance, emerald = background UIA, amber = yielding, red = stopped), non-focus-stealing top-center control pill (`[⌘]`, `[⏸ Pause]`, `[✕ End]`, plus `[Mic On/Off]` and `[Talk: On/Q/Off]` in Live Mode), **`Ctrl+Alt+Esc`** emergency hotkey, and a customizable global **`Ctrl+Alt+Shift+Space`** shortcut (`RegisterHotKey`, zero keyboard hooks) that summons a floating **Command Bar Drawer** right over any desktop app to type instructions, start/stop Live, or toggle Mode/Speed.
  - **High-Stakes Confirmation Interlock**: Destructive or externally visible actions (`Delete`, `Send`, `Publish`, `Purchase`, `Place Order`, `Shift+Delete`, `Alt+F4`, closing windows) pop an inline **`[✓ Allow Once]` / `[✕ Cancel]`** HUD bar during Live Mode (or return `HIGH_STAKES_CONFIRMATION_REQUIRED` in MCP chat until confirmed).
  - Background UIA-first execution, automatic cursor restoration, human mouse/keyboard yield (`USER_ACTIVE`), window-switch protection (`WINDOW_FOCUS_CHANGED`), top-left fail-safe corner (`FAILSAFE_TRIGGERED`), multi-target protected-app & app-scope guard (`PROTECTED_WINDOW`, `APP_BLOCKED`, `APP_OUT_OF_SCOPE`), read-only mode, and redacted audit logging.

## Platform Support & Prerequisites

| OS | Runtime Requirements | Capabilities |
| --- | --- | --- |
| **Windows 10 / 11** | Node.js 18+ for core MCP tools (**Node.js 22+ recommended** for Live Mode built-in `WebSocket` and `--permission` automation sandbox) + `uv` (recommended, auto-cached PEP 723 dependencies) or Python 3.10+ (auto-bootstraps isolated venv in `${PLUGIN_DATA}/venv`) | Per-Monitor DPI, `mss` + `Pillow` screenshots with Set-of-Mark & grid overlays, Microsoft UI Automation (`uiautomation`), `pynput` Unicode input & mouse control, multi-monitor Tkinter overlay, UAC elevation detection, clipboard |
| **macOS** | Node.js 18+ (22+ for Live/sandbox) + **Screen Recording** & **Accessibility** permissions granted in System Settings | `screencapture` + `sips`, CoreGraphics `CGEvent` mouse/keyboard/drag, `System Events` accessibility tree (with `AXSecureTextField` masking), `inspectPoint` cursor lookup & windows, `pbcopy`/`pbpaste` |
| **Linux** | Node.js 18+ (22+ for Live/sandbox) + `xdotool`, `wmctrl`, `scrot` (or `grim` on Wayland), `xclip` (or `wl-clipboard`) | Multi-monitor `xrandr`, window/region/display screenshots, `inspectPoint` cursor lookup, mouse/keyboard/horizontal+vertical scroll/window control, clipboard |

## Bundled Components

| Component | Name / Path | Purpose |
| --- | --- | --- |
| **MCP Server** | `computer-use_desktop` (`mcp_config.json`) | Local stdio MCP server exposing **32 tools** (7 eager core tools, 24 on-demand lazy tools, and 1 UI-only Control Center action bridge; Control Center MCP App pinned in sidebar & side pane `+` menu). |
| **Skill** | `/computer-use` (`skills/computer-use/SKILL.md`) | Teaches the *Orient → Inspect → Batch Act + Observe → Verify* loop, semantic targeting, Point & Speak, Number Badges, Landmarks, and safety rules. |
| **Custom Agent** | `desktop-operator` (`agents/desktop-operator.md`) | Dedicated primary/subagent persona for multi-step native desktop GUI tasks. |
| **Rules** | `rules/AGENTS.md` | Always-on safety guardrails while the plugin is enabled. |

## Tool Reference (32 MCP Tools)

### Core Eager Tools (7)
- `screenshot` — Capture screen, monitor, active/target window, or region with optional `"ui"` Set-of-Mark badges and `"grid"` overlays.
- `inspect_ui` — Inspect native UI Automation controls and assign element refs (`e1`, `e2`, ...).
- `click` — Click at `(x, y)` in `"screen"`, `"screenshot"`, or `"normalized"` coordinates with optional button, click count, and modifiers.
- `click_element` — Click or natively invoke a control by ref ID (`e1`..`eN`, `cursor_0`).
- `type_text` — Type Unicode text into the active control or a specific `targetRef`.
- `press_keys` — Send single keys or key combos (`"ctrl+s"`, `"alt+tab"`, `"win+r"`, `"enter"`).
- `batch` — Execute 1–15 ordered desktop actions in a single turn with per-step safety guardrails and optional inline `observeAfter` screenshot/UI capture.

### On-Demand Lazy Tools (24)
- `status` — Backend health, DPI mode, virtual bounds, cursor, active window, and safety config.
- `list_displays` — Connected monitors, DPI scales, work areas, and virtual bounds.
- `list_windows` — Visible top-level windows with handles, titles, process names, shadow-free bounds, and UAC `isElevated` status.
- `focus_window` — Restore and bring a window to the foreground.
- `manage_window` — Minimize, maximize, restore, move/resize, or close a window.
- `move_mouse` — Move/hover the cursor (instant or smooth).
- `drag` — Smooth interpolated drag-and-drop between two points.
- `scroll` — Vertical and horizontal wheel scrolling.
- `mouse_button` — Low-level button press (`down`) / release (`up`).
- `set_element_value` — Set control value via UI Automation `ValuePattern` or focus-verified click-and-type fallback.
- `click_by_name` — Find and click/invoke (or enter a value into) an interactive control by visible label, localized alias, table header/form label resolution, tooltip/dropdown/corner cue, AutomationId, or remembered landmark nickname.
- `clipboard_get` / `clipboard_set` — Read or write plain clipboard text.
- `launch_app` — Launch an executable, file, or OS URI.
- `wait` — Sleep or poll until a target window appears.
- `overlay` — Inspect or control the on-screen active border, top Pause/Resume/End bar, floating Command Bar (`summon`), and artificial AI mouse pointer (`status`, `show`, `hide`, `stop`, `resume`, `end`, `summon`).
- `annotate_screen` — Draw temporary click-through highlight boxes, callout arrows, or floating labels on the user's screen across all monitors.
- `inspect_cursor` — Point & Speak: inspect the user's live mouse cursor and exact UIA control underneath (registers `cursor_0`).
- `show_number_badges` — Overlay crisp numbered pills `[1]..[N]` onto interactive controls in the active window.
- `click_number_badge` — Click or type into a displayed number badge (with optional `rememberAs` landmark saving) and dismiss badges.
- `manage_landmarks` — Save, list, or forget teachable UI landmark nicknames per application.
- `live_session` — Launch, steer, switch talkback, switch `action`/`guidance` mode, reset session memory, mute/unmute, dry-run verify, or stop a real-time **Gemini 4 Live** voice + live-video session.
- `manage_automations` — List, draft (`create`), update code (resets approval), disable, delete, run already-approved automations, or record workflows (approval, enabling, and background watcher control are strictly UI-only in the Control Center).
- `open_control_center` — Open the interactive **Computer Use Control Center** MCP App.

*(Plus 1 UI-only internal bridge tool, `control_center_action`, visible strictly to the Control Center MCP App.)*

## Configuration & Environment Variables

Configure guardrails and Live Mode defaults via environment variables in `mcp_config.json` or your shell environment:

| Variable | Default | Description |
| --- | --- | --- |
| `COMPUTER_USE_FAILSAFE` | `true` | Abort input if the cursor is in the top-left corner of the virtual desktop. |
| `COMPUTER_USE_FAILSAFE_MARGIN` | `2` | Fail-safe corner zone in pixels (`0..32`). |
| `COMPUTER_USE_READ_ONLY` | `false` | Allow inspection tools only; block all input mutations, landmark saves, and automation writes/runs. |
| `COMPUTER_USE_PROTECTED_APPS` | Password managers & OS credential dialogs | Comma-separated lowercase process/title substrings blocked without `allowProtected: true`. |
| `COMPUTER_USE_MAX_ACTIONS_PER_SEC` | `20` | Sliding 1-second input rate limit. |
| `COMPUTER_USE_ACTION_DELAY_MS` | `0` | Optional delay (ms) before every input action. |
| `COMPUTER_USE_AUDIT_LOG` | `true` | Write redacted JSONL audit entries to `${PLUGIN_DATA}/audit.jsonl`. |
| `COMPUTER_USE_MAX_SAVED_SCREENSHOTS` | `20` | Rotating cap on screenshots stored in `${PLUGIN_DATA}/screenshots/`. |
| `COMPUTER_USE_OVERLAY` | `true` | (Windows) Show glowing monitor border, top Pause/End pill, artificial AI pointer, and click ripples. |
| `COMPUTER_USE_OVERLAY_EXCLUDE_CAPTURE` | `true` | (Windows) Exclude overlay windows from screenshots via `WDA_EXCLUDEFROMCAPTURE`. |
| `COMPUTER_USE_BACKGROUND_FIRST` | `true` | (Windows) Prefer background UIA patterns on native controls before physical mouse clicks. |
| `COMPUTER_USE_RESTORE_CURSOR` | `true` | (Windows) Restore your real physical cursor position after synthetic mouse clicks/drags/scrolls. |
| `COMPUTER_USE_VERIFY_VISUAL` | `true` | (Windows) Perform fast ~12ms before/after visual-change checks on mutating actions. |
| `COMPUTER_USE_USER_YIELD_MS` | `1200` | (Windows) Yield synthetic mouse and keyboard input while you are actively moving your mouse or typing. |
| `COMPUTER_USE_GUARD_WINDOW_SWITCH` | `true` | Abort window-scoped pointer actions and mid-flight typing (`WINDOW_FOCUS_CHANGED`) if you switched to a different app. |
| `GEMINI_API_KEY` | *(unset)* | Required only for optional **Live Mode** (`live_session` / `scripts/live-cli.mjs`) and optional AI automation codegen. Also supports `GOOGLE_API_KEY`. Never accepted as a tool argument. |
| `COMPUTER_USE_LIVE_MODEL` | `gemini-4-live` | Default Gemini Live model used by `live_session` and `scripts/live-cli.mjs`. |
| `COMPUTER_USE_LIVE_VOICE` | *(default)* | Optional prebuilt Gemini 4 Live voice name (e.g. `Aoede`, `Kore`, `Puck`, `Charon`, `Fenrir`). |
| `COMPUTER_USE_LISTEN_MODE` | `always_on` | Ambient listening mode: `smart_local` (Ollama + Whisper, $0 idle), `smart_cloud_lite`, or `always_on`. |
| `COMPUTER_USE_TALKBACK_MODE` | `full` | Spoken voice talkback mode: `full`, `questions_only`, or `off`. |
| `COMPUTER_USE_INTERACTION_MODE` | `action` | Default interaction mode: `action` (direct desktop control) or `guidance` (read-only visual coaching). |
| `COMPUTER_USE_WAKE_WORD` | `Nova` | Customizable force-wake name (set empty `""` to disable). |
| `COMPUTER_USE_LANGUAGE` | `auto` | Reply language (`auto` matches your spoken language per turn, or pin an ISO code like `en`, `sv`, `de`). |
| `COMPUTER_USE_OLLAMA_HOST` | `http://127.0.0.1:11434` | Local Ollama endpoint for `smart_local` intent gating. |
| `COMPUTER_USE_OLLAMA_MODEL` | *(auto-selected)* | Preferred local Ollama classifier model (e.g. `llama3.2:3b`, `qwen2.5:3b`). |
| `COMPUTER_USE_WHISPER_MODEL` | `base` | Local `faster-whisper` model size (`tiny`, `base`, `small`, `medium`, `large-v3-turbo`, etc.). |
| `COMPUTER_USE_WHISPER_DEVICE` | `auto` | Whisper compute device (`auto`, `cuda`, or `cpu`). |
| `COMPUTER_USE_GATE_MODEL` | `gemini-3.5-flash-lite` | Cloud Lite fallback gatekeeper model for `smart_cloud_lite`. |
| `COMPUTER_USE_ACTIVE_LATCH_MS` | `20000` | Active follow-up window (ms) after AI interaction for short follow-ups. |
| `COMPUTER_USE_CLOUD_SLEEP_MS` | `65000` | Idle timeout (ms) before Smart Listener closes the cloud WebSocket and returns to $0 standby. |

## Real-Time Voice + Live Video Mode (Quick Start)

```bash
# 1. Verify local audio devices, Ollama status, capture, and safety config (no API key needed)
node scripts/live-cli.mjs --dry-run

# 2. Launch real-time voice + live desktop video control (headphones recommended)
export GEMINI_API_KEY="your-key"   # PowerShell: $env:GEMINI_API_KEY="your-key"
node scripts/live-cli.mjs --voice Aoede --listen smart_local --talkback questions_only --language auto
```

You can also start or control Live Mode directly inside Antigravity via the **Computer Use Control Center** sidebar/side pane or the `live_session` MCP tool.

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
# Validate manifest, skill, agent, rules, path confinement, and version parity
node tests/validate-plugin.mjs

# Run cross-platform unit, security, sandbox, and MCP protocol tests
node --test tests/unit.test.mjs

# Syntax-check all Python worker helpers
python -m py_compile scripts/backends/windows_worker.py scripts/backends/windows_overlay.py scripts/live/pcm_audio_io.py scripts/live/local_stt.py

# Run live isolated Windows desktop end-to-end verification
node tests/e2e-windows.mjs

# Validate with Antigravity CLI (when installed)
agy plugin validate --strict .
```

## License

MIT — see [LICENSE](./LICENSE). For security disclosures and trust boundaries, see [SECURITY.md](./SECURITY.md).
