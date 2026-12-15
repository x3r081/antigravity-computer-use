"""
Antigravity Computer Use — Visual Overlay for Windows.

Runs Tkinter cleanly on its own process's main thread (zero Tcl threading issues,
zero interference with COM/UIAutomation) and renders:

  1. Subtle 4-edge glowing border frame around the primary monitor
     (cyan = active, emerald = background UIA, amber = yielding to user, red = stopped).
  2. Top-center floating control pill with live status text and a clickable
     red "Stop" button (toggles to green "Resume").
  3. Artificial AI mouse pointer (glowing arrow + "AI" pill badge) that glides
     smoothly to the agent's target without intercepting clicks or stealing focus.
  4. Animated click ripple ring at every click or UI Automation action.

Decorative windows use WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE |
WS_EX_TOOLWINDOW | WS_EX_TOPMOST and SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)
so they never block user input or pollute agent screenshots.
"""

import ctypes
import ctypes.wintypes as wt
import json
import math
import os
import queue
import re
import subprocess
import sys
import threading
import time

GWL_EXSTYLE = -20
WS_EX_LAYERED = 0x00080000
WS_EX_TRANSPARENT = 0x00000020
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_NOACTIVATE = 0x08000000
WS_EX_TOPMOST = 0x00000008
SWP_NOSIZE = 0x0001
SWP_NOMOVE = 0x0002
SWP_NOZORDER = 0x0004
SWP_NOACTIVATE = 0x0010
SWP_FRAMECHANGED = 0x0020
WDA_EXCLUDEFROMCAPTURE = 0x00000011

_HEX_COLOR_RE = re.compile(r"^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$")


def _safe_int(val, default: int = 0) -> int:
    if val is None or isinstance(val, bool):
        return default
    try:
        return int(round(float(val)))
    except Exception:
        return default


def _safe_float(val, default: float = 0.0) -> float:
    if val is None or isinstance(val, bool):
        return default
    try:
        f = float(val)
        return f if math.isfinite(f) else default
    except Exception:
        return default

CHROMA_KEY = "#010203"

THEME_ACTIVE = "#38BDF8"   # Sky cyan
THEME_INVOKE = "#10B981"   # Emerald (background UIA)
THEME_YIELD = "#F59E0B"    # Amber (yielding to user)
THEME_STOPPED = "#EF4444"  # Red (stopped by user)
THEME_SPEAKING = "#A855F7" # Violet (Live Mode AI speaking)
PILL_BG = "#0F172A"
PILL_TEXT = "#F8FAFC"


