import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Computer Use Control Center', version: '2.2.0' }, {});

const $ = (id) => document.getElementById(id);

const els = {
  statusPill: $('statusPill'),
  statusPillText: $('statusPillText'),
  refreshBtn: $('refreshBtn'),
  alertBanner: $('alertBanner'),
  pauseResumeBtn: $('pauseResumeBtn'),
  stopCompletelyBtn: $('stopCompletelyBtn'),
  overlayToggleBtn: $('overlayToggleBtn'),
  ollamaBadge: $('ollamaBadge'),
  apiKeyBadge: $('apiKeyBadge'),
  liveStartStopBtn: $('liveStartStopBtn'),
  muteBtn: $('muteBtn'),
  dryRunBtn: $('dryRunBtn'),
  liveOptions: $('liveOptions'),
  voiceSelect: $('voiceSelect'),
  viewSelect: $('viewSelect'),
  thinkingSelect: $('thinkingSelect'),
  languageSelect: $('languageSelect'),
  talkbackSelect: $('talkbackSelect'),
  listenModeSelect: $('listenModeSelect'),
  wakeWordInput: $('wakeWordInput'),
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
  watcherBadge: $('watcherBadge'),
  bgWatcherBadge: $('bgWatcherBadge'),
  recordWorkflowBtn: $('recordWorkflowBtn'),
  watcherToggleBtn: $('watcherToggleBtn'),
  bgWatcherToggleBtn: $('bgWatcherToggleBtn'),
  autoDraftInput: $('autoDraftInput'),
  autoDraftBtn: $('autoDraftBtn'),
  autoList: $('autoList'),
  landmarkCountBadge: $('landmarkCountBadge'),
  landmarkList: $('landmarkList'),
};

