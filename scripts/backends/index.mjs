import process from 'node:process';
import { WindowsBackend } from './windows.mjs';
import { MacOSBackend } from './macos.mjs';
import { LinuxBackend } from './linux.mjs';

export function createBackend(options = {}) {
  const platform = options.platform || process.platform;
  switch (platform) {
    case 'win32':
      return new WindowsBackend(options);
    case 'darwin':
      return new MacOSBackend(options);
    case 'linux':
      return new LinuxBackend(options);
    default:
      throw new Error(`Unsupported operating system platform: ${platform}`);
  }
}

/**
 * Parse a key combo specification like "ctrl+shift+s", "Win+R", or ["ctrl", "c"]
 * into a normalized array of lowercase key names.
 */
export function normalizeKeyCombo(keys) {
  let parts;
  if (Array.isArray(keys)) {
    parts = keys.flatMap((k) => {
      const s = String(k);
      if (s === '+') return ['+'];
      if (s.endsWith('++')) return [...s.slice(0, -2).split('+'), '+'];
      return s.split('+');
    });
  } else if (typeof keys === 'string') {
    // Allow literal "+" key when specified as "+" or "ctrl++".
    if (keys === '+') {
      parts = ['+'];
    } else if (keys.endsWith('++')) {
      parts = [...keys.slice(0, -2).split('+'), '+'];
    } else {
      parts = keys.split('+');
    }
  } else {
    throw new Error('keys must be a string (e.g. "ctrl+s") or an array of key names.');
  }

  const aliases = {
    control: 'ctrl',
    ctl: 'ctrl',
    cmd: 'meta',
    command: 'meta',
    super: 'meta',
    win: 'meta',
    windows: 'meta',
    option: 'alt',
    opt: 'alt',
    return: 'enter',
    esc: 'escape',
    del: 'delete',
    bs: 'backspace',
    pgup: 'pageup',
    pgdn: 'pagedown',
    pgdown: 'pagedown',
    ' ': 'space',
    spacebar: 'space',
    up: 'arrowup',
    down: 'arrowdown',
    left: 'arrowleft',
    right: 'arrowright',
  };

  const normalized = parts
    .map((p) => (p === ' ' ? 'space' : p.trim().toLowerCase()))
    .filter((p) => p.length > 0)
    .map((p) => aliases[p] ?? p);

  if (normalized.length === 0) {
    throw new Error('At least one key must be specified.');
  }
  return normalized;
}
