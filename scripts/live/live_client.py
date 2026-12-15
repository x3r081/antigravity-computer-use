# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "google-genai>=3.2.0",
#   "sounddevice>=0.5.0",
# ]
# ///
"""
Antigravity Computer Use — Gemini 4 Live Audio & WebSocket Transport Client.

Pure bidirectional Gemini Live API (`gemini-4-live`, `v1beta`) streaming client:
  - Streams 16kHz PCM microphone audio in and plays 24kHz PCM voice audio out
    with instant queue flush on barge-in interruption (`server_content.interrupted`).
  - Receives base64 JPEG frames and tool responses from its parent MCP/CLI process
    over UTF-8 JSON-Lines stdin, and emits transcripts and NON_BLOCKING tool calls
    over JSON-Lines stdout.
  - Enables sliding-window context compression (unlimited audio+video session lifetime)
    and transparent session resumption across GoAway connection refreshes.
  - Touches ZERO OS desktop/input/screen-capture APIs directly; all desktop execution
    and safety enforcement live in the parent Computer Use MCP server.
"""

import argparse
import asyncio
import base64
import contextlib
import json
import os
import sys
import threading
import time

if hasattr(sys.stdin, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

from google import genai
from google.genai import types

DEFAULT_LIVE_MODEL = "gemini-4-live"
IN_SAMPLE_RATE = 16000
IN_CHUNK_FRAMES = 1600  # 100ms @ 16kHz mono int16 (3,200 bytes)
OUT_SAMPLE_RATE = 24000
OUT_CHUNK_FRAMES = 1200  # 50ms @ 24kHz mono int16


class JsonLineEmitter:
    def __init__(self):
        self._lock = threading.Lock()

    def emit(self, event: str, **fields):
        payload = {"event": event, "ts": time.time(), **fields}
        with self._lock:
            sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
            sys.stdout.flush()


class AudioStreamBridge:
    def __init__(self, loop: asyncio.AbstractEventLoop, enabled: bool = True):
        self.loop = loop
        self.enabled = bool(enabled)
        self.in_queue: asyncio.Queue[bytes] = asyncio.Queue(maxsize=48)
        self._out_buf = bytearray()
        self._out_lock = threading.Lock()
        self._muted = False
        self._in_stream = None
        self._out_stream = None

    def set_muted(self, muted: bool):
        self._muted = bool(muted)

    def is_muted(self) -> bool:
        return self._muted

    def clear_output(self):
        with self._out_lock:
            self._out_buf.clear()

    def push_output_pcm(self, pcm_bytes: bytes):
        if not self.enabled or not pcm_bytes:
            return
        with self._out_lock:
            if len(self._out_buf) > 288000:
                del self._out_buf[: len(self._out_buf) - 144000]
            self._out_buf.extend(pcm_bytes)

    def start(self):
        if not self.enabled:
            return
        import sounddevice as sd

        def _in_cb(indata, frames, time_info, status):
            if self._muted:
                return
            data = bytes(indata)
            try:
                self.loop.call_soon_threadsafe(self._enqueue_in, data)
            except Exception:
                pass

        def _out_cb(outdata, frames, time_info, status):
            needed = frames * 2
            with self._out_lock:
                avail = min(needed, len(self._out_buf))
                if avail > 0:
                    outdata[:avail] = self._out_buf[:avail]
                    del self._out_buf[:avail]
                if avail < needed:
                    outdata[avail:needed] = b"\x00" * (needed - avail)

        self._in_stream = sd.RawInputStream(
            samplerate=IN_SAMPLE_RATE,
            channels=1,
            dtype="int16",
            blocksize=IN_CHUNK_FRAMES,
            callback=_in_cb,
        )
        self._out_stream = sd.RawOutputStream(
            samplerate=OUT_SAMPLE_RATE,
            channels=1,
            dtype="int16",
            blocksize=OUT_CHUNK_FRAMES,
            callback=_out_cb,
        )
        self._in_stream.start()
        self._out_stream.start()

    def _enqueue_in(self, data: bytes):
        if self.in_queue.full():
            try:
                self.in_queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        try:
            self.in_queue.put_nowait(data)
        except asyncio.QueueFull:
            pass

    def stop(self):
        self.clear_output()
        for st in (self._in_stream, self._out_stream):
            if st is not None:
                try:
                    st.stop()
                    st.close()
                except Exception:
                    pass
        self._in_stream = None
        self._out_stream = None


def build_live_tool_declarations() -> list[types.FunctionDeclaration]:
    def fn(name: str, description: str, properties: dict, required: list[str] | None = None):
        return types.FunctionDeclaration(
            name=name,
            description=description,
            behavior="NON_BLOCKING",
            parameters={
                "type": "OBJECT",
                "properties": properties,
                **({"required": required} if required else {}),
            },
        )

    return [
        fn(
            "click_by_name",
            'PREFERRED for clicking any named button, digit, operator, menu item, tab, link, or recent document in native apps (Calculator, Word, Explorer, Settings, browsers). Uses OS UI Automation for 0-pixel-error precision across localized labels (e.g. "2", "Multiply", "Equals", "Save", "Report.docx"). If not found, returns availableControls so you can see exact control labels.',
            {
                "name": {"type": "STRING", "description": 'Visible control label, partial name, or symbol (e.g. "2", "×", "Equals", "Save", "Budget.docx").'},
                "controlType": {"type": "STRING", "description": 'Optional hint: "Button", "ListItem", "MenuItem", "TabItem", "Edit".'},
                "clicks": {"type": "INTEGER", "description": "1=single, 2=double (default 1)."},
                "method": {"type": "STRING", "description": "auto (default, background UIA first), click, or invoke."},
            },
            ["name"],
        ),
        fn(
            "click",
            "Click on a visual coordinate using 0..1000 normalized coordinates matching the cyan 0..1000 grid drawn on the live video frame (0,0 = top-left; 1000,1000 = bottom-right). Prefer click_by_name first for named controls; after clicking, check the magenta crosshair on the next frame to verify where your click landed.",
            {
                "x": {"type": "NUMBER", "description": "Normalized X coordinate (0..1000) read from the cyan grid."},
                "y": {"type": "NUMBER", "description": "Normalized Y coordinate (0..1000) read from the cyan grid."},
                "button": {"type": "STRING", "description": "left, right, or middle (default left)."},
                "clicks": {"type": "INTEGER", "description": "1=single, 2=double, 3=triple."},
                "modifiers": {"type": "ARRAY", "items": {"type": "STRING"}, "description": "Optional modifiers: ctrl, shift, alt, meta."},
            },
            ["x", "y"],
        ),
        fn(
            "drag",
            "Drag the mouse smoothly between two 0..1000 normalized video coordinates.",
            {
                "startX": {"type": "NUMBER"},
                "startY": {"type": "NUMBER"},
                "endX": {"type": "NUMBER"},
                "endY": {"type": "NUMBER"},
                "button": {"type": "STRING"},
            },
            ["startX", "startY", "endX", "endY"],
        ),
        fn(
            "scroll",
            "Scroll vertically (deltaY: positive=up, negative=down) or horizontally, optionally hovering a 0..1000 normalized coordinate first.",
            {
                "deltaY": {"type": "NUMBER"},
                "deltaX": {"type": "NUMBER"},
                "x": {"type": "NUMBER"},
                "y": {"type": "NUMBER"},
            },
        ),
        fn(
            "type_text",
            "Type Unicode text into the currently focused field (or targetRef).",
            {
                "text": {"type": "STRING"},
                "targetRef": {"type": "STRING"},
                "clearFirst": {"type": "BOOLEAN"},
                "pressEnter": {"type": "BOOLEAN"},
            },
            ["text"],
        ),
        fn(
            "press_keys",
            'Press a key or "+"-separated hotkey chord (e.g. "ctrl+s", "alt+tab", "win+r", "enter", "escape").',
            {
                "keys": {"type": "STRING"},
                "repeat": {"type": "INTEGER"},
            },
            ["keys"],
        ),
        fn(
            "inspect_ui",
            "Inspect native UI Automation controls of the active foreground window to obtain exact control labels and ref IDs (e1, e2, ...). Always OMIT hwnd unless you copied an exact hex handle from list_windows.",
            {
                "query": {"type": "STRING", "description": "Optional case-insensitive filter."},
                "hwnd": {"type": "STRING", "description": "Optional exact hex handle from list_windows; omit to inspect the active window."},
            },
        ),
        fn(
            "click_element",
            "Invoke or click a native UI control by ref ID from inspect_ui (prefers background UIA without moving the user cursor).",
            {
                "ref": {"type": "STRING"},
                "method": {"type": "STRING", "description": "auto, click, or invoke."},
            },
            ["ref"],
        ),
        fn(
            "set_element_value",
            "Set text inside a native UI input control by ref ID from inspect_ui.",
            {
                "ref": {"type": "STRING"},
                "value": {"type": "STRING"},
                "clearFirst": {"type": "BOOLEAN"},
                "pressEnter": {"type": "BOOLEAN"},
            },
            ["ref", "value"],
        ),
        fn(
            "list_windows",
            "List open visible desktop windows with hwnd, title, processName, and bounds.",
            {"query": {"type": "STRING"}},
        ),
        fn(
            "focus_window",
            "Bring an open window to the foreground by hwnd, titleContains, or processName.",
            {
                "hwnd": {"type": "STRING"},
                "titleContains": {"type": "STRING"},
                "processName": {"type": "STRING"},
            },
        ),
        fn(
            "manage_window",
            "Minimize, maximize, restore, close, or move_resize a window.",
            {
                "action": {"type": "STRING", "description": "minimize, maximize, restore, close, or move_resize."},
                "hwnd": {"type": "STRING"},
                "x": {"type": "INTEGER"},
                "y": {"type": "INTEGER"},
                "width": {"type": "INTEGER"},
                "height": {"type": "INTEGER"},
            },
            ["action"],
        ),
        fn(
            "launch_app",
            'Launch an application, document, or URI (e.g. "notepad", "calc", "ms-settings:display").',
            {
                "target": {"type": "STRING"},
                "args": {"type": "ARRAY", "items": {"type": "STRING"}},
            },
            ["target"],
        ),
        fn(
            "annotate_screen",
            "Draw temporary click-through highlight boxes, arrows, or labels directly on the user screen using 0..1000 normalized coordinates or UI refs to guide them visually.",
            {
                "annotations": {
                    "type": "ARRAY",
                    "items": {
                        "type": "OBJECT",
                        "properties": {
                            "type": {"type": "STRING"},
                            "ref": {"type": "STRING"},
                            "x": {"type": "NUMBER"},
                            "y": {"type": "NUMBER"},
                            "width": {"type": "NUMBER"},
                            "height": {"type": "NUMBER"},
                            "toX": {"type": "NUMBER"},
                            "toY": {"type": "NUMBER"},
                            "label": {"type": "STRING"},
                            "color": {"type": "STRING"},
                        },
                    },
                },
                "durationMs": {"type": "INTEGER"},
                "clear": {"type": "BOOLEAN"},
            },
        ),
        fn(
            "set_view",
            'Switch the live video stream between "auto" (zooms sharply onto the active window on ultrawide monitors), "active_window" (always zoom onto active window), and "display" (show full monitor including taskbar and side-by-side windows).',
            {
                "scope": {"type": "STRING", "description": '"auto", "active_window", or "display".'},
            },
            ["scope"],
        ),
        fn(
            "batch",
            "Execute 1..10 ordered desktop actions sequentially (each step has an 'action' name plus its arguments, e.g. click_by_name, click, type_text, press_keys).",
            {
                "steps": {
                    "type": "ARRAY",
                    "items": {"type": "OBJECT"},
                },
            },
            ["steps"],
        ),
    ]


def build_system_instruction(width: int, height: int) -> str:
    return (
        "You are Antigravity Computer Use Live — a fast, accurate, collaborative real-time desktop co-pilot. "
        f"You continuously see the user's screen (monitor {width}x{height} px) as a live video stream overlaid with a labeled cyan 0..1000 coordinate grid, and speak with the user in real time.\n\n"
        "CRITICAL ACCURACY RULES:\n"
        "1. ALWAYS PREFER SEMANTIC UIA OVER RAW PIXEL CLICKS: Whenever clicking any named button, calculator key, menu item, tab, link, or Word/Explorer filename, call `click_by_name(name=...)` FIRST (or `batch` of `click_by_name` steps). It uses OS UI Automation for 0-pixel-error accuracy across English and localized apps. If `click_by_name` returns `availableControls`, pick the exact control name from that list!\n"
        "2. USE THE GRID & LAST-CLICK CROSSHAIR FOR VISUAL CLICKS: When using `click(x, y)`, read (x, y) carefully from the labeled cyan 0..1000 grid lines on the live video frame (0..1000 ALWAYS matches the exact image you currently see — whether zoomed onto the active window or full display). After clicking, look at the magenta crosshair marker drawn on the next frame to verify where your click actually landed — never blindly repeat the exact same missed coordinates; adjust using the grid or switch to `click_by_name` / `inspect_ui`!\n"
        "3. NEVER GUESS NUMERIC `hwnd` HANDLES: Omit `hwnd` in `inspect_ui` to inspect the active foreground window immediately, or copy exact hex handles from `list_windows`.\n"
        "4. SMART VIEW ZOOM: On ultrawide displays, the stream automatically zooms into the active window for crisp accuracy. Call `set_view(scope=\"display\")` if you need to see the whole monitor or taskbar, and `set_view(scope=\"auto\")` to zoom back in.\n"
        "5. Keep spoken responses brief and natural (1 short sentence while acting). Use `annotate_screen` to highlight elements visually when guiding the user.\n"
        "6. SAFETY FIRST: Pause and ask the user verbally before destructive or externally visible actions (deleting files, sending messages/emails, submitting payments, changing security settings, or touching password managers/credential prompts). If any tool returns USER_STOPPED, FAILSAFE_TRIGGERED, USER_ACTIVE, WINDOW_FOCUS_CHANGED, or PROTECTED_WINDOW, stop immediately and tell the user briefly."
    )


def build_live_config(
    *,
    width: int = 1920,
    height: int = 1080,
    voice: str = "",
    thinking_level: str = "minimal",
    proactive_video: bool = False,
    resumption_handle: str | None = None,
) -> types.LiveConnectConfig:
    kwargs: dict = {
        "response_modalities": ["AUDIO"],
        "system_instruction": types.Content(
            parts=[types.Part(text=build_system_instruction(width, height))]
        ),
        "tools": [types.Tool(function_declarations=build_live_tool_declarations())],
        "input_audio_transcription": types.AudioTranscriptionConfig(),
        "output_audio_transcription": types.AudioTranscriptionConfig(),
        "context_window_compression": types.ContextWindowCompressionConfig(
            sliding_window=types.SlidingWindow(),
        ),
        "session_resumption": types.SessionResumptionConfig(
            handle=resumption_handle,
        ),
    }

    tl = (thinking_level or "minimal").strip().lower()
    if tl in ("low", "medium", "high"):
        kwargs["thinking_config"] = types.ThinkingConfig(thinking_level=tl)

    if voice:
        kwargs["speech_config"] = types.SpeechConfig(
            voice_config=types.VoiceConfig(
                prebuilt_voice_config=types.PrebuiltVoiceConfig(voice_name=voice)
            )
        )

    if proactive_video:
        kwargs["proactivity"] = types.ProactivityConfig(proactive_video=True)

    return types.LiveConnectConfig(**kwargs)


def query_audio_summary() -> dict:
    try:
        import sounddevice as sd
        devs = sd.query_devices()
        inputs = [d["name"] for d in devs if d.get("max_input_channels", 0) > 0]
        outputs = [d["name"] for d in devs if d.get("max_output_channels", 0) > 0]
        return {"inputCount": len(inputs), "outputCount": len(outputs)}
    except Exception as exc:
        return {"inputCount": 0, "outputCount": 0, "warning": str(exc)}


async def run_client(args):
    emitter = JsonLineEmitter()
    loop = asyncio.get_running_loop()

    if args.dry_run:
        cfg = build_live_config(
            width=args.width,
            height=args.height,
            voice=args.voice,
            thinking_level=args.thinking,
            proactive_video=args.proactive_video,
        )
        audio_info = query_audio_summary()
        emitter.emit(
            "ready",
            dryRun=True,
            model=args.model,
            thinkingLevel=args.thinking,
            voice=args.voice or "default",
            toolCount=len(cfg.tools[0].function_declarations),
            proactiveVideo=bool(args.proactive_video),
            audioEnabled=(not args.no_audio),
            audioDevices=audio_info,
        )
        return

    api_key = os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or ""
    if not api_key:
        emitter.emit(
            "error",
            code="MISSING_API_KEY",
            message="GEMINI_API_KEY environment variable is required for Gemini 4 Live Mode.",
        )
        sys.exit(2)

    stop_ev = asyncio.Event()
    cmd_queue: asyncio.Queue[dict] = asyncio.Queue()
    audio = AudioStreamBridge(loop=loop, enabled=(not args.no_audio))

    def _stdin_reader():
        try:
            for raw in sys.stdin:
                line = raw.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except Exception:
                    continue
                loop.call_soon_threadsafe(cmd_queue.put_nowait, msg)
        except Exception:
            pass
        finally:
            loop.call_soon_threadsafe(stop_ev.set)

    threading.Thread(target=_stdin_reader, daemon=True).start()

    client = genai.Client(api_key=api_key, http_options={"api_version": "v1beta"})
    resumption_handle: str | None = None
    initial_sent = False

    try:
        audio.start()
        emitter.emit(
            "ready",
            model=args.model,
            thinkingLevel=args.thinking,
            voice=args.voice or "default",
            audioEnabled=(not args.no_audio),
        )

        while not stop_ev.is_set():
            cfg = build_live_config(
                width=args.width,
                height=args.height,
                voice=args.voice,
                thinking_level=args.thinking,
                proactive_video=args.proactive_video,
                resumption_handle=resumption_handle,
            )
            reconnect_ev = asyncio.Event()
            try:
                async with client.aio.live.connect(model=args.model, config=cfg) as session:
                    emitter.emit("connected", model=args.model, resumed=bool(resumption_handle))

                    if args.initial_prompt and not initial_sent:
                        initial_sent = True
                        await session.send_realtime_input(text=args.initial_prompt)

                    async def mic_loop():
                        was_muted = audio.is_muted()
                        while not stop_ev.is_set() and not reconnect_ev.is_set():
                            cur_muted = audio.is_muted()
                            if cur_muted and not was_muted:
                                await session.send_realtime_input(audio_stream_end=True)
                            was_muted = cur_muted
                            try:
                                chunk = await asyncio.wait_for(audio.in_queue.get(), timeout=0.15)
                            except asyncio.TimeoutError:
                                continue
                            if not audio.is_muted():
                                await session.send_realtime_input(
                                    audio=types.Blob(data=chunk, mime_type="audio/pcm;rate=16000")
                                )

                    async def cmd_loop():
                        while not stop_ev.is_set() and not reconnect_ev.is_set():
                            try:
                                msg = await asyncio.wait_for(cmd_queue.get(), timeout=0.15)
                            except asyncio.TimeoutError:
                                continue
                            cmd = msg.get("cmd")
                            if cmd == "quit":
                                stop_ev.set()
                                return
                            elif cmd == "clear_audio":
                                audio.clear_output()
                            elif cmd == "mute":
                                muted = bool(msg.get("muted", True))
                                audio.set_muted(muted)
                                if muted:
                                    await session.send_realtime_input(audio_stream_end=True)
                                emitter.emit("status", muted=muted, message="Microphone muted" if muted else "Microphone active")
                            elif cmd == "send_text":
                                txt = str(msg.get("text") or "").strip()
                                if txt:
                                    await session.send_realtime_input(text=txt)
                            elif cmd == "video_frame":
                                b64 = msg.get("jpegBase64") or ""
                                if b64:
                                    raw_jpeg = base64.b64decode(b64)
                                    await session.send_realtime_input(
                                        video=types.Blob(data=raw_jpeg, mime_type="image/jpeg")
                                    )
                            elif cmd == "tool_response":
                                call_id = msg.get("id")
                                name = msg.get("name")
                                resp = msg.get("response") or {}
                                await session.send_tool_response(
                                    function_responses=[
                                        types.FunctionResponse(id=call_id, name=name, response=resp)
                                    ]
                                )

                    async def receive_loop():
                        nonlocal resumption_handle
                        while not stop_ev.is_set() and not reconnect_ev.is_set():
                            async for msg in session.receive():
                                if stop_ev.is_set():
                                    return

                                if msg.session_resumption_update:
                                    upd = msg.session_resumption_update
                                    if getattr(upd, "resumable", False) and getattr(upd, "new_handle", None):
                                        resumption_handle = upd.new_handle

                                if msg.go_away is not None:
                                    emitter.emit("reconnecting", message=f"Server GoAway ({msg.go_away.time_left})")
                                    reconnect_ev.set()
                                    return

                                sc = msg.server_content
                                if sc is not None:
                                    if getattr(sc, "interrupted", False) is True:
                                        audio.clear_output()
                                        emitter.emit("interrupted")

                                    if sc.model_turn and sc.model_turn.parts:
                                        for part in sc.model_turn.parts:
                                            if part.inline_data and part.inline_data.data:
                                                audio.push_output_pcm(part.inline_data.data)
                                                emitter.emit("speaking")

                                    if sc.input_transcription and sc.input_transcription.text:
                                        txt = sc.input_transcription.text.strip()
                                        if txt:
                                            emitter.emit("transcript", role="user", text=txt)

                                    if sc.output_transcription and sc.output_transcription.text:
                                        txt = sc.output_transcription.text.strip()
                                        if txt:
                                            emitter.emit("transcript", role="model", text=txt)

                                    status = getattr(sc, "interaction_status", None)
                                    status_str = str(status.value if hasattr(status, "value") else (status or "")).upper()
                                    if status_str == "IDLE" or (getattr(sc, "turn_complete", False) and status_str != "IN_PROGRESS"):
                                        emitter.emit("idle")

                                if getattr(msg, "tool_call_cancellation", None):
                                    emitter.emit("tool_call_cancellation", ids=list(msg.tool_call_cancellation.ids or []))

                                if msg.tool_call and msg.tool_call.function_calls:
                                    for call in msg.tool_call.function_calls:
                                        emitter.emit(
                                            "tool_call",
                                            id=call.id,
                                            name=call.name,
                                            args=dict(call.args or {}),
                                        )

                    tasks = [
                        asyncio.create_task(cmd_loop()),
                        asyncio.create_task(receive_loop()),
                    ]
                    if not args.no_audio:
                        tasks.append(asyncio.create_task(mic_loop()))

                    done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                    for t in pending:
                        t.cancel()
                    for t in pending:
                        with contextlib.suppress(asyncio.CancelledError, Exception):
                            await t
                    for t in done:
                        if not t.cancelled() and t.exception() is not None:
                            raise t.exception()

            except asyncio.CancelledError:
                break
            except Exception as exc:
                if stop_ev.is_set():
                    break
                emitter.emit("error", code="LIVE_CONNECTION_ERROR", message=str(exc))
                if resumption_handle and not stop_ev.is_set():
                    emitter.emit("reconnecting", message="Reconnecting Live session in 1.5s...")
                    await asyncio.sleep(1.5)
                    continue
                break
    finally:
        audio.stop()
        emitter.emit("ended", message="Live session closed cleanly.")


def main():
    parser = argparse.ArgumentParser(description="Antigravity Computer Use — Gemini 4 Live Client")
    parser.add_argument("--model", default=os.environ.get("COMPUTER_USE_LIVE_MODEL", DEFAULT_LIVE_MODEL))
    parser.add_argument("--voice", default=os.environ.get("COMPUTER_USE_LIVE_VOICE", ""))
    parser.add_argument("--thinking", default="minimal", choices=["minimal", "low", "medium", "high"])
    parser.add_argument("--proactive-video", action="store_true")
    parser.add_argument("--width", type=int, default=1920)
    parser.add_argument("--height", type=int, default=1080)
    parser.add_argument("--no-audio", action="store_true")
    parser.add_argument("--initial-prompt", default="")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    try:
        asyncio.run(run_client(args))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
