/**
 * Isolated child-process runner for approved `.mjs` desktop workflow automations.
 *
 * Spawned by AutomationManager.run() with:
 *  - Stripped environment (zero API keys / user secrets)
 *  - Node.js 22+ Permission Model (--permission --allow-fs-read=<automationsDir> --allow-fs-read=<runnerPath>)
 *    with NO fs-write, NO child-process, NO worker, and NO native-addon permissions
 *  - Disabled network globals (fetch, WebSocket, EventSource)
 *  - Frozen IPC `desktop` proxy forwarding ONLY allowlisted guarded desktop tools to parent
 */

import { pathToFileURL } from 'node:url';

// Disable ambient network globals before importing any user/LLM-generated module.
for (const key of ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest']) {
  try {
    Object.defineProperty(globalThis, key, {
      value: undefined,
      writable: false,
      configurable: false,
    });
  } catch {
    try {
      globalThis[key] = undefined;
    } catch {}
  }
}

const ALLOWED_METHODS = [
  'clickByName',
  'click',
  'drag',
  'scroll',
  'typeText',
  'pressKeys',
  'focusWindow',
  'manageWindow',
  'launchApp',
  'inspectUi',
  'listWindows',
  'clickElement',
  'setElementValue',
  'clickNumberBadge',
  'annotateScreen',
  'batch',
  'wait',
];

let callSeq = 0;
const pending = new Map();

function createIpcDesktop() {
  const sendRpc = (method, args) =>
    new Promise((resolve, reject) => {
      if (typeof process.send !== 'function') {
        reject(new Error('IPC channel unavailable in automation runner.'));
        return;
      }
      const id = ++callSeq;
      pending.set(id, { resolve, reject });
      process.send({ type: 'rpc', id, method, args });
    });

  const api = {};
  for (const method of ALLOWED_METHODS) {
    api[method] = (args) => sendRpc(method, args);
  }
  api.log = (msg) => {
    if (typeof process.send === 'function') {
      process.send({ type: 'log', message: String(msg ?? '') });
    }
  };
  return Object.freeze(api);
}

process.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'rpc_result' && pending.has(msg.id)) {
    const waiter = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.ok) {
      waiter.resolve(msg.result);
    } else {
      const err = new Error(msg.error || 'Desktop step failed');
      if (msg.code) err.code = msg.code;
      waiter.reject(err);
    }
    return;
  }

  if (msg.type === 'run') {
    try {
      const modUrl = pathToFileURL(msg.scriptPath).href;
      const mod = await import(modUrl);
      const fn = mod?.default;
      if (typeof fn !== 'function') {
        throw new Error('Automation module does not have a default export function.');
      }
      const desktop = createIpcDesktop();
      await fn(desktop, msg.ctx || {});
      process.send?.({ type: 'done', ok: true });
      process.exit(0);
    } catch (err) {
      process.send?.({
        type: 'done',
        ok: false,
        code: err?.code || 'RUN_ERROR',
        error: err?.message || String(err),
      });
      process.exit(1);
    }
  }
});
