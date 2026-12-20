#!/usr/bin/env node
/**
 * Antigravity Computer Use — Standalone CLI Launcher for Tier 2 Gemini 4 Live Mode.
 *
 * Streams live desktop video + bidirectional voice to `gemini-4-live` while routing
 * every NON_BLOCKING desktop tool call through the hardened Computer Use MCP server
 * and SafetyManager (cross-platform: Windows, macOS, and Linux).
 *
 * Usage:
 *   node scripts/live-cli.mjs [--voice Aoede] [--thinking minimal|low|medium|high]
 *                             [--proactive-video] [--fps 1.0] [--display 0]
 *                             [--no-audio] [--initial-prompt "..."] [--dry-run]
 */

import process from 'node:process';
import readline from 'node:readline';
import { createComputerUseServer } from './mcp-server.mjs';
import { sanitizeForAudit } from './lib/safety.mjs';

function redactKey(str) {
  return String(str || '').replace(/([?&]key=)[^&\s]+/gi, '$1<redacted>');
}

function parseArgs(argv) {
  const opts = {
    model: process.env.COMPUTER_USE_LIVE_MODEL || 'gemini-4-live',
    voice: process.env.COMPUTER_USE_LIVE_VOICE || '',
    thinkingLevel: 'minimal',
    proactiveVideo: false,
    fps: 1.0,
    displayIndex: 0,
    enableAudio: true,
    viewScope: 'auto',
    showGrid: true,
    talkbackMode: process.env.COMPUTER_USE_TALKBACK_MODE || 'full',
    interactionMode: process.env.COMPUTER_USE_INTERACTION_MODE || 'action',
    listenMode: process.env.COMPUTER_USE_LISTEN_MODE || 'always_on',
    ollamaModel: process.env.COMPUTER_USE_OLLAMA_MODEL || '',
    whisperModel: process.env.COMPUTER_USE_WHISPER_MODEL || 'base',
    wakeWord: process.env.COMPUTER_USE_WAKE_WORD ?? 'Nova',
    language: process.env.COMPUTER_USE_LANGUAGE || 'auto',
    initialPrompt: '',
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const hasNext = argv[i + 1] !== undefined;
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--no-audio') opts.enableAudio = false;
    else if (a === '--no-grid') opts.showGrid = false;
    else if (a === '--proactive-video') opts.proactiveVideo = true;
    else if (a === '--model' && hasNext) opts.model = argv[++i];
    else if (a === '--voice' && hasNext) opts.voice = argv[++i];
    else if (a === '--thinking' && hasNext) opts.thinkingLevel = argv[++i];
    else if (a === '--view' && hasNext) opts.viewScope = argv[++i];
    else if (a === '--talkback' && hasNext) opts.talkbackMode = argv[++i];
    else if (a === '--mode' && hasNext) opts.interactionMode = argv[++i];
    else if (a === '--listen' && hasNext) opts.listenMode = argv[++i];
    else if (a === '--ollama-model' && hasNext) opts.ollamaModel = argv[++i];
    else if (a === '--whisper-model' && hasNext) opts.whisperModel = argv[++i];
    else if (a === '--wake-word' && hasNext) opts.wakeWord = argv[++i];
    else if (a === '--language' && hasNext) opts.language = argv[++i];
    else if (a === '--fps' && hasNext) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n)) opts.fps = n;
    } else if (a === '--display' && hasNext) {
      const n = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(n) && n >= 0) opts.displayIndex = n;
    } else if (a === '--initial-prompt' && hasNext) opts.initialPrompt = argv[++i];
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.dryRun) {
    console.log(
      `[LIVE] Starting Computer Use Live (model=${opts.model}, voice=${opts.voice || 'default'}, view=${opts.viewScope}, grid=${opts.showGrid ? 'on' : 'off'})...`,
    );
  }

  let rl = null;
  let shuttingDown = false;
  let shutdown = async () => {
    process.exit(0);
  };

  const { backend, liveManager } = createComputerUseServer({
    onLiveEvent: (ev) => {
      if (ev.event === 'ready' && !opts.dryRun) {
        console.log('[LIVE] Audio & client ready — connecting to Gemini 4 Live...');
      } else if (ev.event === 'transcript') {
        const who = ev.role === 'user' ? 'You' : 'AI';
        console.log(`[${who}] ${ev.text}`);
      } else if (ev.event === 'tool_call') {
        console.log(`[Tool] ${ev.name}(${JSON.stringify(sanitizeForAudit(ev.args || {}))})`);
      } else if (ev.event === 'tool_result') {
        console.log(`[Result] ${ev.name} -> ${ev.ok ? 'OK' : `BLOCKED/${ev.error}`} (${ev.durationMs}ms)`);
      } else if (ev.event === 'connected') {
        console.log(
          `[LIVE] Connected to ${ev.model} (${ev.resumed ? 'resumed' : 'new session'}). Speak naturally or type commands (/mode action|guidance, /reset, /mute, /unmute, /talkback full|questions_only|off, /quit).`,
        );
      } else if (ev.event === 'wake_armed') {
        console.log(`[WAKE] ⚡ ${ev.message}`);
      } else if (ev.event === 'ignored') {
        console.log(`[IGNORED] "${ev.transcript}" (${ev.reason}, ${ev.totalMs ?? 0}ms, $0 cloud)`);
      } else if (ev.event === 'intent_accepted') {
        console.log(`[INTENT:${String(ev.intent || '').toUpperCase()}] "${ev.transcript}" (${ev.provider}, ${ev.totalMs ?? 0}ms)`);
      } else if (ev.event === 'standby') {
        console.log(`[STANDBY] ${ev.message}`);
      } else if (ev.event === 'reconnecting' || ev.event === 'error' || ev.event === 'status') {
        console.log(`[${ev.event.toUpperCase()}] ${redactKey(ev.message || JSON.stringify(ev))}`);
      } else if (ev.event === 'ended') {
        console.log(`[ENDED] ${ev.message || 'Live session ended.'}`);
        if (!opts.dryRun && !shuttingDown) {
          shutdown();
        }
      }
    },
  });

  shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try { rl?.close(); } catch {}
    await liveManager.stop().catch(() => {});
    await backend.close().catch(() => {});
    process.exit(0);
  };

  try {
    const res = await liveManager.start(opts);
    if (opts.dryRun) {
      console.log(JSON.stringify({ ok: true, dryRun: true, ready: res.ready, frameCheck: res.frameCheck || null }, null, 2));
      await backend.close();
      return;
    }

    rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    rl.on('line', (line) => {
      const txt = line.trim();
      if (!txt) return;
      if (txt === '/quit' || txt === '/exit') {
        shutdown();
      } else if (txt === '/mute') {
        liveManager.setMuted(true);
      } else if (txt === '/unmute') {
        liveManager.setMuted(false);
      } else if (txt.startsWith('/talkback')) {
        const mode = txt.split(/\s+/)[1] || 'full';
        liveManager.setTalkbackMode(mode);
      } else if (txt.startsWith('/mode')) {
        const mode = txt.split(/\s+/)[1] || 'action';
        liveManager.setInteractionMode(mode);
      } else if (txt === '/reset') {
        Promise.resolve(liveManager.resetMemory()).catch((e) => console.error(`[ERROR] ${redactKey(e?.message || e)}`));
      } else {
        Promise.resolve(liveManager.sendText(txt)).catch((e) => console.error(`[ERROR] ${redactKey(e?.message || e)}`));
      }
    });
  } catch (err) {
    console.error(`[ERROR] ${err?.code ? `${err.code}: ` : ''}${redactKey(err?.message || err)}`);
    await liveManager.close().catch(() => {});
    await backend.close().catch(() => {});
    process.exit(1);
  }
}

main();
