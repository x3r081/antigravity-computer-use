# Safety Guardrails and Troubleshooting

## Built-In Safety Controls (Environment Variables)

All safety guardrails run inside the local MCP server and can be configured via environment variables in `mcp_config.json` or the user's shell environment:

| Environment Variable | Default | Purpose |
| --- | --- | --- |
| `COMPUTER_USE_FAILSAFE` | `true` | Aborts input with `FAILSAFE_TRIGGERED` when the cursor is in the top-left corner of the virtual desktop. |
| `COMPUTER_USE_FAILSAFE_MARGIN` | `2` | Corner trigger zone in pixels (`0..32`). |
| `COMPUTER_USE_READ_ONLY` | `false` | When `true`, blocks all mutating input tools while keeping inspection (`screenshot`, `inspect_ui`, `list_windows`, `list_displays`, `status`) active. |
| `COMPUTER_USE_PROTECTED_APPS` | Built-in list | Comma-separated lowercase process names or title substrings blocked from automated input unless `allowProtected: true` is passed after user confirmation. Defaults include `consent`, `credentialuibroker`, `1password`, `bitwarden`, `keepass`, `keepassxc`, `lastpass`, `dashlane`, `enpass`, `keychain access`, `securityagent`. |
| `COMPUTER_USE_MAX_ACTIONS_PER_SEC` | `20` | Sliding 1-second rate limit for input actions. |
| `COMPUTER_USE_ACTION_DELAY_MS` | `0` | Optional mandatory pacing delay (ms) before every input action. |
| `COMPUTER_USE_AUDIT_LOG` | `true` | Appends privacy-safe JSONL action records (redacting typed text and clipboard contents) to `${PLUGIN_DATA}/audit.jsonl`. |
| `COMPUTER_USE_MAX_SAVED_SCREENSHOTS` | `20` | Maximum rotating screenshot files kept under `${PLUGIN_DATA}/screenshots/`. |
| `COMPUTER_USE_OVERLAY` | `true` | (Windows) Displays a subtle 4-edge active border, top-center clickable **Stop / Resume** pill (plus `Ctrl+Alt+Esc` global Stop hotkey), artificial **AI** mouse pointer, animated click ripples, and `annotate_screen` highlights. |
| `COMPUTER_USE_OVERLAY_EXCLUDE_CAPTURE` | `true` | (Windows) Excludes the overlay HUD from screenshots via `WDA_EXCLUDEFROMCAPTURE` so agent vision stays unobstructed. |
| `COMPUTER_USE_BACKGROUND_FIRST` | `true` | (Windows) Prefers background UI Automation (`Toggle`/`SelectionItem`/`Invoke`/`Value`) in `click_element(method="auto")` so your real mouse and window focus stay undisturbed on native apps. |
| `COMPUTER_USE_RESTORE_CURSOR` | `true` | (Windows) Saves and restores your real physical cursor position immediately after synthetic clicks/drags/scrolls while keeping the artificial AI pointer visible at the target. |
| `COMPUTER_USE_USER_YIELD_MS` | `1200` | (Windows) Yields/pauses synthetic mouse and keyboard input if you moved your mouse or typed within the last N milliseconds (`0` disables). |
| `COMPUTER_USE_GUARD_WINDOW_SWITCH` | `true` | Aborts window-scoped pointer actions and mid-flight typing with `WINDOW_FOCUS_CHANGED` if you brought a different application to the foreground. |

## Platform-Specific Troubleshooting

### Windows
- **Elevated / Administrator apps (`isElevated: true`):** Windows UIPI prevents standard-privilege processes from sending synthetic input into elevated apps or UAC prompts. Ask the user to perform that step manually.
- **Locked screen or non-interactive desktop:** Check `status`. If `interactiveDesktop` is `false` or `desktopName` is not `"Default"`, the desktop session is locked or sandboxed and real user windows cannot be captured.
- **Python / `uv` not found:** Install [`uv`](https://docs.astral.sh/uv/) (recommended — resolves and caches dependencies automatically via PEP 723) or Python 3.10+ on `PATH` (auto-creates an isolated venv in `${PLUGIN_DATA}/venv`).

### macOS
- **Blank screenshots or Accessibility error (`-1002`):** Grant both **Screen Recording** and **Accessibility** permissions to Antigravity (or your terminal host) in **System Settings → Privacy & Security**, then restart the MCP server.

### Linux
- **X11:** Install `xdotool`, `wmctrl`, `scrot` (or ImageMagick `import`), and `xclip`.
- **Wayland:** Install `grim` and `wl-clipboard`; window focus and synthetic input under strict Wayland compositors may require XWayland or compositor-specific permissions.
