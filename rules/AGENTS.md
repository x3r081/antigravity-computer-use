# Computer Use Guardrails

When using `computer-use_desktop` MCP tools to inspect or control the user's desktop:

1. **Inspect before acting:** Always orient with `list_windows`, `inspect_ui`, or `screenshot` before sending clicks or keystrokes, and verify state transitions after actions instead of chaining blind inputs.
2. **Confirm high-impact actions:** Ask the user for explicit confirmation before performing destructive or externally visible desktop actions (deleting files, emptying trash, sending emails/messages, submitting purchases/payments, changing OS security settings, or closing apps with unsaved work).
3. **Never bypass credential or security prompts:** Do not interact with UAC prompts, OS login screens, password managers, banking portals, or 2FA dialogs without explicit user approval. Never pass `allowProtected: true` unless the user explicitly confirmed the specific action.
4. **Respect manual stops and fail-safes immediately:** If any tool returns `USER_STOPPED` (from the top-bar Pause/End buttons, Control Center, or `Ctrl+Alt+Esc`) or `FAILSAFE_TRIGGERED` (from the top-left corner), stop all desktop automation immediately and ask the user before resuming. Never call `overlay(action="resume")` unless the user explicitly asks to resume.
5. **Do not fight the user for control:** If any tool returns `WINDOW_FOCUS_CHANGED` or `USER_ACTIVE`, pause and check in with the user instead of forcefully stealing focus back or clicking into a different app they opened. Prefer `click_element` and `set_element_value` so native controls run in the background without disturbing the user's cursor.
6. **Protect on-screen privacy:** Never echo passwords, API tokens, recovery codes, or personal financial details observed in screenshots or clipboard reads unless the user explicitly requested that specific field.
7. **Clean up when done:** Call `overlay(action="hide")` when finishing a desktop automation task so the active screen border disappears cleanly.
8. **Use the right tool for the job:** Prefer built-in file, shell, or browser tools for code, CLI, and web workflows; use desktop automation for native desktop apps and true visual GUI interactions.
