import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Computer Use Control Center', version: '1.3.0' }, {});

const $ = (id) => document.getElementById(id);

const els = {
  statusPill: $('statusPill'),
  statusPillText: $('statusPillText'),
  refreshBtn: $('refreshBtn'),
  alertBanner: $('alertBanner'),
  pauseResumeBtn: $('pauseResumeBtn'),
  stopCompletelyBtn: $('stopCompletelyBtn'),
  overlayToggleBtn: $('overlayToggleBtn'),
  apiKeyBadge: $('apiKeyBadge'),
  liveStartStopBtn: $('liveStartStopBtn'),
  muteBtn: $('muteBtn'),
  dryRunBtn: $('dryRunBtn'),
  liveOptions: $('liveOptions'),
  voiceSelect: $('voiceSelect'),
  viewSelect: $('viewSelect'),
  thinkingSelect: $('thinkingSelect'),
  audioCheck: $('audioCheck'),
  gridCheck: $('gridCheck'),
  proactiveCheck: $('proactiveCheck'),
  steerWrap: $('steerWrap'),
  steerInput: $('steerInput'),
  steerSendBtn: $('steerSendBtn'),
  platformHint: $('platformHint'),
  kvWindow: $('kvWindow'),
  kvDisplays: $('kvDisplays'),
  kvFrames: $('kvFrames'),
  kvSafety: $('kvSafety'),
  feedMeta: $('feedMeta'),
  feedList: $('feedList'),
  chatActionsCard: $('chatActionsCard'),
};

let currentState = null;
let busy = false;
let pollInFlight = false;
let pollTimer = null;

function setBanner(kind, message) {
  if (!message) {
    els.alertBanner.className = 'banner';
    els.alertBanner.textContent = '';
    return;
  }
  els.alertBanner.className = `banner show ${kind}`;
  els.alertBanner.textContent = message;
}

function setBusy(isBusy) {
  busy = isBusy;
  const controls = [
    els.pauseResumeBtn,
    els.stopCompletelyBtn,
    els.overlayToggleBtn,
    els.liveStartStopBtn,
    els.muteBtn,
    els.dryRunBtn,
    els.steerSendBtn,
    els.refreshBtn,
  ];
  for (const btn of controls) {
    if (btn) btn.disabled = isBusy;
  }
}

function extractSnapshot(toolResult) {
  if (!toolResult) return null;
  if (toolResult.structuredContent && typeof toolResult.structuredContent === 'object') {
    return toolResult.structuredContent;
  }
  const text = toolResult.content?.[0]?.text;
  if (typeof text === 'string') {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  return null;
}

function renderFeed(events) {
  els.feedList.textContent = '';
  const items = Array.isArray(events) ? events.slice(-20) : [];
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'feed-empty';
    empty.textContent = 'No recent Live events yet. Click “Start Live Voice + Video” above to begin.';
    els.feedList.appendChild(empty);
    return;
  }

  for (const ev of items) {
    const row = document.createElement('div');
    row.className = 'feed-item';

    const tag = document.createElement('span');
    tag.className = 'tag';
    const text = document.createElement('span');
    text.className = 'feed-text';

    if (ev.event === 'transcript') {
      const isUser = ev.role === 'user';
      tag.classList.add(isUser ? 'user' : 'model');
      tag.textContent = isUser ? 'You' : 'AI';
      text.textContent = String(ev.text || '');
    } else if (ev.event === 'tool_call') {
      tag.classList.add('tool');
      tag.textContent = 'Tool';
      text.textContent = `${ev.name}(${JSON.stringify(ev.args || {})})`;
    } else if (ev.event === 'tool_result') {
      tag.classList.add(ev.ok ? 'tool' : 'err');
      tag.textContent = ev.ok ? 'OK' : 'Blocked';
      text.textContent = `${ev.name}${ev.error ? ` — ${ev.error}` : ''} (${ev.durationMs ?? 0}ms)`;
    } else if (ev.event === 'error') {
      tag.classList.add('err');
      tag.textContent = 'Error';
      text.textContent = ev.message || ev.code || 'Error';
    } else if (ev.event === 'connected') {
      tag.classList.add('tool');
      tag.textContent = 'Live';
      text.textContent = `Connected to ${ev.model || 'gemini-4-live'}${ev.resumed ? ' (resumed)' : ''}`;
    } else if (ev.event === 'ended') {
      tag.textContent = 'Ended';
      text.textContent = ev.message || 'Live session ended.';
    } else {
      tag.textContent = String(ev.event || 'info');
      text.textContent = ev.message || JSON.stringify(ev);
    }

    row.appendChild(tag);
    row.appendChild(text);
    els.feedList.appendChild(row);
  }
  els.feedList.scrollTop = els.feedList.scrollHeight;
}

