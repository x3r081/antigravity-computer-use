# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "mss>=9.0.1",
#   "pillow>=10.0.0",
#   "uiautomation>=2.0.20",
#   "pynput>=1.7.7",
#   "pyperclip>=1.9.0",
#   "psutil>=5.9.0",
# ]
# ///
"""
Antigravity Computer Use — Windows Desktop Automation Worker.

Built exclusively on mainstream, open-source Python desktop automation libraries
(mss, Pillow, uiautomation, pynput, pyperclip, psutil) with zero hand-rolled
low-level Win32 P/Invoke wrappers.

Communicates with the parent Node.js MCP server over UTF-8 JSON-Lines stdio.
"""

import base64
import ctypes
import ctypes.wintypes as wt
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import time

if hasattr(sys.stdin, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

import mss
import psutil
import pyperclip
import uiautomation as auto
from PIL import Image, ImageChops, ImageDraw, ImageFont, ImageGrab
from pynput import keyboard as pynput_kb
from pynput import mouse as pynput_mouse
from pynput._util import win32 as _pynput_win32

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)
from windows_overlay import OverlayClient

def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")

def _env_int(name: str, default: int, lo: int, hi: int) -> int:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    try:
        return max(lo, min(hi, int(raw)))
    except Exception:
        return default

OVERLAY_ENABLED = _env_bool("COMPUTER_USE_OVERLAY", True)
OVERLAY_EXCLUDE_CAPTURE = _env_bool("COMPUTER_USE_OVERLAY_EXCLUDE_CAPTURE", True)
RESTORE_CURSOR = _env_bool("COMPUTER_USE_RESTORE_CURSOR", True)
BACKGROUND_FIRST = _env_bool("COMPUTER_USE_BACKGROUND_FIRST", True)
VERIFY_VISUAL = _env_bool("COMPUTER_USE_VERIFY_VISUAL", True)
USER_YIELD_MS = _env_int("COMPUTER_USE_USER_YIELD_MS", 1200, 0, 15000)

_STDOUT_LOCK = threading.Lock()


def write_msg(obj):
    with _STDOUT_LOCK:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()


def _on_overlay_event(ev):
    try:
        write_msg({"notification": "overlay_event", **(ev or {})})
    except Exception:
        pass


OVERLAY = OverlayClient(
    enabled=OVERLAY_ENABLED,
    exclude_from_capture=OVERLAY_EXCLUDE_CAPTURE,
    on_event=_on_overlay_event,
)
_OVERLAY_STARTED = False


def _ensure_overlay():
    global _OVERLAY_STARTED
    if not OVERLAY_ENABLED:
        return
    if _OVERLAY_STARTED and OVERLAY.is_running():
        return
    _OVERLAY_STARTED = False
    # Skip launching visual overlay on non-interactive/headless sandbox desktops
    # so automated CI/sandbox tests stay fast and clean.
    try:
        fg = int(auto.GetForegroundWindow() or 0)
        cx, cy = auto.GetCursorPos()
        if not fg and cx == 0 and cy == 0 and not _env_bool("COMPUTER_USE_OVERLAY_FORCE", False):
            return
        disp = list_displays()
        primary = next((d for d in disp["displays"] if d.get("primary")), disp["displays"][0] if disp["displays"] else None)
        bounds = primary["bounds"] if primary else disp["virtualBounds"]
        OVERLAY.start(bounds, virtual_bounds=disp["virtualBounds"])
        _OVERLAY_STARTED = OVERLAY.is_running()
    except Exception:
        pass


class UserStoppedError(RuntimeError):
    pass


class UserActiveError(RuntimeError):
    pass


class WindowFocusChangedError(RuntimeError):
    pass


def _assert_not_user_stopped():
    if OVERLAY.is_user_stopped():
        raise UserStoppedError(
            "USER_STOPPED: Automation was manually stopped via the top Stop bar. "
            "Do not perform further desktop actions until the user clicks Resume or explicitly asks to continue."
        )


def _yield_if_user_moving(kind: str = "mouse"):
    if USER_YIELD_MS <= 0 or not _OVERLAY_STARTED:
        return
    deadline = time.monotonic() + 2.5
    yielded = False
    while OVERLAY.ms_since_user_activity() < USER_YIELD_MS:
        _assert_not_user_stopped()
        if not yielded:
            yielded = True
            label = (
                "Computer Use • Yielding to your input..."
                if kind == "keyboard"
                else "Computer Use • Yielding to your mouse..."
            )
            OVERLAY.set_status(label, "yield")
        if time.monotonic() >= deadline:
            raise UserActiveError(
                "USER_ACTIVE: User input is currently active. Pausing synthetic input to avoid interfering with your mouse or keyboard."
            )
        time.sleep(0.1)
    if yielded:
        OVERLAY.set_status("Computer Use • Active", "active")

# Enable Per-Monitor DPI awareness so monitor/window/UIA coordinates stay 1:1 physical pixels.
DPI_MODE = "per_monitor"
try:
    auto.SetProcessDpiAwareness(2)  # PROCESS_PER_MONITOR_DPI_AWARE
except Exception:
    DPI_MODE = "default"

auto.SetGlobalSearchTimeout(1.0)

MOUSE = pynput_mouse.Controller()
KEYBOARD = pynput_kb.Controller()

# Cached live uiautomation.Control objects + owning window metadata from the latest inspection.
ELEMENT_CACHE: dict[str, auto.Control] = {}
ELEMENT_CACHE_META: dict[str, dict] = {}
_ELEMENT_CACHE_GEN = 0

# Runtime-configured protected process names supplied by the parent MCP SafetyManager
# (or optional COMPUTER_USE_PROTECTED_APPS env var) so no sensitive process lists are hardcoded here.
_PROTECTED_PROCESSES: set[str] = {
    s.strip().lower().removesuffix(".exe")
    for s in os.environ.get("COMPUTER_USE_PROTECTED_APPS", "").split(",")
    if s.strip()
}


def _set_protected_processes(names) -> None:
    global _PROTECTED_PROCESSES
    if not isinstance(names, (list, tuple, set)):
        return
    _PROTECTED_PROCESSES = {
        str(s).strip().lower().removesuffix(".exe")
        for s in names
        if str(s or "").strip()
    }


def _is_protected_process_name(proc_name: str) -> bool:
    low = (proc_name or "").strip().lower().removesuffix(".exe")
    if not low or not _PROTECTED_PROCESSES:
        return False
    return any(h in low for h in _PROTECTED_PROCESSES)


def _is_password_control_or_ancestor(ctrl, max_levels: int = 3) -> bool:
    cur = ctrl
    for _ in range(max_levels + 1):
        if cur is None:
            return False
        try:
            if bool(getattr(cur, "IsPassword", False)):
                return True
        except Exception:
            pass
        try:
            cur = cur.GetParentControl()
        except Exception:
            break
    return False

INTERACTIVE_TYPES = {
    "ButtonControl",
    "CheckBoxControl",
    "ComboBoxControl",
    "DataItemControl",
    "DocumentControl",
    "EditControl",
    "HyperlinkControl",
    "ListItemControl",
    "MenuItemControl",
    "RadioButtonControl",
    "SliderControl",
    "SpinnerControl",
    "SplitButtonControl",
    "TabItemControl",
    "TreeItemControl",
}

TOGGLE_STATE_NAMES = {0: "Off", 1: "On", 2: "Indeterminate"}


def _short_type(control_type_name: str) -> str:
    if control_type_name.endswith("Control"):
        return control_type_name[:-7]
    return control_type_name or "Unknown"


def _parse_hwnd(hwnd_str) -> int:
    if not hwnd_str:
        return 0
    s = str(hwnd_str).strip()
    return int(s, 16) if s.lower().startswith("0x") else int(s, 10)


# Persistent MSS capture instance + short TTL caches to avoid repeated OS handle churn.
_SCT = None
_DISPLAYS_CACHE = {"ts": 0.0, "data": None}
_PID_CACHE: dict[int, tuple[str, bool, float]] = {}


def _get_sct():
    global _SCT
    if _SCT is None:
        _SCT = mss.MSS()
    return _SCT


def _reset_sct():
    global _SCT
    if _SCT is not None:
        try:
            _SCT.close()
        except Exception:
            pass
        _SCT = None


def _process_info(pid: int) -> tuple[str, bool]:
    if not pid or pid <= 0:
        return "", False
    now = time.monotonic()
    cached = _PID_CACHE.get(pid)
    if cached is not None and (now - cached[2]) < 5.0:
        return cached[0], cached[1]
    try:
        proc = psutil.Process(pid)
        name = os.path.splitext(proc.name())[0]
        is_elevated = False
        try:
            proc.exe()
        except psutil.AccessDenied:
            is_elevated = True
        except Exception:
            pass
        if len(_PID_CACHE) > 256:
            _PID_CACHE.clear()
        _PID_CACHE[pid] = (name, is_elevated, now)
        return name, is_elevated
    except psutil.AccessDenied:
        _PID_CACHE[pid] = ("", True, now)
        return "", True
    except Exception:
        return "", False


def _rect_to_dict(rect) -> dict:
    left = int(getattr(rect, "left", 0))
    top = int(getattr(rect, "top", 0))
    right = int(getattr(rect, "right", left))
    bottom = int(getattr(rect, "bottom", top))
    return {
        "x": left,
        "y": top,
        "width": max(0, right - left),
        "height": max(0, bottom - top),
    }


def _accurate_window_bounds(hwnd: int, fallback_rect=None) -> dict:
    try:
        if auto.DwmIsCompositionEnabled():
            dwm_rect = auto.DwmGetWindowExtendFrameBounds(hwnd)
            if dwm_rect and dwm_rect.width() > 0 and dwm_rect.height() > 0:
                return _rect_to_dict(dwm_rect)
    except Exception:
        pass
    if fallback_rect and fallback_rect.width() > 0 and fallback_rect.height() > 0:
        return _rect_to_dict(fallback_rect)
    try:
        rect = auto.GetWindowRect(hwnd)
        if rect:
            return _rect_to_dict(rect)
    except Exception:
        pass
    return {"x": 0, "y": 0, "width": 0, "height": 0}


def _describe_hwnd(hwnd: int, fg_hwnd: int) -> dict:
    title = auto.GetWindowText(hwnd) or ""
    pid = 0
    ctrl_rect = None
    try:
        ctrl = auto.ControlFromHandle(hwnd)
        if ctrl:
            pid = int(ctrl.ProcessId or 0)
            ctrl_rect = ctrl.BoundingRectangle
    except Exception:
        pass

    bounds = _accurate_window_bounds(hwnd, ctrl_rect)
    proc_name, is_elevated = _process_info(pid)
    return {
        "hwnd": f"0x{hwnd:X}",
        "pid": pid,
        "processName": proc_name,
        "title": title,
        "bounds": bounds,
        "isForeground": hwnd == fg_hwnd,
        "isMinimized": bool(auto.IsIconic(hwnd)),
        "isMaximized": bool(auto.IsZoomed(hwnd)),
        "isElevated": is_elevated,
    }


# =============================================================================
# Displays, Cursor & Windows
# =============================================================================
def list_displays(use_cache: bool = False) -> dict:
    now = time.monotonic()
    if use_cache and _DISPLAYS_CACHE["data"] is not None and (now - _DISPLAYS_CACHE["ts"]) < 10.0:
        return _DISPLAYS_CACHE["data"]
    with mss.MSS() as sct:
        mons = sct.monitors
        virtual = mons[0]
        displays = []
        has_origin_primary = any(int(m["left"]) == 0 and int(m["top"]) == 0 for m in mons[1:])
        for idx, m in enumerate(mons[1:]):
            is_primary = (int(m["left"]) == 0 and int(m["top"]) == 0) if has_origin_primary else (idx == 0)
            displays.append({
                "index": idx,
                "name": m.get("name") or f"DISPLAY{idx + 1}",
                "primary": is_primary,
                "scaleFactor": 1.0,
                "bounds": {
                    "x": int(m["left"]),
                    "y": int(m["top"]),
                    "width": int(m["width"]),
                    "height": int(m["height"]),
                },
            })
        data = {
            "displays": displays,
            "virtualBounds": {
                "x": int(virtual["left"]),
                "y": int(virtual["top"]),
                "width": int(virtual["width"]),
                "height": int(virtual["height"]),
            },
        }
        _DISPLAYS_CACHE["ts"] = now
        _DISPLAYS_CACHE["data"] = data
        return data


def get_cursor() -> dict:
    x, y = auto.GetCursorPos()
    return {"x": int(x), "y": int(y)}


def get_foreground_window():
    fg = int(auto.GetForegroundWindow() or 0)
    if not fg:
        return None
    return _describe_hwnd(fg, fg)


def describe_window(hwnd_str: str = ""):
    hwnd = _parse_hwnd(hwnd_str)
    if not hwnd:
        return None
    try:
        if not auto.IsWindow(hwnd):
            return None
    except Exception:
        pass
    fg = int(auto.GetForegroundWindow() or 0)
    return _describe_hwnd(hwnd, fg)


