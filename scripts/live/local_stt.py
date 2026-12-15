# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "faster-whisper>=1.1.0",
#   "numpy>=1.26.0",
# ]
# ///
"""
Local Speech-to-Text Worker (faster-whisper via CTranslate2).

Persistent NDJSON stdin/stdout worker that loads a compact Whisper model once
(auto-selecting CUDA float16 when GPU runtime libraries are present, or fast
CPU int8 otherwise) and transcribes 16kHz 16-bit mono PCM utterances in ~150-350ms
for zero-cloud-token local intent gating.
"""

import base64
import json
import os
import sys
import time

# Isolate NDJSON protocol stdout from any third-party library or model download prints.
_OUT = sys.stdout
if hasattr(_OUT, "reconfigure"):
    _OUT.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stdin, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8", errors="replace")
sys.stdout = sys.stderr

import numpy as np

ALLOWED_WHISPER_MODELS = {
    "tiny",
    "tiny.en",
    "base",
    "base.en",
    "small",
    "small.en",
    "medium",
    "medium.en",
    "large-v2",
    "large-v3",
    "large-v3-turbo",
    "distil-small.en",
    "distil-medium.en",
    "distil-large-v3",
}


def _resolve_model_size() -> str:
    raw = str(os.environ.get("COMPUTER_USE_WHISPER_MODEL", "base")).strip().lower()
    return raw if raw in ALLOWED_WHISPER_MODELS else "base"


def _emit(obj: dict):
    _OUT.write(json.dumps(obj, ensure_ascii=False) + "\n")
    _OUT.flush()


def _detect_device() -> tuple[str, str]:
    pref = str(os.environ.get("COMPUTER_USE_WHISPER_DEVICE", "auto")).strip().lower()
    if pref == "cpu":
        return ("cpu", "int8")
    if pref == "cuda":
        return ("cuda", "float16")
    try:
        import ctranslate2
        if ctranslate2.get_cuda_device_count() > 0:
            return ("cuda", "float16")
    except Exception:
        pass
    return ("cpu", "int8")


def _load_model(model_size: str):
    from faster_whisper import WhisperModel

    dev, compute = _detect_device()
    if dev == "cuda":
        try:
            model = WhisperModel(model_size, device="cuda", compute_type=compute)
            # Smoke-test CUDA cuBLAS/cuDNN availability on 0.2s of silence so missing
            # Windows CUDA 12 DLLs fall back cleanly to fast CPU int8 right at startup.
            silent = np.zeros(3200, dtype=np.float32)
            segs, _ = model.transcribe(silent, beam_size=1, vad_filter=False)
            list(segs)
            return model, "cuda", compute
        except Exception:
            pass

    threads = max(2, min(8, (os.cpu_count() or 4) // 2))
    model = WhisperModel(model_size, device="cpu", compute_type="int8", cpu_threads=threads)
    return model, "cpu", "int8"


def probe():
    dev, compute = _detect_device()
    model_size = _resolve_model_size()
    try:
        import faster_whisper  # noqa: F401
        _emit({
            "ok": True,
            "available": True,
            "model": model_size,
            "preferredDevice": dev,
            "computeType": compute,
        })
    except Exception as exc:
        _emit({"ok": False, "available": False, "error": str(exc)})


def run_worker():
    model_size = _resolve_model_size()
    t0 = time.monotonic()
    try:
        model, device, compute = _load_model(model_size)
    except Exception as exc:
        _emit({"ready": False, "ok": False, "error": str(exc)})
        sys.exit(1)

    _emit({
        "ready": True,
        "ok": True,
        "model": model_size,
        "device": device,
        "computeType": compute,
        "loadMs": round((time.monotonic() - t0) * 1000),
    })

    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            cmd = req.get("cmd", "transcribe")
            if cmd == "quit":
                _emit({"id": req_id, "ok": True, "bye": True})
                break

            pcm_b64 = req.get("pcmBase64") or ""
            lang = req.get("language") or None
            if not pcm_b64:
                _emit({"id": req_id, "ok": True, "text": "", "language": None, "durationMs": 0})
                continue

            pcm_bytes = base64.b64decode(pcm_b64)
            even_len = len(pcm_bytes) & ~1
            if even_len < 3200:  # < 100ms at 16kHz 16-bit mono
                _emit({"id": req_id, "ok": True, "text": "", "language": None, "durationMs": 0})
                continue
            audio = np.frombuffer(pcm_bytes[:even_len], dtype=np.int16).astype(np.float32) / 32768.0

            ts = time.monotonic()
            segments, info = model.transcribe(
                audio,
                language=lang,
                beam_size=1,
                best_of=1,
                temperature=0.0,
                condition_on_previous_text=False,
                vad_filter=False,
                without_timestamps=True,
            )
            parts = []
            for seg in segments:
                txt = (seg.text or "").strip()
                if txt:
                    parts.append(txt)
            transcript = " ".join(parts).strip()
            _emit({
                "id": req_id,
                "ok": True,
                "text": transcript,
                "language": getattr(info, "language", None),
                "languageProb": round(float(getattr(info, "language_probability", 0.0)), 3),
                "durationMs": round((time.monotonic() - ts) * 1000),
            })
        except Exception as exc:
            _emit({"id": req_id, "ok": False, "error": str(exc)})


if __name__ == "__main__":
    if "--probe" in sys.argv:
        probe()
    else:
        run_worker()