function render(state) {
  if (!state || typeof state !== 'object') return;
  currentState = state;

  const live = state.live || {};
  const overlay = state.overlay || {};
  const desktop = state.desktop || {};
  const safety = state.safety || {};

  const isLive = Boolean(live.running);
  const isPaused = Boolean(overlay.userStopped);
  const isEnded = Boolean(overlay.endRequested);
  const isOverlayVisible = Boolean(overlay.visible);

  // Header status pill
  els.statusPill.className = 'pill';
  if (isLive && !isPaused) {
    els.statusPill.classList.add('live');
    els.statusPillText.textContent = live.muted ? 'Live • Muted' : `Live • ${live.state || 'connected'}`;
  } else if (isPaused && isEnded) {
    els.statusPill.classList.add('stopped');
    els.statusPillText.textContent = 'Stopped Completely';
  } else if (isPaused) {
    els.statusPill.classList.add('paused');
    els.statusPillText.textContent = 'Paused';
  } else if (isOverlayVisible) {
    els.statusPill.classList.add('active');
    els.statusPillText.textContent = 'Active';
  } else {
    els.statusPillText.textContent = 'Idle';
  }

  // Pause / Resume button
  if (isPaused) {
    els.pauseResumeBtn.className = 'success grow';
    els.pauseResumeBtn.textContent = '▶ Resume Automation';
  } else {
    els.pauseResumeBtn.className = 'warn grow';
    els.pauseResumeBtn.textContent = '⏸ Pause';
  }

  // Overlay show/hide button
  els.overlayToggleBtn.textContent = isOverlayVisible ? 'Hide Screen Frame' : 'Show Screen Frame';

  // API key badge
  els.apiKeyBadge.className = 'pill';
  if (live.hasApiKey) {
    els.apiKeyBadge.classList.add('live');
    els.apiKeyBadge.textContent = 'API Key Ready';
  } else {
    els.apiKeyBadge.classList.add('paused');
    els.apiKeyBadge.textContent = 'Set GEMINI_API_KEY';
  }

  // Live Start / End button + Mute + Steering
  if (isLive) {
    els.liveStartStopBtn.className = 'danger grow';
    els.liveStartStopBtn.textContent = '⏹ End Live Session';
    els.muteBtn.classList.remove('hidden');
    els.muteBtn.className = live.muted ? 'warn' : '';
    els.muteBtn.textContent = live.muted ? '🎙 Unmute Mic' : '🔇 Mute Mic';
    els.steerWrap.classList.remove('hidden');
  } else {
    els.liveStartStopBtn.className = 'primary grow';
    els.liveStartStopBtn.textContent = '🎙 Start Live Voice + Video';
    els.muteBtn.classList.add('hidden');
    els.steerWrap.classList.add('hidden');
  }

  // Keep options editable when idle, disabled while live
  for (const ctrl of [els.voiceSelect, els.viewSelect, els.thinkingSelect, els.audioCheck, els.gridCheck, els.proactiveCheck]) {
    ctrl.disabled = isLive || busy;
  }

  // Desktop info
  const fg = desktop.foregroundWindow;
  els.platformHint.textContent = `${desktop.platform || 'desktop'} • ${desktop.dpiMode || 'dpi-aware'}`;
  els.kvWindow.textContent = fg?.title ? `${fg.title} (${fg.processName || ''})` : 'None';
  els.kvWindow.title = els.kvWindow.textContent;
  const vb = desktop.virtualBounds;
  els.kvDisplays.textContent = desktop.displayCount
    ? `${desktop.displayCount} (${vb?.width || 0}×${vb?.height || 0})`
    : '—';
  els.kvFrames.textContent = String(live.framesSent ?? 0);

  const guards = [];
  if (safety.readOnly) guards.push('Read-Only');
  if (safety.failsafe) guards.push('Fail-Safe');
  guards.push(`${safety.protectedAppsCount ?? 0} Protected`);
  els.kvSafety.textContent = guards.join(' • ');

  // Recent events feed
  els.feedMeta.textContent = isLive
    ? `${live.config?.model || 'gemini-4-live'} • voice: ${live.config?.voice || 'default'}`
    : 'Idle';
  renderFeed(live.recentEvents);

  if (state.notice) {
    setBanner(state.noticeKind || 'info', state.notice);
  } else if (live.lastError) {
    setBanner('error', live.lastError);
  } else if (!live.hasApiKey && !isLive) {
    setBanner('warn', 'Set GEMINI_API_KEY in mcp_config.json or your shell environment to start Gemini 4 Live voice + video mode.');
  }

  schedulePoll(isLive ? 2500 : 8000);
}