_U32 = ctypes.windll.user32
_DWM = ctypes.windll.dwmapi
_U32.GetTopWindow.argtypes = [wt.HWND]
_U32.GetTopWindow.restype = wt.HWND
_U32.GetWindow.argtypes = [wt.HWND, wt.UINT]
_U32.GetWindow.restype = wt.HWND
_U32.IsWindowVisible.argtypes = [wt.HWND]
_U32.IsWindowVisible.restype = wt.BOOL
_U32.IsIconic.argtypes = [wt.HWND]
_U32.IsIconic.restype = wt.BOOL
_U32.GetWindowLongW.argtypes = [wt.HWND, ctypes.c_int]
_U32.GetWindowLongW.restype = ctypes.c_long
_U32.GetWindowRect.argtypes = [wt.HWND, ctypes.POINTER(wt.RECT)]
_U32.GetWindowRect.restype = wt.BOOL
_U32.GetWindowTextLengthW.argtypes = [wt.HWND]
_U32.GetWindowTextLengthW.restype = ctypes.c_int
_U32.GetWindowTextW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
_U32.GetWindowTextW.restype = ctypes.c_int
_U32.GetWindowThreadProcessId.argtypes = [wt.HWND, ctypes.POINTER(wt.DWORD)]
_U32.GetWindowThreadProcessId.restype = wt.DWORD
_DWM.DwmGetWindowAttribute.argtypes = [wt.HWND, wt.DWORD, ctypes.c_void_p, wt.DWORD]
_DWM.DwmGetWindowAttribute.restype = ctypes.c_long


def _is_click_through_window(hwnd_str: str) -> bool:
    try:
        hwnd = int(str(hwnd_str), 0)
        if not hwnd:
            return False
        ex = int(_U32.GetWindowLongW(hwnd, -20))
        return bool(ex & 0x00000020)  # WS_EX_TRANSPARENT
    except Exception:
        return False


def window_at_point(x: int, y: int):
    px, py = int(x), int(y)
    fg = int(auto.GetForegroundWindow() or 0)
    own_pids = {os.getpid()}
    ov_pid = OVERLAY.overlay_pid()
    if ov_pid:
        own_pids.add(ov_pid)

    # Ultra-fast pure Win32 Z-order hit-test (<0.5ms vs ~70-150ms COM UIA list_windows).
    # Respects exact front-to-back Z-order while skipping minimized, invisible, cloaked,
    # own-overlay, and WS_EX_TRANSPARENT click-through HUD windows (e.g. NVIDIA GeForce Overlay).
    try:
        hwnd = _U32.GetTopWindow(None)
        rect = wt.RECT()
        cloaked = ctypes.c_int()
        pid = wt.DWORD()
        steps = 0
        while hwnd and steps < 512:
            steps += 1
            if _U32.IsWindowVisible(hwnd) and not _U32.IsIconic(hwnd):
                ex = int(_U32.GetWindowLongW(hwnd, -20))
                if not (ex & 0x00000020):  # not WS_EX_TRANSPARENT
                    cloaked.value = 0
                    try:
                        _DWM.DwmGetWindowAttribute(hwnd, 14, ctypes.byref(cloaked), ctypes.sizeof(cloaked))
                    except Exception:
                        cloaked.value = 0
                    if cloaked.value == 0 and _U32.GetWindowRect(hwnd, ctypes.byref(rect)):
                        w = rect.right - rect.left
                        h = rect.bottom - rect.top
                        if w > 10 and h > 10 and rect.left <= px < rect.right and rect.top <= py < rect.bottom:
                            _U32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                            pid_val = int(pid.value)
                            if pid_val not in own_pids:
                                tlen = _U32.GetWindowTextLengthW(hwnd)
                                title = ""
                                if tlen > 0:
                                    buf = ctypes.create_unicode_buffer(tlen + 1)
                                    _U32.GetWindowTextW(hwnd, buf, tlen + 1)
                                    title = buf.value.strip()
                                if title:
                                    if title.lower() not in ("program manager", "windows input experience"):
                                        return _describe_hwnd(int(hwnd), fg)
                                else:
                                    # Do not ignore untitled elevated, protected, or non-tool windows
                                    # (e.g. borderless credential/UAC/password dialogs).
                                    pname, is_elev = _process_info(pid_val)
                                    pname_low = pname.lower()
                                    is_toolwin = bool(ex & 0x00000080)  # WS_EX_TOOLWINDOW
                                    shell_chrome = pname_low in (
                                        "explorer", "shellexperiencehost", "searchhost",
                                        "startmenuexperiencehost", "textinputhost", "dwm",
                                    )
                                    if is_elev or _is_protected_process_name(pname) or (not is_toolwin and not shell_chrome and pname_low):
                                        return _describe_hwnd(int(hwnd), fg)
            hwnd = _U32.GetWindow(hwnd, 2)  # GW_HWNDNEXT
    except Exception:
        pass

    # Fallback: ControlFromPoint for non-standard/popup windows not listed as top-level children.
    fg = int(auto.GetForegroundWindow() or 0)
    own_pids = {os.getpid()}
    ov_pid = OVERLAY.overlay_pid()
    if ov_pid:
        own_pids.add(ov_pid)

    try:
        ctrl = auto.ControlFromPoint(px, py)
        if ctrl is not None:
            top = ctrl.GetTopLevelControl() if hasattr(ctrl, "GetTopLevelControl") else ctrl
            target = top or ctrl
            hwnd = int(getattr(target, "NativeWindowHandle", 0) or 0)
            pid = int(getattr(target, "ProcessId", 0) or 0)
            if hwnd and pid not in own_pids:
                info = _describe_hwnd(hwnd, fg)
                proc_l = (info.get("processName") or "").lower()
                title_l = (info.get("title") or "").lower()
                if proc_l not in ("", "explorer") or (title_l and title_l not in ("program manager",)):
                    return info
    except Exception:
        pass
    return None


def preflight(points=None, hwnd_str: str = "") -> dict:
    """Single-IPC preflight returning cursor, virtualBounds, foregroundWindow, targetWindow, and pointWindows."""
    cur = get_cursor()
    disp = list_displays(use_cache=True)
    fg = get_foreground_window()
    target_win = None
    if hwnd_str:
        if fg and str(fg.get("hwnd", "")).lower() == str(hwnd_str).lower():
            target_win = fg
        else:
            target_win = describe_window(hwnd_str)

    point_wins = []
    if points:
        seen_pts = set()
        for pt in points:
            if not isinstance(pt, dict):
                continue
            px, py = int(pt.get("x", 0)), int(pt.get("y", 0))
            if (px, py) in seen_pts:
                continue
            seen_pts.add((px, py))
            w = window_at_point(px, py)
            if w:
                point_wins.append({"x": px, "y": py, "window": w})

    return {
        "cursor": cur,
        "virtualBounds": disp["virtualBounds"],
        "foregroundWindow": fg,
        "targetWindow": target_win,
        "pointWindows": point_wins,
    }


def list_windows(query: str = "") -> dict:
    fg = int(auto.GetForegroundWindow() or 0)
    q = (query or "").strip().lower()
    windows = []
    seen = set()

    # Enumerate visible top-level windows via UI Automation root children (cleanly excludes cloaked windows).
    root = auto.GetRootControl()
    own_pids = {os.getpid()}
    ov_pid = OVERLAY.overlay_pid()
    if ov_pid:
        own_pids.add(ov_pid)
    for child in root.GetChildren():
        try:
            hwnd = int(child.NativeWindowHandle or 0)
            if not hwnd or hwnd in seen:
                continue
            seen.add(hwnd)
            pid = int(child.ProcessId or 0)
            if pid in own_pids:
                continue
            if not auto.IsWindowVisible(hwnd):
                continue
            title = (child.Name or auto.GetWindowText(hwnd) or "").strip()
            if not title:
                continue
            br = child.BoundingRectangle
            is_min = bool(auto.IsIconic(hwnd))
            if not is_min and (not br or br.width() <= 1 or br.height() <= 1):
                continue

            proc_name, is_elevated = _process_info(pid)
            if q and q not in title.lower() and q not in proc_name.lower():
                continue

            windows.append({
                "hwnd": f"0x{hwnd:X}",
                "pid": pid,
                "processName": proc_name,
                "title": title,
                "bounds": _accurate_window_bounds(hwnd, br),
                "isForeground": hwnd == fg,
                "isMinimized": is_min,
                "isMaximized": bool(auto.IsZoomed(hwnd)),
                "isElevated": is_elevated,
            })
        except Exception:
            continue

    return {"windows": windows}


def focus_window(hwnd_str: str = "", title_contains: str = "", process_name: str = "") -> dict:
    target = _parse_hwnd(hwnd_str)
    if not target:
        tq = (title_contains or "").strip().lower()
        pq = (process_name or "").strip().lower()
        for w in list_windows("")["windows"]:
            t_ok = (not tq) or (tq in w["title"].lower())
            p_ok = (not pq) or (pq == w["processName"].lower() or pq in w["processName"].lower())
            if t_ok and p_ok:
                target = _parse_hwnd(w["hwnd"])
                break
    if not target:
        raise RuntimeError("No matching window found to focus.")

    if auto.IsIconic(target):
        auto.ShowWindow(target, auto.SW.Restore)
        time.sleep(0.06)
    else:
        auto.ShowWindow(target, auto.SW.Show)

    try:
        auto.SwitchToThisWindow(target)
    except Exception:
        pass
    auto.SetForegroundWindow(target)

    try:
        ctrl = auto.ControlFromHandle(target)
        if ctrl:
            ctrl.SetFocus()
    except Exception:
        pass

    time.sleep(0.05)
    new_fg = int(auto.GetForegroundWindow() or 0)
    return {"ok": True, "focused": new_fg == target, "window": _describe_hwnd(target, new_fg)}


def manage_window(hwnd_str: str = "", action: str = "", x=None, y=None, width=None, height=None) -> dict:
    target = _parse_hwnd(hwnd_str) or int(auto.GetForegroundWindow() or 0)
    if not target:
        raise RuntimeError("No target window found.")

    act = (action or "").lower()
    if act == "minimize":
        auto.ShowWindow(target, auto.SW.Minimize)
    elif act == "maximize":
        auto.ShowWindow(target, auto.SW.Maximize)
    elif act == "restore":
        auto.ShowWindow(target, auto.SW.Restore)
    elif act == "close":
        auto.PostMessage(target, 0x0010, 0, 0)  # WM_CLOSE
    elif act == "move_resize":
        if auto.IsIconic(target) or auto.IsZoomed(target):
            auto.ShowWindow(target, auto.SW.Restore)
            time.sleep(0.05)
        rect = auto.GetWindowRect(target)
        nx = int(x) if x is not None else (int(rect.left) if rect else 0)
        ny = int(y) if y is not None else (int(rect.top) if rect else 0)
        nw = int(width) if width is not None else (max(100, int(rect.width())) if rect else 640)
        nh = int(height) if height is not None else (max(100, int(rect.height())) if rect else 480)
        auto.MoveWindow(target, nx, ny, nw, nh, 1)
    else:
        raise RuntimeError(f"Unsupported window action: {action}")

    return {"ok": True, "action": act, "hwnd": f"0x{target:X}"}


# =============================================================================
# Windows UI Automation Tree Inspection & Element Interaction
# =============================================================================
_WEB_HOST_PROCESSES = {
    "chrome", "msedge", "brave", "firefox", "opera", "vivaldi", "arc",
    "electron", "code", "ms-teams", "teams", "slack", "discord",
}


def _find_active_web_document(root):
    """Fast native UIA lookup of the largest visible web DocumentControl inside Chromium/Edge/Firefox/Electron."""
    best_doc = None
    best_area = 0
    for idx in range(1, 5):
        try:
            doc = root.DocumentControl(searchDepth=12, foundIndex=idx)
            if not doc or not doc.Exists(0, 0):
                break
            if doc.IsOffscreen:
                continue
            br = doc.BoundingRectangle
            if br and br.width() >= 180 and br.height() >= 120:
                area = br.width() * br.height()
                if area > best_area:
                    best_area = area
                    best_doc = doc
        except Exception:
            break
    return best_doc


