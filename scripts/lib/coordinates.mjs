/**
 * Coordinate space resolution and capture/UI-element registries.
 *
 * Supports three coordinate spaces for mouse actions:
 *  - "screen"     : Physical virtual-desktop pixels (matches display/window/UIA bounds).
 *  - "screenshot" : Pixel coordinates inside a captured screenshot image (mapped via origin + scale).
 *  - "normalized" : 0..1000 normalized coordinates relative to the last screenshot (or virtual desktop).
 */

export class CaptureRegistry {
  constructor(maxEntries = 16) {
    this.maxEntries = maxEntries;
    this.entries = new Map();
    this.latestId = null;
    this.seq = 0;
  }

  register(meta) {
    const id = `cap_${++this.seq}`;
    const scaleX = meta.imageWidth > 0 ? meta.captureWidth / meta.imageWidth : 1;
    const scaleY = meta.imageHeight > 0 ? meta.captureHeight / meta.imageHeight : 1;
    const record = {
      captureId: id,
      timestamp: new Date().toISOString(),
      scope: meta.scope ?? 'screen',
      originX: Math.round(meta.originX),
      originY: Math.round(meta.originY),
      captureWidth: Math.round(meta.captureWidth),
      captureHeight: Math.round(meta.captureHeight),
      imageWidth: Math.round(meta.imageWidth),
      imageHeight: Math.round(meta.imageHeight),
      scaleX,
      scaleY,
      windowHandle: meta.windowHandle ?? null,
      windowTitle: meta.windowTitle ?? null,
      processName: meta.processName ?? null,
      filePath: meta.filePath ?? null,
    };

    this.entries.set(id, record);
    this.latestId = id;

    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      this.entries.delete(oldestKey);
    }
    return record;
  }

  get(captureId) {
    if (!captureId) return this.latest();
    return this.entries.get(captureId) ?? null;
  }

  latest() {
    return this.latestId ? this.entries.get(this.latestId) ?? null : null;
  }

  count() {
    return this.entries.size;
  }
}

export class ElementRegistry {
  constructor() {
    this.elements = new Map();
    this.windowHandle = null;
    this.windowTitle = null;
    this.processName = null;
    this.capturedAt = null;
    this.updatedAtMs = 0;
  }

  replace(elements, windowHandle = null, windowMeta = null) {
    const winTitle = windowMeta?.windowTitle ?? null;
    const procName = windowMeta?.processName ?? null;
    this.elements.clear();
    for (const el of elements) {
      if (el && el.ref) {
        this.elements.set(el.ref, {
          ...el,
          ...(windowHandle && !el.windowHandle ? { windowHandle } : {}),
          ...(winTitle && !el.windowTitle ? { windowTitle: winTitle } : {}),
          ...(procName && !el.processName ? { processName: procName } : {}),
        });
      }
    }
    this.windowHandle = windowHandle;
    this.windowTitle = winTitle;
    this.processName = procName;
    this.capturedAt = new Date().toISOString();
    this.updatedAtMs = Date.now();
  }

  get(ref) {
    return this.elements.get(ref) ?? null;
  }

  upsert(el, windowHandle = null, windowMeta = null) {
    if (!el || !el.ref) return;
    const winTitle = windowMeta?.windowTitle ?? null;
    const procName = windowMeta?.processName ?? null;
    this.elements.set(el.ref, {
      ...el,
      ...(windowHandle && !el.windowHandle ? { windowHandle } : {}),
      ...(winTitle && !el.windowTitle ? { windowTitle: winTitle } : {}),
      ...(procName && !el.processName ? { processName: procName } : {}),
    });
  }

  list() {
    return Array.from(this.elements.values());
  }

  count() {
    return this.elements.size;
  }
}

/**
 * Resolve input coordinates into physical virtual-desktop pixel coordinates.
 */