async function runAction(action, extraArgs = {}) {
  setBusy(true);
  setBanner('', '');
  try {
    const res = await app.callServerTool({
      name: 'control_center_action',
      arguments: { action, ...extraArgs },
    });
    const snap = extractSnapshot(res);
    if (res?.isError) {
      setBanner('error', snap?.message || res?.content?.[0]?.text || `Action "${action}" failed.`);
      if (snap?.live || snap?.overlay) render(snap);
      return;
    }
    if (snap) render(snap);
  } catch (err) {
    setBanner('error', err?.message || String(err));
  } finally {
    setBusy(false);
  }
}

async function pollStatus() {
  if (document.hidden || busy || pollInFlight) return;
  pollInFlight = true;
  try {
    const res = await app.callServerTool({
      name: 'control_center_action',
      arguments: { action: 'status' },
    });
    const snap = extractSnapshot(res);
    if (snap && !res?.isError) {
      render(snap);
    }
  } catch {
    // Transient polling failure; retry on next tick.
  } finally {
    pollInFlight = false;
  }
}

function schedulePoll(ms) {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => {
    pollStatus().catch(() => {});
  }, ms);
}

// Button event wiring
els.refreshBtn.addEventListener('click', () => runAction('status'));

els.pauseResumeBtn.addEventListener('click', () => {
  const isPaused = Boolean(currentState?.overlay?.userStopped);
  runAction(isPaused ? 'resume' : 'pause');
});

els.stopCompletelyBtn.addEventListener('click', () => {
  runAction('stop_completely');
});

els.overlayToggleBtn.addEventListener('click', () => {
  const vis = Boolean(currentState?.overlay?.visible);
  runAction(vis ? 'hide_overlay' : 'show_overlay');
});

els.liveStartStopBtn.addEventListener('click', () => {
  const isLive = Boolean(currentState?.live?.running);
  if (isLive) {
    runAction('stop_live');
  } else {
    runAction('start_live', {
      voice: els.voiceSelect.value,
      viewScope: els.viewSelect.value,
      thinkingLevel: els.thinkingSelect.value,
      enableAudio: els.audioCheck.checked,
      showGrid: els.gridCheck.checked,
      proactiveVideo: els.proactiveCheck.checked,
    });
  }
});

els.muteBtn.addEventListener('click', () => {
  const isMuted = Boolean(currentState?.live?.muted);
  runAction(isMuted ? 'unmute' : 'mute');
});

els.dryRunBtn.addEventListener('click', () => {
  runAction('dry_run', {
    voice: els.voiceSelect.value,
    thinkingLevel: els.thinkingSelect.value,
    enableAudio: els.audioCheck.checked,
  });
});

function submitSteer() {
  const txt = els.steerInput.value.trim();
  if (!txt) return;
  els.steerInput.value = '';
  runAction('send_text', { text: txt });
}

els.steerSendBtn.addEventListener('click', submitSteer);
els.steerInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    submitSteer();
  }
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    pollStatus().catch(() => {});
  }
});

// Register MCP App handlers BEFORE connect() so no initial notification is missed.
app.ontoolinput = () => {
  els.statusPillText.textContent = 'Loading…';
};

app.ontoolresult = (result) => {
  const snap = extractSnapshot(result);
  if (snap) render(snap);
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  // Only show conversation prompt shortcuts when host offers `message` capability (side pane / inline).
  const caps = app.getHostCapabilities();
  if (caps?.message) {
    els.chatActionsCard.classList.remove('hidden');
    for (const btn of document.querySelectorAll('.chat-prompt-btn')) {
      btn.addEventListener('click', async () => {
        const prompt = btn.getAttribute('data-prompt') || '';
        if (!prompt) return;
        try {
          await app.sendMessage({ role: 'user', content: [{ type: 'text', text: prompt }] });
        } catch (err) {
          setBanner('error', err?.message || String(err));
        }
      });
    }
  }

  // Pull live status right away in case toolresult hasn't arrived yet.
  if (!currentState) {
    await pollStatus();
  }
}

init().catch((err) => {
  setBanner('error', `Failed to connect to Antigravity host: ${err?.message || err}`);
});
