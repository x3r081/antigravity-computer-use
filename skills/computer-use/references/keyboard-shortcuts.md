# Keyboard Shortcuts and Key Names

Use `press_keys(keys="...")` with `+`-separated key names (case-insensitive).

## Normalized Modifier Names

- `ctrl` (`control`, `lctrl`, `rctrl`)
- `shift` (`lshift`, `rshift`)
- `alt` (`option`, `lalt`, `ralt`)
- `meta` (`win`, `windows`, `cmd`, `command`, `super`)

## Common Named Keys

- Navigation: `enter` (`return`), `tab`, `escape` (`esc`), `space`, `backspace`, `delete` (`del`), `insert`, `home`, `end`, `pageup`, `pagedown`, `arrowup` (`up`), `arrowdown` (`down`), `arrowleft` (`left`), `arrowright` (`right`)
- Function keys: `f1` through `f24`
- Media & system: `printscreen`, `volumeup`, `volumedown`, `volumemute`, `mediaplaypause`, `medianext`, `mediaprev`, `apps`
- Letters & digits: `a`–`z`, `0`–`9`
- Punctuation: `+`, `-`, `,`, `.`, `/`, `;`, `[`, `]`, `\`, `` ` ``, `'`

## High-Utility Desktop Combos

| Action | Windows / Linux | macOS |
| --- | --- | --- |
| Select all | `ctrl+a` | `meta+a` |
| Copy / Paste / Cut | `ctrl+c`, `ctrl+v`, `ctrl+x` | `meta+c`, `meta+v`, `meta+x` |
| Undo / Redo | `ctrl+z`, `ctrl+y` | `meta+z`, `meta+shift+z` |
| Save / Find / Close tab | `ctrl+s`, `ctrl+f`, `ctrl+w` | `meta+s`, `meta+f`, `meta+w` |
| Switch apps / windows | `alt+tab` | `meta+tab` |
| Close window | `alt+f4` | `meta+q` |
| Address bar (browsers/Explorer) | `ctrl+l` or `alt+d` | `meta+l` |
| Run dialog / Spotlight | `win+r` | `meta+space` |

## Typing International & Multi-Line Text

- `type_text` on Windows uses `KEYEVENTF_UNICODE` with UTF-16 code units, so non-ASCII letters (`åäö`, `é`, `ü`, CJK, symbols) type accurately regardless of keyboard layout.
- For very long blocks of text (> 500 characters), prefer `clipboard_set` followed by `press_keys(keys="ctrl+v")` (or `meta+v` on macOS) for speed.
