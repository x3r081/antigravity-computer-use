#!/usr/bin/env node
/**
 * Antigravity Computer Use — Optional Background Automation Trigger Watcher.
 *
 * Runs approved, enabled workflow automations (e.g. "every time Word opens, do X")
 * even when Antigravity is closed. Uses the exact same hardened SafetyManager,
 * Protected-App guards, top-left Fail-Safe corner, and Ctrl+Alt+Esc kill switch.
 *
 * Usage:
 *   node scripts/automation-watcher.mjs [--interval-ms 1200]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createComputerUseServer } from './mcp-server.mjs';

function parseArgs(argv) {
  let intervalMs = 1200;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--interval-ms' && argv[i + 1]) {
      intervalMs = Math.max(500, Number(argv[++i]) || 1200);
    }
  }
  return { intervalMs };
}

async function main() {
  const { intervalMs } = parseArgs(process.argv.slice(2));
  const dataDir = process.env.PLUGIN_DATA || path.join(os.tmpdir(), 'antigravity-computer-use');
  const pidPath = path.join(dataDir, 'automations', 'watcher.pid');
  fs.mkdirSync(path.dirname(pidPath), { recursive: true });
  fs.writeFileSync(pidPath, String(process.pid), 'utf8');

  const { backend, automations } = createComputerUseServer({
    onAutomationEvent: (ev) => {
      console.log(`[AUTO] ${ev.event}${ev.name ? ` (${ev.name})` : ''}${ev.message ? `: ${ev.message}` : ''}`);
    },
  });

  const cleanup = async () => {
    try {
      if (fs.existsSync(pidPath) && fs.readFileSync(pidPath, 'utf8').trim() === String(process.pid)) {
        fs.unlinkSync(pidPath);
      }
    } catch {}
    await automations.close().catch(() => {});
    await backend.close().catch(() => {});
    process.exit(0);
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  await automations.startWatcher({ pollIntervalMs: intervalMs });
  const st = automations.getStatus();
  console.log(
    `[WATCHER] Running (pid=${process.pid}, enabled=${st.enabledCount}/${st.totalCount}, poll=${intervalMs}ms). Press Ctrl+C to stop.`,
  );
}

main().catch((err) => {
  console.error(`[WATCHER ERROR] ${err?.message || err}`);
  process.exit(1);
});
