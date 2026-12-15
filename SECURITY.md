# Security Policy

Desktop automation grants an AI agent visual observation and synthetic input capabilities on your local workstation. `computer-use` is designed with defense-in-depth safeguards and respects all operating system security boundaries.

## Security Boundaries & Guarantees

1. **OS Privilege Isolation (Windows UIPI / macOS TCC)**:
   - The MCP server runs strictly under your standard user account.
   - On Windows, User Interface Privilege Isolation (UIPI) prevents standard-privilege synthetic input from interacting with Administrator-elevated windows or UAC prompts. `list_windows` and `inspect_ui` explicitly surface `isElevated: true` so the agent reports the boundary instead of retrying.
   - On macOS, Screen Recording and Accessibility access are enforced natively by macOS TCC permissions.
2. **Physical Fail-Safe Kill Switch & Zero-Hook Emergency Hotkey**:
   - Enabled by default (`COMPUTER_USE_FAILSAFE=true`). Moving the cursor to the top-left corner of the virtual desktop immediately aborts all input tools with `FAILSAFE_TRIGGERED`.
   - On Windows, clicking the top-center **Stop** pill or pressing **`Ctrl+Alt+Esc`** (registered via Win32 `RegisterHotKey` — never installs a global keyboard hook and never observes any other keystrokes) immediately halts automation with `USER_STOPPED`.
3. **Protected Application Guard**:
   - By default, mutating tools refuse to interact with known password managers or OS credential prompts (`consent`, `credentialuibroker`, `1password`, `bitwarden`, `keepass`, `keepassxc`, `lastpass`, `dashlane`, `enpass`, `keychain access`, `securityagent`) across **all** target surfaces — the foreground window, non-foreground UIA target elements (`click_element`, `set_element_value`, `type_text(targetRef=...)`), window management targets (`focus_window`, `manage_window`), side-by-side visible windows under target pointer coordinates (`click`, `drag`, `scroll`, `move_mouse`, `mouse_button`), and `launch_app` targets — unless the user explicitly approves `allowProtected: true`.
4. **Password Field Masking**:
   - During Windows UI Automation traversal (`inspect_ui`), controls with `IsPassword = true` are never read and are always reported as `"<password>"`.
5. **Privacy-Safe Local Storage & Optional Live Mode Boundaries**:
   - Screenshots are stored only locally inside `${PLUGIN_DATA}/screenshots/` with automatic rotation (`COMPUTER_USE_MAX_SAVED_SCREENSHOTS=20`) and never written into project workspaces.
   - Audit logs (`${PLUGIN_DATA}/audit.jsonl`) automatically redact `text`, `value`, `content`, `password`, `secret`, and `token` fields (recursively across objects and arrays) to `<redacted length=N>`.
   - Standard MCP desktop tools make **zero network calls**.
   - Optional **Live Mode** (`live_session` / `scripts/live-cli.mjs`) connects directly from Node.js (`scripts/lib/gemini-live-ws.mjs`) to Google's Gemini Live API (`gemini-4-live`) only when you explicitly start a session with `GEMINI_API_KEY` set in your local environment or `mcp_config.json` (never accepted as a tool argument). Local microphone/speaker audio is strictly isolated in a minimal PortAudio PCM pipe (`scripts/live/pcm_audio_io.py`, zero network or desktop APIs). Raw desktop video frames and microphone audio stay strictly in transient RAM and are never written to disk; all Live Mode actions route directly through our `SafetyManager` (multi-target protected-app guard, top-left corner fail-safe, read-only mode, Stop button, and `Ctrl+Alt+Esc` hotkey).
6. **Single-Toggle Disable & Read-Only Mode**:
   - Disable the plugin at any time in Antigravity (**Customizations → Installed**) to immediately disconnect the MCP server and stop desktop access.
   - Set `COMPUTER_USE_READ_ONLY=true` to allow visual/UI inspection while blocking every mutating action.

## Reporting a Vulnerability

If you discover a security issue in this plugin, please open a private security advisory on the repository or contact the maintainer directly before public disclosure.
