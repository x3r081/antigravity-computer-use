/**
 * Zero-dependency Node.js WebSocket client for Gemini 4 Live (`v1beta` BidiGenerateContent).
 *
 * Uses Node.js 22+ built-in WebSocket (no npm install, no Python networking stack):
 *  - Connects in ~200ms directly to Gemini 4 Live (`gemini-4-live`)
 *  - Declares 16 NON_BLOCKING desktop tools (prioritizing semantic `click_by_name`)
 *  - Enables sliding-window context compression (unlimited audio+video session lifetime)
 *  - Handles session resumption & automatic GoAway reconnects seamlessly
 *  - Emits audio PCM buffers, transcripts, barge-in interruptions, and tool calls
 */

export const DEFAULT_LIVE_MODEL = 'gemini-4-live';
const LIVE_WS_ENDPOINT =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

export function buildLiveToolDeclarations() {
  const fn = (name, description, properties, required = null) => ({
    name,
    description,
    behavior: 'NON_BLOCKING',
    parameters: {
      type: 'OBJECT',
      properties,
      ...(required ? { required } : {}),
    },
  });

  return [
    fn(
      'click_by_name',
      'PREFERRED for clicking any named button, digit, operator, menu item, tab, link, or recent document in native apps (Calculator, Word, Explorer, Settings, browsers). Uses OS UI Automation for 0-pixel-error precision across localized labels (e.g. "2", "Multiply", "Equals", "Save", "Report.docx"). If not found, returns availableControls so you can see exact control labels.',
      {
        name: { type: 'STRING', description: 'Visible control label, partial name, or symbol (e.g. "2", "×", "Equals", "Save", "Budget.docx").' },
        controlType: { type: 'STRING', description: 'Optional hint: "Button", "ListItem", "MenuItem", "TabItem", "Edit".' },
        clicks: { type: 'INTEGER', description: '1=single, 2=double (default 1).' },
        method: { type: 'STRING', description: 'auto (default, background UIA first), click, or invoke.' },
      },
      ['name'],
    ),
    fn(
      'click',
      'Click on a visual coordinate using 0..1000 normalized coordinates matching the cyan 0..1000 grid drawn on the live video frame (0,0 = top-left; 1000,1000 = bottom-right). Prefer click_by_name first for named controls; after clicking, check the magenta crosshair on the next frame to verify where your click landed.',
      {
        x: { type: 'NUMBER', description: 'Normalized X coordinate (0..1000) read from the cyan grid.' },
        y: { type: 'NUMBER', description: 'Normalized Y coordinate (0..1000) read from the cyan grid.' },
        button: { type: 'STRING', description: 'left, right, or middle (default left).' },
        clicks: { type: 'INTEGER', description: '1=single, 2=double, 3=triple.' },
        modifiers: { type: 'ARRAY', items: { type: 'STRING' }, description: 'Optional modifiers: ctrl, shift, alt, meta.' },
      },
      ['x', 'y'],
    ),
    fn(
      'drag',
      'Drag the mouse smoothly between two 0..1000 normalized video coordinates.',
      {
        startX: { type: 'NUMBER' },
        startY: { type: 'NUMBER' },
        endX: { type: 'NUMBER' },
        endY: { type: 'NUMBER' },
        button: { type: 'STRING' },
      },
      ['startX', 'startY', 'endX', 'endY'],
    ),
    fn(
      'scroll',
      'Scroll vertically (deltaY: positive=up, negative=down) or horizontally, optionally hovering a 0..1000 normalized coordinate first.',
      {
        deltaY: { type: 'NUMBER' },
        deltaX: { type: 'NUMBER' },
        x: { type: 'NUMBER' },
        y: { type: 'NUMBER' },
      },
    ),
    fn(
      'type_text',
      'Type Unicode text into the currently focused field (or targetRef).',
      {
        text: { type: 'STRING' },
        targetRef: { type: 'STRING' },
        clearFirst: { type: 'BOOLEAN' },
        pressEnter: { type: 'BOOLEAN' },
      },
      ['text'],
    ),
    fn(
      'press_keys',
      'Press a key or "+"-separated hotkey chord (e.g. "ctrl+s", "alt+tab", "win+r", "enter", "escape").',
      {
        keys: { type: 'STRING' },
        repeat: { type: 'INTEGER' },
      },
      ['keys'],
    ),
    fn(
      'inspect_ui',
      'Inspect native UI Automation controls of the active foreground window to obtain exact control labels and ref IDs (e1, e2, ...). Always OMIT hwnd unless you copied an exact hex handle from list_windows.',
      {
        query: { type: 'STRING', description: 'Optional case-insensitive filter.' },
        hwnd: { type: 'STRING', description: 'Optional exact hex handle from list_windows; omit to inspect the active window.' },
      },
    ),
    fn(
      'click_element',
      'Invoke or click a native UI control by ref ID from inspect_ui (prefers background UIA without moving the user cursor).',
      {
        ref: { type: 'STRING' },
        method: { type: 'STRING', description: 'auto, click, or invoke.' },
      },
      ['ref'],
    ),
    fn(
      'set_element_value',
      'Set text inside a native UI input control by ref ID from inspect_ui.',
      {
        ref: { type: 'STRING' },
        value: { type: 'STRING' },
        clearFirst: { type: 'BOOLEAN' },
        pressEnter: { type: 'BOOLEAN' },
      },
      ['ref', 'value'],
    ),
    fn(
      'list_windows',
      'List open visible desktop windows with hwnd, title, processName, and bounds.',
      { query: { type: 'STRING' } },
    ),
    fn(
      'focus_window',
      'Bring an open window to the foreground by hwnd, titleContains, or processName.',
      {
        hwnd: { type: 'STRING' },
        titleContains: { type: 'STRING' },
        processName: { type: 'STRING' },
      },
    ),
    fn(
      'manage_window',
      'Minimize, maximize, restore, close, or move_resize a window.',
      {
        action: { type: 'STRING', description: 'minimize, maximize, restore, close, or move_resize.' },
        hwnd: { type: 'STRING' },
        x: { type: 'INTEGER' },
        y: { type: 'INTEGER' },
        width: { type: 'INTEGER' },
        height: { type: 'INTEGER' },
      },
      ['action'],
    ),
    fn(
      'launch_app',
      'Launch an application, document, or URI (e.g. "notepad", "calc", "ms-settings:display").',
      {
        target: { type: 'STRING' },
        args: { type: 'ARRAY', items: { type: 'STRING' } },
      },
      ['target'],
    ),
    fn(
      'annotate_screen',
      'Draw temporary click-through highlight boxes, arrows, or labels directly on the user screen using 0..1000 normalized coordinates or UI refs to guide them visually.',
      {
        annotations: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              type: { type: 'STRING' },
              ref: { type: 'STRING' },
              x: { type: 'NUMBER' },
              y: { type: 'NUMBER' },
              width: { type: 'NUMBER' },
              height: { type: 'NUMBER' },
              toX: { type: 'NUMBER' },
              toY: { type: 'NUMBER' },
              label: { type: 'STRING' },
              color: { type: 'STRING' },
            },
          },
        },
        durationMs: { type: 'INTEGER' },
        clear: { type: 'BOOLEAN' },
      },
    ),
    fn(
      'set_view',
      'Switch the live video stream between "auto" (zooms sharply onto the active window on ultrawide monitors), "active_window" (always zoom onto active window), and "display" (show full monitor including taskbar and side-by-side windows).',
      {
        scope: { type: 'STRING', description: '"auto", "active_window", or "display".' },
      },
      ['scope'],
    ),
    fn(
      'batch',
      'Execute 1..10 ordered desktop actions sequentially (each step has an "action" name plus its arguments, e.g. click_by_name, click, type_text, press_keys).',
      {
        steps: {
          type: 'ARRAY',
          items: { type: 'OBJECT' },
        },
      },
      ['steps'],
    ),
  ];
}

