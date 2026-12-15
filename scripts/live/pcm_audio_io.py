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
import struct
import sys
import threading

import sounddevice as sd

IN_RATE = 16000
IN_FRAMES = 1600   # 100ms chunks (3,200 bytes)
OUT_RATE = 24000
OUT_FRAMES = 1200  # 50ms chunks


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
    stop_event = threading.Event()
    stdout_bin = sys.stdout.buffer
    stdin_bin = sys.stdin.buffer
    stdout_lock = threading.Lock()

    def in_cb(indata, frames, time_info, status):
        if muted[0] or stop_event.is_set():
            return
        raw = bytes(indata)
        with stdout_lock:
            try:
                stdout_bin.write(raw)
                stdout_bin.flush()
            except Exception:
                stop_event.set()

    def out_cb(outdata, frames, time_info, status):
        needed = frames * 2
        with out_lock:
            avail = min(needed, len(out_buf))
            if avail > 0:
                outdata[:avail] = out_buf[:avail]
                del out_buf[:avail]
            if avail < needed:
                outdata[avail:needed] = b"\x00" * (needed - avail)

    def stdin_loop():
        try:
            while not stop_event.is_set():
                hdr = _read_exact(stdin_bin, 5)
                if len(hdr) < 5:
                    break
                tag = hdr[0:1]
                length = struct.unpack("<I", hdr[1:5])[0]
                payload = _read_exact(stdin_bin, length) if length > 0 else b""
                if length > 0 and len(payload) < length:
                    break

                if tag == b"A":
                    with out_lock:
                        if len(out_buf) > 288000:
                            del out_buf[: len(out_buf) - 144000]
                        out_buf.extend(payload)
                elif tag == b"C":
                    with out_lock:
                        out_buf.clear()
                elif tag == b"M":
                    muted[0] = bool(payload and payload[0] != 0)
                elif tag == b"Q":
                    break
        except Exception:
            pass
        finally:
            stop_event.set()

    in_stream = sd.RawInputStream(
        samplerate=IN_RATE,
        channels=1,
        dtype="int16",
        blocksize=IN_FRAMES,
        callback=in_cb,
    )
    out_stream = sd.RawOutputStream(
        samplerate=OUT_RATE,
        channels=1,
        dtype="int16",
        blocksize=OUT_FRAMES,
        callback=out_cb,
    )

    reader = threading.Thread(target=stdin_loop, daemon=True)
    in_stream.start()
    out_stream.start()
    reader.start()
    sys.stderr.write("AUDIO_READY\n")
    sys.stderr.flush()

    try:
        while not stop_event.is_set():
            stop_event.wait(0.2)
    except KeyboardInterrupt:
        pass
    finally:
        stop_event.set()
        for st in (in_stream, out_stream):
            try:
                st.stop()
                st.close()
            except Exception:
                pass


if __name__ == "__main__":
    if "--probe" in sys.argv:
        probe_devices()
    else:
        run_pipe()
