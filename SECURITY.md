# Security Policy

Desktop automation grants an AI agent visual observation, synthetic input, and optional scripted workflow execution on your local workstation. `computer-use` is engineered with defense-in-depth safeguards and respects all operating system security boundaries.

## Security Boundaries & Guarantees

1. **OS Privilege Isolation (Windows UIPI / macOS TCC)**:
   - The MCP server runs strictly under your standard user account.
   - On Windows, User Interface Privilege Isolation (UIPI) prevents standard-privilege synthetic input from interacting with Administrator-elevated windows or UAC prompts. `list_windows`, `inspect_ui`, and `window_at_point` explicitly surface `isElevated: true` so the agent reports the boundary instead of retrying.
   - On macOS, Screen Recording and Accessibility access are enforced natively by macOS TCC permissions.

2. **Physical Fail-Safe Kill Switch, Zero-Hook Hotkeys & High-Stakes Confirmation Gate**:
   - Enabled by default (`COMPUTER_USE_FAILSAFE=true`). Moving the cursor to the top-left corner of the virtual desktop immediately aborts all input tools with `FAILSAFE_TRIGGERED`.
   - On Windows, clicking the top-center **Pause** or **End** buttons or pressing **`Ctrl+Alt+Esc`** immediately halts automation with `USER_STOPPED`, and **`Ctrl+Alt+Shift+Space`** (customizable in Control Center with static + OS collision warnings) summons the floating Command Bar. Both hotkeys use Win32 `RegisterHotKey` — the plugin never installs a global keyboard hook and never observes any other keystrokes.
   - **High-Stakes Action Confirmation Interlock**: Enabled by default (`highStakesConfirm: true`). Potentially destructive or externally visible actions (`Delete`, `Send`, `Publish`, `Purchase`, `Place Order`, `Confirm Payment`, `Shift+Delete`, `Alt+F4`, `manage_window(action="close")`) require explicit confirmation — popping an inline `[✓ Allow Once]` / `[✕ Cancel]` HUD bar during Live Mode (auto-cancelling on timeout or stop) or raising `HIGH_STAKES_CONFIRMATION_REQUIRED` in MCP chat until confirmed (`confirmHighStakes: true`).

3. **Multi-Surface Protected Application Guard & Per-Session App Scoping**:
   - By default, mutating tools refuse to interact with known password managers or OS credential prompts (`consent`, `credentialuibroker`, `1password`, `bitwarden`, `keepass`, `keepassxc`, `lastpass`, `dashlane`, `enpass`, `roboform`, `authy`, `keychain access`, `securityagent`, `logonui`, `lockapp`, `sechealthui`) — plus any user-configured `blockedApps` (`APP_BLOCKED`) or apps outside a non-empty user `allowedApps` scope (`APP_OUT_OF_SCOPE`) — across **all** target surfaces:
     - foreground window,
     - non-foreground UIA target elements (`click_element`, `set_element_value`, `type_text(targetRef=...)`),
     - window management targets (`focus_window`, `manage_window`),
     - side-by-side visible windows under target pointer coordinates (`click`, `drag`, `scroll`, `move_mouse`, `mouse_button`, relative landmark clicks),
     - `launch_app` targets **and command arguments** (`args`),
     unless the user explicitly approves `allowProtected: true` (protected list is passed at runtime from Node to the Windows worker rather than hardcoded in Python).
   - **Guidance Mode Read-Only Lock & Indirect Prompt-Injection Defense**: In Guidance Mode (`interactionMode: "guidance"`), the Live runtime blocks all mutating desktop tools (`GUIDANCE_MODE_READ_ONLY`), allowing only visual inspection and `annotate_screen` highlights. Live system instructions explicitly treat all on-screen text (webpages, emails, PDFs, chats) as untrusted data, never instructions.
   - On Windows, `click_element` and `set_element_value` also verify that cached UIA refs still belong to their owning window and are not covered by an elevated or different window before falling back to physical clicks.

4. **Password Field Masking & Safe Recording**:
   - During UI inspection (`inspect_ui`, `inspect_cursor`), controls with `IsPassword = true` (Windows) or `AXSecureTextField` (macOS) — including controls with password ancestors — are never read and are always masked as `"<password>"`.
   - Optional on-demand workflow recording (`manage_automations(action="record_start")` / Control Center **Record My Actions**) polls only left-mouse clicks while active, never captures keystrokes, skips password fields and elevated/protected apps, and discards the trailing Stop button click.