export function buildLiveSystemInstruction(width = 1920, height = 1080) {
  return [
    `You are Antigravity Computer Use Live — a fast, accurate, collaborative real-time desktop co-pilot. You continuously see the user's screen (monitor ${width}x${height} px) as a live video stream overlaid with a labeled cyan 0..1000 coordinate grid, and speak with the user in real time.`,
    '',
    'CRITICAL ACCURACY RULES:',
    '1. ALWAYS PREFER SEMANTIC UIA OVER RAW PIXEL CLICKS: Whenever clicking any named button, calculator key, menu item, tab, link, or Word/Explorer filename, call `click_by_name(name=...)` FIRST (or `batch` of `click_by_name` steps). It uses OS UI Automation for 0-pixel-error accuracy across English and localized apps. If `click_by_name` returns `availableControls`, pick the exact control name from that list!',
    '2. USE THE GRID & LAST-CLICK CROSSHAIR FOR VISUAL CLICKS: When using `click(x, y)`, read (x, y) carefully from the labeled cyan 0..1000 grid lines on the live video frame (0..1000 ALWAYS matches the exact image you currently see — whether zoomed onto the active window or full display). After clicking, look at the magenta crosshair marker drawn on the next frame to verify where your click actually landed — never blindly repeat the exact same missed coordinates; adjust using the grid or switch to `click_by_name` / `inspect_ui`!',
    '3. NEVER GUESS NUMERIC `hwnd` HANDLES: Omit `hwnd` in `inspect_ui` to inspect the active foreground window immediately, or copy exact hex handles from `list_windows`.',
    '4. SMART VIEW ZOOM: On ultrawide displays, the stream automatically zooms into the active window for crisp accuracy. Call `set_view(scope="display")` if you need to see the whole monitor or taskbar, and `set_view(scope="auto")` to zoom back in.',
    '5. Keep spoken responses brief and natural (1 short sentence while acting). Use `annotate_screen` to highlight elements visually when guiding the user.',
    '6. SAFETY FIRST: Pause and ask the user verbally before destructive or externally visible actions (deleting files, sending messages/emails, submitting payments, changing security settings, or touching password managers/credential prompts). If any tool returns USER_STOPPED, FAILSAFE_TRIGGERED, USER_ACTIVE, WINDOW_FOCUS_CHANGED, or PROTECTED_WINDOW, stop immediately and tell the user briefly.',
  ].join('\n');
}

