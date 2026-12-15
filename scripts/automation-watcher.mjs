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
    if (argv[i] === '--interval-ms' && argv[i + 1] !== undefined) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed)) {
        intervalMs = Math.max(500, parsed);
      }
    }
  }
  return { intervalMs };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function main() {
  const { intervalMs } = parseArgs(process.argv.slice(2));
  const dataDir = process.env.PLUGIN_DATA || path.join(os.tmpdir(), 'antigravity-computer-use');
  const autoDir = path.join(dataDir, 'automations');
  const lockPath = path.join(autoDir, 'watcher.lock.json');
  const stopFlagPath = path.join(autoDir, 'watcher.stop');
  fs.mkdirSync(autoDir, { recursive: true, mode: 0o700 });

  // Single-instance check: never orphan a running background watcher
  if (fs.existsSync(lockPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (existing?.pid && existing.pid !== process.pid && isPidAlive(Number(existing.pid))) {
        console.log(`[WATCHER] Already running (pid=${existing.pid}). Exiting.`);
        process.exit(0);
      }
    } catch {}
  }

  // Clear any stale stop signal before starting
  try {
    if (fs.existsSync(stopFlagPath)) fs.unlinkSync(stopFlagPath);
  } catch {}

  const lockPayload = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    script: 'automation-watcher.mjs',
  };
  fs.writeFileSync(lockPath, JSON.stringify(lockPayload, null, 2), { encoding: 'utf8', mode: 0o600 });

  const { backend, automations } = createComputerUseServer({
    dataDir,
    skipAutoWatcher: true,
    onAutomationEvent: (ev) => {
      console.log(`[AUTO] ${ev.event}${ev.name ? ` (${ev.name})` : ''}${ev.message ? `: ${ev.message}` : ''}`);
    },
  });

  let shuttingDown = false;
  const cleanup = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      clearInterval(stopPoll);
    } catch {}
    try {
      if (fs.existsSync(stopFlagPath)) fs.unlinkSync(stopFlagPath);
    } catch {}
    try {
      if (fs.existsSync(lockPath)) {
        const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (cur?.pid === process.pid) fs.unlinkSync(lockPath);
      }
    } catch {}
    await automations.close().catch(() => {});
    await backend.close().catch(() => {});
    process.exit(0);
  };

  // Cooperative cross-platform stop flag (allows graceful shutdown on Windows without TerminateProcess)
  const stopPoll = setInterval(() => {
    if (fs.existsSync(stopFlagPath)) {
      cleanup().catch(() => process.exit(0));
    }
  }, 500);

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  await automations.startWatcher({ pollIntervalMs: intervalMs, keepAlive: true, isStandalone: true });
  const st = automations.getStatus();
  console.log(
    `[WATCHER] Running (pid=${process.pid}, enabled=${st.enabledCount}/${st.totalCount}, poll=${intervalMs}ms). Press Ctrl+C to stop.`,
  );
}

main().catch((err) => {
  console.error(`[WATCHER ERROR] ${err?.message || err}`);
  process.exit(1);
});