export function resolvePoint({
  x,
  y,
  coordinateSpace = 'screen',
  captureId = null,
  captureRegistry = null,
  virtualBounds = null,
}) {
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error('Coordinates x and y must be finite numbers.');
  }

  if (coordinateSpace === 'screen') {
    return {
      x: Math.round(x),
      y: Math.round(y),
      coordinateSpace: 'screen',
      captureId: null,
    };
  }

  if (coordinateSpace === 'screenshot') {
    const cap = captureRegistry?.get(captureId);
    if (!cap) {
      throw new Error(
        captureId
          ? `Unknown captureId "${captureId}". Take a new screenshot first.`
          : 'No screenshot captured yet. Call screenshot first or use coordinateSpace: "screen".',
      );
    }
    const clampedX = Math.max(0, Math.min(x, cap.imageWidth));
    const clampedY = Math.max(0, Math.min(y, cap.imageHeight));
    const physX = Math.round(cap.originX + clampedX * cap.scaleX);
    const physY = Math.round(cap.originY + clampedY * cap.scaleY);
    return {
      x: clamp(physX, cap.originX, cap.originX + Math.max(0, cap.captureWidth - 1)),
      y: clamp(physY, cap.originY, cap.originY + Math.max(0, cap.captureHeight - 1)),
      coordinateSpace: 'screenshot',
      captureId: cap.captureId,
    };
  }

  if (coordinateSpace === 'normalized') {
    const cap = captureRegistry?.get(captureId);
    const ref = cap ?? (virtualBounds
      ? {
          captureId: null,
          originX: virtualBounds.x,
          originY: virtualBounds.y,
          captureWidth: virtualBounds.width,
          captureHeight: virtualBounds.height,
        }
      : null);

    if (!ref) {
      throw new Error(
        'Cannot resolve normalized coordinates without a prior screenshot or display geometry.',
      );
    }

    if (x < 0 || x > 1000 || y < 0 || y > 1000) {
      const err = new Error(
        `OUT_OF_RANGE_COORDINATE: Normalized coordinate (${x}, ${y}) is outside the valid 0..1000 range! ` +
          'Do NOT pass raw monitor pixel coordinates (e.g. 1480) — read x (0..1000) and y (0..1000) directly from the cyan 0..1000 grid labels drawn on the live image, or prefer click_by_name.',
      );
      err.code = 'OUT_OF_RANGE_COORDINATE';
      throw err;
    }

    const nx = clamp(x, 0, 1000);
    const ny = clamp(y, 0, 1000);
    const physX = Math.round(ref.originX + (nx / 1000) * Math.max(1, ref.captureWidth - 1));
    const physY = Math.round(ref.originY + (ny / 1000) * Math.max(1, ref.captureHeight - 1));
    return {
      x: clamp(physX, ref.originX, ref.originX + Math.max(0, ref.captureWidth - 1)),
      y: clamp(physY, ref.originY, ref.originY + Math.max(0, ref.captureHeight - 1)),
      coordinateSpace: 'normalized',
      captureId: ref.captureId,
    };
  }

  throw new Error(
    `Unsupported coordinateSpace "${coordinateSpace}". Use "screen", "screenshot", or "normalized".`,
  );
}

/**
 * Convert physical virtual-desktop pixel coordinates to Windows SendInput
 * MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK coordinates (0..65535).
 * Properly supports negative origins (monitors left/above primary).
 */
export function toWin32VirtualAbsolute(x, y, virtualBounds) {
  const vx = virtualBounds.x;
  const vy = virtualBounds.y;
  const vw = Math.max(1, virtualBounds.width);
  const vh = Math.max(1, virtualBounds.height);

  const clampedX = clamp(Math.round(x), vx, vx + vw - 1);
  const clampedY = clamp(Math.round(y), vy, vy + vh - 1);

  const absX = vw === 1 ? 0 : Math.round(((clampedX - vx) * 65535) / (vw - 1));
  const absY = vh === 1 ? 0 : Math.round(((clampedY - vy) * 65535) / (vh - 1));

  return {
    dx: clamp(absX, 0, 65535),
    dy: clamp(absY, 0, 65535),
  };
}

/**
 * Compute target screenshot dimensions preserving aspect ratio.
 */