# =============================================================================
# Parent-Side Client (used inside windows_worker.py)
# =============================================================================
class OverlayClient:
    """Spawns and communicates with the isolated Tkinter overlay subprocess."""

    def __init__(
        self,
        enabled: bool = True,
        exclude_from_capture: bool = True,
        live_mode: bool = False,
        on_event=None,
    ):
        self.enabled = bool(enabled)
        self.exclude_from_capture = bool(exclude_from_capture)
        self.live_mode = bool(live_mode)
        self._on_event = on_event
        self._proc = None
        self._reader_thread = None
        self._lock = threading.RLock()
        self._visible = False
        self._user_stopped = False
        self._muted = False
        self._talkback_mode = "full"
        self._end_requested = False
        self._stop_reason = None
        self._mode = "active"
        self._status_text = "Computer Use • Live" if live_mode else "Computer Use • Active"
        self._ai_pos = (0, 0)
        self._agent_mouse_depth = 0
        self._agent_kb_depth = 0
        self._mouse_grace_until = 0.0
        self._input_grace_until = 0.0
        self._last_user_move_ts = 0.0
        self._last_user_activity_ts = 0.0
        self._overlay_pid = 0

    def is_running(self) -> bool:
        with self._lock:
            return bool(self.enabled and self._proc is not None and self._proc.poll() is None)

    def start(self, monitor_bounds: dict | None = None, virtual_bounds: dict | None = None):
        if not self.enabled:
            return
        with self._lock:
            if self._proc and self._proc.poll() is None:
                already_running = True
            else:
                already_running = False
                bounds = monitor_bounds or {"x": 0, "y": 0, "width": 1920, "height": 1080}
                vbounds = virtual_bounds or bounds
                args = [
                    sys.executable,
                    "-u",
                    os.path.abspath(__file__),
                    json.dumps({
                        "bounds": bounds,
                        "virtualBounds": vbounds,
                        "excludeFromCapture": self.exclude_from_capture,
                        "liveMode": self.live_mode,
                    }),
                ]
                creationflags = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW
                try:
                    self._proc = subprocess.Popen(
                        args,
                        stdin=subprocess.PIPE,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.DEVNULL,
                        text=True,
                        encoding="utf-8",
                        creationflags=creationflags,
                    )
                    self._overlay_pid = self._proc.pid
                    self._visible = True
                    self._reader_thread = threading.Thread(target=self._read_events, args=(self._proc,), daemon=True)
                    self._reader_thread.start()
                except Exception:
                    self._proc = None
                    self._overlay_pid = 0
                    self.enabled = False
        if already_running:
            self.show()

    def _read_events(self, proc=None):
        proc = proc or self._proc
        if not proc or not proc.stdout:
            return
        try:
            for raw in proc.stdout:
                line = raw.strip()
                if not line:
                    continue
                try:
                    ev = json.loads(line)
                except Exception:
                    continue
                etype = ev.get("event")
                if etype == "stopped":
                    with self._lock:
                        self._user_stopped = True
                        self._mode = "stopped"
                        self._stop_reason = ev.get("reason") or "Stopped manually via top control bar"
                        self._status_text = "Computer Use • STOPPED"
                elif etype == "resumed":
                    with self._lock:
                        self._user_stopped = False
                        self._mode = "active"
                        self._stop_reason = None
                        self._status_text = "Computer Use • Active"
                elif etype == "user_mouse_moved":
                    now = time.monotonic()
                    with self._lock:
                        if self._agent_mouse_depth == 0 and now >= self._mouse_grace_until:
                            self._last_user_move_ts = now
                            self._last_user_activity_ts = now
                elif etype == "user_input_active":
                    now = time.monotonic()
                    with self._lock:
                        if (
                            self._agent_mouse_depth == 0
                            and self._agent_kb_depth == 0
                            and now >= self._input_grace_until
                        ):
                            self._last_user_activity_ts = now
                elif etype == "mute_toggled":
                    with self._lock:
                        self._muted = bool(ev.get("muted", False))
                elif etype == "talkback_changed":
                    with self._lock:
                        self._talkback_mode = str(ev.get("mode") or "full")
                elif etype == "end_session":
                    with self._lock:
                        self._end_requested = True
                        self._user_stopped = True
                        self._visible = False
                        self._mode = "stopped"
                        self._stop_reason = ev.get("reason") or "Stopped completely via top control bar"
                        self._status_text = "Computer Use • STOPPED"
                if self._on_event is not None and etype in ("stopped", "resumed", "mute_toggled", "talkback_changed", "end_session"):
                    try:
                        self._on_event(ev)
                    except Exception:
                        pass
        except Exception:
            pass

    def _send(self, payload: dict):
        with self._lock:
            proc = self._proc
            if not self.enabled or not proc or proc.poll() is not None or not proc.stdin:
                return
            try:
                proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
                proc.stdin.flush()
            except Exception:
                pass

    def close(self):
        with self._lock:
            proc = self._proc
            self._proc = None
            self._overlay_pid = 0
            self._visible = False
        if proc:
            if proc.poll() is None:
                try:
                    if proc.stdin:
                        proc.stdin.write(json.dumps({"cmd": "quit"}) + "\n")
                        proc.stdin.flush()
                        proc.stdin.close()
                    proc.wait(timeout=1.5)
                except Exception:
                    try:
                        proc.terminate()
                        proc.wait(timeout=1.0)
                    except Exception:
                        try:
                            proc.kill()
                        except Exception:
                            pass
            for stream in (proc.stdin, proc.stdout):
                if stream:
                    try:
                        stream.close()
                    except Exception:
                        pass

    def overlay_pid(self) -> int:
        return self._overlay_pid

    def is_user_stopped(self) -> bool:
        with self._lock:
            return self._user_stopped

    def is_muted(self) -> bool:
        with self._lock:
            return self._muted

    def is_end_requested(self) -> bool:
        with self._lock:
            return self._end_requested

    def set_muted(self, muted: bool):
        with self._lock:
            self._muted = bool(muted)
        self._send({"cmd": "muted", "muted": bool(muted)})

    def set_talkback_mode(self, mode: str):
        norm = str(mode or "full").strip().lower()
        if norm not in ("full", "questions_only", "off"):
            norm = "full"
        with self._lock:
            self._talkback_mode = norm
        self._send({"cmd": "talkback", "mode": norm})

    def set_live_mode(self, enabled: bool):
        with self._lock:
            self.live_mode = bool(enabled)
        self._send({"cmd": "live_mode", "enabled": bool(enabled)})

    def end_completely(self, reason: str = "Stopped completely via overlay control"):
        with self._lock:
            self._end_requested = True
            self._user_stopped = True
            self._visible = False
            self._mode = "stopped"
            self._stop_reason = reason
            self._status_text = "Computer Use • STOPPED"
        self._send({"cmd": "end_completely", "text": self._status_text})

    def set_user_stopped(self, stopped: bool, reason: str = "Stopped by user"):
        with self._lock:
            self._user_stopped = bool(stopped)
            if not stopped:
                self._end_requested = False
            self._stop_reason = reason if stopped else None
            self._mode = "stopped" if stopped else "active"
            self._status_text = "Computer Use • STOPPED" if stopped else "Computer Use • Active"
        self._send({"cmd": "state", "mode": "stopped" if stopped else "active", "text": self._status_text})

    def show(self):
        if not self.enabled:
            return
        with self._lock:
            self._visible = True
        self._send({"cmd": "visible", "show": True})

    def hide(self):
        if not self.enabled:
            return
        with self._lock:
            self._visible = False
        self._send({"cmd": "visible", "show": False})

    def set_status(self, text: str, mode: str = "active"):
        if not self.enabled:
            return
        with self._lock:
            if self._user_stopped:
                return
            self._mode = mode
            self._status_text = text
        self._send({"cmd": "state", "mode": mode, "text": text})

    def move_ai_cursor(self, x: int, y: int, label: str = ""):
        if not self.enabled:
            return
        with self._lock:
            self._ai_pos = (int(x), int(y))
        self._send({"cmd": "move_ai", "x": int(x), "y": int(y), "label": label})

    def show_click_ripple(self, x: int, y: int, kind: str = "left", label: str = ""):
        if not self.enabled:
            return
        with self._lock:
            self._ai_pos = (int(x), int(y))
        self._send({"cmd": "ripple", "x": int(x), "y": int(y), "kind": kind, "label": label})

    def set_annotations(self, annotations: list, duration_ms: int = 4000, clear: bool = False):
        if not self.enabled:
            return
        self._send({
            "cmd": "annotate",
            "annotations": list(annotations or []),
            "durationMs": int(duration_ms or 0),
            "clear": bool(clear),
        })

    def mark_agent_input_start(self, kind: str = "mouse"):
        with self._lock:
            if kind == "keyboard":
                self._agent_kb_depth += 1
            else:
                self._agent_mouse_depth += 1
            mouse_busy = self._agent_mouse_depth > 0
            kb_busy = self._agent_kb_depth > 0
        self._send({"cmd": "agent_input", "mouse": mouse_busy, "keyboard": kb_busy})

    def mark_agent_input_end(self, kind: str = "mouse"):
        now = time.monotonic()
        with self._lock:
            if kind == "keyboard":
                self._agent_kb_depth = max(0, self._agent_kb_depth - 1)
                self._input_grace_until = max(self._input_grace_until, now + 0.18)
            else:
                self._agent_mouse_depth = max(0, self._agent_mouse_depth - 1)
                self._mouse_grace_until = max(self._mouse_grace_until, now + 0.14)
                self._input_grace_until = max(self._input_grace_until, now + 0.18)
            mouse_busy = self._agent_mouse_depth > 0
            kb_busy = self._agent_kb_depth > 0
        self._send({"cmd": "agent_input", "mouse": mouse_busy, "keyboard": kb_busy})

    def ms_since_user_mouse_move(self) -> float:
        with self._lock:
            ts = self._last_user_move_ts
        if ts <= 0:
            return 1e9
        return (time.monotonic() - ts) * 1000.0

    def ms_since_user_activity(self) -> float:
        with self._lock:
            ts = self._last_user_activity_ts
        if ts <= 0:
            return 1e9
        return (time.monotonic() - ts) * 1000.0

    def get_state(self) -> dict:
        with self._lock:
            now = time.monotonic()
            move_ms = 1e9 if self._last_user_move_ts <= 0 else (now - self._last_user_move_ts) * 1000.0
            act_ms = 1e9 if self._last_user_activity_ts <= 0 else (now - self._last_user_activity_ts) * 1000.0
            return {
                "enabled": self.enabled,
                "running": bool(self._proc and self._proc.poll() is None),
                "visible": self._visible,
                "userStopped": self._user_stopped,
                "endRequested": self._end_requested,
                "muted": self._muted,
                "talkbackMode": self._talkback_mode,
                "liveMode": self.live_mode,
                "stopReason": self._stop_reason,
                "mode": self._mode,
                "statusText": self._status_text,
                "aiPointer": {"x": self._ai_pos[0], "y": self._ai_pos[1]},
                "stopHotkey": "Ctrl+Alt+Esc" if self.enabled else None,
                "msSinceUserMouseMove": round(move_ms),
                "msSinceUserActivity": round(act_ms),
            }


