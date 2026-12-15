import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function normalizeProc(procName) {
  return String(procName || '')
    .trim()
    .toLowerCase()
    .replace(/\.exe$/i, '');
}

function normalizeNick(str) {
  return String(str || '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTitleHint(title) {
  const raw = String(title || '').trim();
  if (!raw) return '';
  // Keep a concise app/site hint (e.g. last 2 segments like "Odoo - Google Chrome" -> "Odoo")
  const parts = raw.split(/\s+[-—–|]\s+/).map((s) => s.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const last = parts[parts.length - 1].toLowerCase();
    if (['google chrome', 'microsoft edge', 'mozilla firefox', 'brave', 'arc'].includes(last)) {
      return parts[parts.length - 2].slice(0, 48);
    }
    return parts[parts.length - 1].slice(0, 48);
  }
  return raw.slice(0, 48);
}

/**
 * Persistent per-app store of user-taught UI Landmarks ("Remember this icon as 'Main Menu'").
 *
 * Each landmark saves both a semantic UIA fingerprint (controlType, name, helpText, automationId,
 * className, nearbyLabel) and window-relative normalized coordinates `{ rx, ry }` so it survives
 * window moves, resizes, and unlabeled icon-only buttons across sessions and `.mjs` automations.
 */
export class LandmarkStore {
  constructor({ dataDir } = {}) {
    this.dataDir = dataDir || '';
    this.filePath = this.dataDir ? path.join(this.dataDir, 'landmarks.json') : '';
    this.items = [];
    this.#load();
  }

  #load() {
    if (!this.filePath) return;
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (Array.isArray(parsed?.landmarks)) {
          this.items = parsed.landmarks.filter((x) => x && typeof x === 'object' && x.id && x.nickname);
        }
      }
    } catch {
      this.items = [];
    }
  }

  #save() {
    if (!this.filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(
        this.filePath,
        JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), landmarks: this.items }, null, 2),
        'utf8',
      );
    } catch {}
  }

  list({ processName = '' } = {}) {
    const proc = normalizeProc(processName);
    const out = proc
      ? this.items.filter((lm) => !lm.appScope?.processName || normalizeProc(lm.appScope.processName) === proc)
      : this.items;
    return out.map((lm) => ({ ...lm }));
  }

  save({
    nickname,
    aliases = [],
    processName = '',
    windowTitle = '',
    windowBounds = null,
    element = null,
    relativePos = null,
    cursor = null,
  }) {
    const cleanNick = String(nickname || '').trim();
    if (!cleanNick) {
      throw new Error('Provide a nickname (e.g. "App Launcher" or "Product Dropdown") to remember this UI element.');
    }
    const normNick = normalizeNick(cleanNick);
    const normProc = normalizeProc(processName);
    const titleHint = extractTitleHint(windowTitle);

    let rel = relativePos && typeof relativePos.rx === 'number' && typeof relativePos.ry === 'number'
      ? {
          rx: Math.max(0, Math.min(1, Number(relativePos.rx))),
          ry: Math.max(0, Math.min(1, Number(relativePos.ry))),
        }
      : null;

    const ptX = element?.center?.x ?? cursor?.x ?? null;
    const ptY = element?.center?.y ?? cursor?.y ?? null;
    if (!rel && windowBounds && windowBounds.width > 0 && windowBounds.height > 0 && typeof ptX === 'number' && typeof ptY === 'number') {
      rel = {
        rx: Number(Math.max(0, Math.min(1, (ptX - windowBounds.x) / windowBounds.width)).toFixed(4)),
        ry: Number(Math.max(0, Math.min(1, (ptY - windowBounds.y) / windowBounds.height)).toFixed(4)),
      };
    }

    const fingerprint = {
      controlType: String(element?.controlType || '').trim(),
      name: String(element?.name || '').trim().slice(0, 120),
      helpText: String(element?.helpText || '').trim().slice(0, 120),
      automationId: String(element?.automationId || '').trim().slice(0, 100),
      className: String(element?.className || '').trim().slice(0, 80),
      nearbyLabel: String(element?.nearbyLabel || '').trim().slice(0, 80),
    };

    const cleanAliases = Array.from(
      new Set(
        (Array.isArray(aliases) ? aliases : [])
          .map((a) => String(a || '').trim())
          .filter((a) => a && normalizeNick(a) !== normNick),
      ),
    );

    const existingIdx = this.items.findIndex(
      (lm) => normalizeNick(lm.nickname) === normNick && normalizeProc(lm.appScope?.processName) === normProc,
    );

    const nowIso = new Date().toISOString();
    const record = {
      id: existingIdx >= 0 ? this.items[existingIdx].id : `lm_${crypto.randomBytes(4).toString('hex')}`,
      nickname: cleanNick,
      aliases: cleanAliases,
      appScope: {
        processName: normProc,
        titleHint,
      },
      fingerprint,
      relativePos: rel,
      lastBounds: element?.bounds || (typeof ptX === 'number' && typeof ptY === 'number' ? { x: ptX - 10, y: ptY - 10, width: 20, height: 20 } : null),
      createdAt: existingIdx >= 0 ? this.items[existingIdx].createdAt : nowIso,
      updatedAt: nowIso,
      useCount: existingIdx >= 0 ? (this.items[existingIdx].useCount || 0) : 0,
    };

    if (existingIdx >= 0) {
      this.items[existingIdx] = record;
    } else {
      this.items.push(record);
    }
    this.#save();
    return { ...record, updated: existingIdx >= 0 };
  }

  remove(idOrNickname, { processName = '' } = {}) {
    const q = String(idOrNickname || '').trim();
    const normQ = normalizeNick(q);
    const proc = normalizeProc(processName);
    const idx = this.items.findIndex(
      (lm) =>
        (lm.id === q || normalizeNick(lm.nickname) === normQ) &&
        (!proc || normalizeProc(lm.appScope?.processName) === proc),
    );
    if (idx < 0) {
      return { ok: false, removed: false, message: `Landmark "${q}" not found.` };
    }
    const [removed] = this.items.splice(idx, 1);
    this.#save();
    return { ok: true, removed: true, landmark: removed };
  }

  /**
   * Look up a saved landmark matching `queryName` for the active window.
   */
  findMatching(queryName, { processName = '', windowTitle = '' } = {}) {
    const normQ = normalizeNick(queryName);
    if (!normQ || this.items.length === 0) return null;
    const proc = normalizeProc(processName);
    const titleLow = String(windowTitle || '').toLowerCase();

    let best = null;
    let bestScore = 0;

    for (const lm of this.items) {
      const lmProc = normalizeProc(lm.appScope?.processName);
      if (lmProc && proc && lmProc !== proc) continue;

      const names = [lm.nickname, ...(lm.aliases || [])].map(normalizeNick).filter(Boolean);
      let matchScore = 0;
      if (names.includes(normQ)) {
        matchScore = 100;
      } else if (names.some((n) => n.length >= 3 && (normQ.includes(n) || n.includes(normQ)))) {
        matchScore = 76;
      }
      if (matchScore <= 0) continue;

      if (lmProc && lmProc === proc) matchScore += 15;
      const hint = String(lm.appScope?.titleHint || '').toLowerCase();
      if (hint && titleLow && titleLow.includes(hint)) matchScore += 12;

      if (matchScore > bestScore) {
        bestScore = matchScore;
        best = lm;
      }
    }

    return bestScore >= 76 ? best : null;
  }

  /**
   * Resolve a saved landmark against the current live UIA tree (or fall back to its
   * window-relative coordinate if the icon isn't directly exposed in UIA).
   */
  resolveInUi(landmark, elements = [], windowBounds = null) {
    if (!landmark) return null;
    const fp = landmark.fingerprint || {};
    const rel = landmark.relativePos || null;
    const wb = windowBounds && windowBounds.width > 0 && windowBounds.height > 0 ? windowBounds : null;

    let bestEl = null;
    let bestScore = 0;

    for (const el of elements || []) {
      if (!el || el.enabled === false) continue;
      let score = 0;
      const elCt = String(el.controlType || '').trim().toLowerCase();
      const elName = String(el.name || '').trim().toLowerCase();
      const elHelp = String(el.helpText || '').trim().toLowerCase();
      const elAid = String(el.automationId || '').trim().toLowerCase();
      const elCls = String(el.className || '').trim().toLowerCase();

      if (fp.automationId && elAid && elAid === fp.automationId.toLowerCase()) score += 90;
      if (fp.name && elName && elName === fp.name.toLowerCase()) score += 75;
      if (fp.helpText && elHelp && elHelp === fp.helpText.toLowerCase()) score += 70;
      if (fp.className && elCls && elCls === fp.className.toLowerCase()) score += 35;
      if (fp.controlType && elCt && elCt === fp.controlType.toLowerCase()) score += 18;

      if (rel && wb && el.center && typeof el.center.x === 'number' && typeof el.center.y === 'number') {
        const rx = (el.center.x - wb.x) / wb.width;
        const ry = (el.center.y - wb.y) / wb.height;
        const dist = Math.hypot(rx - rel.rx, ry - rel.ry);
        if (dist <= 0.04) score += 48;
        else if (dist <= 0.1) score += 30;
        else if (dist <= 0.18) score += 14;
        else score -= 18;
      }

      if (score > bestScore) {
        bestScore = score;
        bestEl = el;
      }
    }

    // Require strong semantic+spatial match (>= 60) before trusting a UIA node
    if (bestEl && bestScore >= 60) {
      landmark.useCount = (landmark.useCount || 0) + 1;
      landmark.updatedAt = new Date().toISOString();
      this.#save();
      return {
        strategy: 'landmark_uia',
        landmark,
        element: bestEl,
        score: bestScore,
      };
    }

    // Window-relative coordinate fallback for icon-only controls absent from UIA tree
    if (rel && wb) {
      const clickX = Math.round(wb.x + rel.rx * wb.width);
      const clickY = Math.round(wb.y + rel.ry * wb.height);
      landmark.useCount = (landmark.useCount || 0) + 1;
      landmark.updatedAt = new Date().toISOString();
      this.#save();
      return {
        strategy: 'landmark_relative_point',
        landmark,
        element: null,
        clickPoint: { x: clickX, y: clickY },
      };
    }

    return null;
  }
}