export function computeScaledDimensions(srcWidth, srcHeight, maxWidth = 1600, maxHeight = 1080) {
  if (srcWidth <= 0 || srcHeight <= 0) {
    throw new Error(`Invalid source capture size: ${srcWidth}x${srcHeight}`);
  }
  const limitW = maxWidth && maxWidth > 0 ? maxWidth : srcWidth;
  const limitH = maxHeight && maxHeight > 0 ? maxHeight : srcHeight;
  const scale = Math.min(1, limitW / srcWidth, limitH / srcHeight);
  return {
    width: Math.max(1, Math.round(srcWidth * scale)),
    height: Math.max(1, Math.round(srcHeight * scale)),
    scale,
  };
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

const UI_ALIAS_GROUPS = [
  ['0', 'zero', 'noll', 'num0button'],
  ['1', 'one', 'ett', 'num1button'],
  ['2', 'two', 'två', 'num2button'],
  ['3', 'three', 'tre', 'num3button'],
  ['4', 'four', 'fyra', 'num4button'],
  ['5', 'five', 'fem', 'num5button'],
  ['6', 'six', 'sex', 'num6button'],
  ['7', 'seven', 'sju', 'num7button'],
  ['8', 'eight', 'åtta', 'num8button'],
  ['9', 'nine', 'nio', 'num9button'],
  ['*', 'x', '×', 'multiply', 'multiply by', 'times', 'multiplicera', 'multiplicera med', 'multiplybutton'],
  ['+', 'plus', 'add', 'plusbutton'],
  ['-', '−', 'minus', 'subtract', 'minusbutton'],
  ['/', '÷', 'divide', 'divide by', 'dividera', 'dividera med', 'dividebutton'],
  ['=', 'equals', 'equal', 'lika med', 'equalbutton'],
  ['clear', 'clear entry', 'rensa', 'clearbutton', 'clearentrybutton'],
  ['.', ',', 'decimal', 'decimal separator', 'decimalkomma', 'decimalseparatorbutton'],
  // Localized Paint / drawing / common UI colors, shapes, and toolbar verbs (English <-> Swedish)
  ['red', 'röd'],
  ['dark red', 'mörkröd'],
  ['blue', 'blå'],
  ['green', 'grön'],
  ['yellow', 'gul'],
  ['black', 'svart'],
  ['white', 'vit'],
  ['gray', 'grey', 'grå'],
  ['purple', 'lila'],
  ['pink', 'rosa'],
  ['brown', 'brun'],
  ['circle', 'oval', 'ellipse', 'cirkel'],
  ['rectangle', 'square', 'rektangel'],
  ['rounded rectangle', 'rundad rektangel'],
  ['triangle', 'triangel'],
  ['line', 'linje'],
  ['curve', 'kurva'],
  ['star', 'five-point star', 'fempunktsstjärna'],
  ['heart', 'hjärta'],
  ['brush', 'brushes', 'pensel', 'penslar'],
  ['pencil', 'penna'],
  ['eraser', 'suddgummi'],
  ['fill', 'fill with color', 'fyll', 'fyll med färg'],
  ['save', 'spara'],
  ['undo', 'ångra'],
  ['redo', 'gör om'],
  ['file', 'fil'],
  ['edit', 'redigera'],
  ['view', 'visa'],
  ['share', 'dela'],
  // Office / Word Ribbon controls (English <-> Swedish)
  ['font size', 'fontsize', 'teckenstorlek'],
  ['font', 'teckensnitt'],
  ['grow font', 'increase font size', 'öka teckenstorlek', 'fontsizeincreaseword'],
  ['shrink font', 'decrease font size', 'minska teckenstorlek', 'fontsizedecreaseword'],
  ['font color', 'teckenfärg', 'fontcolorpicker'],
  ['bold', 'fet'],
  ['italic', 'kursiv'],
  ['underline', 'understruken'],
  ['paste', 'klistra in'],
  ['copy', 'kopiera'],
  ['cut', 'klipp ut'],
  ['home', 'start'],
  ['insert', 'infoga'],
  ['review', 'granska'],
  ['find', 'search', 'sök'],
  ['replace', 'ersätt'],
  // Web / ERP / CRM workflows (Odoo, Dynamics, Salesforce — English <-> Swedish)
  ['create', 'new', 'add', 'skapa', 'ny', 'lägg till'],
  ['confirm', 'submit', 'bekräfta', 'skicka'],
  ['cancel', 'discard', 'avbryt', 'kassera'],
  ['delete', 'remove', 'ta bort', 'radera'],
  ['sales', 'försäljning'],
  ['orders', 'order', 'ordrar'],
  ['customer', 'kund'],
  ['product', 'produkt'],
  // Universal icon-only UI controls (English <-> Swedish)
  [
    'app launcher', 'apps menu', 'home menu', 'main menu', 'waffle', 'waffle menu',
    'tiled box', 'app grid', 'apps', 'grid menu', 'menu grid', 'nine dots', '9 dots',
    'hemmeny', 'appmeny', 'huvudmeny',
  ],
  ['hamburger', 'navigation', 'nav menu', 'sidebar', 'toggle navigation', 'menu', 'meny'],
  ['settings', 'gear', 'cog', 'preferences', 'options', 'configuration', 'inställningar', 'kugghjul'],
  ['more', 'more options', 'more actions', 'three dots', 'ellipsis', 'actions', 'mer', 'fler alternativ', 'tre prickar'],
  ['notifications', 'bell', 'alerts', 'aviseringar', 'klocka'],
  ['profile', 'account', 'user menu', 'avatar', 'profil', 'konto'],
  ['refresh', 'reload', 'uppdatera', 'ladda om'],
  ['filter', 'filters', 'filtrera'],
  ['close', 'dismiss', 'stäng'],
  ['dropdown', 'drop down', 'down arrow', 'downwards arrow', 'caret', 'expand', 'rullgardinsmeny', 'pil'],
];

const UI_ALIAS_LOOKUP = new Map();
for (const group of UI_ALIAS_GROUPS) {
  const set = new Set(group);
  for (const token of group) {
    UI_ALIAS_LOOKUP.set(token, set);
  }
}

const DIRECT_EDITABLE_TYPES = new Set([
  'edit',
  'combobox',
  'spinner',
  'document',
  'richedit',
  'slider',
  'datepicker',
]);

const CELL_EDITABLE_TYPES = new Set([
  'dataitem',
  'tableitem',
  'cell',
]);

const NON_EDITABLE_LABEL_TYPES = new Set([
  'headeritem',
  'header',
  'columnheader',
  'text',
  'static',
  'titlebar',
  'tabitem',
  'group',
  'pane',
  'table',
  'list',
  'tree',
]);

export function isDirectlyEditableElement(el) {
  if (!el) return false;
  const ct = String(el.controlType || '').trim().toLowerCase();
  if (DIRECT_EDITABLE_TYPES.has(ct)) return true;
  if (Array.isArray(el.patterns) && el.patterns.includes('Value') && !NON_EDITABLE_LABEL_TYPES.has(ct)) {
    return true;
  }
  return false;
}

export function isNonEditableLabelOrHeader(el) {
  if (!el) return false;
  const ct = String(el.controlType || '').trim().toLowerCase();
  if (NON_EDITABLE_LABEL_TYPES.has(ct)) return true;
  const name = String(el.name || '').trim();
  // Sortable column header buttons often include sort arrows (^, v, ▲, ▼, ↑, ↓)
  if (ct === 'button' && /[▲▼↑↓^]$/.test(name)) return true;
  return false;
}

function getBounds(el) {
  const b = el?.bounds;
  if (!b || typeof b.x !== 'number' || typeof b.y !== 'number') return null;
  const w = Math.max(0, Number(b.width) || 0);
  const h = Math.max(0, Number(b.height) || 0);
  if (w < 2 || h < 2) return null;
  return {
    left: b.x,
    top: b.y,
    right: b.x + w,
    bottom: b.y + h,
    width: w,
    height: h,
    cx: b.x + w / 2,
    cy: b.y + h / 2,
  };
}

/**
 * Universal geometric resolver for tables, grids, and forms:
 * Given a non-editable column header (e.g. HeaderItem "Quantity") or static form label
 * (e.g. Text "Customer"), locates the associated editable input or data cell either:
 *  1) Immediately to the right on the same form row (horizontal label -> input),
 *  2) Directly below the label (stacked label -> input), or
 *  3) Directly below a column header aligned within the same column (table header -> data cell).
 */
export function resolveEditableTargetForLabel(elements, labelEl) {
  if (!Array.isArray(elements) || !labelEl) return null;
  const lb = getBounds(labelEl);
  if (!lb) return null;
  const labelCt = String(labelEl.controlType || '').trim().toLowerCase();
  const isColumnHeader =
    labelCt === 'headeritem' ||
    labelCt === 'header' ||
    labelCt === 'columnheader' ||
    (labelCt === 'button' && /[▲▼↑↓^]$/.test(String(labelEl.name || '').trim()));

  const others = elements.filter((e) => e && e !== labelEl && e.ref !== labelEl.ref && getBounds(e));

  // Strategy 1 (Form labels, not table headers): look for a directly editable input immediately to the right
  if (!isColumnHeader) {
    let bestRight = null;
    let bestRightDist = Infinity;
    for (const el of others) {
      if (!isDirectlyEditableElement(el)) continue;
      const eb = getBounds(el);
      const dy = Math.abs(eb.cy - lb.cy);
      const dx = eb.left - lb.right;
      if (dy <= Math.max(30, lb.height * 1.1) && dx >= -12 && dx <= 340) {
        const dist = Math.max(0, dx) + dy * 1.5;
        if (dist < bestRightDist) {
          bestRightDist = dist;
          bestRight = el;
        }
      }
    }
    if (bestRight) {
      return { element: bestRight, strategy: 'form_label_right' };
    }

    // Strategy 2 (Stacked form labels): directly editable input immediately below
    let bestBelowInput = null;
    let bestBelowDist = Infinity;
    for (const el of others) {
      if (!isDirectlyEditableElement(el)) continue;
      const eb = getBounds(el);
      const dy = eb.top - lb.bottom;
      const xOverlap = eb.right >= lb.left - 24 && eb.left <= lb.right + 80;
      if (xOverlap && dy >= -6 && dy <= 76) {
        const dist = Math.max(0, dy) + Math.abs(eb.left - lb.left) * 0.3;
        if (dist < bestBelowDist) {
          bestBelowDist = dist;
          bestBelowInput = el;
        }
      }
    }
    if (bestBelowInput) {
      return { element: bestBelowInput, strategy: 'form_label_below' };
    }
  }

  // Strategy 3 (Table column header -> aligned data cell underneath):
  // Works universally across HTML tables, Odoo, Dynamics, SAP, Airtable, AG-Grid, WinForms, Excel!
  const headerCandidates = [];
  for (const el of others) {
    const ct = String(el.controlType || '').trim().toLowerCase();
    // Never resolve to another column header, tab, titlebar, or action button/link ("Add a product")
    if (
      ct === 'headeritem' ||
      ct === 'header' ||
      ct === 'columnheader' ||
      ct === 'tabitem' ||
      ct === 'titlebar' ||
      ct === 'hyperlink' ||
      ct === 'menuitem' ||
      ct === 'button'
    ) {
      continue;
    }
    const eb = getBounds(el);
    const dy = eb.top - lb.bottom;
    if (dy < -4 || dy > 240) continue;
    // Skip huge container wrappers (entire table/row spanning multiple columns)
    if (eb.width > Math.max(lb.width * 2.8, 360) || eb.height > 120) continue;

    // Require clear horizontal column alignment with the header
    const overlapLeft = Math.max(lb.left - 24, eb.left);
    const overlapRight = Math.min(lb.right + 24, eb.right);
    const overlaps = overlapRight > overlapLeft;
    const centerInside = eb.cx >= lb.left - 20 && eb.cx <= lb.right + 20;
    if (!overlaps && !centerInside) continue;

    // Prefer directly editable controls > DataItem/Cell > Custom/Text value cells; prefer focused row & topmost row
    let rank = 0;
    if (isDirectlyEditableElement(el)) rank += 40;
    else if (CELL_EDITABLE_TYPES.has(ct)) rank += 30;
    else if (ct === 'custom' || ct === 'text') rank += 18;
    else continue;

    if (el.focused) rank += 25;
    // Small penalty for deeper rows so the first data row directly under the header wins cleanly
    const rowScore = rank - dy * 0.25 - Math.abs(eb.cx - lb.cx) * 0.05;
    headerCandidates.push({ el, dy, score: rowScore });
  }

  if (headerCandidates.length > 0) {
    headerCandidates.sort((a, b) => b.score - a.score);
    return { element: headerCandidates[0].el, strategy: 'table_column_below' };
  }

  return null;
}

/**
 * Find the highest-scoring interactive UI element matching a semantic name,
 * localized alias, AutomationId, or multi-word filename substring.
 *
 * When `expectEditable` is true (e.g. `click_by_name(name, value=...)`), strongly
 * prefers editable input controls over column headers, buttons, and static labels.
 */
export function findBestUiElement(elements, queryName, controlType = '', { expectEditable = false } = {}) {
  if (!Array.isArray(elements) || !queryName) return null;
  const q = String(queryName).trim().toLowerCase();
  if (!q) return null;
  const ctFilter = String(controlType || '').trim().toLowerCase();
  const aliasSet = UI_ALIAS_LOOKUP.get(q) || null;
  const words = q.split(/[\s._-]+/).filter((w) => w.length >= 2);

  let best = null;
  let bestScore = 0;

  for (const el of elements) {
    if (!el) continue;
    const name = String(el.name || '').trim().toLowerCase();
    const helpText = String(el.helpText || '').trim().toLowerCase();
    const autoId = String(el.automationId || '').trim().toLowerCase();
    const className = String(el.className || '').trim().toLowerCase();
    const ct = String(el.controlType || '').trim().toLowerCase();
    // Strip trailing sort indicators ("Quantity ^" -> "quantity") when matching header labels
    const cleanName = name.replace(/\s*[▲▼↑↓^]+$/, '').trim();
    const cleanHelp = helpText.replace(/\s*[▲▼↑↓^]+$/, '').trim();
    const combinedText = `${name} ${helpText} ${autoId} ${className}`;

    let score = 0;
    if (name === q || cleanName === q || autoId === q) {
      score = 100;
    } else if (helpText && (helpText === q || cleanHelp === q)) {
      score = 96;
    } else if (aliasSet && (aliasSet.has(name) || aliasSet.has(cleanName) || aliasSet.has(helpText) || aliasSet.has(cleanHelp) || aliasSet.has(autoId))) {
      score = 95;
    } else if (q.length >= 2 && (name.startsWith(q) || autoId.startsWith(q) || (helpText && helpText.startsWith(q)))) {
      score = 85;
    } else if (q.length >= 2 && (name.includes(q) || autoId.includes(q) || (helpText && helpText.includes(q)))) {
      score = 75;
    } else if (words.length >= 2 && words.every((w) => combinedText.includes(w))) {
      score = 65;
    } else if (
      aliasSet &&
      [...aliasSet].some(
        (a) =>
          a.length >= 3 &&
          (name === a || cleanName === a || helpText === a || name.startsWith(`${a} `) || helpText.startsWith(`${a} `) || autoId === a || className.includes(a.replace(/\s+/g, '_'))),
      )
    ) {
      score = 80;
    }

    if (score <= 0) continue;

    if (expectEditable) {
      if (isDirectlyEditableElement(el)) score += 30;
      else if (CELL_EDITABLE_TYPES.has(ct)) score += 14;
      else if (isNonEditableLabelOrHeader(el)) score -= 42;
      else if (ct === 'button' || ct === 'hyperlink' || ct === 'menuitem') score -= 22;
    }

    if (ctFilter) {
      if (ct === ctFilter || ct.includes(ctFilter)) score += 10;
      else score -= 20;
    }
    if (el.enabled !== false) score += 5;

    if (score > bestScore) {
      bestScore = score;
      best = el;
    }
  }

  return bestScore >= 50 ? best : null;
}

const CORNER_PATTERNS = [
  { key: 'top_left', re: /\b(?:top[\s-]*left|upper[\s-]*left|uppe\s+till\s+vänster|övre\s+vänstra)\b/i },
  { key: 'top_right', re: /\b(?:top[\s-]*right|upper[\s-]*right|uppe\s+till\s+höger|övre\s+högra)\b/i },
  { key: 'bottom_left', re: /\b(?:bottom[\s-]*left|lower[\s-]*left|nere\s+till\s+vänster|nedre\s+vänstra)\b/i },
  { key: 'bottom_right', re: /\b(?:bottom[\s-]*right|lower[\s-]*right|nere\s+till\s+höger|nedre\s+högra)\b/i },
];

const DROPDOWN_CUE_RE =
  /\b(?:down(?:wards?)?\s*arrow|dropdown(?:\s*arrow|\s*button|\s*icon)?|drop[\s-]*down(?:\s*arrow|\s*button)?|caret|chevron|arrow|pil(?:en)?|rullgardinsmeny)\b/i;

const ICON_ROLE_TOKENS = {
  launcher: ['waffle', 'tiled', 'grid', 'tiles', 'squares', '9 dots', 'nine dots', 'app launcher', 'apps', 'home menu', 'main menu', 'hemmeny', 'appmeny'],
  hamburger: ['hamburger', 'three lines', 'nav', 'sidebar', 'drawer'],
  gear: ['gear', 'cog', 'settings', 'preferences', 'options', 'inställningar', 'kugghjul'],
  dots: ['three dots', 'dots', 'ellipsis', 'more', 'kebab', 'meatball', 'tre prickar'],
  bell: ['bell', 'notification', 'notifications', 'alert', 'klocka'],
  profile: ['profile', 'avatar', 'account', 'user', 'profil', 'konto'],
};

const ICON_MATCH_HINTS = {
  launcher: ['home', 'app', 'apps', 'menu', 'grid', 'launcher', 'waffle', 'navbar', 'start'],
  hamburger: ['menu', 'nav', 'sidebar', 'drawer', 'toggle'],
  gear: ['setting', 'gear', 'cog', 'option', 'config', 'pref'],
  dots: ['more', 'action', 'option', 'menu', 'ellipsis', 'overflow'],
  bell: ['notif', 'bell', 'alert', 'activity'],
  profile: ['profile', 'account', 'user', 'avatar'],
};

function inferWindowBoundsFromElements(elements, windowBounds) {
  if (windowBounds && windowBounds.width >= 80 && windowBounds.height >= 60) {
    return windowBounds;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const el of elements || []) {
    const b = getBounds(el);
    if (!b) continue;
    if (b.left < minX) minX = b.left;
    if (b.top < minY) minY = b.top;
    if (b.right > maxX) maxX = b.right;
    if (b.bottom > maxY) maxY = b.bottom;
  }
  if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) return null;
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/**
 * Universal spatial & icon-only fallback resolver when a user describes a hard-to-name control:
 *  1) Dropdown/caret anchored to a field ("dropdown arrow next to Search a product", "Product dropdown")
 *     -> finds the small button/ExpandCollapse icon on the field's right edge, OR targets the field's
 *        right-edge dropdown trigger + ArrowDown key fallback.
 *  2) Corner/region icon buttons ("tiled box in the upper left corner", "top-right gear icon")
 *     -> locates interactive icon-sized buttons in that window corner scored by tooltip/class/position.
 */
export function resolveSpatialOrIconTarget(elements, queryName, windowBounds = null) {
  if (!Array.isArray(elements) || elements.length === 0 || !queryName) return null;
  const raw = String(queryName).trim();
  const low = raw.toLowerCase();

  // Strategy 1: Dropdown arrow / caret anchored to a named field
  if (DROPDOWN_CUE_RE.test(low)) {
    const stripped = low
      .replace(DROPDOWN_CUE_RE, ' ')
      .replace(/\b(?:little|small|tiny|purple|blue|black|gray|grey|the|a|an|for|of|on|in|to|at|by|next\s+to|beside|inside|near|under|button|icon|field|box|input|den|det|lilla|vid|bredvid|på|för|i)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    let anchor = stripped.length >= 2 ? findBestUiElement(elements, stripped) : null;
    if (!anchor && stripped.length >= 2) {
      // Also check if stripped matches a column header (e.g. "Product dropdown" -> cell/input under "Product")
      const headerHit = findBestUiElement(elements, stripped, '', { expectEditable: false });
      if (headerHit && isNonEditableLabelOrHeader(headerHit)) {
        const resolved = resolveEditableTargetForLabel(elements, headerHit);
        if (resolved?.element) anchor = resolved.element;
      }
    }
    if (!anchor) {
      // Fallback: if there's a currently focused ComboBox/Edit, use it as the anchor!
      anchor = elements.find((e) => e && e.focused && isDirectlyEditableElement(e)) || null;
    }

    if (anchor) {
      const ab = getBounds(anchor);
      if (ab) {
        // Look for an explicit small button/ExpandCollapse icon right inside or immediately right of the anchor
        let bestBtn = null;
        let bestScore = -Infinity;
        for (const el of elements) {
          if (!el || el === anchor || el.ref === anchor.ref) continue;
          const eb = getBounds(el);
          if (!eb) continue;
          const ct = String(el.controlType || '').toLowerCase();
          const hasExpand = Array.isArray(el.patterns) && el.patterns.includes('ExpandCollapse');
          const isSmallClickable =
            (ct === 'button' || ct === 'splitbutton' || ct === 'menuitem' || ct === 'custom' || ct === 'combobox') &&
            eb.width <= 52 &&
            eb.height <= Math.max(48, ab.height + 16);
          if (!isSmallClickable && !hasExpand) continue;
          const dy = Math.abs(eb.cy - ab.cy);
          if (dy > Math.max(24, ab.height * 0.9)) continue;
          const dxFromRight = eb.cx - ab.right;
          if (dxFromRight < -Math.max(44, ab.width * 0.35) || dxFromRight > 72) continue;
          const score = (hasExpand ? 40 : 15) - Math.abs(dxFromRight) * 0.5 - dy;
          if (score > bestScore) {
            bestScore = score;
            bestBtn = el;
          }
        }
        if (bestBtn) {
          return { element: bestBtn, strategy: 'dropdown_adjacent_button', anchor };
        }
        // Otherwise target the right edge of the ComboBox/autocomplete input (where the caret sits) + ArrowDown!
        const clickX = Math.round(ab.right - Math.min(14, Math.max(6, ab.width * 0.06)));
        const clickY = Math.round(ab.cy);
        return {
          element: anchor,
          strategy: 'dropdown_right_edge',
          anchor,
          clickPoint: { x: clickX, y: clickY },
          openViaKey: 'ArrowDown',
        };
      }
    }
  }

  // Strategy 2: Corner / region icon button ("tiled box in the upper left corner", "top-right gear")
  const cornerHit = CORNER_PATTERNS.find((c) => c.re.test(low));
  const wb = inferWindowBoundsFromElements(elements, windowBounds);
  if (cornerHit && wb && wb.width >= 80 && wb.height >= 60) {
    let wantedRole = null;
    for (const [role, kws] of Object.entries(ICON_ROLE_TOKENS)) {
      if (kws.some((kw) => low.includes(kw))) {
        wantedRole = role;
        break;
      }
    }
    const roleHints = wantedRole ? ICON_MATCH_HINTS[wantedRole] : [];

    let bestEl = null;
    let bestScore = -Infinity;
    for (const el of elements) {
      if (!el || el.enabled === false) continue;
      const eb = getBounds(el);
      if (!eb) continue;
      const ct = String(el.controlType || '').toLowerCase();
      if (!['button', 'menuitem', 'hyperlink', 'splitbutton', 'custom', 'image', 'combobox'].includes(ct)) {
        continue;
      }
      // Icon-sized or compact toolbar button (exclude giant panels and wide text fields)
      if (eb.width > 120 || eb.height > 96) continue;

      const rx = (eb.cx - wb.x) / wb.width;
      const ry = (eb.cy - wb.y) / wb.height;
      const inCorner =
        (cornerHit.key === 'top_left' && rx >= -0.02 && rx <= 0.24 && ry >= -0.02 && ry <= 0.22) ||
        (cornerHit.key === 'top_right' && rx >= 0.76 && rx <= 1.02 && ry >= -0.02 && ry <= 0.22) ||
        (cornerHit.key === 'bottom_left' && rx >= -0.02 && rx <= 0.24 && ry >= 0.78 && ry <= 1.02) ||
        (cornerHit.key === 'bottom_right' && rx >= 0.76 && rx <= 1.02 && ry >= 0.78 && ry <= 1.02);
      if (!inCorner) continue;

      const meta = `${el.name || ''} ${el.helpText || ''} ${el.automationId || ''} ${el.className || ''}`.toLowerCase();
      // Deprioritize OS window chrome close/min/max and browser Back/Forward/Reload when looking for an app icon
      const isBrowserNavChrome = /\b(back|forward|reload|refresh|minimize|maximize|close|tillbaka|framåt|uppdatera|minimera|maximera|stäng)\b/i.test(meta);

      let score = 40;
      if (eb.width <= 64 && eb.height <= 64) score += 12; // square-ish icon button
      if (roleHints.length > 0 && roleHints.some((h) => meta.includes(h))) score += 45;
      if (isBrowserNavChrome && wantedRole && wantedRole !== 'dots') score -= 35;

      // Closeness to exact target corner
      const targetRx = cornerHit.key.endsWith('left') ? 0 : 1;
      const targetRy = cornerHit.key.startsWith('top') ? 0 : 1;
      const dist = Math.hypot(rx - targetRx, ry - targetRy);
      score -= dist * 40;

      if (score > bestScore) {
        bestScore = score;
        bestEl = el;
      }
    }

    if (bestEl && bestScore >= 20) {
      return { element: bestEl, strategy: `corner_icon_${cornerHit.key}` };
    }
  }

  return null;
}

/**
 * Curate, deduplicate, and sort interactive UI elements into reading-order numbered badges (1..N)
 * for hands-free Voice Number Badges mode ("Nova, show numbers" -> "12").
 */
export function buildNumberBadgeTargets(elements, { windowBounds = null, region = '', maxBadges = 45 } = {}) {
  if (!Array.isArray(elements) || elements.length === 0) return [];
  const cap = Math.max(5, Math.min(60, Number(maxBadges) || 45));
  const wb = inferWindowBoundsFromElements(elements, windowBounds);
  const reg = String(region || '').trim().toLowerCase().replace(/[\s-]+/g, '_');

  const candidates = [];
  for (const el of elements) {
    if (!el || el.enabled === false) continue;
    const eb = getBounds(el);
    if (!eb) continue;
    // Skip tiny invisible slivers and giant full-page containers
    if (eb.width < 8 || eb.height < 8) continue;
    if (eb.width > 920 && eb.height > 320) continue;

    if (reg && wb && wb.width > 0 && wb.height > 0) {
      const rx = (eb.cx - wb.x) / wb.width;
      const ry = (eb.cy - wb.y) / wb.height;
      if (reg === 'top' || reg === 'toolbar' || reg === 'header') {
        if (ry > 0.28) continue;
      } else if (reg === 'bottom' || reg === 'footer') {
        if (ry < 0.72) continue;
      } else if (reg === 'left' || reg === 'sidebar') {
        if (rx > 0.32) continue;
      } else if (reg === 'right') {
        if (rx < 0.68) continue;
      } else if (reg === 'top_left' || reg === 'upper_left') {
        if (rx > 0.35 || ry > 0.35) continue;
      } else if (reg === 'top_right' || reg === 'upper_right') {
        if (rx < 0.65 || ry > 0.35) continue;
      }
    }

    candidates.push({ el, b: eb, area: eb.width * eb.height });
  }

  // Deduplicate overlapping controls with centers within 12px — prefer smaller, more specific icons/buttons!
  candidates.sort((a, b) => a.area - b.area);
  const deduped = [];
  for (const item of candidates) {
    const dup = deduped.some(
      (kept) => Math.abs(kept.b.cx - item.b.cx) <= 12 && Math.abs(kept.b.cy - item.b.cy) <= 12,
    );
    if (!dup) deduped.push(item);
  }

  // Natural reading order: top-to-bottom rows (22px vertical bands), left-to-right within each row
  deduped.sort((a, b) => {
    const rowA = Math.floor(a.b.top / 22);
    const rowB = Math.floor(b.b.top / 22);
    if (rowA !== rowB) return rowA - rowB;
    return a.b.left - b.b.left;
  });

  return deduped.slice(0, cap).map((item, idx) => ({
    number: idx + 1,
    ref: item.el.ref,
    name: item.el.name || item.el.helpText || item.el.nearbyLabel || '',
    helpText: item.el.helpText || '',
    controlType: item.el.controlType || 'Unknown',
    bounds: item.el.bounds,
    center: item.el.center,
    element: item.el,
  }));
}
