# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "sounddevice>=0.5.0",
# ]
# ///
"""
Local PCM Audio I/O Pipe (PortAudio via sounddevice).

Streams 16kHz 16-bit mono PCM from the default microphone to stdout, and plays
24kHz 16-bit mono PCM frames received on stdin with immediate clear/mute controls.
Pure local audio I/O only (zero network, zero desktop/input APIs).
"""

import json
import math
import queue
import struct
import sys
import threading
import time

import sounddevice as sd

IN_RATE = 16000
IN_FRAMES = 1600   # 100ms chunks (3,200 bytes)
OUT_RATE = 24000
OUT_FRAMES = 1200  # 50ms chunks
MAX_FRAME_BYTES = 1_048_576  # 1 MB cap on single framed stdin command
MAX_OUT_BUF_BYTES = 288_000  # ~6 seconds at 24kHz mono 16-bit PCM


def _chunk_rms(raw: bytes) -> float:
    n_samples = len(raw) // 2
    if n_samples <= 0:
        return 0.0
    step = 4
    total = 0.0
    count = 0
    for off in range(0, n_samples * 2, step * 2):
        sample = struct.unpack_from("<h", raw, off)[0]
        total += sample * sample
        count += 1
    return math.sqrt(total / count) if count > 0 else 0.0


def probe_devices():
    devs = sd.query_devices()
    ins = [d["name"] for d in devs if d.get("max_input_channels", 0) > 0]
    outs = [d["name"] for d in devs if d.get("max_output_channels", 0) > 0]
    sys.stdout.write(json.dumps({"ok": True, "inputCount": len(ins), "outputCount": len(outs)}) + "\n")
    sys.stdout.flush()


def _read_exact(stream, n: int) -> bytes:
    chunks = []
    remaining = n
    while remaining > 0:
        part = stream.read(remaining)
        if not part:
            return b""
        chunks.append(part)
        remaining -= len(part)
    return b"".join(chunks)


def run_pipe():
    out_buf = bytearray()
    out_lock = threading.Lock()
    muted = [False]
    speaking_until = [0.0]
    out_rms_level = [0.0]
    clear_gen = [0]
    stop_event = threading.Event()
    mic_queue: queue.Queue[bytes] = queue.Queue(maxsize=32)
    stdout_bin = sys.stdout.buffer
    stdin_bin = sys.stdin.buffer

    def in_cb(indata, frames, time_info, status):
        if muted[0] or stop_event.is_set():
            return
        raw = bytes(indata)
        # Soft acoustic echo gate: suppress low-level speaker bleed while the AI
        # is speaking so it never hears its own voice and repeats itself, while
        # still letting loud direct user barge-in speech pass through cleanly.
        with out_lock:
            sp_until = speaking_until[0]
            rms_lvl = out_rms_level[0]
        if time.monotonic() < sp_until:
            in_rms = _chunk_rms(raw)
            gate = max(900.0, rms_lvl * 0.45)
            if in_rms < gate:
                raw = b"\x00" * len(raw)
        # Never block inside the PortAudio real-time callback — push to a bounded queue.
        try:
            mic_queue.put_nowait(raw)
        except queue.Full:
            try:
                mic_queue.get_nowait()
            except queue.Empty:
                pass
            try:
                mic_queue.put_nowait(raw)
            except queue.Full:
                pass

    def stdout_writer():
        try:
            while not stop_event.is_set():
                try:
                    raw = mic_queue.get(timeout=0.1)
                except queue.Empty:
                    continue
                if stop_event.is_set():
                    break
                stdout_bin.write(raw)
                stdout_bin.flush()
        except Exception:
            stop_event.set()

    def out_cb(outdata, frames, time_info, status):
        needed = frames * 2
        chunk = None
        with out_lock:
            gen_snapshot = clear_gen[0]
            avail = min(needed, len(out_buf))
            if avail > 0:
                chunk = bytes(out_buf[:avail])
                outdata[:avail] = chunk
                del out_buf[:avail]
            if avail < needed:
                outdata[avail:needed] = b"\x00" * (needed - avail)
        rms = _chunk_rms(chunk) if chunk else 0.0
        with out_lock:
            if clear_gen[0] != gen_snapshot:
                return
            if chunk and rms > 120.0:
                speaking_until[0] = time.monotonic() + 0.15
                out_rms_level[0] = max(rms, out_rms_level[0] * 0.7)
            elif chunk:
                out_rms_level[0] *= 0.7
            else:
                out_rms_level[0] *= 0.6

    def stdin_loop():
        try:
            while not stop_event.is_set():
                hdr = _read_exact(stdin_bin, 5)
                if len(hdr) < 5:
                    break
                tag = hdr[0:1]
                if tag not in (b"A", b"C", b"M", b"Q"):
                    break
                length = struct.unpack("<I", hdr[1:5])[0]
                if length > MAX_FRAME_BYTES:
                    break
                payload = _read_exact(stdin_bin, length) if length > 0 else b""
                if length > 0 and len(payload) < length:
                    break

                if tag == b"A":
                    even_len = len(payload) & ~1
                    if even_len > 0:
                        with out_lock:
                            out_buf.extend(payload[:even_len])
                            if len(out_buf) > MAX_OUT_BUF_BYTES:
                                trim = (len(out_buf) - (MAX_OUT_BUF_BYTES // 2)) & ~1
                                if trim > 0:
                                    del out_buf[:trim]
                elif tag == b"C":
                    with out_lock:
                        out_buf.clear()
                        clear_gen[0] += 1
                        speaking_until[0] = 0.0
                        out_rms_level[0] = 0.0
                elif tag == b"M":
                    muted[0] = bool(payload and payload[0] != 0)
                elif tag == b"Q":
                    break
        except Exception:
            pass
        finally:
            stop_event.set()

    streams = []
    try:
        in_stream = sd.RawInputStream(
            samplerate=IN_RATE,
            channels=1,
            dtype="int16",
            blocksize=IN_FRAMES,
            callback=in_cb,
        )
        streams.append(in_stream)
        out_stream = sd.RawOutputStream(
            samplerate=OUT_RATE,
            channels=1,
            dtype="int16",
            blocksize=OUT_FRAMES,
            callback=out_cb,
        )
        streams.append(out_stream)

        writer = threading.Thread(target=stdout_writer, daemon=True)
        reader = threading.Thread(target=stdin_loop, daemon=True)
        in_stream.start()
        out_stream.start()
        writer.start()
        reader.start()
        sys.stderr.write("AUDIO_READY\n")
        sys.stderr.flush()

        while not stop_event.is_set():
            stop_event.wait(0.2)
    except KeyboardInterrupt:
        pass
    finally:
        stop_event.set()
        for st in streams:
            try:
                st.abort()
            except Exception:
                pass
            try:
                st.close()
            except Exception:
                pass


if __name__ == "__main__":
    if "--probe" in sys.argv:
        probe_devices()
    else:
        run_pipe()