# =============================================================================
# Standalone Overlay Subprocess (Tkinter runs cleanly on its own main thread)
# =============================================================================
def _get_win32_hwnd(win) -> int:
    try:
        win.update_idletasks()
        frame = win.wm_frame()
        if frame:
            return int(frame, 16)
    except Exception:
        pass
    try:
        return int(win.winfo_id())
    except Exception:
        return 0


def _configure_hwnd(hwnd: int, click_through: bool = True, exclude_capture: bool = True, no_activate: bool = False):
    if not hwnd:
        return
    try:
        user32 = ctypes.windll.user32
        user32.GetWindowLongW.argtypes = [wt.HWND, ctypes.c_int]
        user32.GetWindowLongW.restype = ctypes.c_long
        user32.SetWindowLongW.argtypes = [wt.HWND, ctypes.c_int, ctypes.c_long]
        user32.SetWindowLongW.restype = ctypes.c_long
        user32.SetWindowPos.argtypes = [wt.HWND, wt.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.UINT]
        user32.SetWindowPos.restype = wt.BOOL
        user32.SetWindowDisplayAffinity.argtypes = [wt.HWND, wt.DWORD]
        user32.SetWindowDisplayAffinity.restype = wt.BOOL

        ex = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
        ex |= WS_EX_TOOLWINDOW | WS_EX_TOPMOST
        if click_through:
            ex |= WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE
        elif no_activate:
            ex |= WS_EX_NOACTIVATE
        user32.SetWindowLongW(hwnd, GWL_EXSTYLE, ex)
        user32.SetWindowPos(
            hwnd,
            None,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        )
        if exclude_capture:
            user32.SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)
    except Exception:
        pass