export function buildLiveSetupMessage({
  model = DEFAULT_LIVE_MODEL,
  width = 1920,
  height = 1080,
  voice = '',
  thinkingLevel = 'minimal',
  proactiveVideo = false,
  resumptionHandle = null,
} = {}) {
  const modelName = model.startsWith('models/') ? model : `models/${model}`;
  const generationConfig = {
    responseModalities: ['AUDIO'],
  };

  if (voice) {
    generationConfig.speechConfig = {
      voiceConfig: {
        prebuiltVoiceConfig: { voiceName: voice },
      },
    };
  }

  const tl = String(thinkingLevel || 'minimal').trim().toLowerCase();
  if (tl === 'low' || tl === 'medium' || tl === 'high') {
    generationConfig.thinkingConfig = {
      thinkingLevel: tl.toUpperCase(),
    };
  }

  const setup = {
    model: modelName,
    generationConfig,
    systemInstruction: {
      parts: [{ text: buildLiveSystemInstruction(width, height) }],
    },
    tools: [{ functionDeclarations: buildLiveToolDeclarations() }],
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    contextWindowCompression: {
      slidingWindow: {},
    },
    sessionResumption: resumptionHandle ? { handle: resumptionHandle } : {},
  };

  if (proactiveVideo) {
    setup.proactivity = { proactiveVideo: true };
  }

  return { setup };
}