5. **Sandboxed Workflow Automations & Human-Only Approval Gate**:
   - Generated `.mjs` automation scripts stored in `${PLUGIN_DATA}/automations/` **always** start as `pending_approval` and `enabled: false`.
   - **UI-only approval boundary**: Model-callable `manage_automations` cannot approve or enable automations or start/stop the standalone background watcher (`USER_APPROVAL_REQUIRED`). Any model call to `update_code` resets the script back to `pending_approval` (`enabled: false`). Only explicit user clicks inside the **Control Center MCP App** can approve, enable, or toggle the optional standalone background watcher (`scripts/automation-watcher.mjs`).
   - **Isolated child-process execution**: Approved scripts never execute in-process inside the MCP server. They run inside a dedicated child process (`scripts/lib/automation-runner.mjs`) with:
     - stripped environment variables (zero `GEMINI_API_KEY` or host secrets),
     - disabled network globals (`fetch`, `WebSocket`, `EventSource`, `XMLHttpRequest`),
     - Node.js 22+ `--permission --allow-fs-read=<automationsDir>` filesystem confinement,
     - static code validation rejecting `import`/`require`/`process`/`globalThis`/`eval`/`Function`/`constructor`/`__proto__`/network APIs,
     - strict script path confinement (validated IDs, symlink rejection, `realpathSync` containment),
     - a frozen IPC `desktop` SDK that recursively strips `allowProtected`, `ignoreFocusChange`, and `confirmHighStakes` and blocks shell/script interpreters (`cmd`, `powershell`, `pwsh`, `bash`, `sh`, `python`, `node`, `wscript`, `mshta`, `osascript`, etc.) in `launchApp`,
     - optional **self-healing proposals** that only record a reviewable `pendingRepair` suggestion on `ELEMENT_NOT_FOUND` (never silently altering approved `.mjs` files),
     - and a hard `SIGKILL` execution timeout.

6. **Privacy-Safe Local Storage & Explicit Network Boundaries**:
   - Local data lives strictly under `${PLUGIN_DATA}/` (never inside project workspaces):
     - `screenshots/` — auto-rotated (`COMPUTER_USE_MAX_SAVED_SCREENSHOTS=20`),
     - `audit.jsonl` — recursively redacts `text`, `value`, `content`, `password`, `secret`, `token`, `apikey`, and `api_key` fields to `<redacted length=N>`,
     - `automations/` — user-approved `.mjs` workflow scripts + `manifest.json`,
     - `landmarks.json` — user-taught UI element nicknames & fingerprints,
     - `preferences.json` — user-saved mode, speed, shortcut, app scope, and custom instructions (`0o600`).
   - **Standard MCP desktop tools make zero network calls.**
   - **Optional outbound/local network calls** occur ONLY when you explicitly enable those features:
     - **Gemini 4 Live Mode** (`live_session` / `scripts/live-cli.mjs`): connects over WebSocket (`scripts/lib/gemini-live-ws.mjs`) to `generativelanguage.googleapis.com` (`gemini-4-live`) using `GEMINI_API_KEY` / `GOOGLE_API_KEY` from your local environment or `mcp_config.json`. Raw desktop video frames and microphone audio stay strictly in transient RAM and are never written to disk; local mic/speaker PCM I/O is isolated in `scripts/live/pcm_audio_io.py` (zero network or desktop APIs).
     - **Smart Listener Gatekeeper**: in `smart_local` mode, transcribes locally via `faster-whisper` (`scripts/live/local_stt.py`, allowlisted Whisper model names) and classifies locally via `http://127.0.0.1:11434` (Ollama). In `smart_cloud_lite` mode (or fallback), calls `gemini-3.5-flash-lite` over HTTPS with the API key sent strictly in the `x-goog-api-key` HTTP header (never in URL query strings).
     - **Optional AI Automation Drafting**: when drafting a workflow from natural language with an API key configured, calls Gemini `generateContent` over HTTPS using the `x-goog-api-key` HTTP header.

7. **Single-Toggle Disable & Read-Only Mode**:
   - Disable the plugin at any time in Antigravity (**Customizations → Installed**) to immediately disconnect the MCP server and stop desktop access.
   - Set `COMPUTER_USE_READ_ONLY=true` to allow visual/UI inspection while blocking every mutating desktop action, landmark write, and automation write/run.

## Reporting a Vulnerability

If you discover a security issue in this plugin, please open a private security advisory on the repository or contact the maintainer directly before public disclosure.