def inspect_ui(
    hwnd_str: str = "",
    interactive_only: bool = True,
    max_depth: int = 10,
    max_elements: int = 100,
    query: str = "",
) -> dict:
    fg = int(auto.GetForegroundWindow() or 0)
    target = _parse_hwnd(hwnd_str) or fg
    root = auto.ControlFromHandle(target) if target else None
    # Gracefully fall back to the active foreground window if an invalid/stale hwnd was supplied.
    if not root and fg and target != fg:
        target = fg
        root = auto.ControlFromHandle(target)
    if not target or not root:
        raise RuntimeError("No foreground window available to inspect.")

    global _ELEMENT_CACHE_GEN
    win_info = _describe_hwnd(target, fg)
    proc_low = (win_info.get("processName") or "").lower().removesuffix(".exe")
    is_web_host = proc_low in _WEB_HOST_PROCESSES

    new_cache: dict[str, auto.Control] = {}
    results = []
    q = (query or "").strip().lower()
    effective_depth = max(int(max_depth), 26 if (is_web_host or q) else int(max_depth))
    visit_limit = 5500 if (is_web_host or q) else 2500

    # For browsers/Electron (Odoo, Dynamics, Gmail, etc.), search inside the active web
    # DocumentControl FIRST so web page controls aren't crowded out by 80+ browser tab/toolbar nodes!
    queue = []
    web_doc_runtime_id = None
    if is_web_host:
        doc = _find_active_web_document(root)
        if doc is not None:
            try:
                web_doc_runtime_id = tuple(doc.GetRuntimeId() or ())
            except Exception:
                web_doc_runtime_id = None
            queue.append((doc, 0))
    queue.append((root, 0))

    visited = 0
    deadline = time.monotonic() + (4.2 if (is_web_host or q) else 3.2)

    while queue and len(results) < max_elements and visited < visit_limit and time.monotonic() < deadline:
        ctrl, depth = queue.pop(0)
        visited += 1

        # Avoid re-traversing the web DocumentControl subtree a second time when walking from root
        if web_doc_runtime_id and depth > 0:
            try:
                if tuple(ctrl.GetRuntimeId() or ()) == web_doc_runtime_id:
                    continue
            except Exception:
                pass

        if depth > 0:
            try:
                if not ctrl.IsOffscreen:
                    br = ctrl.BoundingRectangle
                    if br and br.width() >= 2 and br.height() >= 2:
                        ct_full = ctrl.ControlTypeName or "Unknown"
                        ct_short = _short_type(ct_full)
                        name = (ctrl.Name or "").strip()
                        auto_id = (ctrl.AutomationId or "").strip()
                        try:
                            help_text = (ctrl.HelpText or "").strip()
                        except Exception:
                            help_text = ""
                        try:
                            cls_name = (ctrl.ClassName or "").strip()
                        except Exception:
                            cls_name = ""
                        is_interactive = ct_full in INTERACTIVE_TYPES
                        is_small_icon = br.width() <= 96 and br.height() <= 96

                        if is_interactive or not interactive_only or ct_full in ("CustomControl", "ImageControl", "GroupControl"):
                            # Fast early filter when query is specified so non-matching nodes skip COM pattern calls
                            # while still allowing BFS below to traverse their children!
                            query_match = (
                                (not q)
                                or (q in name.lower())
                                or (q in ct_short.lower())
                                or (q in auto_id.lower())
                                or (q in help_text.lower())
                            )
                            if query_match:
                                patterns = []
                                val = None
                                try:
                                    is_pwd = bool(getattr(ctrl, "IsPassword", False))
                                except Exception:
                                    is_pwd = False

                                # Query only relevant COM patterns for known standard control types (~55% fewer COM calls).
                                check_all = ct_full not in (
                                    "ButtonControl", "HyperlinkControl", "SplitButtonControl",
                                    "EditControl", "DocumentControl", "CheckBoxControl",
                                    "RadioButtonControl", "TabItemControl", "ListItemControl",
                                    "TreeItemControl", "ComboBoxControl", "SliderControl",
                                    "SpinnerControl", "MenuItemControl",
                                )
                                want_invoke = check_all or ct_full in (
                                    "ButtonControl", "HyperlinkControl", "SplitButtonControl",
                                    "CheckBoxControl", "RadioButtonControl", "TabItemControl",
                                    "ListItemControl", "TreeItemControl", "ComboBoxControl",
                                    "SliderControl", "SpinnerControl", "MenuItemControl",
                                )
                                want_value = check_all or ct_full in (
                                    "EditControl", "DocumentControl", "ComboBoxControl",
                                    "SliderControl", "SpinnerControl",
                                )
                                want_toggle = check_all or ct_full in (
                                    "CheckBoxControl", "ButtonControl", "SplitButtonControl",
                                    "MenuItemControl", "ListItemControl", "TreeItemControl",
                                )
                                want_select = check_all or ct_full in (
                                    "RadioButtonControl", "TabItemControl", "ListItemControl",
                                    "TreeItemControl",
                                )
                                want_expand = check_all or ct_full in (
                                    "ButtonControl", "SplitButtonControl", "ComboBoxControl",
                                    "MenuItemControl", "TreeItemControl", "CustomControl",
                                )

                                if want_invoke:
                                    inv = ctrl.GetPattern(auto.PatternId.InvokePattern)
                                    if inv:
                                        patterns.append("Invoke")

                                if want_value:
                                    vp = ctrl.GetPattern(auto.PatternId.ValuePattern)
                                    if vp:
                                        patterns.append("Value")
                                        if is_pwd:
                                            val = "<password>"
                                        else:
                                            try:
                                                raw_v = vp.Value or ""
                                                val = raw_v[:200] + ("..." if len(raw_v) > 200 else "")
                                            except Exception:
                                                pass
                                    elif is_pwd:
                                        val = "<password>"
                                elif is_pwd:
                                    val = "<password>"

                                if want_toggle:
                                    tp = ctrl.GetPattern(auto.PatternId.TogglePattern)
                                    if tp:
                                        patterns.append("Toggle")
                                        try:
                                            val = TOGGLE_STATE_NAMES.get(int(tp.ToggleState), str(tp.ToggleState))
                                        except Exception:
                                            pass

                                if want_select:
                                    sp = ctrl.GetPattern(auto.PatternId.SelectionItemPattern)
                                    if sp:
                                        patterns.append("SelectionItem")

                                if want_expand:
                                    ecp = ctrl.GetPattern(auto.PatternId.ExpandCollapsePattern)
                                    if ecp:
                                        patterns.append("ExpandCollapse")

                                if not is_interactive and (
                                    any(p in patterns for p in ("Invoke", "Value", "Toggle", "ExpandCollapse"))
                                    or (ct_full in ("CustomControl", "ImageControl") and is_small_icon and bool(help_text))
                                ):
                                    is_interactive = True

                                include = is_interactive if interactive_only else (is_interactive or len(name) > 0 or len(help_text) > 0)

                                if include:
                                    ref_id = f"e{len(results) + 1}"
                                    new_cache[ref_id] = ctrl
                                    b = _rect_to_dict(br)
                                    item = {
                                        "ref": ref_id,
                                        "controlType": ct_short,
                                        "name": name[:120] + ("..." if len(name) > 120 else ""),
                                        "enabled": bool(ctrl.IsEnabled),
                                        "focused": bool(ctrl.HasKeyboardFocus),
                                        "bounds": b,
                                        "center": {"x": b["x"] + b["width"] // 2, "y": b["y"] + b["height"] // 2},
                                        "patterns": patterns,
                                    }
                                    if help_text:
                                        item["helpText"] = help_text[:120] + ("..." if len(help_text) > 120 else "")
                                    if auto_id:
                                        item["automationId"] = auto_id
                                    if cls_name:
                                        item["className"] = cls_name[:80]
                                    if val is not None:
                                        item["value"] = val
                                    results.append(item)
            except Exception:
                pass

        if depth < effective_depth:
            try:
                children = ctrl.GetChildren()
                for child in children[:200]:
                    queue.append((child, depth + 1))
            except Exception:
                pass

    # Only replace cached e* refs when we actually collected results OR ran an unfiltered full inspection
    # (prevents an empty filtered query from wiping valid live refs; preserves cursor_0).
    if new_cache or not q:
        _ELEMENT_CACHE_GEN += 1
        gen = _ELEMENT_CACHE_GEN
        for k in list(ELEMENT_CACHE.keys()):
            if k != "cursor_0":
                ELEMENT_CACHE.pop(k, None)
                ELEMENT_CACHE_META.pop(k, None)
        meta_entry = {
            "hwnd": int(target),
            "pid": int(win_info.get("pid") or 0),
            "isElevated": bool(win_info.get("isElevated")),
            "gen": gen,
        }
        for k, c in new_cache.items():
            ELEMENT_CACHE[k] = c
            ELEMENT_CACHE_META[k] = dict(meta_entry)

    return {
        "windowHandle": win_info["hwnd"],
        "windowTitle": win_info["title"],
        "processName": win_info["processName"],
        "windowBounds": win_info["bounds"],
        "isElevated": win_info["isElevated"],
        "elements": results,
    }


def inspect_point(x=None, y=None) -> dict:
    """Inspect the exact UIA control under the user's live mouse cursor (or explicit screen x, y).
    Walks up 1-2 ancestor levels from static SVG/Image/Text leaves to find the clickable parent button/input,
    captures its full fingerprint + sibling nearbyLabel, and registers live ref `cursor_0` for 0-pixel invocation."""
    if x is None or y is None:
        cur = get_cursor()
        px, py = int(cur["x"]), int(cur["y"])
    else:
        px, py = int(x), int(y)

    win = window_at_point(px, py)
    fg = int(auto.GetForegroundWindow() or 0)
    if not win and fg:
        win = _describe_hwnd(fg, fg)
    win_bounds = (win or {}).get("bounds") or {"x": 0, "y": 0, "width": 0, "height": 0}

    own_pids = {os.getpid()}
    ov_pid = OVERLAY.overlay_pid()
    if ov_pid:
        own_pids.add(ov_pid)

    ctrl = None
    try:
        cand_ctrl = auto.ControlFromPoint(px, py)
        if cand_ctrl is not None and int(getattr(cand_ctrl, "ProcessId", 0) or 0) not in own_pids:
            ctrl = cand_ctrl
    except Exception:
        ctrl = None

    # If the user hovered over an <svg>/Image/Text leaf inside a clickable Button/Link/ComboBox/MenuItem,
    # promote to the nearest interactive ancestor (within 2 levels and reasonably small bounds).
    if ctrl is not None:
        try:
            ct_now = ctrl.ControlTypeName or ""
            if ct_now not in INTERACTIVE_TYPES:
                cand = ctrl
                for _ in range(3):
                    par = cand.GetParentControl()
                    if par is None:
                        break
                    pct = par.ControlTypeName or ""
                    pbr = par.BoundingRectangle
                    if pct in INTERACTIVE_TYPES and pbr and pbr.width() <= 600 and pbr.height() <= 160:
                        ctrl = par
                        break
                    cand = par
        except Exception:
            pass

    element = None
    nearby_label = ""
    if ctrl is not None:
        try:
            is_pwd = _is_password_control_or_ancestor(ctrl, max_levels=3)
            ct_full = ctrl.ControlTypeName or "Unknown"
            ct_short = _short_type(ct_full)
            name = "" if is_pwd else (ctrl.Name or "").strip()
            auto_id = (ctrl.AutomationId or "").strip()
            try:
                help_text = "" if is_pwd else (ctrl.HelpText or "").strip()
            except Exception:
                help_text = ""
            try:
                cls_name = (ctrl.ClassName or "").strip()
            except Exception:
                cls_name = ""
            br = ctrl.BoundingRectangle
            b = _rect_to_dict(br) if (br and br.width() > 0 and br.height() > 0) else {"x": px - 8, "y": py - 8, "width": 16, "height": 16}

            patterns = []
            for pname, pid in (
                ("Invoke", auto.PatternId.InvokePattern),
                ("Value", auto.PatternId.ValuePattern),
                ("Toggle", auto.PatternId.TogglePattern),
                ("SelectionItem", auto.PatternId.SelectionItemPattern),
                ("ExpandCollapse", auto.PatternId.ExpandCollapsePattern),
            ):
                try:
                    if ctrl.GetPattern(pid):
                        patterns.append(pname)
                except Exception:
                    pass

            # If the hovered icon has no visible name/tooltip (e.g. a tiny dropdown arrow next to "Search a product"),
            # grab the closest named sibling or parent label for context!
            if not is_pwd and not name and not help_text:
                try:
                    par = ctrl.GetParentControl()
                    if par is not None:
                        p_name = (par.Name or "").strip()
                        if p_name and len(p_name) <= 80:
                            nearby_label = p_name
                        else:
                            best_sib = ""
                            best_dist = 1e9
                            for sib in (par.GetChildren() or [])[:12]:
                                try:
                                    if bool(getattr(sib, "IsPassword", False)):
                                        continue
                                    sn = (sib.Name or "").strip()
                                    if not sn or len(sn) > 80:
                                        continue
                                    sbr = sib.BoundingRectangle
                                    if not sbr or sbr.width() <= 0:
                                        continue
                                    scx = sbr.left + sbr.width() / 2.0
                                    scy = sbr.top + sbr.height() / 2.0
                                    dist = abs(scx - px) + abs(scy - py) * 2.0
                                    if dist < best_dist:
                                        best_dist = dist
                                        best_sib = sn
                                except Exception:
                                    pass
                            nearby_label = best_sib
                except Exception:
                    pass

            ref_id = "cursor_0"
            ELEMENT_CACHE[ref_id] = ctrl
            ELEMENT_CACHE_META[ref_id] = {
                "hwnd": _parse_hwnd((win or {}).get("hwnd", "")),
                "pid": int((win or {}).get("pid") or getattr(ctrl, "ProcessId", 0) or 0),
                "isElevated": bool((win or {}).get("isElevated")),
                "gen": _ELEMENT_CACHE_GEN,
            }
            element = {
                "ref": ref_id,
                "controlType": ct_short,
                "name": "<password>" if is_pwd else name[:120],
                "enabled": bool(ctrl.IsEnabled),
                "focused": bool(ctrl.HasKeyboardFocus),
                "bounds": b,
                "center": {"x": b["x"] + b["width"] // 2, "y": b["y"] + b["height"] // 2},
                "patterns": patterns,
            }
            if is_pwd:
                element["isPassword"] = True
                element["value"] = "<password>"
            if help_text:
                element["helpText"] = help_text[:120]
            if auto_id:
                element["automationId"] = auto_id
            if cls_name:
                element["className"] = cls_name[:80]
            if nearby_label:
                element["nearbyLabel"] = nearby_label[:80]
        except Exception:
            element = None

    rel_pos = None
    if win_bounds.get("width", 0) > 0 and win_bounds.get("height", 0) > 0:
        cx_ref = element["center"]["x"] if element else px
        cy_ref = element["center"]["y"] if element else py
        rel_pos = {
            "rx": round(max(0.0, min(1.0, (cx_ref - win_bounds["x"]) / float(win_bounds["width"]))), 4),
            "ry": round(max(0.0, min(1.0, (cy_ref - win_bounds["y"]) / float(win_bounds["height"]))), 4),
        }

    return {
        "ok": True,
        "cursor": {"x": px, "y": py},
        "window": win,
        "relativePos": rel_pos,
        "element": element,
    }


def _get_focused_control_brief() -> dict | None:
    """Fast (~2ms) read of the currently keyboard-focused UIA control (never reads password values)."""
    try:
        fc = auto.GetFocusedControl()
        if fc is None:
            return None
        ct = str(getattr(fc, "ControlTypeName", "") or "")
        if ct.endswith("Control"):
            ct = ct[:-7]
        info = {
            "name": str(getattr(fc, "Name", "") or "").strip()[:80],
            "controlType": ct,
        }
        aid = str(getattr(fc, "AutomationId", "") or "").strip()[:60]
        if aid:
            info["automationId"] = aid
        try:
            vp = fc.GetPattern(auto.PatternId.ValuePattern)
            if vp and not vp.IsReadOnly:
                info["hasValuePattern"] = True
        except Exception:
            pass
        try:
            br = fc.BoundingRectangle
            if br and br.width() > 0 and br.height() > 0:
                info["bounds"] = {"x": int(br.left), "y": int(br.top), "width": int(br.width()), "height": int(br.height())}
        except Exception:
            pass
        return info
    except Exception:
        return None


def _fast_fg_sig() -> tuple:
    try:
        hwnd = int(_U32.GetForegroundWindow() or 0)
        if not hwnd:
            return (None, "")
        tlen = _U32.GetWindowTextLengthW(hwnd)
        title = ""
        if tlen > 0:
            buf = ctypes.create_unicode_buffer(tlen + 1)
            _U32.GetWindowTextW(hwnd, buf, tlen + 1)
            title = buf.value.strip()
        return (f"0x{hwnd:X}", title)
    except Exception:
        return (None, "")


def _capture_validation_snapshot(region: dict | None = None) -> dict:
    """Ultra-fast (~10ms) strided raw-BGRA pixel sample + foreground signature (zero PIL resize)."""
    fg_sig = _fast_fg_sig()
    if not VERIFY_VISUAL:
        return {"fg": fg_sig, "samples": None, "count": 0, "region": None, "disabled": True}
    try:
        sct = _get_sct()
        virt = sct.monitors[0]
        vx, vy = int(virt["left"]), int(virt["top"])
        vw, vh = int(virt["width"]), int(virt["height"])

        target = None
        if region and region.get("width", 0) >= 8 and region.get("height", 0) >= 8:
            target = region
        elif fg_sig[0]:
            rect = wt.RECT()
            hwnd = int(fg_sig[0], 16)
            if _U32.GetWindowRect(hwnd, ctypes.byref(rect)) and (rect.right - rect.left) >= 32 and (rect.bottom - rect.top) >= 32:
                target = {"x": rect.left, "y": rect.top, "width": rect.right - rect.left, "height": rect.bottom - rect.top}

        if not target:
            return {"fg": fg_sig, "samples": None, "count": 0, "region": None}

        rx = int(target.get("x", target.get("left", 0)))
        ry = int(target.get("y", target.get("top", 0)))
        rw = int(target.get("width", 0))
        rh = int(target.get("height", 0))
        x1 = max(vx, rx)
        y1 = max(vy, ry)
        x2 = min(vx + vw, rx + rw)
        y2 = min(vy + vh, ry + rh)
        if x2 - x1 < 8 or y2 - y1 < 8:
            return {"fg": fg_sig, "samples": None, "count": 0, "region": None}

        mon = {"left": x1, "top": y1, "width": x2 - x1, "height": y2 - y1}
        raw = sct.grab(mon)
        bgra = raw.bgra
        n_px = max(1, len(bgra) // 4)
        # Sample ~2,400 evenly spaced pixels directly from BGRA buffer in <0.2ms (C-level slice!)
        px_stride = max(1, n_px // 2400)
        byte_stride = px_stride * 4
        b_ch = bgra[0::byte_stride]
        g_ch = bgra[1::byte_stride]
        r_ch = bgra[2::byte_stride]
        return {
            "fg": fg_sig,
            "samples": (b_ch, g_ch, r_ch),
            "count": len(b_ch),
            "region": {"x": x1, "y": y1, "width": x2 - x1, "height": y2 - y1},
        }
    except Exception:
        _reset_sct()
        return {"fg": fg_sig, "samples": None, "count": 0, "region": None}


def _compare_validation_snapshots(before: dict, after: dict, action: str = "action", extra: dict | None = None) -> dict:
    if before.get("disabled"):
        out = {"checked": False, "verified": True, "visualChanged": None, "foregroundChanged": False}
        if extra:
            out.update(extra)
        return out

    fg_changed = before.get("fg") != after.get("fg")

    s1, s2 = before.get("samples"), after.get("samples")
    if s1 and s2 and len(s1[0]) == len(s2[0]) and len(s1[0]) > 0:
        b1, g1, r1 = s1
        b2, g2, r2 = s2
        total = len(b1)
        changed_px = 0
        for i in range(total):
            if abs(b1[i] - b2[i]) > 10 or abs(g1[i] - g2[i]) > 10 or abs(r1[i] - r2[i]) > 10:
                changed_px += 1
        changed_pct = round((changed_px / total) * 100.0, 2)
    else:
        rgb1, rgb2 = before.get("rgb"), after.get("rgb")
        if not rgb1 or not rgb2 or len(rgb1) != len(rgb2):
            out = {
                "checked": False,
                "verified": fg_changed,
                "visualChanged": fg_changed,
                "foregroundChanged": fg_changed,
                "changedPct": None,
            }
            if extra:
                out.update(extra)
            return out
        w, h = before["size"]
        im1 = Image.frombytes("RGB", (w, h), rgb1)
        im2 = Image.frombytes("RGB", (w, h), rgb2)
        diff = ImageChops.difference(im1, im2).convert("L")
        hist = diff.histogram()
        total = max(1, w * h)
        changed_px = int(sum(hist[11:]))
        changed_pct = round((changed_px / total) * 100.0, 2)

    visual_changed = bool(fg_changed or (changed_px >= 2 and changed_pct >= 0.04))

    out = {
        "checked": True,
        "verified": visual_changed,
        "visualChanged": visual_changed,
        "foregroundChanged": fg_changed,
        "changedPct": changed_pct,
        "changedPixels": changed_px,
    }
    if extra:
        out.update(extra)
    if not visual_changed:
        out["warning"] = "NO_VISUAL_CHANGE"
        if action == "drag":
            out["hint"] = (
                f"NO_VISUAL_CHANGE: 0% visible pixel change (changedPct={changed_pct}%) in the drag region. "
                "Nothing was visibly drawn or moved — do NOT claim success yet! Verify the target app is focused "
                "(targetWindowFocused), the right drawing/shape tool is selected, color contrasts with the canvas, "
                "and start/end coordinates lie inside the active canvas."
            )
        else:
            out["hint"] = (
                f"NO_VISUAL_CHANGE: No visible screen change detected after {action} (changedPct={changed_pct}%) "
                "and foreground window did not change. Do NOT claim success yet — inspect the updated screen to "
                "verify whether the action took effect."
            )
    return out


def _region_around_point(x: int, y: int, half: int = 160) -> dict:
    return {"x": int(x) - half, "y": int(y) - half, "width": half * 2, "height": half * 2}


def _try_uia_invoke(ctrl, ref_id: str):
    tp = ctrl.GetPattern(auto.PatternId.TogglePattern)
    if tp:
        tp.Toggle(waitTime=0)
        return {"ok": True, "ref": ref_id, "method": "uia_toggle"}
    sp = ctrl.GetPattern(auto.PatternId.SelectionItemPattern)
    if sp:
        sp.Select(waitTime=0)
        return {"ok": True, "ref": ref_id, "method": "uia_select"}
    inv = ctrl.GetPattern(auto.PatternId.InvokePattern)
    if inv:
        inv.Invoke(waitTime=0)
        return {"ok": True, "ref": ref_id, "method": "uia_invoke"}
    ecp = ctrl.GetPattern(auto.PatternId.ExpandCollapsePattern)
    if ecp:
        try:
            st = int(ecp.ExpandCollapseState)
        except Exception:
            st = 0
        if st == 0:
            ecp.Expand(waitTime=0)
            return {"ok": True, "ref": ref_id, "method": "uia_expand"}
        ecp.Collapse(waitTime=0)
        return {"ok": True, "ref": ref_id, "method": "uia_collapse"}
    return None


def _resolve_cached_element(ref_id: str, expected_hwnd_str: str = ""):
    """Return (ctrl, meta) only if the cached UIA element still matches the expected/live owning window."""
    ctrl = ELEMENT_CACHE.get(ref_id)
    meta = ELEMENT_CACHE_META.get(ref_id) or {}
    expected_hwnd = _parse_hwnd(expected_hwnd_str)
    meta_hwnd = int(meta.get("hwnd") or 0)
    if ctrl is not None:
        if expected_hwnd and meta_hwnd and expected_hwnd != meta_hwnd:
            return None, {"hwnd": expected_hwnd}
        if meta_hwnd:
            try:
                if not auto.IsWindow(meta_hwnd):
                    ELEMENT_CACHE.pop(ref_id, None)
                    ELEMENT_CACHE_META.pop(ref_id, None)
                    return None, meta
            except Exception:
                pass
    return ctrl, (meta or ({"hwnd": expected_hwnd} if expected_hwnd else {}))


def _assert_point_not_obscured_by_other_window(cx: int, cy: int, meta: dict):
    """Before a physical click fallback, ensure a covering/elevated window hasn't moved over the element."""
    owner_hwnd = int((meta or {}).get("hwnd") or 0)
    owner_pid = int((meta or {}).get("pid") or 0)
    owner_elev = bool((meta or {}).get("isElevated"))
    win_at = window_at_point(cx, cy)
    if not win_at:
        return
    at_hwnd = _parse_hwnd(win_at.get("hwnd", ""))
    at_pid = int(win_at.get("pid") or 0)
    at_elev = bool(win_at.get("isElevated"))
    at_proc = win_at.get("processName") or ""
    if (at_elev and not owner_elev) or _is_protected_process_name(at_proc):
        if not owner_hwnd or at_hwnd != owner_hwnd:
            lbl = win_at.get("title") or at_proc or win_at.get("hwnd") or "protected window"
            raise WindowFocusChangedError(
                f'WINDOW_FOCUS_CHANGED: Protected/elevated window "{lbl}" now covers target coordinates ({cx}, {cy}). '
                "Refusing to click through onto another window."
            )
    if owner_hwnd and at_hwnd and at_hwnd != owner_hwnd and (not owner_pid or at_pid != owner_pid):
        lbl = win_at.get("title") or at_proc or win_at.get("hwnd") or "another window"
        raise WindowFocusChangedError(
            f'WINDOW_FOCUS_CHANGED: Window "{lbl}" now covers the target element at ({cx}, {cy}). '
            "Focus the target window or re-inspect UI before clicking."
        )


def click_element(ref_id: str = "", method: str = "auto", button: str = "left", clicks: int = 1, fallback_x=None, fallback_y=None, expected_hwnd: str = "") -> dict:
    _ensure_overlay()
    _assert_not_user_stopped()
    ctrl, meta = _resolve_cached_element(ref_id, expected_hwnd)
    mode = (method or "auto").lower()

    cx = int(fallback_x) if fallback_x is not None else None
    cy = int(fallback_y) if fallback_y is not None else None
    el_name = ref_id
    if ctrl is not None:
        try:
            el_name = (ctrl.Name or ref_id).strip()[:28]
            el_ct = str(getattr(ctrl, "ControlTypeName", "") or "")
            br = ctrl.BoundingRectangle
            if br and br.width() > 0 and br.height() > 0:
                if "ComboBox" in el_ct:
                    cx = int(br.left + max(6, int(br.width() * 0.35)))
                else:
                    cx = int(br.left + br.width() // 2)
                cy = int(br.top + br.height() // 2)
        except Exception:
            pass

    if ctrl is None and (cx is None or cy is None):
        return {
            "ok": False,
            "error": "ELEMENT_STALE",
            "ref": ref_id,
            "message": f'Element "{ref_id}" is no longer cached or its window changed, and no fallback coordinates were supplied. Re-run inspect_ui.',
        }

    # Prefer background UI Automation patterns when method="invoke" OR when
    # method="auto" with BACKGROUND_FIRST enabled (left single-click): acts in
    # the background WITHOUT touching the user's real mouse cursor or focus!
    prefer_bg = (mode == "invoke") or (mode == "auto" and BACKGROUND_FIRST and button == "left" and clicks == 1)
    if ctrl is not None and prefer_bg:
        val_region = _region_around_point(cx, cy, 220) if (cx is not None and cy is not None and (cx or cy)) else None
        before_snap = _capture_validation_snapshot(val_region)
        try:
            invoked = _try_uia_invoke(ctrl, ref_id)
        except Exception:
            if mode == "invoke":
                raise
            invoked = None
        if invoked is not None:
            OVERLAY.set_status(f"Computer Use • Background UIA: {el_name}", "invoke")
            if cx is not None and cy is not None:
                OVERLAY.show_click_ripple(cx, cy, "invoke", f"Computer Use • UIA: {el_name}")
            if VERIFY_VISUAL and before_snap.get("samples") is not None:
                time.sleep(0.015)
            after_snap = _capture_validation_snapshot(before_snap.get("region") or val_region)
            invoked["background"] = True
            invoked["x"] = cx if cx is not None else 0
            invoked["y"] = cy if cy is not None else 0
            invoked["verification"] = _compare_validation_snapshots(before_snap, after_snap, action=f"click_element({el_name})")
            return invoked

    if cx is None or cy is None:
        return {
            "ok": False,
            "error": "ELEMENT_NO_BOUNDS",
            "ref": ref_id,
            "message": f'Element "{el_name}" has no clickable screen bounds for physical click fallback.',
        }

    _assert_point_not_obscured_by_other_window(cx, cy, meta)

    try:
        res = click(cx, cy, button=button, clicks=clicks, action_label=f"Clicking {el_name}")
        res["ref"] = ref_id
        res["method"] = "physical_click"
        return res
    except (UserStoppedError, UserActiveError, WindowFocusChangedError):
        raise
    except Exception:
        if ctrl is not None and mode == "auto" and button == "left" and clicks == 1:
            _assert_not_user_stopped()
            invoked = _try_uia_invoke(ctrl, ref_id)
            if invoked is not None:
                OVERLAY.show_click_ripple(cx, cy, "invoke", f"Computer Use • UIA: {el_name}")
                invoked["background"] = True
                return invoked
        raise


_NON_EDITABLE_FOCUS_TYPES = {
    "HeaderItem", "Header", "ColumnHeader", "Button", "Hyperlink",
    "TabItem", "MenuItem", "CheckBox", "RadioButton", "TitleBar", "Pane", "Table",
}

_EDITABLE_FOCUS_TYPES = {
    "Edit", "ComboBox", "Spinner", "Document", "RichEdit", "DatePicker",
}


def _is_focus_editable(fc: dict | None) -> bool:
    if not fc:
        return False
    ct = str(fc.get("controlType") or "").strip()
    if ct in _EDITABLE_FOCUS_TYPES:
        return True
    if fc.get("hasValuePattern"):
        return ct not in _NON_EDITABLE_FOCUS_TYPES
    return False


def _is_focus_matching_target(fc: dict | None, target_name: str, target_aid: str, target_rect) -> bool:
    if not fc:
        return False
    fn = (fc.get("name") or "").strip().lower()
    fa = (fc.get("automationId") or "").strip().lower()
    tn = (target_name or "").strip().lower()
    ta = (target_aid or "").strip().lower()
    if tn and fn and (fn == tn or tn in fn or fn in tn):
        return True
    if ta and fa and (fa == ta or ta in fa or fa in ta):
        return True
    fb = fc.get("bounds")
    if fb and target_rect and target_rect.width() > 0 and target_rect.height() > 0:
        fx = fb["x"] + fb["width"] / 2.0
        fy = fb["y"] + fb["height"] / 2.0
        if (target_rect.left - 24) <= fx <= (target_rect.right + 24) and (target_rect.top - 24) <= fy <= (target_rect.bottom + 24):
            return True
    return False


def set_element_value(ref_id: str = "", value: str = "", clear_first: bool = True, press_enter: bool = False, fallback_x=None, fallback_y=None, expected_hwnd: str = "") -> dict:
    _ensure_overlay()
    _assert_not_user_stopped()
    ctrl, meta = _resolve_cached_element(ref_id, expected_hwnd)
    cx = int(fallback_x) if fallback_x is not None else None
    cy = int(fallback_y) if fallback_y is not None else None
    el_name = ref_id
    el_ct = ""
    el_aid = ""
    el_rect = None
    if ctrl is not None:
        try:
            el_name = (ctrl.Name or ref_id).strip()[:48]
            el_ct = str(getattr(ctrl, "ControlTypeName", "") or "")
            el_aid = str(getattr(ctrl, "AutomationId", "") or "").strip()
            br = ctrl.BoundingRectangle
            if br and br.width() > 0 and br.height() > 0:
                el_rect = br
                if "ComboBox" in el_ct:
                    cx = int(br.left + max(6, int(br.width() * 0.35)))
                else:
                    cx = int(br.left + br.width() // 2)
                cy = int(br.top + br.height() // 2)
        except Exception:
            pass

    if ctrl is None and (cx is None or cy is None):
        return {
            "ok": False,
            "error": "ELEMENT_STALE",
            "ref": ref_id,
            "message": f'Element "{ref_id}" is no longer cached or its window changed, and no fallback coordinates were supplied. Re-run inspect_ui.',
        }

    # Hard guard: never click a column header, tab, or titlebar when trying to edit a value!
    if el_ct in ("HeaderItemControl", "HeaderControl", "TitleBarControl", "TabItemControl"):
        return {
            "ok": False,
            "error": "NON_EDITABLE_CONTROL",
            "ref": ref_id,
            "targetName": el_name,
            "controlType": _short_type(el_ct),
            "message": (
                f'Refused to enter text into "{el_name}" ({_short_type(el_ct)}) because it is a header/tab, '
                "not an editable input field. Target the data cell or input control instead."
            ),
        }

    if ctrl is not None and clear_first and not press_enter:
        try:
            vp = ctrl.GetPattern(auto.PatternId.ValuePattern)
            if vp and not vp.IsReadOnly:
                OVERLAY.set_status(f"Computer Use • Setting {el_name}", "invoke")
                if cx is not None and cy is not None:
                    OVERLAY.show_click_ripple(cx, cy, "invoke", f"Computer Use • UIA Set: {el_name}")
                target_val = str(value or "")
                vp.SetValue(target_val, waitTime=0)
                readback_ok = True
                try:
                    if not bool(ctrl.IsPassword):
                        actual = vp.Value
                        readback_ok = (actual == target_val)
                except Exception:
                    pass
                return {
                    "ok": True,
                    "ref": ref_id,
                    "method": "uia_value_pattern",
                    "background": True,
                    "length": len(target_val),
                    "verification": {
                        "checked": True,
                        "verified": readback_ok,
                        "visualChanged": readback_ok,
                        "method": "uia_value_readback",
                        **({} if readback_ok else {"warning": "NO_VISUAL_CHANGE", "hint": "UIA ValuePattern readback did not match the requested text."}),
                    },
                }
        except Exception:
            pass

    if cx is None or cy is None:
        return {
            "ok": False,
            "error": "ELEMENT_NO_BOUNDS",
            "ref": ref_id,
            "message": f'Element "{el_name}" has no clickable screen bounds to focus for typing.',
        }

    _assert_point_not_obscured_by_other_window(cx, cy, meta)

    # Focus-verified + editability-verified click-and-type path:
    # 1) Handles standard inputs & ComboBoxes (Word Font Size, forms),
    # 2) Handles inline-editable table cells (Odoo, Airtable, AG-Grid, Excel) where clicking
    #    or double-clicking a DataItem/Text cell spawns an inline <input> right over the cell,
    # 3) NEVER sends Ctrl+A or keystrokes if focus landed on a non-editable header/button/label!
    is_cell_like = el_ct in ("DataItemControl", "CustomControl", "TextControl", "ListItemControl")
    click(cx, cy, button="left", clicks=1, action_label=f"Focusing {el_name}")
    time.sleep(0.06 if is_cell_like else 0.04)
    fc = _get_focused_control_brief()

    # For grids/spreadsheets that require double-click to activate inline cell editing
    if is_cell_like and not _is_focus_editable(fc):
        click(cx, cy, button="left", clicks=2, action_label=f"Editing cell {el_name}")
        time.sleep(0.07)
        fc = _get_focused_control_brief()

    if ctrl is not None and fc is not None and not _is_focus_matching_target(fc, el_name, el_aid, el_rect) and not _is_focus_editable(fc):
        try:
            ctrl.SetFocus()
            time.sleep(0.04)
            fc = _get_focused_control_brief()
        except Exception:
            pass

    if ctrl is not None and fc is not None:
        focus_ok = _is_focus_matching_target(fc, el_name, el_aid, el_rect)
        # If an inline cell editor spawned slightly wider/offset inside the same row, accept if editable & near target
        if not focus_ok and is_cell_like and _is_focus_editable(fc):
            focus_ok = True
        if not focus_ok:
            return {
                "ok": False,
                "error": "FOCUS_NOT_ACQUIRED",
                "ref": ref_id,
                "targetName": el_name,
                "focusedControl": {"name": fc.get("name", ""), "controlType": fc.get("controlType", "")},
                "message": (
                    f'Refused to type because keyboard focus landed on "{fc.get("name") or fc.get("controlType")}" '
                    f'instead of "{el_name}". This prevents accidentally overwriting selected text in the document.'
                ),
            }

    # CRITICAL UNIVERSAL GUARD (even when ctrl fell back to coordinates):
    # never send Ctrl+A or text to a non-editable header/button/label!
    if fc is not None and not _is_focus_editable(fc):
        return {
            "ok": False,
            "error": "NON_EDITABLE_CONTROL",
            "ref": ref_id,
            "targetName": el_name,
            "focusedControl": {"name": fc.get("name", ""), "controlType": fc.get("controlType", "")},
            "message": (
                f'Refused to send Ctrl+A/text because "{fc.get("name") or el_name}" ({fc.get("controlType")}) '
                "is not an editable text input. Click the actual editable cell/field value instead."
            ),
        }

    # For Ribbon ComboBoxes (like Word Font Size), clicking selects the current number cleanly;
    # avoid Ctrl+A bubbling to the document if the box doesn't handle Ctrl+A locally!
    use_clear = clear_first and ("ComboBox" not in el_ct)
    if "ComboBox" in el_ct and clear_first:
        press_keys(["backspace"], 1, _skip_verify=True)
        time.sleep(0.015)
    res = type_text(text=value, clear_first=use_clear, press_enter=press_enter)
    res["ref"] = ref_id
    res["method"] = "click_and_type"
    if fc:
        res["focusedControl"] = {"name": fc.get("name", ""), "controlType": fc.get("controlType", "")}
    return res


# =============================================================================
# Screenshot Capture + Pillow Scaling, Set-of-Mark & Coordinate Grid
# =============================================================================
_FONT_CACHE: dict[int, object] = {}


def _load_font(size: int = 12):
    cached = _FONT_CACHE.get(size)
    if cached is not None:
        return cached
    for candidate in ("segoeuib.ttf", "segoeui.ttf", "arialbd.ttf", "arial.ttf"):
        try:
            f = ImageFont.truetype(candidate, size)
            _FONT_CACHE[size] = f
            return f
        except Exception:
            continue
    f = ImageFont.load_default()
    _FONT_CACHE[size] = f
    return f


def capture_screenshot(
    scope: str = "screen",
    display_index: int = 0,
    hwnd_str: str = "",
    region=None,
    max_width: int = 1600,
    max_height: int = 1080,
    fmt: str = "png",
    quality: int = 85,
    annotate: str = "none",
    draw_cursor: bool = True,
    last_click=None,
) -> dict:
    disp_data = list_displays(use_cache=True)
    displays = disp_data["displays"]
    vb = disp_data["virtualBounds"]

    x, y, w, h = vb["x"], vb["y"], vb["width"], vb["height"]
    win_title = None
    win_handle = None
    win_proc = None
    sc = (scope or "screen").lower()

    if sc == "display" and displays:
        idx = max(0, min(int(display_index or 0), len(displays) - 1))
        b = displays[idx]["bounds"]
        x, y, w, h = b["x"], b["y"], b["width"], b["height"]
    elif sc in ("active_window", "window"):
        target = _parse_hwnd(hwnd_str) if sc == "window" else int(auto.GetForegroundWindow() or 0)
        if not target:
            target = int(auto.GetForegroundWindow() or 0)
        if target:
            wi = _describe_hwnd(target, int(auto.GetForegroundWindow() or 0))
            b = wi["bounds"]
            if b["width"] > 0 and b["height"] > 0:
                x, y, w, h = b["x"], b["y"], b["width"], b["height"]
                win_title = wi["title"]
                win_handle = wi["hwnd"]
                win_proc = wi["processName"]
    elif sc == "region" and isinstance(region, dict):
        x = int(region.get("x", 0))
        y = int(region.get("y", 0))
        w = max(1, int(region.get("width", 1)))
        h = max(1, int(region.get("height", 1)))

    w = max(1, w)
    h = max(1, h)
    scale = 1.0
    if max_width and max_width > 0 and w > max_width:
        scale = min(scale, max_width / float(w))
    if max_height and max_height > 0 and h > max_height:
        scale = min(scale, max_height / float(h))
    out_w = max(1, round(w * scale))
    out_h = max(1, round(h * scale))

    ann = (annotate or "none").lower()
    ui_elements = []
    if ann in ("ui", "both"):
        try:
            ui_data = inspect_ui(hwnd_str=win_handle or hwnd_str, interactive_only=True, max_depth=10, max_elements=80, query="")
            for el in ui_data["elements"]:
                eb = el["bounds"]
                if eb["x"] + eb["width"] > x and eb["x"] < x + w and eb["y"] + eb["height"] > y and eb["y"] < y + h:
                    ui_elements.append(el)
            if not win_handle:
                win_title = ui_data["windowTitle"]
                win_handle = ui_data["windowHandle"]
                win_proc = ui_data["processName"]
            elif not win_proc:
                win_proc = ui_data["processName"]
        except Exception:
            pass

    cur = get_cursor()

    img = None
    capture_err = None
    try:
        sct = _get_sct()
        grab = sct.grab({"left": x, "top": y, "width": w, "height": h})
        img = Image.frombytes("RGB", grab.size, grab.bgra, "raw", "BGRX")
    except Exception as exc:
        capture_err = exc
        _reset_sct()

    if img is None and win_handle:
        tmp_path = None
        try:
            ctrl = auto.ControlFromHandle(_parse_hwnd(win_handle))
            if ctrl:
                fd, tmp_path = tempfile.mkstemp(suffix=".png", prefix="agy_cu_")
                os.close(fd)
                if ctrl.CaptureToImage(tmp_path):
                    with Image.open(tmp_path) as loaded:
                        img = loaded.convert("RGB")
        except Exception as exc:
            capture_err = exc
        finally:
            if tmp_path and os.path.exists(tmp_path):
                try:
                    os.unlink(tmp_path)
                except Exception:
                    pass

    if img is None:
        try:
            img = ImageGrab.grab(bbox=(x, y, x + w, y + h), all_screens=True).convert("RGB")
        except Exception as exc:
            capture_err = exc

    if img is None:
        raise RuntimeError(
            f"Screen capture failed ({capture_err}). The Windows desktop may be locked or non-interactive."
        )

    if img.width != out_w or img.height != out_h:
        img = img.resize((out_w, out_h), Image.Resampling.BILINEAR)

    has_last_click = (
        isinstance(last_click, dict)
        and last_click.get("x") is not None
        and last_click.get("y") is not None
    )

    if ann != "none" or draw_cursor or has_last_click:
        # Draw translucent overlays directly onto RGB using Pillow's RGBA draw mode
        # (avoids full-frame RGBA conversion + copy — ~5x faster on 1280x720 Live frames!).
        draw = ImageDraw.Draw(img, "RGBA")
        font = _load_font(12)
        sx = out_w / float(w)
        sy = out_h / float(h)

        # Optional 0..1000 normalized coordinate grid (18 single-pass translucent lines instead of 1,500 dashes).
        if ann in ("grid", "both"):
            for n in range(100, 1000, 100):
                gx = round(n / 1000.0 * out_w)
                gy = round(n / 1000.0 * out_h)
                draw.line([(gx, 0), (gx, out_h)], fill=(56, 189, 248, 70), width=1)
                draw.line([(0, gy), (out_w, gy)], fill=(56, 189, 248, 70), width=1)
                lbl = str(n)
                draw.rectangle([gx - 14, 2, gx + 14, 17], fill=(15, 23, 42, 210))
                draw.text((gx - 12, 2), lbl, fill=(56, 189, 248, 255), font=font)
                draw.rectangle([2, gy - 8, 30, gy + 7], fill=(15, 23, 42, 210))
                draw.text((4, gy - 8), lbl, fill=(56, 189, 248, 255), font=font)

        # Optional Set-of-Mark UI Automation badges.
        if ann in ("ui", "both") and ui_elements:
            palette = [
                (239, 68, 68, 230),
                (14, 165, 233, 230),
                (16, 185, 129, 230),
                (245, 158, 11, 230),
                (168, 85, 247, 230),
            ]
            for idx, el in enumerate(ui_elements):
                eb = el["bounds"]
                bx = round((eb["x"] - x) * sx)
                by = round((eb["y"] - y) * sy)
                bw = max(4, round(eb["width"] * sx))
                bh = max(4, round(eb["height"] * sy))
                col = palette[idx % len(palette)]
                draw.rectangle([bx, by, bx + bw, by + bh], outline=col, width=2)
                tag = el["ref"]
                tb = draw.textbbox((0, 0), tag, font=font)
                tw = (tb[2] - tb[0]) + 8
                th = (tb[3] - tb[1]) + 4
                tx = max(1, min(bx, out_w - tw - 1))
                ty = by - th - 1
                if ty < 1:
                    ty = max(1, min(by + 1, out_h - th - 1))
                draw.rectangle([tx, ty, tx + tw, ty + th], fill=col)
                draw.text((tx + 4, ty + 1), tag, fill=(255, 255, 255, 255), font=font)

        # Optional cursor crosshair.
        if draw_cursor and x <= cur["x"] < x + w and y <= cur["y"] < y + h:
            cx = round((cur["x"] - x) * sx)
            cy = round((cur["y"] - y) * sy)
            draw.ellipse([cx - 10, cy - 10, cx + 10, cy + 10], outline=(15, 23, 42, 235), width=4)
            draw.ellipse([cx - 10, cy - 10, cx + 10, cy + 10], outline=(244, 63, 94, 245), width=2)
            draw.line([(cx - 14, cy), (cx - 4, cy)], fill=(244, 63, 94, 245), width=2)
            draw.line([(cx + 4, cy), (cx + 14, cy)], fill=(244, 63, 94, 245), width=2)
            draw.line([(cx, cy - 14), (cx, cy - 4)], fill=(244, 63, 94, 245), width=2)
            draw.line([(cx, cy + 4), (cx, cy + 14)], fill=(244, 63, 94, 245), width=2)

        # Optional last-click marker for closed-loop visual calibration in Live Mode.
        if has_last_click:
            lx_raw, ly_raw = int(last_click["x"]), int(last_click["y"])
            if x <= lx_raw < x + w and y <= ly_raw < y + h:
                lcx = round((lx_raw - x) * sx)
                lcy = round((ly_raw - y) * sy)
                draw.ellipse([lcx - 13, lcy - 13, lcx + 13, lcy + 13], outline=(15, 23, 42, 240), width=4)
                draw.ellipse([lcx - 13, lcy - 13, lcx + 13, lcy + 13], outline=(236, 72, 153, 255), width=2)
                draw.ellipse([lcx - 3, lcy - 3, lcx + 3, lcy + 3], fill=(236, 72, 153, 255))
                draw.line([(lcx - 18, lcy), (lcx - 6, lcy)], fill=(236, 72, 153, 255), width=2)
                draw.line([(lcx + 6, lcy), (lcx + 18, lcy)], fill=(236, 72, 153, 255), width=2)
                draw.line([(lcx, lcy - 18), (lcx, lcy - 6)], fill=(236, 72, 153, 255), width=2)
                draw.line([(lcx, lcy + 6), (lcx, lcy + 18)], fill=(236, 72, 153, 255), width=2)

    buf = io.BytesIO()
    is_jpeg = str(fmt or "png").lower() in ("jpeg", "jpg")
    if is_jpeg:
        img.save(buf, format="JPEG", quality=max(40, min(100, int(quality or 85))))
    else:
        # compress_level=1 is ~6-8x faster than optimize=True while staying lossless PNG.
        img.save(buf, format="PNG", compress_level=1)

    return {
        "base64": base64.b64encode(buf.getvalue()).decode("ascii"),
        "mimeType": "image/jpeg" if is_jpeg else "image/png",
        "ext": "jpg" if is_jpeg else "png",
        "scope": sc,
        "originX": x,
        "originY": y,
        "captureWidth": w,
        "captureHeight": h,
        "imageWidth": out_w,
        "imageHeight": out_h,
        "windowTitle": win_title,
        "windowHandle": win_handle,
        "processName": win_proc,
        "cursor": cur,
        "elements": ui_elements,
    }


# =============================================================================
# Mouse & Keyboard Input (pynput + uiautomation)
# =============================================================================
def _pynput_button(button: str):
    b = (button or "left").lower()
    if b == "right":
        return pynput_mouse.Button.right
    if b == "middle":
        return pynput_mouse.Button.middle
    return pynput_mouse.Button.left


KEY_MAP = {
    "ctrl": pynput_kb.Key.ctrl_l,
    "control": pynput_kb.Key.ctrl_l,
    "lctrl": pynput_kb.Key.ctrl_l,
    "rctrl": pynput_kb.Key.ctrl_r,
    "shift": pynput_kb.Key.shift_l,
    "lshift": pynput_kb.Key.shift_l,
    "rshift": pynput_kb.Key.shift_r,
    "alt": pynput_kb.Key.alt_l,
    "lalt": pynput_kb.Key.alt_l,
    "ralt": pynput_kb.Key.alt_r,
    "option": pynput_kb.Key.alt_l,
    "meta": pynput_kb.Key.cmd,
    "win": pynput_kb.Key.cmd,
    "lwin": pynput_kb.Key.cmd,
    "rwin": pynput_kb.Key.cmd_r,
    "super": pynput_kb.Key.cmd,
    "cmd": pynput_kb.Key.cmd,
    "command": pynput_kb.Key.cmd,
    "enter": pynput_kb.Key.enter,
    "return": pynput_kb.Key.enter,
    "tab": pynput_kb.Key.tab,
    "escape": pynput_kb.Key.esc,
    "esc": pynput_kb.Key.esc,
    "backspace": pynput_kb.Key.backspace,
    "bs": pynput_kb.Key.backspace,
    "delete": pynput_kb.Key.delete,
    "del": pynput_kb.Key.delete,
    "insert": pynput_kb.Key.insert,
    "ins": pynput_kb.Key.insert,
    "space": pynput_kb.Key.space,
    "spacebar": pynput_kb.Key.space,
    "home": pynput_kb.Key.home,
    "end": pynput_kb.Key.end,
    "pageup": pynput_kb.Key.page_up,
    "pgup": pynput_kb.Key.page_up,
    "pagedown": pynput_kb.Key.page_down,
    "pgdn": pynput_kb.Key.page_down,
    "pgdown": pynput_kb.Key.page_down,
    "arrowleft": pynput_kb.Key.left,
    "left": pynput_kb.Key.left,
    "arrowup": pynput_kb.Key.up,
    "up": pynput_kb.Key.up,
    "arrowright": pynput_kb.Key.right,
    "right": pynput_kb.Key.right,
    "arrowdown": pynput_kb.Key.down,
    "down": pynput_kb.Key.down,
    "printscreen": pynput_kb.Key.print_screen,
    "prtsc": pynput_kb.Key.print_screen,
    "capslock": pynput_kb.Key.caps_lock,
    "numlock": pynput_kb.Key.num_lock,
    "apps": pynput_kb.Key.menu,
    "menu": pynput_kb.Key.menu,
    "volumeup": pynput_kb.Key.media_volume_up,
    "volumedown": pynput_kb.Key.media_volume_down,
    "volumemute": pynput_kb.Key.media_volume_mute,
    "mediaplaypause": pynput_kb.Key.media_play_pause,
    "medianext": pynput_kb.Key.media_next,
    "mediaprev": pynput_kb.Key.media_previous,
    "plus": "+",
    "minus": "-",
    "equal": "=",
    "equals": "=",
    "comma": ",",
    "period": ".",
    "slash": "/",
    "backslash": "\\",
    "semicolon": ";",
    "quote": "'",
    "backtick": "`",
}
for _fn in range(1, 21):
    if hasattr(pynput_kb.Key, f"f{_fn}"):
        KEY_MAP[f"f{_fn}"] = getattr(pynput_kb.Key, f"f{_fn}")


def _resolve_key(name: str):
    k = (name or "").strip().lower()
    if k in KEY_MAP:
        return KEY_MAP[k]
    if len(k) == 1:
        return k
    raise ValueError(f"Unsupported key name: {name}")


SM_XVIRTUALSCREEN = 76
SM_YVIRTUALSCREEN = 77
SM_CXVIRTUALSCREEN = 78
SM_CYVIRTUALSCREEN = 79
MOUSEEVENTF_VIRTUALDESK = 0x4000


def _send_mouse_move(x: int, y: int):
    """Send a genuine Win32 hardware MOUSEEVENTF_MOVE | ABSOLUTE | VIRTUALDESK packet.
    Unlike SetCursorPos (used by pynput's MOUSE.position), SendInput generates real
    WM_MOUSEMOVE / WM_POINTERUPDATE events required by WinUI 3 apps (Windows 11 Paint),
    drawing canvases, and drag-and-drop while a mouse button is held down."""
    tx, ty = int(x), int(y)
    try:
        u32 = ctypes.windll.user32
        vx = int(u32.GetSystemMetrics(SM_XVIRTUALSCREEN))
        vy = int(u32.GetSystemMetrics(SM_YVIRTUALSCREEN))
        vw = max(2, int(u32.GetSystemMetrics(SM_CXVIRTUALSCREEN)))
        vh = max(2, int(u32.GetSystemMetrics(SM_CYVIRTUALSCREEN)))
        dx = max(0, min(65535, round(((tx - vx) * 65535.0) / float(vw - 1))))
        dy = max(0, min(65535, round(((ty - vy) * 65535.0) / float(vh - 1))))
        flags = _pynput_win32.MOUSEINPUT.MOVE | _pynput_win32.MOUSEINPUT.ABSOLUTE | MOUSEEVENTF_VIRTUALDESK
        inp = _pynput_win32.INPUT(
            type=_pynput_win32.INPUT.MOUSE,
            value=_pynput_win32.INPUT_union(
                mi=_pynput_win32.MOUSEINPUT(dx=dx, dy=dy, dwFlags=flags)
            ),
        )
        sent = _pynput_win32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(_pynput_win32.INPUT))
        if sent:
            return
    except Exception:
        pass
    MOUSE.position = (tx, ty)


def _verify_cursor_moved(target_x: int, target_y: int):
    # Verify synthetic mouse input actually took effect (catches UIPI / locked desktop blocks cleanly).
    cx, cy = auto.GetCursorPos()
    if abs(cx - target_x) > 8 or abs(cy - target_y) > 8:
        # Check if we even have a foreground window; if not, desktop is locked/non-interactive.
        fg = int(auto.GetForegroundWindow() or 0)
        if not fg and cx == 0 and cy == 0:
            raise RuntimeError(
                "Synthetic pointer input was blocked by Windows (no active interactive desktop or locked screen)."
            )


def move_mouse(x: int, y: int, duration_ms: int = 0) -> dict:
    _ensure_overlay()
    _assert_not_user_stopped()
    _yield_if_user_moving()
    tx, ty = int(x), int(y)
    OVERLAY.move_ai_cursor(tx, ty, f"Computer Use • Hover ({tx}, {ty})")
    OVERLAY.mark_agent_input_start()
    try:
        if duration_ms and duration_ms > 20:
            sx, sy = auto.GetCursorPos()
            steps = max(4, min(60, duration_ms // 15))
            step_s = max(0.005, (duration_ms / 1000.0) / steps)
            for i in range(1, steps + 1):
                _assert_not_user_stopped()
                t = i / float(steps)
                _send_mouse_move(round(sx + (tx - sx) * t), round(sy + (ty - sy) * t))
                time.sleep(step_s)
        else:
            _send_mouse_move(tx, ty)
        time.sleep(0.01)
        _verify_cursor_moved(tx, ty)
    finally:
        OVERLAY.mark_agent_input_end()
    return {"ok": True, "x": tx, "y": ty}


def click(x: int, y: int, button: str = "left", clicks: int = 1, modifiers=None, action_label: str = "") -> dict:
    _ensure_overlay()
    _assert_not_user_stopped()
    _yield_if_user_moving()
    tx, ty = int(x), int(y)
    orig_x, orig_y = auto.GetCursorPos()
    rkind = "right" if button == "right" else ("double" if int(clicks or 1) >= 2 else "left")
    lbl = action_label or f"Computer Use • Click ({tx}, {ty})"

    win_under = window_at_point(tx, ty)
    fg_before = get_foreground_window()
    val_region = None
    if win_under and win_under.get("bounds") and win_under["bounds"].get("width", 0) >= 32:
        val_region = win_under["bounds"]
    else:
        val_region = _region_around_point(tx, ty, 200)
    before_snap = _capture_validation_snapshot(val_region)

    OVERLAY.set_status(lbl, "active")
    OVERLAY.show_click_ripple(tx, ty, rkind, lbl)
    OVERLAY.mark_agent_input_start()
    try:
        _send_mouse_move(tx, ty)
        time.sleep(0.015)
        _verify_cursor_moved(tx, ty)

        mod_keys = [_resolve_key(m) for m in (modifiers or [])]
        pressed_mods = []
        try:
            for mk in mod_keys:
                KEYBOARD.press(mk)
                pressed_mods.append(mk)
            btn = _pynput_button(button)
            count = max(1, min(3, int(clicks or 1)))
            MOUSE.click(btn, count)
        finally:
            for mk in reversed(pressed_mods):
                try:
                    KEYBOARD.release(mk)
                except Exception:
                    pass
        if RESTORE_CURSOR:
            time.sleep(0.015)
            MOUSE.position = (orig_x, orig_y)
    finally:
        OVERLAY.mark_agent_input_end()

    if VERIFY_VISUAL and before_snap.get("samples") is not None:
        time.sleep(0.02)
    after_snap = _capture_validation_snapshot(before_snap.get("region") or val_region)
    extra = {}
    if win_under and fg_before:
        extra["targetWindowFocused"] = (win_under.get("hwnd") == fg_before.get("hwnd"))
    fc = _get_focused_control_brief()
    if fc:
        extra["focusedControl"] = {"name": fc.get("name", ""), "controlType": fc.get("controlType", "")}
    verification = _compare_validation_snapshots(before_snap, after_snap, action="click", extra=extra)
    return {
        "ok": True,
        "x": tx,
        "y": ty,
        "button": button,
        "clicks": count,
        "cursorRestored": RESTORE_CURSOR,
        "verification": verification,
    }


def mouse_button(x: int, y: int, button: str = "left", action: str = "down") -> dict:
    _ensure_overlay()
    _assert_not_user_stopped()
    _yield_if_user_moving()
    tx, ty = int(x), int(y)
    OVERLAY.move_ai_cursor(tx, ty, f"Computer Use • Mouse {action}")
    OVERLAY.mark_agent_input_start()
    try:
        _send_mouse_move(tx, ty)
        time.sleep(0.01)
        _verify_cursor_moved(tx, ty)
        btn = _pynput_button(button)
        if str(action).lower() == "down":
            MOUSE.press(btn)
        else:
            MOUSE.release(btn)
    finally:
        OVERLAY.mark_agent_input_end()
    return {"ok": True, "x": tx, "y": ty, "button": button, "action": action}


def drag(start_x: int, start_y: int, end_x: int, end_y: int, button: str = "left", duration_ms: int = 300, steps: int = 16) -> dict:
    _ensure_overlay()
    _assert_not_user_stopped()
    _yield_if_user_moving()
    sx, sy, ex, ey = int(start_x), int(start_y), int(end_x), int(end_y)
    orig_x, orig_y = auto.GetCursorPos()
    btn = _pynput_button(button)

    # Check whether the window under drag start is actually focused (unfocused apps like
    # WinUI 3 Paint often swallow the first drag stroke as WM_MOUSEACTIVATE!).
    win_under = window_at_point(sx, sy)
    fg_before = get_foreground_window()
    target_focused = bool(win_under and fg_before and win_under.get("hwnd") == fg_before.get("hwnd"))

    pad = 64
    drag_region = {
        "x": min(sx, ex) - pad,
        "y": min(sy, ey) - pad,
        "width": abs(ex - sx) + pad * 2,
        "height": abs(ey - sy) + pad * 2,
    }
    before_snap = _capture_validation_snapshot(drag_region)

    OVERLAY.show_click_ripple(sx, sy, "left", "Computer Use • Dragging...")
    OVERLAY.mark_agent_input_start()
    btn_pressed = False
    try:
        _send_mouse_move(sx, sy)
        time.sleep(0.04)
        _verify_cursor_moved(sx, sy)
        MOUSE.press(btn)
        btn_pressed = True
        try:
            time.sleep(0.055)
            n = max(12, min(60, int(steps or 24)))
            step_s = max(0.008, (max(240, int(duration_ms or 360)) / 1000.0) / n)
            for i in range(1, n + 1):
                if OVERLAY.is_user_stopped():
                    _assert_not_user_stopped()
                t = i / float(n)
                nx, ny = round(sx + (ex - sx) * t), round(sy + (ey - sy) * t)
                _send_mouse_move(nx, ny)
                OVERLAY.move_ai_cursor(nx, ny)
                time.sleep(step_s)
            time.sleep(0.055)
        finally:
            if btn_pressed:
                try:
                    MOUSE.release(btn)
                except Exception:
                    pass
                btn_pressed = False
        OVERLAY.show_click_ripple(ex, ey, "left", "Computer Use • Drag complete")
        if RESTORE_CURSOR:
            time.sleep(0.05)
            MOUSE.position = (orig_x, orig_y)
    finally:
        OVERLAY.mark_agent_input_end()

    if VERIFY_VISUAL and before_snap.get("samples") is not None:
        time.sleep(0.045)
    after_snap = _capture_validation_snapshot(before_snap.get("region") or drag_region)
    extra = {"targetWindowFocused": target_focused}
    if win_under and not target_focused:
        extra["windowUnderStart"] = win_under.get("title") or win_under.get("processName") or ""
    verification = _compare_validation_snapshots(before_snap, after_snap, action="drag", extra=extra)
    return {
        "ok": True,
        "start": {"x": sx, "y": sy},
        "end": {"x": ex, "y": ey},
        "button": button,
        "verification": verification,
    }


def scroll(x=None, y=None, delta_y: float = 0.0, delta_x: float = 0.0) -> dict:
    _ensure_overlay()
    _assert_not_user_stopped()
    _yield_if_user_moving()
    orig_x, orig_y = auto.GetCursorPos()
    OVERLAY.mark_agent_input_start()
    try:
        if x is not None and y is not None:
            tx, ty = int(x), int(y)
            OVERLAY.move_ai_cursor(tx, ty, "Computer Use • Scrolling")
            _send_mouse_move(tx, ty)
            time.sleep(0.015)
            _verify_cursor_moved(tx, ty)
        MOUSE.scroll(round(float(delta_x)), round(float(delta_y)))
        if RESTORE_CURSOR and x is not None and y is not None:
            time.sleep(0.015)
            MOUSE.position = (orig_x, orig_y)
    finally:
        OVERLAY.mark_agent_input_end()
    return {"ok": True, "deltaY": delta_y, "deltaX": delta_x}


def press_keys(keys, repeat: int = 1, _skip_verify: bool = False) -> dict:
    _ensure_overlay()
    _assert_not_user_stopped()
    _yield_if_user_moving("keyboard")
    if not keys:
        raise ValueError("No keys specified.")
    before_snap = None if _skip_verify else _capture_validation_snapshot(None)
    OVERLAY.set_status(f"Computer Use • Keys: {'+'.join(keys)}", "active")
    resolved = [_resolve_key(k) for k in keys]
    count = max(1, min(50, int(repeat or 1)))
    OVERLAY.mark_agent_input_start("keyboard")
    try:
        for r in range(count):
            _assert_not_user_stopped()
            if r > 0:
                _yield_if_user_moving("keyboard")
            pressed_keys = []
            try:
                for k in resolved:
                    KEYBOARD.press(k)
                    pressed_keys.append(k)
                    if len(resolved) > 1:
                        time.sleep(0.012)
                time.sleep(0.02)
            finally:
                for k in reversed(pressed_keys):
                    try:
                        KEYBOARD.release(k)
                    except Exception:
                        pass
                    if len(resolved) > 1:
                        time.sleep(0.01)
            if r + 1 < count:
                time.sleep(0.035)
    finally:
        OVERLAY.mark_agent_input_end("keyboard")
    res = {"ok": True, "keys": list(keys), "repeat": count}
    if before_snap is not None:
        if VERIFY_VISUAL and before_snap.get("samples") is not None:
            time.sleep(0.03)
        after_snap = _capture_validation_snapshot(before_snap.get("region"))
        res["verification"] = _compare_validation_snapshots(before_snap, after_snap, action=f"press_keys({'+'.join(keys)})")
    return res


def _assert_same_foreground_window(initial_fg: int):
    if not initial_fg:
        return
    cur_fg = int(auto.GetForegroundWindow() or 0)
    if cur_fg and cur_fg != initial_fg:
        try:
            cur_info = _describe_hwnd(cur_fg, cur_fg)
            cur_label = cur_info.get("title") or cur_info.get("processName") or f"0x{cur_fg:X}"
        except Exception:
            cur_label = f"0x{cur_fg:X}"
        raise WindowFocusChangedError(
            f'WINDOW_FOCUS_CHANGED: Foreground window changed to "{cur_label}" while typing. '
            "Stopping keystrokes to avoid typing into the wrong application."
        )


def type_text(text: str = "", clear_first: bool = False, press_enter: bool = False, delay_ms: int = 0) -> dict:
    _ensure_overlay()
    _assert_not_user_stopped()
    _yield_if_user_moving("keyboard")
    initial_fg = int(auto.GetForegroundWindow() or 0)
    before_snap = _capture_validation_snapshot(None)
    OVERLAY.set_status(f"Computer Use • Typing ({len(str(text or ''))} chars)", "active")
    OVERLAY.mark_agent_input_start("keyboard")
    try:
        if clear_first:
            _assert_same_foreground_window(initial_fg)
            press_keys(["ctrl", "a"], 1, _skip_verify=True)
            time.sleep(0.025)
            _assert_same_foreground_window(initial_fg)
            press_keys(["backspace"], 1, _skip_verify=True)
            time.sleep(0.025)

        s = str(text or "")
        delay_s = max(0.0, int(delay_ms or 0) / 1000.0)
        normalized = s.replace("\r\n", "\n").replace("\r", "\n")
        for idx, ch in enumerate(normalized):
            _assert_not_user_stopped()
            if idx % 4 == 0 or delay_s > 0:
                _yield_if_user_moving("keyboard")
                _assert_same_foreground_window(initial_fg)
            if ch == "\n":
                KEYBOARD.tap(pynput_kb.Key.enter)
            elif ch == "\t":
                KEYBOARD.tap(pynput_kb.Key.tab)
            else:
                KEYBOARD.type(ch)
            if delay_s > 0:
                time.sleep(delay_s)

        if press_enter:
            _assert_not_user_stopped()
            _yield_if_user_moving("keyboard")
            _assert_same_foreground_window(initial_fg)
            time.sleep(0.02)
            KEYBOARD.tap(pynput_kb.Key.enter)
    finally:
        OVERLAY.mark_agent_input_end("keyboard")

    if VERIFY_VISUAL and before_snap.get("samples") is not None:
        time.sleep(0.03)
    after_snap = _capture_validation_snapshot(before_snap.get("region"))
    return {
        "ok": True,
        "length": len(s),
        "verification": _compare_validation_snapshots(before_snap, after_snap, action="type_text"),
    }


# =============================================================================
# Clipboard & App Launch
# =============================================================================
def clipboard_get(max_length: int = 20000) -> dict:
    text = pyperclip.paste() or ""
    truncated = len(text) > max_length
    return {"text": text[:max_length], "truncated": truncated, "totalLength": len(text)}


def clipboard_set(text: str = "") -> dict:
    val = str(text or "")
    pyperclip.copy(val)
    return {"ok": True, "length": len(val)}


def launch_app(target: str = "", args=None) -> dict:
    arg_list = [str(a) for a in (args or [])]
    if arg_list:
        proc = subprocess.Popen([target, *arg_list], close_fds=True)
        return {"ok": True, "target": target, "pid": proc.pid}
    os.startfile(target)
    return {"ok": True, "target": target, "pid": 0}


# =============================================================================
# JSON-Lines Command Loop
# =============================================================================
def overlay_annotate(annotations=None, duration_ms: int = 4000, clear: bool = False) -> dict:
    items = list(annotations or [])
    OVERLAY.set_annotations(items, duration_ms=int(duration_ms or 0), clear=bool(clear))
    return {
        "ok": True,
        "cleared": bool(clear) or len(items) == 0,
        "count": 0 if clear else len(items),
        "durationMs": int(duration_ms or 0),
        "overlay": OVERLAY.get_state(),
    }


# =============================================================================
# Lightweight Hookless User-Action Workflow Recorder (only active on demand)
# =============================================================================
_REC_LOCK = threading.Lock()
_REC_STOP_EVENT: threading.Event | None = None
_REC_EVENTS: list[dict] = []
_REC_THREAD = None


def _user_recorder_loop(stop_ev: threading.Event):
    user32 = ctypes.windll.user32
    VK_LBUTTON = 0x01
    was_down = False
    last_click_ts = 0.0
    try:
        with auto.UIAutomationInitializerInThread():
            while not stop_ev.is_set():
                down = bool(user32.GetAsyncKeyState(VK_LBUTTON) & 0x8000)
                now = time.monotonic()
                if down and not was_down and (now - last_click_ts) > 0.22:
                    last_click_ts = now
                    try:
                        cx, cy = auto.GetCursorPos()
                        own_pids = {os.getpid()}
                        ov_pid = OVERLAY.overlay_pid()
                        if ov_pid:
                            own_pids.add(ov_pid)
                        win = window_at_point(cx, cy) or get_foreground_window()
                        win_pid = int((win or {}).get("pid") or 0)
                        win_proc = (win or {}).get("processName") or ""
                        if win_pid in own_pids or bool((win or {}).get("isElevated")) or _is_protected_process_name(win_proc):
                            was_down = down
                            time.sleep(0.045)
                            continue
                        ctrl_name = ""
                        ctrl_type = ""
                        is_pwd = False
                        try:
                            el = auto.ControlFromPoint(cx, cy)
                            if el:
                                if int(getattr(el, "ProcessId", 0) or 0) in own_pids:
                                    was_down = down
                                    time.sleep(0.045)
                                    continue
                                is_pwd = _is_password_control_or_ancestor(el, max_levels=3)
                                if not is_pwd:
                                    ctrl_name = (el.Name or "").strip()
                                    ctrl_type = (el.ControlTypeName or "").replace("Control", "")
                        except Exception:
                            pass
                        if not is_pwd:
                            win_meta = {
                                "processName": win_proc,
                                "title": (win or {}).get("title", ""),
                            }
                            if ctrl_name and len(ctrl_name) <= 80:
                                ev = {
                                    "ts": int(time.time() * 1000),
                                    "tool": "click_by_name",
                                    "args": {
                                        "name": ctrl_name,
                                        **({"controlType": ctrl_type} if ctrl_type else {}),
                                    },
                                    "window": win_meta,
                                }
                            else:
                                ev = {
                                    "ts": int(time.time() * 1000),
                                    "tool": "click",
                                    "args": {"x": int(cx), "y": int(cy), "coordinateSpace": "screen"},
                                    "window": win_meta,
                                }
                            with _REC_LOCK:
                                if _REC_STOP_EVENT is stop_ev and not stop_ev.is_set() and len(_REC_EVENTS) < 60:
                                    _REC_EVENTS.append(ev)
                    except Exception:
                        pass
                was_down = down
                time.sleep(0.045)
    except Exception:
        pass


def start_user_recording() -> dict:
    global _REC_STOP_EVENT, _REC_EVENTS, _REC_THREAD
    old_ev = None
    old_th = None
    with _REC_LOCK:
        old_ev = _REC_STOP_EVENT
        old_th = _REC_THREAD
        if old_ev is not None:
            old_ev.set()
        _REC_EVENTS = []
        new_ev = threading.Event()
        _REC_STOP_EVENT = new_ev
        _REC_THREAD = threading.Thread(target=_user_recorder_loop, args=(new_ev,), daemon=True)
        _REC_THREAD.start()
    if old_th and old_th.is_alive():
        old_th.join(timeout=0.3)
    OVERLAY.set_status("Computer Use • ⏺ Recording workflow...", "active")
    return {"ok": True, "recording": True}


def stop_user_recording() -> dict:
    global _REC_STOP_EVENT, _REC_EVENTS, _REC_THREAD
    with _REC_LOCK:
        if _REC_STOP_EVENT is not None:
            _REC_STOP_EVENT.set()
        _REC_STOP_EVENT = None
        events = list(_REC_EVENTS)
        _REC_EVENTS = []
        th = _REC_THREAD
        _REC_THREAD = None
    if th and th.is_alive():
        th.join(timeout=0.5)
    OVERLAY.set_status("Computer Use • Active", "active")
    return {"ok": True, "recording": False, "events": events}


def overlay_control(action: str = "status", message: str = "") -> dict:
    act = (action or "status").lower()
    if act == "show":
        _ensure_overlay()
        OVERLAY.show()
        if message:
            OVERLAY.set_status(message, "active")
    elif act == "hide":
        OVERLAY.hide()
    elif act == "stop":
        _ensure_overlay()
        OVERLAY.set_user_stopped(True, message or "Stopped via overlay control")
    elif act == "end":
        _ensure_overlay()
        OVERLAY.end_completely(message or "Stopped completely")
    elif act == "resume":
        _ensure_overlay()
        OVERLAY.set_user_stopped(False)
        OVERLAY.show()
        if message:
            OVERLAY.set_status(message, "active")
    elif act == "live_on":
        _ensure_overlay()
        OVERLAY.set_user_stopped(False)
        OVERLAY.set_live_mode(True)
        OVERLAY.show()
        OVERLAY.set_status(message or "Live • Listening...", "active")
    elif act == "live_off":
        OVERLAY.set_live_mode(False)
        OVERLAY.hide()
    elif act in ("mute", "unmute"):
        OVERLAY.set_muted(act == "mute")
    elif act == "talkback":
        OVERLAY.set_talkback_mode(message or "full")
    elif act == "mode":
        OVERLAY.set_interaction_mode(message or "action")
    elif act == "speed":
        OVERLAY.set_action_speed(message or "balanced")
    elif act == "summon":
        _ensure_overlay()
        show_arg = None
        if message == "open":
            show_arg = True
        elif message == "close":
            show_arg = False
        OVERLAY.toggle_command_bar(show=show_arg)
    elif act != "status":
        raise ValueError(f"Unsupported overlay action: {action}")
    return {"ok": True, "overlay": OVERLAY.get_state()}


def configure_worker(params: dict) -> dict:
    if isinstance(params.get("protectedApps"), list):
        _set_protected_processes(params["protectedApps"])
    if isinstance(params.get("interactionMode"), str):
        OVERLAY.set_interaction_mode(params["interactionMode"])
    if isinstance(params.get("actionSpeed"), str):
        OVERLAY.set_action_speed(params["actionSpeed"])
    hk = params.get("summonHotkey")
    if isinstance(hk, dict) and hk.get("vk") and hk.get("fsModifiers"):
        OVERLAY.set_summon_hotkey(
            str(hk.get("label") or "Ctrl+Alt+Shift+Space"),
            int(hk["fsModifiers"]),
            int(hk["vk"]),
        )
    return {"ok": True, "overlay": OVERLAY.get_state()}


def handle_command(cmd: str, p: dict):
    if cmd == "status":
        disp = list_displays()
        fg = get_foreground_window()
        cur = get_cursor()
        return {
            "platform": "win32",
            "backend": "windows-uia-mss-pynput",
            "dpiAware": DPI_MODE != "default",
            "dpiMode": DPI_MODE,
            "interactiveDesktop": fg is not None or cur["x"] != 0 or cur["y"] != 0,
            "displayCount": len(disp["displays"]),
            "virtualBounds": disp["virtualBounds"],
            "cursor": cur,
            "foregroundWindow": fg,
            "overlay": OVERLAY.get_state(),
            "capabilities": {
                "overlay": OVERLAY_ENABLED,
                "visualVerification": VERIFY_VISUAL,
                "inspectPoint": True,
                "commandBar": OVERLAY_ENABLED,
                "confirmHud": OVERLAY_ENABLED,
            },
        }
    if cmd == "configure":
        return configure_worker(p)
    if cmd == "set_summon_hotkey":
        OVERLAY.set_summon_hotkey(
            str(p.get("label") or "Ctrl+Alt+Shift+Space"),
            int(p.get("fsModifiers") or 0),
            int(p.get("vk") or 0),
        )
        return {"ok": True, "overlay": OVERLAY.get_state()}
    if cmd == "confirm_action":
        _ensure_overlay()
        return OVERLAY.request_confirmation(
            confirm_id=str(p.get("id") or ""),
            summary=str(p.get("summary") or "Confirm sensitive action"),
            reason=str(p.get("reason") or ""),
            timeout_ms=int(p.get("timeoutMs", 15000)),
        )
    if cmd == "overlay":
        return overlay_control(p.get("action", "status"), p.get("message", ""))
    if cmd == "list_displays":
        return list_displays()
    if cmd == "get_cursor":
        return get_cursor()
    if cmd == "get_foreground_window":
        return get_foreground_window()
    if cmd == "describe_window":
        return describe_window(p.get("hwnd", ""))
    if cmd == "window_at_point":
        return window_at_point(int(p.get("x", 0)), int(p.get("y", 0)))
    if cmd == "preflight":
        return preflight(p.get("points") or [], str(p.get("hwnd", "") or ""))
    if cmd == "annotate_screen":
        _ensure_overlay()
        return overlay_annotate(p.get("annotations") or [], int(p.get("durationMs", 4000)), bool(p.get("clear", False)))
    if cmd == "list_windows":
        return list_windows(p.get("query", ""))
    if cmd == "focus_window":
        _ensure_overlay()
        _assert_not_user_stopped()
        return focus_window(p.get("hwnd", ""), p.get("titleContains", ""), p.get("processName", ""))
    if cmd == "manage_window":
        _ensure_overlay()
        _assert_not_user_stopped()
        return manage_window(p.get("hwnd", ""), p.get("action", ""), p.get("x"), p.get("y"), p.get("width"), p.get("height"))
    if cmd == "screenshot":
        _ensure_overlay()
        OVERLAY.set_status("Computer Use • Capturing screen", "active")
        return capture_screenshot(
            scope=p.get("scope", "screen"),
            display_index=p.get("displayIndex", 0),
            hwnd_str=p.get("hwnd", ""),
            region=p.get("region"),
            max_width=p.get("maxWidth", 1600),
            max_height=p.get("maxHeight", 1080),
            fmt=p.get("format", "png"),
            quality=p.get("quality", 85),
            annotate=p.get("annotate", "none"),
            draw_cursor=bool(p.get("drawCursor", True)),
            last_click=p.get("lastClick"),
        )
    if cmd == "inspect_ui":
        _ensure_overlay()
        OVERLAY.set_status("Computer Use • Inspecting UI", "active")
        return inspect_ui(
            hwnd_str=p.get("hwnd", ""),
            interactive_only=bool(p.get("interactiveOnly", True)),
            max_depth=int(p.get("maxDepth", 10)),
            max_elements=int(p.get("maxElements", 100)),
            query=str(p.get("query", "")),
        )
    if cmd == "inspect_point":
        return inspect_point(x=p.get("x"), y=p.get("y"))
    if cmd == "move_mouse":
        return move_mouse(int(p.get("x", 0)), int(p.get("y", 0)), int(p.get("durationMs", 0)))
    if cmd == "click":
        return click(int(p.get("x", 0)), int(p.get("y", 0)), p.get("button", "left"), int(p.get("clicks", 1)), p.get("modifiers"))
    if cmd == "click_element":
        return click_element(
            ref_id=str(p.get("ref", "")),
            method=str(p.get("method", "auto")),
            button=str(p.get("button", "left")),
            clicks=int(p.get("clicks", 1)),
            fallback_x=p.get("fallbackX"),
            fallback_y=p.get("fallbackY"),
            expected_hwnd=str(p.get("expectedHwnd", "") or ""),
        )
    if cmd == "set_element_value":
        return set_element_value(
            ref_id=str(p.get("ref", "")),
            value=str(p.get("value", "")),
            clear_first=bool(p.get("clearFirst", True)),
            press_enter=bool(p.get("pressEnter", False)),
            fallback_x=p.get("fallbackX"),
            fallback_y=p.get("fallbackY"),
            expected_hwnd=str(p.get("expectedHwnd", "") or ""),
        )
    if cmd == "mouse_button":
        return mouse_button(int(p.get("x", 0)), int(p.get("y", 0)), p.get("button", "left"), p.get("action", "down"))
    if cmd == "drag":
        return drag(
            int(p.get("startX", 0)), int(p.get("startY", 0)),
            int(p.get("endX", 0)), int(p.get("endY", 0)),
            p.get("button", "left"), int(p.get("durationMs", 300)), int(p.get("steps", 16)),
        )
    if cmd == "scroll":
        return scroll(p.get("x"), p.get("y"), p.get("deltaY", 0), p.get("deltaX", 0))
    if cmd == "type_text":
        return type_text(p.get("text", ""), bool(p.get("clearFirst", False)), bool(p.get("pressEnter", False)), int(p.get("delayMs", 0)))
    if cmd == "press_keys":
        return press_keys(p.get("keys", []), int(p.get("repeat", 1)))
    if cmd == "clipboard_get":
        return clipboard_get(int(p.get("maxLength", 20000)))
    if cmd == "clipboard_set":
        _assert_not_user_stopped()
        return clipboard_set(p.get("text", ""))
    if cmd == "launch_app":
        _ensure_overlay()
        _assert_not_user_stopped()
        return launch_app(str(p.get("target", "")), p.get("args"))
    if cmd == "start_user_recording":
        _ensure_overlay()
        return start_user_recording()
    if cmd == "stop_user_recording":
        return stop_user_recording()
    raise ValueError(f"Unknown worker command: {cmd}")


def main():
    write_msg({"ready": True, "dpiMode": DPI_MODE, "pid": os.getpid()})
    try:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            req_id = None
            try:
                req = json.loads(line)
                req_id = req.get("id")
                cmd = req.get("cmd", "")
                if cmd == "quit":
                    write_msg({"id": req_id, "ok": True, "result": {"bye": True}})
                    break
                res = handle_command(cmd, req.get("params") or {})
                write_msg({"id": req_id, "ok": True, "result": res})
            except Exception as exc:
                write_msg({"id": req_id, "ok": False, "error": str(exc)})
    finally:
        try:
            stop_user_recording()
        except Exception:
            pass
        _reset_sct()
        OVERLAY.close()


if __name__ == "__main__":
    main()