def _emit(obj: dict):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _run_overlay_process(cfg: dict):
    import tkinter as tk

    # Enable Per-Monitor V2 DPI awareness so overlay geometry matches physical monitor pixels.
    try:
        ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
    except Exception:
        try:
            ctypes.windll.shcore.SetProcessDpiAwareness(2)
        except Exception:
            pass

    bounds = cfg.get("bounds") or {}
    vbounds = cfg.get("virtualBounds") or bounds
    exclude_capture = bool(cfg.get("excludeFromCapture", True))
    live_mode = bool(cfg.get("liveMode", False))
    mx = _safe_int(bounds.get("x"), 0)
    my = _safe_int(bounds.get("y"), 0)
    mw = max(320, _safe_int(bounds.get("width"), 1920))
    mh = max(240, _safe_int(bounds.get("height"), 1080))
    vx = _safe_int(vbounds.get("x"), mx)
    vy = _safe_int(vbounds.get("y"), my)
    vw = max(mw, _safe_int(vbounds.get("width"), mw))
    vh = max(mh, _safe_int(vbounds.get("height"), mh))
    border_px = 4

    cmd_queue: queue.Queue = queue.Queue()

    def stdin_reader():
        try:
            for raw in sys.stdin:
                line = raw.strip()
                if not line:
                    continue
                try:
                    cmd_queue.put(json.loads(line))
                except Exception:
                    pass
        finally:
            cmd_queue.put({"cmd": "quit"})

    threading.Thread(target=stdin_reader, daemon=True).start()

    root = tk.Tk()
    root.withdraw()

    # 1. Subtle 4-edge glowing border around the monitor
    borders = []
    for geom in (
        f"{mw}x{border_px}+{mx}+{my}",
        f"{mw}x{border_px}+{mx}+{my + mh - border_px}",
        f"{border_px}x{mh}+{mx}+{my}",
        f"{border_px}x{mh}+{mx + mw - border_px}+{my}",
    ):
        w = tk.Toplevel(root)
        w.title("")
        w.overrideredirect(True)
        w.attributes("-topmost", True)
        w.attributes("-alpha", 0.65)
        w.configure(bg=THEME_ACTIVE)
        w.geometry(geom)
        _configure_hwnd(_get_win32_hwnd(w), click_through=True, exclude_capture=exclude_capture)
        borders.append(w)

    # 2. Top-center floating control pill with Pause/Resume, End (stop completely), and Live Mic toggle
    live_flag = [live_mode]
    pill_h = 40

    def _compute_bar_width() -> int:
        return 660 if live_flag[0] else 470

    pill_w = _compute_bar_width()
    pill_x = mx + (mw - pill_w) // 2
    pill_y = my + border_px + 6

    bar = tk.Toplevel(root)
    bar.title("")
    bar.overrideredirect(True)
    bar.attributes("-topmost", True)
    bar.attributes("-alpha", 0.95)
    bar.configure(bg=THEME_ACTIVE)
    bar.geometry(f"{pill_w}x{pill_h}+{pill_x}+{pill_y}")
    _configure_hwnd(_get_win32_hwnd(bar), click_through=False, exclude_capture=exclude_capture, no_activate=True)

    inner = tk.Frame(bar, bg=PILL_BG)
    inner.place(x=2, y=2, width=pill_w - 4, height=pill_h - 4)

    dot_canvas = tk.Canvas(inner, width=14, height=14, bg=PILL_BG, highlightthickness=0)
    dot_canvas.pack(side=tk.LEFT, padx=(10, 6))
    dot_id = dot_canvas.create_oval(2, 2, 12, 12, fill=THEME_ACTIVE, outline="")

    status_lbl = tk.Label(
        inner,
        text="Computer Use • Live" if live_mode else "Computer Use • Active",
        fg=PILL_TEXT,
        bg=PILL_BG,
        font=("Segoe UI", 9, "bold"),
        anchor="w",
    )
    status_lbl.pack(side=tk.LEFT, fill=tk.X, expand=True)

    state = {
        "stopped": False,
        "muted": False,
        "talkback": "full",
        "visible": True,
        "agent_mouse": False,
        "agent_kb": False,
        "mouse_grace_until": 0.0,
        "input_grace_until": 0.0,
        "last_cursor": None,
        "last_input_tick": None,
        "pulse": 0.0,
        "ai_x": float(mx + mw // 2),
        "ai_y": float(my + mh // 2),
        "tx": float(mx + mw // 2),
        "ty": float(my + mh // 2),
    }

    def apply_theme(mode: str, text: str):
        color = THEME_ACTIVE
        if mode == "stopped":
            color = THEME_STOPPED
        elif mode == "yield":
            color = THEME_YIELD
        elif mode == "invoke":
            color = THEME_INVOKE
        elif mode == "speaking":
            color = THEME_SPEAKING

        for bw in borders:
            bw.configure(bg=color)
        bar.configure(bg=color)
        dot_canvas.itemconfig(dot_id, fill=color)
        max_chars = 48 if live_flag[0] else 42
        status_lbl.configure(text=text[:max_chars])
        ptr_canvas.itemconfig(ptr_arrow, outline=color)
        ptr_canvas.itemconfig(ptr_badge_bg, outline=color)
        ptr_canvas.itemconfig(ptr_badge_txt, fill=color)

        if mode == "stopped":
            stop_btn.configure(text="▶  Resume", bg="#16A34A", activebackground="#15803D")
        else:
            stop_btn.configure(text="⏸  Pause", bg="#D97706", activebackground="#B45309")

    def on_stop_click():
        if state["stopped"]:
            state["stopped"] = False
            apply_theme("active", "Computer Use • Live" if live_flag[0] else "Computer Use • Active")
            _emit({"event": "resumed"})
        else:
            state["stopped"] = True
            apply_theme("stopped", "Computer Use • PAUSED")
            _emit({"event": "stopped", "reason": "Paused manually via top control bar"})

    def update_mute_btn():
        if state["muted"]:
            mute_btn.configure(text="Mic Off", bg="#475569", activebackground="#334155")
        else:
            mute_btn.configure(text="Mic On", bg="#0284C7", activebackground="#0369A1")

    def on_mute_click():
        state["muted"] = not state["muted"]
        update_mute_btn()
        _emit({"event": "mute_toggled", "muted": state["muted"]})

    def update_talkback_btn():
        tb = state["talkback"]
        if tb == "off":
            talkback_btn.configure(text="Talk: Off", bg="#475569", activebackground="#334155")
        elif tb == "questions_only":
            talkback_btn.configure(text="Talk: Q", bg="#0D9488", activebackground="#0F766E")
        else:
            talkback_btn.configure(text="Talk: On", bg="#7C3AED", activebackground="#6D28D9")

    def on_talkback_click():
        order = ("full", "questions_only", "off")
        cur = state["talkback"]
        nxt = order[(order.index(cur) + 1) % len(order)] if cur in order else "full"
        state["talkback"] = nxt
        update_talkback_btn()
        _emit({"event": "talkback_changed", "mode": nxt})

    def on_end_click():
        state["stopped"] = True
        apply_theme("stopped", "Computer Use • STOPPED")
        set_visible(False)
        _emit({"event": "end_session", "reason": "Stopped completely via top control bar"})

    end_btn = tk.Button(
        inner,
        text="✕  End",
        command=on_end_click,
        bg="#DC2626",
        fg="#FFFFFF",
        activebackground="#B91C1C",
        activeforeground="#FFFFFF",
        relief=tk.FLAT,
        bd=0,
        padx=10,
        pady=2,
        cursor="hand2",
        font=("Segoe UI", 9, "bold"),
    )
    end_btn.pack(side=tk.RIGHT, padx=(4, 6), pady=3)

    stop_btn = tk.Button(
        inner,
        text="⏸  Pause",
        command=on_stop_click,
        bg="#D97706",
        fg="#FFFFFF",
        activebackground="#B45309",
        activeforeground="#FFFFFF",
        relief=tk.FLAT,
        bd=0,
        padx=10,
        pady=2,
        cursor="hand2",
        font=("Segoe UI", 9, "bold"),
    )
    stop_btn.pack(side=tk.RIGHT, padx=(4, 2), pady=3)

    mute_btn = tk.Button(
        inner,
        text="Mic On",
        command=on_mute_click,
        bg="#0284C7",
        fg="#FFFFFF",
        activebackground="#0369A1",
        activeforeground="#FFFFFF",
        relief=tk.FLAT,
        bd=0,
        padx=10,
        pady=2,
        cursor="hand2",
        font=("Segoe UI", 9, "bold"),
    )
    talkback_btn = tk.Button(
        inner,
        text="Talk: On",
        command=on_talkback_click,
        bg="#7C3AED",
        fg="#FFFFFF",
        activebackground="#6D28D9",
        activeforeground="#FFFFFF",
        relief=tk.FLAT,
        bd=0,
        padx=9,
        pady=2,
        cursor="hand2",
        font=("Segoe UI", 9, "bold"),
    )
    mute_packed = [False]

    def apply_live_mode(enabled: bool):
        live_flag[0] = bool(enabled)
        if live_flag[0] and not mute_packed[0]:
            mute_btn.pack(side=tk.RIGHT, padx=(4, 2), pady=3)
            talkback_btn.pack(side=tk.RIGHT, padx=(6, 2), pady=3)
            update_talkback_btn()
            mute_packed[0] = True
        elif not live_flag[0] and mute_packed[0]:
            talkback_btn.pack_forget()
            mute_btn.pack_forget()
            mute_packed[0] = False
        new_w = _compute_bar_width()
        new_x = mx + (mw - new_w) // 2
        bar.geometry(f"{new_w}x{pill_h}+{new_x}+{pill_y}")
        inner.place(x=2, y=2, width=new_w - 4, height=pill_h - 4)

    if live_mode:
        apply_live_mode(True)

    # 3. Artificial AI Mouse Pointer (glowing arrow + "AI" pill badge, click-through)
    ptr_w, ptr_h = 84, 52
    ptr_win = tk.Toplevel(root)
    ptr_win.title("")
    ptr_win.overrideredirect(True)
    ptr_win.attributes("-topmost", True)
    ptr_win.attributes("-transparentcolor", CHROMA_KEY)
    ptr_win.configure(bg=CHROMA_KEY)
    ptr_win.geometry(f"{ptr_w}x{ptr_h}+{int(state['ai_x'])}+{int(state['ai_y'])}")
    _configure_hwnd(_get_win32_hwnd(ptr_win), click_through=True, exclude_capture=exclude_capture)

    ptr_canvas = tk.Canvas(ptr_win, width=ptr_w, height=ptr_h, bg=CHROMA_KEY, highlightthickness=0)
    ptr_canvas.pack()
    ptr_arrow = ptr_canvas.create_polygon(
        2, 2,
        2, 26,
        8, 20,
        14, 30,
        18, 28,
        12, 18,
        21, 18,
        fill="#FFFFFF",
        outline=THEME_ACTIVE,
        width=2,
    )
    ptr_badge_bg = ptr_canvas.create_rectangle(24, 18, 56, 35, fill=PILL_BG, outline=THEME_ACTIVE, width=1.5)
    ptr_badge_txt = ptr_canvas.create_text(40, 26, text="AI", fill=THEME_ACTIVE, font=("Segoe UI", 8, "bold"))

    # 4. Animated Click Ripple window (click-through)
    rip_size = 96
    rip_win = tk.Toplevel(root)
    rip_win.title("")
    rip_win.overrideredirect(True)
    rip_win.attributes("-topmost", True)
    rip_win.attributes("-transparentcolor", CHROMA_KEY)
    rip_win.configure(bg=CHROMA_KEY)
    rip_win.geometry(f"{rip_size}x{rip_size}+0+0")
    _configure_hwnd(_get_win32_hwnd(rip_win), click_through=True, exclude_capture=exclude_capture)
    rip_canvas = tk.Canvas(rip_win, width=rip_size, height=rip_size, bg=CHROMA_KEY, highlightthickness=0)
    rip_canvas.pack()
    rip_win.withdraw()

    ripple = {"active": False, "start": 0.0, "color": THEME_ACTIVE, "double": False}

    # 5. Click-through On-Screen Visual Annotation layer spanning the full virtual desktop
    #    (supports multi-monitor Number Badges & highlights; hidden when empty -> zero idle CPU).
    ann_win = tk.Toplevel(root)
    ann_win.title("")
    ann_win.overrideredirect(True)
    ann_win.attributes("-topmost", True)
    ann_win.attributes("-transparentcolor", CHROMA_KEY)
    ann_win.configure(bg=CHROMA_KEY)
    ann_win.geometry(f"{vw}x{vh}+{vx}+{vy}")
    _configure_hwnd(_get_win32_hwnd(ann_win), click_through=True, exclude_capture=exclude_capture)
    ann_canvas = tk.Canvas(ann_win, width=vw, height=vh, bg=CHROMA_KEY, highlightthickness=0)
    ann_canvas.pack()
    ann_win.withdraw()

    ann_state = {"active": False, "expires_at": 0.0}

    def render_annotations(items: list, duration_ms: int, clear: bool):
        ann_canvas.delete("all")
        if clear or not items:
            ann_state["active"] = False
            ann_state["expires_at"] = 0.0
            ann_win.withdraw()
            return

        color_map = {
            "cyan": THEME_ACTIVE,
            "blue": THEME_ACTIVE,
            "green": THEME_INVOKE,
            "emerald": THEME_INVOKE,
            "amber": THEME_YIELD,
            "yellow": THEME_YIELD,
            "red": THEME_STOPPED,
            "purple": "#A855F7",
            "white": "#F8FAFC",
        }

        def draw_pill_label(lx: int, ly: int, text: str, col: str):
            txt = str(text or "")[:64]
            if not txt:
                return
            pad_x, pad_y = 8, 4
            approx_w = max(44, len(txt) * 7 + pad_x * 2)
            approx_h = 22
            px1 = max(4, min(lx, vw - approx_w - 4))
            py1 = max(4, min(ly, vh - approx_h - 4))
            ann_canvas.create_rectangle(
                px1, py1, px1 + approx_w, py1 + approx_h,
                fill=PILL_BG, outline=col, width=2,
            )
            ann_canvas.create_text(
                px1 + pad_x, py1 + approx_h // 2,
                text=txt, fill=PILL_TEXT, anchor="w", font=("Segoe UI", 9, "bold"),
            )

        def draw_number_badge(bx: int, by: int, bw: int, bh: int, num_txt: str, col: str):
            txt = str(num_txt or "").strip()[:6]
            if not txt:
                return
            badge_w = max(22, len(txt) * 8 + 10)
            badge_h = 18
            # Subtle thin target box around compact icons so the user sees exact hit bounds
            if 6 <= bw <= 96 and 6 <= bh <= 96:
                ann_canvas.create_rectangle(bx, by, bx + bw, by + bh, outline=col, width=1)
            px1 = max(2, min(bx - 2, vw - badge_w - 2))
            py1 = max(2, min(by - 6 if by >= 10 else by, vh - badge_h - 2))
            ann_canvas.create_rectangle(
                px1, py1, px1 + badge_w, py1 + badge_h,
                fill="#0F172A", outline=col, width=2,
            )
            ann_canvas.create_text(
                px1 + badge_w // 2, py1 + badge_h // 2,
                text=txt, fill="#FEF08A", anchor="center", font=("Segoe UI", 8, "bold"),
            )

        for item in items[:64]:
            if not isinstance(item, dict):
                continue
            raw_col = str(item.get("color") or "cyan").strip()
            col = raw_col if _HEX_COLOR_RE.match(raw_col) else color_map.get(raw_col.lower(), THEME_ACTIVE)
            kind = str(item.get("type") or ("box" if ("width" in item and "height" in item) else ("arrow" if ("toX" in item and "toY" in item) else "label"))).lower()
            label = item.get("label") or item.get("text") or ""

            if kind == "badge":
                bx = _safe_int(item.get("x"), 0) - vx
                by = _safe_int(item.get("y"), 0) - vy
                bw = max(0, _safe_int(item.get("width"), 0))
                bh = max(0, _safe_int(item.get("height"), 0))
                draw_number_badge(bx, by, bw, bh, label, col or THEME_YIELD)
            elif kind == "box":
                bx = _safe_int(item.get("x"), 0) - vx
                by = _safe_int(item.get("y"), 0) - vy
                bw = max(6, _safe_int(item.get("width"), 40))
                bh = max(6, _safe_int(item.get("height"), 30))
                ann_canvas.create_rectangle(bx, by, bx + bw, by + bh, outline=col, width=3)
                # Subtle inner contrast border
                if bw > 10 and bh > 10:
                    ann_canvas.create_rectangle(bx + 2, by + 2, bx + bw - 2, by + bh - 2, outline="#FFFFFF", width=1)
                if label:
                    ly = by - 26 if by >= 30 else by + bh + 4
                    draw_pill_label(bx, ly, label, col)
            elif kind == "arrow":
                raw_x = _safe_int(item.get("x"), 0)
                raw_y = _safe_int(item.get("y"), 0)
                x1 = raw_x - vx
                y1 = raw_y - vy
                x2 = _safe_int(item.get("toX"), raw_x + 60) - vx
                y2 = _safe_int(item.get("toY"), raw_y + 40) - vy
                ann_canvas.create_line(x1, y1, x2, y2, fill=PILL_BG, width=6, arrow=tk.LAST, arrowshape=(15, 18, 7))
                ann_canvas.create_line(x1, y1, x2, y2, fill=col, width=3, arrow=tk.LAST, arrowshape=(14, 16, 6))
                if label:
                    draw_pill_label(x1, y1 - 24, label, col)
            else:
                lx = _safe_int(item.get("x"), 0) - vx
                ly = _safe_int(item.get("y"), 0) - vy
                draw_pill_label(lx, ly, label or "Highlight", col)

        ann_state["active"] = True
        ann_state["expires_at"] = (time.monotonic() + duration_ms / 1000.0) if duration_ms > 0 else 0.0
        ann_win.deiconify()

    # 6. Benign OS emergency stop hotkey (Ctrl+Alt+Esc) via RegisterHotKey (zero keyboard hooks).
    hotkey_tid = [0]

    def _hotkey_listener():
        try:
            u32 = ctypes.windll.user32
            k32 = ctypes.windll.kernel32
            k32.GetCurrentThreadId.argtypes = []
            k32.GetCurrentThreadId.restype = wt.DWORD
            u32.RegisterHotKey.argtypes = [wt.HWND, ctypes.c_int, wt.UINT, wt.UINT]
            u32.RegisterHotKey.restype = wt.BOOL
            u32.UnregisterHotKey.argtypes = [wt.HWND, ctypes.c_int]
            u32.UnregisterHotKey.restype = wt.BOOL
            u32.GetMessageW.argtypes = [ctypes.c_void_p, wt.HWND, wt.UINT, wt.UINT]
            u32.GetMessageW.restype = wt.BOOL
            hotkey_tid[0] = int(k32.GetCurrentThreadId())
            MOD_ALT = 0x0001
            MOD_CONTROL = 0x0002
            MOD_NOREPEAT = 0x4000
            VK_ESCAPE = 0x1B
            WM_HOTKEY = 0x0312
            if not u32.RegisterHotKey(None, 1, MOD_CONTROL | MOD_ALT | MOD_NOREPEAT, VK_ESCAPE):
                return
            try:
                class _MSG(ctypes.Structure):
                    _fields_ = [
                        ("hwnd", ctypes.c_void_p),
                        ("message", ctypes.c_uint),
                        ("wParam", ctypes.c_size_t),
                        ("lParam", ctypes.c_ssize_t),
                        ("time", ctypes.c_uint),
                        ("pt_x", ctypes.c_long),
                        ("pt_y", ctypes.c_long),
                    ]
                msg = _MSG()
                while u32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                    if msg.message == WM_HOTKEY and msg.wParam == 1:
                        cmd_queue.put({"cmd": "hotkey_stop"})
            finally:
                u32.UnregisterHotKey(None, 1)
        except Exception:
            pass

    threading.Thread(target=_hotkey_listener, daemon=True).start()

    class _POINT(ctypes.Structure):
        _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]

    class _LASTINPUTINFO(ctypes.Structure):
        _fields_ = [("cbSize", ctypes.c_uint), ("dwTime", ctypes.c_uint)]

    user32 = ctypes.windll.user32
    user32.GetLastInputInfo.argtypes = [ctypes.POINTER(_LASTINPUTINFO)]
    user32.GetLastInputInfo.restype = wt.BOOL
    user32.GetCursorPos.argtypes = [ctypes.POINTER(_POINT)]
    user32.GetCursorPos.restype = wt.BOOL
    user32.PostThreadMessageW.argtypes = [wt.DWORD, wt.UINT, ctypes.c_size_t, ctypes.c_ssize_t]
    user32.PostThreadMessageW.restype = wt.BOOL

    def _read_last_input_tick():
        try:
            lii = _LASTINPUTINFO()
            lii.cbSize = ctypes.sizeof(_LASTINPUTINFO)
            if user32.GetLastInputInfo(ctypes.byref(lii)):
                return int(lii.dwTime)
        except Exception:
            pass
        return None

    def _read_cursor():
        try:
            pt = _POINT()
            if user32.GetCursorPos(ctypes.byref(pt)):
                return (int(pt.x), int(pt.y))
        except Exception:
            pass
        return None

    def set_visible(show: bool):
        state["visible"] = show
        for w in (*borders, bar, ptr_win):
            if show:
                w.deiconify()
            else:
                w.withdraw()
        if not show:
            rip_win.withdraw()
            ann_win.withdraw()
        elif ann_state["active"]:
            ann_win.deiconify()

    _emit({"event": "ready", "pid": os.getpid()})

    quitting = [False]

    def tick():
        try:
            # Drain control commands BEFORE sampling cursor/idle state so agent_input flags
            # take effect before checking for human activity.
            while True:
                try:
                    msg = cmd_queue.get_nowait()
                except queue.Empty:
                    break
                cmd = msg.get("cmd")
                if cmd == "quit":
                    quitting[0] = True
                    if hotkey_tid[0]:
                        try:
                            user32.PostThreadMessageW(hotkey_tid[0], 0x0012, 0, 0)  # WM_QUIT
                        except Exception:
                            pass
                    root.quit()
                    root.destroy()
                    return
                elif cmd == "hotkey_stop":
                    if not state["stopped"]:
                        state["stopped"] = True
                        apply_theme("stopped", "Computer Use • STOPPED (Hotkey)")
                        _emit({"event": "stopped", "reason": "Stopped via emergency hotkey (Ctrl+Alt+Esc)"})
                elif cmd == "muted":
                    state["muted"] = bool(msg.get("muted", False))
                    update_mute_btn()
                elif cmd == "talkback":
                    tb = str(msg.get("mode") or "full").strip().lower()
                    state["talkback"] = tb if tb in ("full", "questions_only", "off") else "full"
                    update_talkback_btn()
                elif cmd == "live_mode":
                    apply_live_mode(bool(msg.get("enabled", False)))
                elif cmd == "end_completely":
                    state["stopped"] = True
                    apply_theme("stopped", msg.get("text", "Computer Use • STOPPED"))
                    set_visible(False)
                elif cmd == "annotate":
                    render_annotations(
                        msg.get("annotations") or [],
                        _safe_int(msg.get("durationMs"), 4000),
                        bool(msg.get("clear", False)),
                    )
                elif cmd == "visible":
                    set_visible(bool(msg.get("show", True)))
                elif cmd == "agent_moving":
                    was_mouse = state["agent_mouse"]
                    now_m = bool(msg.get("moving", False))
                    state["agent_mouse"] = now_m
                    if was_mouse and not now_m:
                        now = time.monotonic()
                        state["mouse_grace_until"] = max(state["mouse_grace_until"], now + 0.14)
                        state["input_grace_until"] = max(state["input_grace_until"], now + 0.18)
                        state["last_cursor"] = _read_cursor()
                        state["last_input_tick"] = _read_last_input_tick()
                elif cmd == "agent_input":
                    was_mouse = state["agent_mouse"]
                    was_kb = state["agent_kb"]
                    now_mouse = bool(msg.get("mouse", False))
                    now_kb = bool(msg.get("keyboard", False))
                    state["agent_mouse"] = now_mouse
                    state["agent_kb"] = now_kb
                    now = time.monotonic()
                    if was_mouse and not now_mouse:
                        state["mouse_grace_until"] = max(state["mouse_grace_until"], now + 0.14)
                        state["input_grace_until"] = max(state["input_grace_until"], now + 0.18)
                        state["last_cursor"] = _read_cursor()
                        state["last_input_tick"] = _read_last_input_tick()
                    if was_kb and not now_kb:
                        state["input_grace_until"] = max(state["input_grace_until"], now + 0.18)
                        state["last_input_tick"] = _read_last_input_tick()
                elif cmd == "state":
                    mode = msg.get("mode", "active")
                    state["stopped"] = (mode == "stopped")
                    apply_theme(mode, msg.get("text", "Computer Use • Active"))
                elif cmd == "move_ai":
                    state["tx"] = _safe_float(msg.get("x"), state["tx"])
                    state["ty"] = _safe_float(msg.get("y"), state["ty"])
                    lbl = msg.get("label") or ""
                    if lbl and not state["stopped"]:
                        status_lbl.configure(text=str(lbl)[:46])
                elif cmd == "ripple":
                    rx = _safe_float(msg.get("x"), state["tx"])
                    ry = _safe_float(msg.get("y"), state["ty"])
                    rkind = msg.get("kind", "left")
                    lbl = msg.get("label") or ""
                    state["tx"] = state["ai_x"] = rx
                    state["ty"] = state["ai_y"] = ry
                    ptr_win.geometry(f"{ptr_w}x{ptr_h}+{int(rx)}+{int(ry)}")
                    rcol = THEME_ACTIVE
                    if rkind == "right":
                        rcol = THEME_YIELD
                    elif rkind == "invoke":
                        rcol = THEME_INVOKE
                    ripple.update({"active": True, "start": time.monotonic(), "color": rcol, "double": rkind == "double"})
                    rip_win.geometry(f"{rip_size}x{rip_size}+{int(rx - rip_size // 2)}+{int(ry - rip_size // 2)}")
                    if state["visible"]:
                        rip_win.deiconify()
                    if lbl and not state["stopped"]:
                        status_lbl.configure(text=str(lbl)[:46])

            # Detect human mouse motion (even while agent is typing) and general human input idle ticks.
            now = time.monotonic()
            cur = _read_cursor()
            if cur is not None:
                if not state["agent_mouse"] and now >= state["mouse_grace_until"] and state["last_cursor"] is not None:
                    if abs(cur[0] - state["last_cursor"][0]) + abs(cur[1] - state["last_cursor"][1]) >= 8:
                        _emit({"event": "user_mouse_moved", "x": cur[0], "y": cur[1]})
                state["last_cursor"] = cur

            input_tick = _read_last_input_tick()
            if input_tick is not None:
                if (
                    not state["agent_mouse"]
                    and not state["agent_kb"]
                    and now >= state["input_grace_until"]
                    and state["last_input_tick"] is not None
                    and input_tick != state["last_input_tick"]
                ):
                    _emit({"event": "user_input_active"})
                state["last_input_tick"] = input_tick

            # Smooth glide animation for AI cursor
            dx = state["tx"] - state["ai_x"]
            dy = state["ty"] - state["ai_y"]
            if abs(dx) > 0.8 or abs(dy) > 0.8:
                state["ai_x"] += dx * 0.35
                state["ai_y"] += dy * 0.35
                ptr_win.geometry(f"{ptr_w}x{ptr_h}+{int(round(state['ai_x']))}+{int(round(state['ai_y']))}")

            # Animated click ripple
            if ripple["active"]:
                elapsed = time.monotonic() - ripple["start"]
                dur = 0.42
                if elapsed >= dur:
                    ripple["active"] = False
                    rip_canvas.delete("all")
                    rip_win.withdraw()
                else:
                    t = elapsed / dur
                    eased = 1.0 - (1.0 - t) ** 3
                    rad = 6 + eased * (rip_size // 2 - 8)
                    c = rip_size // 2
                    w = max(1.5, 4.0 * (1.0 - t))
                    rip_canvas.delete("all")
                    rip_canvas.create_oval(c - rad, c - rad, c + rad, c + rad, outline=ripple["color"], width=w)
                    if ripple["double"] and t > 0.15:
                        t2 = (t - 0.15) / 0.85
                        r2 = 4 + (1.0 - (1.0 - t2) ** 3) * (rip_size // 2 - 14)
                        rip_canvas.create_oval(c - r2, c - r2, c + r2, c + r2, outline="#FFFFFF", width=max(1.0, 2.5 * (1.0 - t2)))
                    if t < 0.45:
                        rip_canvas.create_oval(c - 4, c - 4, c + 4, c + 4, fill=ripple["color"], outline="#FFFFFF", width=1)

            # Auto-expire timed visual annotations
            if ann_state["active"] and ann_state["expires_at"] > 0 and now >= ann_state["expires_at"]:
                ann_state["active"] = False
                ann_state["expires_at"] = 0.0
                ann_canvas.delete("all")
                ann_win.withdraw()

            # Gentle status dot pulse
            state["pulse"] += 0.12
            if not state["stopped"]:
                r = 4.0 + (0.5 + 0.5 * math.sin(state["pulse"])) * 1.5
                dot_canvas.coords(dot_id, 7 - r, 7 - r, 7 + r, 7 + r)
        except Exception:
            pass
        finally:
            if not quitting[0]:
                try:
                    root.after(20, tick)
                except Exception:
                    pass

    root.after(20, tick)
    root.mainloop()


if __name__ == "__main__":
    cfg = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}
    _run_overlay_process(cfg)