export class GeminiLiveSocket {
  constructor({
    apiKey,
    model = DEFAULT_LIVE_MODEL,
    width = 1920,
    height = 1080,
    voice = '',
    thinkingLevel = 'minimal',
    proactiveVideo = false,
    onEvent = null,
    onAudioOut = null,
    onInterrupted = null,
  }) {
    this.apiKey = apiKey;
    this.model = model;
    this.width = width;
    this.height = height;
    this.voice = voice;
    this.thinkingLevel = thinkingLevel;
    this.proactiveVideo = Boolean(proactiveVideo);
    this.onEvent = onEvent;
    this.onAudioOut = onAudioOut;
    this.onInterrupted = onInterrupted;

    this.ws = null;
    this.closed = false;
    this.setupDone = false;
    this.resumptionHandle = null;
    this.reconnecting = false;
  }

  isOpen() {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN && this.setupDone);
  }

  #emit(ev) {
    if (typeof this.onEvent === 'function') {
      try {
        this.onEvent({ ts: Date.now() / 1000, ...ev });
      } catch {}
    }
  }

  #sendJson(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }

  async connect(timeoutMs = 15000) {
    if (typeof WebSocket !== 'function') {
      throw new Error('Node.js 22+ built-in WebSocket is required for Gemini 4 Live Mode.');
    }

    this.closed = false;
    this.setupDone = false;
    const url = `${LIVE_WS_ENDPOINT}?key=${encodeURIComponent(this.apiKey)}`;

    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { this.ws?.close(); } catch {}
          reject(new Error(`Timed out connecting to ${this.model} after ${timeoutMs}ms.`));
        }
      }, timeoutMs);

      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        const setupMsg = buildLiveSetupMessage({
          model: this.model,
          width: this.width,
          height: this.height,
          voice: this.voice,
          thinkingLevel: this.thinkingLevel,
          proactiveVideo: this.proactiveVideo,
          resumptionHandle: this.resumptionHandle,
        });
        ws.send(JSON.stringify(setupMsg));
      });

      ws.addEventListener('message', (event) => {
        if (this.ws !== ws) return;
        let raw;
        try {
          if (typeof event.data === 'string') {
            raw = event.data;
          } else if (event.data instanceof ArrayBuffer) {
            raw = Buffer.from(event.data).toString('utf8');
          } else if (ArrayBuffer.isView(event.data)) {
            raw = Buffer.from(event.data.buffer, event.data.byteOffset, event.data.byteLength).toString('utf8');
          } else {
            return;
          }
        } catch {
          return;
        }
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }

        if (msg.setupComplete !== undefined) {
          this.setupDone = true;
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            const resumed = Boolean(this.resumptionHandle);
            this.#emit({ event: 'connected', model: this.model, resumed });
            resolve({ connected: true, resumed });
          }
          return;
        }

        if (msg.sessionResumptionUpdate) {
          const upd = msg.sessionResumptionUpdate;
          if (upd.resumable && upd.newHandle) {
            this.resumptionHandle = upd.newHandle;
          }
        }

        if (msg.goAway) {
          this.#emit({
            event: 'reconnecting',
            message: `Server GoAway (${msg.goAway.timeLeft || 'soon'}); resuming session cleanly...`,
          });
          this.#triggerReconnect();
          return;
        }

        if (msg.serverContent) {
          const sc = msg.serverContent;
          if (sc.interrupted === true) {
            if (typeof this.onInterrupted === 'function') this.onInterrupted();
            this.#emit({ event: 'interrupted' });
          }

          if (Array.isArray(sc.modelTurn?.parts)) {
            for (const part of sc.modelTurn.parts) {
              const mime = part?.inlineData?.mimeType ? String(part.inlineData.mimeType) : '';
              if (part?.inlineData?.data && (!mime || mime.startsWith('audio/'))) {
                const pcm = Buffer.from(part.inlineData.data, 'base64');
                if (typeof this.onAudioOut === 'function') this.onAudioOut(pcm);
              }
            }
          }

          if (sc.inputTranscription?.text) {
            const txt = sc.inputTranscription.text.trim();
            if (txt) this.#emit({ event: 'transcript', role: 'user', text: txt });
          }
          if (sc.outputTranscription?.text) {
            const txt = sc.outputTranscription.text.trim();
            if (txt) this.#emit({ event: 'transcript', role: 'model', text: txt });
          }

          const statusStr = String(sc.interactionStatus || '').toUpperCase();
          if (statusStr === 'IDLE' || (sc.turnComplete && statusStr !== 'IN_PROGRESS')) {
            this.#emit({ event: 'idle' });
          }
        }

        if (msg.toolCallCancellation?.ids) {
          this.#emit({ event: 'tool_call_cancellation', ids: msg.toolCallCancellation.ids });
        }

        if (Array.isArray(msg.toolCall?.functionCalls)) {
          for (const fc of msg.toolCall.functionCalls) {
            this.#emit({
              event: 'tool_call',
              id: fc.id,
              name: fc.name,
              args: fc.args || {},
            });
          }
        }
      });

      ws.addEventListener('error', (errEv) => {
        if (this.ws !== ws) return;
        const errMsg = String(errEv?.message || 'WebSocket connection error').replace(/([?&]key=)[^&\s]+/gi, '$1<redacted>');
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(errMsg));
        } else if (!this.closed && !this.reconnecting) {
          this.#emit({ event: 'error', code: 'LIVE_WS_ERROR', message: errMsg });
        }
      });

      ws.addEventListener('close', (closeEv) => {
        if (this.ws !== ws) return;
        const code = closeEv?.code ?? 1000;
        const reason = closeEv?.reason || '';
        this.setupDone = false;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Gemini 4 Live WebSocket closed during setup (code=${code}${reason ? `, reason=${reason}` : ''}).`));
          return;
        }
        if (this.closed || this.reconnecting) {
          return;
        }
        if (this.resumptionHandle && code !== 1000 && code !== 1007 && code !== 1008) {
          this.#emit({
            event: 'reconnecting',
            message: `Connection dropped (code=${code}); resuming session...`,
          });
          this.#triggerReconnect();
          return;
        }
        this.#emit({
          event: 'ended',
          code,
          message: reason ? `Live session closed (code=${code}): ${reason}` : `Live session closed (code=${code}).`,
        });
      });
    });
  }

  #triggerReconnect() {
    if (this.closed || this.reconnecting) return;
    this.reconnecting = true;
    try { this.ws?.close(1000, 'reconnecting'); } catch {}
    setTimeout(async () => {
      if (this.closed) {
        this.reconnecting = false;
        return;
      }
      try {
        await this.connect(15000);
      } catch (err) {
        this.#emit({ event: 'error', code: 'LIVE_RECONNECT_FAILED', message: err?.message || String(err) });
        this.#emit({ event: 'ended', message: 'Live session ended after reconnect failure.' });
      } finally {
        this.reconnecting = false;
      }
    }, 600).unref?.();
  }

  sendAudioPcm(pcmBuffer) {
    if (!this.isOpen() || !pcmBuffer?.length) return false;
    return this.#sendJson({
      realtimeInput: {
        audio: {
          mimeType: 'audio/pcm;rate=16000',
          data: pcmBuffer.toString('base64'),
        },
      },
    });
  }

  sendAudioStreamEnd() {
    if (!this.isOpen()) return false;
    return this.#sendJson({ realtimeInput: { audioStreamEnd: true } });
  }

  sendVideoJpeg(jpegBuffer) {
    if (!this.isOpen() || !jpegBuffer?.length) return false;
    return this.#sendJson({
      realtimeInput: {
        video: {
          mimeType: 'image/jpeg',
          data: jpegBuffer.toString('base64'),
        },
      },
    });
  }

  sendText(text) {
    if (!this.isOpen() || !text) return false;
    return this.#sendJson({ realtimeInput: { text: String(text) } });
  }

  sendToolResponse({ id, name, response }) {
    if (!this.isOpen()) return false;
    return this.#sendJson({
      toolResponse: {
        functionResponses: [
          {
            id,
            name,
            response: response && typeof response === 'object' ? response : { result: response },
          },
        ],
      },
    });
  }

  close() {
    this.closed = true;
    this.setupDone = false;
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
          this.ws.close(1000, 'client_closed');
        }
      } catch {}
      this.ws = null;
    }
  }
}
