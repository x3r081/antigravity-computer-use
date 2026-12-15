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
];

const UI_ALIAS_LOOKUP = new Map();
for (const group of UI_ALIAS_GROUPS) {
  const set = new Set(group);
  for (const token of group) {
    UI_ALIAS_LOOKUP.set(token, set);
  }
}

/**
 * Find the highest-scoring interactive UI element matching a semantic name,
 * localized alias, AutomationId, or multi-word filename substring.
 */
export function findBestUiElement(elements, queryName, controlType = '') {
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
    const autoId = String(el.automationId || '').trim().toLowerCase();
    const ct = String(el.controlType || '').trim().toLowerCase();

    let score = 0;
    if (name === q || autoId === q) {
      score = 100;
    } else if (aliasSet && (aliasSet.has(name) || aliasSet.has(autoId))) {
      score = 95;
    } else if (q.length >= 2 && (name.startsWith(q) || autoId.startsWith(q))) {
      score = 85;
    } else if (q.length >= 2 && (name.includes(q) || autoId.includes(q))) {
      score = 75;
    } else if (words.length >= 2 && words.every((w) => name.includes(w) || autoId.includes(w))) {
      score = 65;
    } else if (aliasSet && [...aliasSet].some((a) => a.length >= 3 && (name === a || name.startsWith(`${a} `) || autoId === a))) {
      score = 80;
    }

    if (score <= 0) continue;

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
