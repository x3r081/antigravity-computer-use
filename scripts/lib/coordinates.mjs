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
  }

  get(ref) {
    return this.elements.get(ref) ?? null;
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