let currentState = null;
let busy = false;
let pollInFlight = false;
let pollTimer = null;
let listenModeInitialized = false;
let editingAutoId = null;
let editingCodeDraft = null;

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
  const isLive = Boolean(currentState?.live?.running);
  const controls = [
    els.pauseResumeBtn,
    els.stopCompletelyBtn,
    els.overlayToggleBtn,
    els.liveStartStopBtn,
    els.muteBtn,
    els.dryRunBtn,
    els.steerSendBtn,
    els.refreshBtn,
    els.recordWorkflowBtn,
    els.watcherToggleBtn,
    els.bgWatcherToggleBtn,
    els.autoDraftBtn,
    els.talkbackSelect,
  ];
  for (const btn of controls) {
    if (btn) btn.disabled = isBusy;
  }
  const setupControls = [
    els.voiceSelect,
    els.viewSelect,
    els.thinkingSelect,
    els.languageSelect,
    els.listenModeSelect,
    els.wakeWordInput,
    els.audioCheck,
    els.gridCheck,
    els.proactiveCheck,
  ];
  for (const ctrl of setupControls) {
    if (ctrl) ctrl.disabled = isBusy || isLive;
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
    } else if (ev.event === 'wake_armed') {
      tag.classList.add('tool');
      tag.textContent = 'Wake';
      text.textContent = `⚡ ${ev.message || `${ev.wakeWord || 'Nova'} armed — speak now!`}`;
    } else if (ev.event === 'ignored') {
      row.classList.add('dim');
      tag.classList.add('ignored');
      tag.textContent = 'Ignored';
      text.textContent = `"${ev.transcript || ''}" — ${ev.reason || 'side conversation'} (${ev.totalMs ?? 0}ms, $0 cloud)`;
    } else if (ev.event === 'intent_accepted') {
      tag.classList.add('intent');
      tag.textContent = ev.intent === 'question' ? 'Question' : 'Action';
      text.textContent = `"${ev.transcript || ''}" (${ev.provider || 'gate'}, ${ev.totalMs ?? 0}ms)`;
    } else if (ev.event === 'standby') {
      tag.classList.add('intent');
      tag.textContent = 'Standby';
      text.textContent = ev.message || 'Listening locally at $0 cloud cost.';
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

function formatTriggerLabel(tr) {
  if (!tr) return 'Manual';
  if (tr.type === 'app_opened') {
    return `On App Open: ${tr.processName || tr.titleContains || 'any'}`;
  }
  if (tr.type === 'window_title') {
    return `On Window: "${tr.titleContains || ''}"`;
  }
  if (tr.type === 'schedule' && tr.intervalSec) {
    return `Every ${tr.intervalSec}s`;
  }
  return 'Manual Run';
}

function renderAutomations(autoState, { forceEditorRender = false } = {}) {
  if (!els.autoList) return;
  const st = autoState || {};
  const rec = st.recorder || {};
  const bg = st.backgroundWatcher || {};

  if (els.watcherBadge) {
    els.watcherBadge.className = 'pill';
    if (st.watcherActive) {
      els.watcherBadge.classList.add('live');
      els.watcherBadge.textContent = `Triggers: Watching (${st.enabledCount ?? 0})`;
    } else {
      els.watcherBadge.textContent = `Triggers: Paused (${st.enabledCount ?? 0})`;
    }
  }
  if (els.bgWatcherBadge) {
    els.bgWatcherBadge.className = 'pill';
    if (bg.running) {
      els.bgWatcherBadge.classList.add('active');
      els.bgWatcherBadge.textContent = `BG Watcher: PID ${bg.pid}`;
    } else {
      els.bgWatcherBadge.textContent = 'BG Watcher: Off';
    }
  }
  if (els.recordWorkflowBtn) {
    els.recordWorkflowBtn.className = rec.recording ? 'danger' : '';
    els.recordWorkflowBtn.textContent = rec.recording ? '⏹ Stop & Draft Workflow' : '⏺ Record My Actions';
  }
  if (els.watcherToggleBtn) {
    els.watcherToggleBtn.textContent = st.watcherActive ? '⏸ Pause Trigger Watcher' : '⚡ Start Trigger Watcher';
  }
  if (els.bgWatcherToggleBtn) {
    els.bgWatcherToggleBtn.textContent = bg.running ? '⏹ Stop Background Watcher' : '🖥 Enable Background Watcher';
  }

  // Avoid clobbering unsaved edits while a code editor is open during background polling
  if (editingAutoId !== null && !forceEditorRender) {
    const activeStillExists = Array.isArray(st.automations) && st.automations.some((it) => it.id === editingAutoId);
    if (activeStillExists) {
      return;
    }
    editingAutoId = null;
    editingCodeDraft = null;
  }

  const list = Array.isArray(st.automations) ? st.automations : [];
  els.autoList.textContent = '';
  if (list.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'feed-empty';
    empty.textContent = 'No automations yet. Record a workflow, describe one above, or tell Gemini Live “automate what we just did”.';
    els.autoList.appendChild(empty);
    return;
  }

  for (const item of list) {
    const card = document.createElement('div');
    card.className = 'auto-item';

    const head = document.createElement('div');
    head.className = 'auto-head';

    const left = document.createElement('div');
    const title = document.createElement('div');
    title.className = 'auto-name';
    title.textContent = item.name || item.id;
    const meta = document.createElement('div');
    meta.className = 'auto-meta';
    const runs = item.runCount ? ` • ${item.runCount} run(s)` : '';
    meta.textContent = `${formatTriggerLabel(item.trigger)}${runs}${item.description ? ` — ${item.description}` : ''}`;
    left.appendChild(title);
    left.appendChild(meta);

    const statusPill = document.createElement('span');
    statusPill.className = 'pill';
    if (item.status !== 'approved') {
      statusPill.classList.add('paused');
      statusPill.textContent = 'Pending Approval';
    } else if (item.enabled) {
      statusPill.classList.add('live');
      statusPill.textContent = 'Active';
    } else {
      statusPill.textContent = 'Disabled';
    }
    head.appendChild(left);
    head.appendChild(statusPill);
    card.appendChild(head);

    const acts = document.createElement('div');
    acts.className = 'auto-actions';

    if (item.status !== 'approved') {
      const approveBtn = document.createElement('button');
      approveBtn.className = 'success';
      approveBtn.textContent = '✓ Approve & Enable';
      approveBtn.addEventListener('click', () => runAction('auto_approve', { automationId: item.id }));
      acts.appendChild(approveBtn);
    } else {
      const runBtn = document.createElement('button');
      runBtn.className = 'primary';
      runBtn.textContent = '▶ Run Now';
      runBtn.addEventListener('click', () => runAction('auto_run', { automationId: item.id }));
      acts.appendChild(runBtn);

      const togBtn = document.createElement('button');
      togBtn.textContent = item.enabled ? 'Disable' : 'Enable';
      togBtn.addEventListener('click', () =>
        runAction(item.enabled ? 'auto_disable' : 'auto_enable', { automationId: item.id }),
      );
      acts.appendChild(togBtn);
    }

    const codeBtn = document.createElement('button');
    codeBtn.className = 'ghost';
    const isEditing = editingAutoId === item.id;
    codeBtn.textContent = isEditing ? 'Hide Code' : '</> Code';
    codeBtn.addEventListener('click', () => {
      if (editingAutoId === item.id) {
        editingAutoId = null;
        editingCodeDraft = null;
      } else {
        editingAutoId = item.id;
        editingCodeDraft = item.code || '';
      }
      renderAutomations(currentState?.automations, { forceEditorRender: true });
    });
    acts.appendChild(codeBtn);

    const delBtn = document.createElement('button');
    delBtn.className = 'ghost';
    delBtn.textContent = '✕ Delete';
    delBtn.addEventListener('click', () => {
      if (editingAutoId === item.id) {
        editingAutoId = null;
        editingCodeDraft = null;
      }
      runAction('auto_delete', { automationId: item.id });
    });
    acts.appendChild(delBtn);
    card.appendChild(acts);

    if (isEditing) {
      const ta = document.createElement('textarea');
      ta.className = 'code-editor';
      ta.value = editingCodeDraft !== null ? editingCodeDraft : (item.code || '');
      ta.addEventListener('input', () => {
        editingCodeDraft = ta.value;
      });
      card.appendChild(ta);

      const saveRow = document.createElement('div');
      saveRow.className = 'auto-actions';
      const saveBtn = document.createElement('button');
      saveBtn.className = 'primary';
      saveBtn.textContent = 'Save .mjs Code';
      saveBtn.addEventListener('click', async () => {
        const nextCode = ta.value;
        editingCodeDraft = nextCode;
        const ok = await runAction('auto_update_code', { automationId: item.id, code: nextCode });
        if (ok) {
          editingAutoId = null;
          editingCodeDraft = null;
          renderAutomations(currentState?.automations, { forceEditorRender: true });
        }
      });
      saveRow.appendChild(saveBtn);
      card.appendChild(saveRow);
    }

    els.autoList.appendChild(card);
  }
}

function renderLandmarks(landmarksState) {
  if (!els.landmarkList) return;
  const list = Array.isArray(landmarksState)
    ? landmarksState
    : Array.isArray(landmarksState?.items)
      ? landmarksState.items
      : [];
  if (els.landmarkCountBadge) {
    els.landmarkCountBadge.className = 'pill';
    if (list.length > 0) els.landmarkCountBadge.classList.add('active');
    els.landmarkCountBadge.textContent = `${list.length} saved`;
  }
  els.landmarkList.textContent = '';
  if (list.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'feed-empty';
    empty.textContent = 'No saved UI landmarks yet. Point at any tricky icon or dropdown and say “remember this as Main Menu”.';
    els.landmarkList.appendChild(empty);
    return;
  }

  for (const lm of list) {
    const row = document.createElement('div');
    row.className = 'auto-item';

    const head = document.createElement('div');
    head.className = 'auto-head';

    const left = document.createElement('div');
    const title = document.createElement('div');
    title.className = 'auto-name';
    title.textContent = lm.nickname || '(unnamed)';
    const meta = document.createElement('div');
    meta.className = 'auto-meta';
    const parts = [];
    if (lm.processName) parts.push(lm.processName);
    if (lm.controlType) parts.push(lm.controlType);
    if (Array.isArray(lm.aliases) && lm.aliases.length > 0) {
      parts.push(`aliases: ${lm.aliases.join(', ')}`);
    }
    meta.textContent = parts.join(' • ') || 'Global landmark';
    left.appendChild(title);
    left.appendChild(meta);

    const delBtn = document.createElement('button');
    delBtn.className = 'ghost';
    delBtn.textContent = '✕ Forget';
    delBtn.addEventListener('click', () => {
      runAction('landmark_delete', {
        landmarkId: lm.id || lm.nickname,
      });
    });

    head.appendChild(left);
    head.appendChild(delBtn);
    row.appendChild(head);
    els.landmarkList.appendChild(row);
  }
}

function render(state) {
  if (!state || typeof state !== 'object') return;
  currentState = state;

  const live = state.live || {};
  const ollama = state.ollama || {};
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
    els.statusPill.classList.add(live.state === 'standby' ? 'active' : 'live');
    if (live.muted) {
      els.statusPillText.textContent = 'Live • Muted';
    } else if (live.state === 'standby') {
      els.statusPillText.textContent = 'Standby • $0 Idle';
    } else {
      els.statusPillText.textContent = `Live • ${live.state || 'connected'}`;
    }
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

  // Local Ollama intent gatekeeper badge
  if (els.ollamaBadge) {
    els.ollamaBadge.className = 'pill';
    if (ollama.available && ollama.selectedModel) {
      els.ollamaBadge.classList.add('live');
      els.ollamaBadge.textContent = `Local AI: ${ollama.selectedModel}`;
    } else {
      els.ollamaBadge.textContent = 'Local AI: Cloud Fallback';
    }
  }

  // Default Ambient Listening to Smart Local once on initial open if Ollama is ready
  if (!listenModeInitialized && els.listenModeSelect && !isLive) {
    listenModeInitialized = true;
    if (ollama.available && ollama.selectedModel) {
      els.listenModeSelect.value = 'smart_local';
    }
  }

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

  // Keep setup-only options disabled while live, but keep talkbackSelect ALWAYS live-switchable!
  for (const ctrl of [
    els.voiceSelect,
    els.viewSelect,
    els.thinkingSelect,
    els.languageSelect,
    els.listenModeSelect,
    els.wakeWordInput,
    els.audioCheck,
    els.gridCheck,
    els.proactiveCheck,
  ]) {
    if (ctrl) ctrl.disabled = isLive || busy;
  }
  const liveCfg = live.config || {};
  if (isLive) {
    if (els.voiceSelect && liveCfg.voice !== undefined) {
      const vVal = liveCfg.voice === 'default' ? '' : liveCfg.voice;
      if ([...els.voiceSelect.options].some((o) => o.value === vVal)) els.voiceSelect.value = vVal;
    }
    if (els.viewSelect && liveCfg.viewScope) els.viewSelect.value = liveCfg.viewScope;
    if (els.thinkingSelect && liveCfg.thinkingLevel) els.thinkingSelect.value = liveCfg.thinkingLevel;
    if (els.languageSelect && (live.language || liveCfg.language)) {
      const lVal = live.language || liveCfg.language;
      if ([...els.languageSelect.options].some((o) => o.value === lVal)) els.languageSelect.value = lVal;
    }
    if (els.listenModeSelect && live.listenMode) els.listenModeSelect.value = live.listenMode;
    if (els.wakeWordInput && typeof live.wakeWord === 'string') els.wakeWordInput.value = live.wakeWord;
    if (els.audioCheck && typeof liveCfg.enableAudio === 'boolean') els.audioCheck.checked = liveCfg.enableAudio;
    if (els.gridCheck && typeof liveCfg.showGrid === 'boolean') els.gridCheck.checked = liveCfg.showGrid;
    if (els.proactiveCheck && typeof liveCfg.proactiveVideo === 'boolean') els.proactiveCheck.checked = liveCfg.proactiveVideo;
  }
  if (els.talkbackSelect) {
    els.talkbackSelect.disabled = busy;
    if (live.talkbackMode && els.talkbackSelect.value !== live.talkbackMode) {
      els.talkbackSelect.value = live.talkbackMode;
    }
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
  const gk = live.gatekeeper;
  els.feedMeta.textContent = isLive
    ? gk
      ? `${gk.effectiveProvider} • ignored: ${gk.ignoredCount ?? 0} • accepted: ${gk.acceptedCount ?? 0}`
      : `${live.config?.model || 'gemini-4-live'} • voice: ${live.config?.voice || 'default'}`
    : 'Idle';
  renderFeed(live.recentEvents);
  renderAutomations(state.automations);
  renderLandmarks(state.landmarks);

  if (state.notice) {
    setBanner(state.noticeKind || 'info', state.notice);
  } else if (live.lastError) {
    setBanner('error', live.lastError);
  } else if (!live.hasApiKey && !isLive) {
    setBanner('warn', 'Set GEMINI_API_KEY in mcp_config.json or your shell environment to start Gemini 4 Live voice + video mode.');
  } else {
    setBanner('', '');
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
    setBusy(false);
    if (res?.isError) {
      if (snap?.live || snap?.overlay) render(snap);
      setBanner('error', snap?.message || res?.content?.[0]?.text || `Action "${action}" failed.`);
      return false;
    }
    if (snap) render(snap);
    return true;
  } catch (err) {
    setBusy(false);
    setBanner('error', err?.message || String(err));
    return false;
  } finally {
    if (busy) setBusy(false);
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
      language: els.languageSelect?.value || 'auto',
      talkbackMode: els.talkbackSelect?.value || 'full',
      listenMode: els.listenModeSelect?.value || 'always_on',
      wakeWord: els.wakeWordInput ? els.wakeWordInput.value.trim() : 'Nova',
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

if (els.talkbackSelect) {
  els.talkbackSelect.addEventListener('change', () => {
    runAction('set_talkback', { talkbackMode: els.talkbackSelect.value });
  });
}

els.dryRunBtn.addEventListener('click', () => {
  runAction('dry_run', {
    voice: els.voiceSelect.value,
    thinkingLevel: els.thinkingSelect.value,
    language: els.languageSelect?.value || 'auto',
    listenMode: els.listenModeSelect?.value || 'always_on',
    wakeWord: els.wakeWordInput ? els.wakeWordInput.value.trim() : 'Nova',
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

if (els.recordWorkflowBtn) {
  els.recordWorkflowBtn.addEventListener('click', () => {
    const isRec = Boolean(currentState?.automations?.recorder?.recording);
    runAction(isRec ? 'auto_record_stop' : 'auto_record_start');
  });
}

if (els.watcherToggleBtn) {
  els.watcherToggleBtn.addEventListener('click', () => {
    const active = Boolean(currentState?.automations?.watcherActive);
    runAction(active ? 'auto_watcher_stop' : 'auto_watcher_start');
  });
}

if (els.bgWatcherToggleBtn) {
  els.bgWatcherToggleBtn.addEventListener('click', () => {
    const running = Boolean(currentState?.automations?.backgroundWatcher?.running);
    runAction(running ? 'auto_bg_watcher_stop' : 'auto_bg_watcher_start');
  });
}

function submitAutoDraft() {
  const txt = els.autoDraftInput?.value?.trim() || '';
  if (!txt) return;
  els.autoDraftInput.value = '';
  runAction('auto_create', { instructions: txt });
}

if (els.autoDraftBtn) {
  els.autoDraftBtn.addEventListener('click', submitAutoDraft);
}
if (els.autoDraftInput) {
  els.autoDraftInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitAutoDraft();
    }
  });
}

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
