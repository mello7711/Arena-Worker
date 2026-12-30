"""AI takeover visuals (Codex-style): while AI owns the desktop, hide the system
pointer and show the Codex official-style gray pointer that follows the real cursor.
Rendered once into a per-pixel-alpha layered window (anti-aliased SDF arrow,
thick white outline, rounded corners, soft shadow, blue halo). No trails. Restores the system
pointer on any non-AI state, on error and at exit.
Windows only; every Win32 failure is logged and never raises into the control path."""

from __future__ import annotations

import atexit
import ctypes
import logging
import math
import threading
import time
from ctypes import wintypes

logger = logging.getLogger(__name__)

user32 = ctypes.WinDLL("user32", use_last_error=True)
gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

_SYSTEM_CURSOR_IDS = (
    32512, 32513, 32514, 32515, 32516,
    32642, 32643, 32644, 32645, 32646,
    32648, 32649, 32650, 32651,
)
SPI_SETCURSORS = 0x0057

WM_PAINT = 0x000F
WM_ERASEBKGND = 0x0014
PM_REMOVE = 0x0001
WS_POPUP = 0x80000000
WS_EX_LAYERED = 0x00080000
WS_EX_TRANSPARENT = 0x00000020
WS_EX_TOPMOST = 0x00000008
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_NOACTIVATE = 0x08000000
SW_HIDE = 0
SW_SHOWNOACTIVATE = 4
ULW_ALPHA = 0x00000002
AC_SRC_OVER = 0x00
AC_SRC_ALPHA = 0x01

BASE_SIZE = 144
try:
    DPI = user32.GetDpiForSystem() or 96
except AttributeError:
    DPI = 96
SIZE = round(72 * DPI / 96)
RENDER_SCALE = SIZE / BASE_SIZE
TIP = (58, 49)  # hotspot inside the bitmap
# Rounded, stemless pointer. The first vertex tracks the click hotspot.
def _vertex(along, across=0.0):
    # Unit vectors along the shaft and perpendicular to it.
    return (TIP[0] + 0.6 * along - 0.8 * across,
            TIP[1] + 0.8 * along + 0.6 * across)


ARROW = [TIP, _vertex(34, 17), _vertex(24), _vertex(34, -17)]
FILL_RADIUS = 3.6
OUTLINE = 3.1

WNDPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, wintypes.HWND, wintypes.UINT,
                             wintypes.WPARAM, wintypes.LPARAM)


class POINT(ctypes.Structure):
    _fields_ = [("x", wintypes.LONG), ("y", wintypes.LONG)]


class SIZE_T(ctypes.Structure):
    _fields_ = [("cx", wintypes.LONG), ("cy", wintypes.LONG)]


class RECT(ctypes.Structure):
    _fields_ = [("left", wintypes.LONG), ("top", wintypes.LONG),
                ("right", wintypes.LONG), ("bottom", wintypes.LONG)]


class MSG(ctypes.Structure):
    _fields_ = [("hwnd", wintypes.HWND), ("message", wintypes.UINT),
                ("wParam", wintypes.WPARAM), ("lParam", wintypes.LPARAM),
                ("time", wintypes.DWORD), ("pt", POINT)]


class WNDCLASSW(ctypes.Structure):
    _fields_ = [("style", wintypes.UINT), ("lpfnWndProc", WNDPROC),
                ("cbClsExtra", ctypes.c_int), ("cbWndExtra", ctypes.c_int),
                ("hInstance", wintypes.HINSTANCE), ("hIcon", wintypes.HICON),
                ("hCursor", wintypes.HANDLE), ("hbrBackground", wintypes.HBRUSH),
                ("lpszMenuName", wintypes.LPCWSTR), ("lpszClassName", wintypes.LPCWSTR)]


class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [("biSize", wintypes.DWORD), ("biWidth", wintypes.LONG),
                ("biHeight", wintypes.LONG), ("biPlanes", wintypes.WORD),
                ("biBitCount", wintypes.WORD), ("biCompression", wintypes.DWORD),
                ("biSizeImage", wintypes.DWORD), ("biXPelsPerMeter", wintypes.LONG),
                ("biYPelsPerMeter", wintypes.LONG), ("biClrUsed", wintypes.DWORD),
                ("biClrImportant", wintypes.DWORD)]


class BITMAPINFO(ctypes.Structure):
    _fields_ = [("bmiHeader", BITMAPINFOHEADER), ("bmiColors", wintypes.DWORD * 3)]


class BLENDFUNCTION(ctypes.Structure):
    _fields_ = [("BlendOp", ctypes.c_ubyte), ("BlendFlags", ctypes.c_ubyte),
                ("SourceConstantAlpha", ctypes.c_ubyte), ("AlphaFormat", ctypes.c_ubyte)]


user32.CreateCursor.restype = wintypes.HANDLE
user32.CreateCursor.argtypes = [wintypes.HINSTANCE, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p]
user32.CopyIcon.restype = wintypes.HANDLE
user32.CopyIcon.argtypes = [wintypes.HANDLE]
user32.DestroyCursor.argtypes = [wintypes.HANDLE]
user32.SetSystemCursor.argtypes = [wintypes.HANDLE, wintypes.DWORD]
user32.SetSystemCursor.restype = wintypes.BOOL
user32.SystemParametersInfoW.argtypes = [wintypes.UINT, wintypes.UINT, ctypes.c_void_p, wintypes.UINT]
user32.SystemParametersInfoW.restype = wintypes.BOOL
user32.GetCursorPos.argtypes = [ctypes.POINTER(POINT)]
user32.RegisterClassW.argtypes = [ctypes.POINTER(WNDCLASSW)]
user32.CreateWindowExW.restype = wintypes.HWND
user32.CreateWindowExW.argtypes = [wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
                                   ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                   wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, ctypes.c_void_p]
user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
user32.PeekMessageW.argtypes = [ctypes.POINTER(MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT, wintypes.UINT]
user32.TranslateMessage.argtypes = [ctypes.POINTER(MSG)]
user32.DispatchMessageW.argtypes = [ctypes.POINTER(MSG)]
user32.DefWindowProcW.restype = ctypes.c_ssize_t
user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.GetDC.restype = wintypes.HDC
user32.GetDC.argtypes = [wintypes.HWND]
user32.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]
user32.UpdateLayeredWindow.argtypes = [wintypes.HWND, wintypes.HDC, ctypes.POINTER(POINT),
                                       ctypes.POINTER(SIZE_T), wintypes.HDC, ctypes.POINTER(POINT),
                                       wintypes.COLORREF, ctypes.POINTER(BLENDFUNCTION), wintypes.DWORD]
user32.UpdateLayeredWindow.restype = wintypes.BOOL
gdi32.CreateCompatibleDC.restype = wintypes.HDC
gdi32.CreateCompatibleDC.argtypes = [wintypes.HDC]
gdi32.CreateDIBSection.restype = wintypes.HANDLE
gdi32.CreateDIBSection.argtypes = [wintypes.HDC, ctypes.POINTER(BITMAPINFO), wintypes.UINT,
                                    ctypes.POINTER(ctypes.c_void_p), wintypes.HANDLE, wintypes.DWORD]
gdi32.SelectObject.restype = wintypes.HANDLE
gdi32.SelectObject.argtypes = [wintypes.HDC, wintypes.HANDLE]
gdi32.DeleteObject.argtypes = [wintypes.HANDLE]
gdi32.DeleteDC.argtypes = [wintypes.HDC]
kernel32.GetModuleHandleW.restype = wintypes.HMODULE
kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]


def hide_system_pointer() -> None:
    and_mask = (ctypes.c_ubyte * 128)(*([0xFF] * 128))
    xor_mask = (ctypes.c_ubyte * 128)()
    blank = user32.CreateCursor(None, 0, 0, 32, 32, and_mask, xor_mask)
    if not blank:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        for cid in _SYSTEM_CURSOR_IDS:
            copy = user32.CopyIcon(blank)
            if not copy or not user32.SetSystemCursor(copy, cid):
                if cid == 32512:
                    raise ctypes.WinError(ctypes.get_last_error())
                logger.warning("SetSystemCursor failed for %s", cid)
    finally:
        user32.DestroyCursor(blank)


def restore_system_pointer() -> None:
    if not user32.SystemParametersInfoW(SPI_SETCURSORS, 0, None, 0):
        logger.warning("SystemParametersInfoW(SPI_SETCURSORS) failed")


def _dist_seg(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    length = dx * dx + dy * dy
    t = 0.0 if length == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / length))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def _inside(px, py):
    c = False
    n = len(ARROW)
    for i in range(n):
        x1, y1 = ARROW[i]
        x2, y2 = ARROW[(i + 1) % n]
        if (y1 > py) != (y2 > py) and px < (x2 - x1) * (py - y1) / (y2 - y1) + x1:
            c = not c
    return c


def _sdf(px, py):
    d = min(_dist_seg(px, py, *ARROW[i], *ARROW[(i + 1) % len(ARROW)]) for i in range(len(ARROW)))
    return -d if _inside(px, py) else d


def _smooth(a, b, x):
    t = max(0.0, min(1.0, (x - a) / (b - a)))
    return t * t * (3 - 2 * t)


def _render_bgra() -> bytes:
    """Premultiplied BGRA: soft shadow, white outline, gray fill."""
    out = bytearray(SIZE * SIZE * 4)
    for y in range(SIZE):
        for x in range(SIZE):
            d = _sdf((x + 0.5) / RENDER_SCALE, (y + 0.5) / RENDER_SCALE) - FILL_RADIUS
            shadow = _sdf((x - 0.7) / RENDER_SCALE, (y - 1.1) / RENDER_SCALE) - FILL_RADIUS - OUTLINE
            a = 0.12 * (1 - _smooth(-1, 6, shadow))
            # Two continuous falloffs around the silhouette, transparent at the bitmap edge.
            edge = max(0.0, d - OUTLINE)
            glow = 0.31 * math.exp(-(edge / 8)**2) + 0.24 * math.exp(-(edge / 21)**2)
            glow *= 1 - _smooth(31, 39, edge)
            r, g, b = 98 * glow, 171 * glow, 255 * glow
            a = glow + a * (1 - glow)
            a_white = 1 - _smooth(-0.7, 0.7, d - OUTLINE)
            if a_white > 0:
                r = r * (1 - a_white) + 252 * a_white
                g = g * (1 - a_white) + 252 * a_white
                b = b * (1 - a_white) + 252 * a_white
                a = a_white + a * (1 - a_white)
            a_fill = 1 - _smooth(-0.7, 0.7, d)
            if a_fill > 0:
                pr, pg, pb = 28, 28, 33  # warm charcoal
                r = r * (1 - a_fill) + pr * a_fill
                g = g * (1 - a_fill) + pg * a_fill
                b = b * (1 - a_fill) + pb * a_fill
                a = a_fill + a * (1 - a_fill)
            i = (y * SIZE + x) * 4
            out[i] = round(b)
            out[i + 1] = round(g)
            out[i + 2] = round(r)
            out[i + 3] = round(a * 255)
    return bytes(out)


class AiPointer:
    """Codex-style gray click-through pointer in a per-pixel-alpha layered window."""

    def __init__(self) -> None:
        self._visible = False
        self._stop = threading.Event()
        self._ready = threading.Event()
        self._shown = threading.Event()
        self._heartbeat = time.monotonic()
        self._hwnd = None
        self._proc = WNDPROC(self._wndproc)
        self._thread = threading.Thread(target=self._run, name="ai-pointer", daemon=True)
        self._thread.start()
        self._ready.wait(2.0)

    def set_visible(self, visible: bool) -> bool:
        if not visible:
            self._shown.clear()
        self._visible = visible
        return self._shown.wait(0.8) if visible else True

    def healthy(self) -> bool:
        return (not self._stop.is_set() and self._thread.is_alive()
                and time.monotonic() - self._heartbeat < 1.5
                and (not self._visible or self._shown.is_set()))

    def close(self) -> None:
        self._visible = False
        self._stop.set()

    def _wndproc(self, hwnd, msg, wparam, lparam):
        if msg in (WM_ERASEBKGND, WM_PAINT):
            return 1
        return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

    def _run(self) -> None:
        mem_dc = None
        dib = None
        try:
            hinst = kernel32.GetModuleHandleW(None)
            wc = WNDCLASSW()
            wc.lpfnWndProc = self._proc
            wc.hInstance = hinst
            wc.lpszClassName = "ArenaAiPointerWnd"
            user32.RegisterClassW(ctypes.byref(wc))
            ex_style = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE
            hwnd = user32.CreateWindowExW(ex_style, "ArenaAiPointerWnd", "", WS_POPUP,
                                          0, 0, SIZE, SIZE, None, None, hinst, None)
            if not hwnd:
                raise ctypes.WinError(ctypes.get_last_error())
            self._hwnd = hwnd

            screen_dc = user32.GetDC(None)
            mem_dc = gdi32.CreateCompatibleDC(screen_dc)
            bmi = BITMAPINFO()
            bmi.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
            bmi.bmiHeader.biWidth = SIZE
            bmi.bmiHeader.biHeight = -SIZE  # top-down
            bmi.bmiHeader.biPlanes = 1
            bmi.bmiHeader.biBitCount = 32
            bits = ctypes.c_void_p()
            dib = gdi32.CreateDIBSection(mem_dc, ctypes.byref(bmi), 0, ctypes.byref(bits), None, 0)
            if not dib or not bits:
                raise ctypes.WinError(ctypes.get_last_error())
            pixels = _render_bgra()
            ctypes.memmove(bits, pixels, len(pixels))
            gdi32.SelectObject(mem_dc, dib)
            user32.ReleaseDC(None, screen_dc)
        except Exception:
            logger.exception("AI pointer window creation failed")
            self._stop.set()
        finally:
            self._ready.set()
        if self._stop.is_set():
            return

        blend = BLENDFUNCTION(AC_SRC_OVER, 0, 255, AC_SRC_ALPHA)
        size = SIZE_T(SIZE, SIZE)
        src = POINT(0, 0)
        msg = MSG()
        shown = False
        last = None
        while not self._stop.is_set():
            self._heartbeat = time.monotonic()
            while user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, PM_REMOVE):
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
            want = self._visible
            if want != shown:
                if not want:
                    user32.ShowWindow(self._hwnd, SW_HIDE)
                    shown = False
                    self._shown.clear()
                last = None
            if want:
                pt = POINT()
                user32.GetCursorPos(ctypes.byref(pt))
                pos = (round(pt.x - TIP[0] * RENDER_SCALE), round(pt.y - TIP[1] * RENDER_SCALE))
                if pos != last:
                    dst = POINT(*pos)
                    updated = user32.UpdateLayeredWindow(self._hwnd, None, ctypes.byref(dst),
                                               ctypes.byref(size), mem_dc, ctypes.byref(src),
                                               0, ctypes.byref(blend), ULW_ALPHA)
                    if not updated:
                        restore_system_pointer()
                        self._stop.set()
                        break
                    if not shown:
                        user32.ShowWindow(self._hwnd, SW_SHOWNOACTIVATE)
                        shown = True
                        self._shown.set()
                    last = pos
            time.sleep(0.004)
        user32.ShowWindow(self._hwnd, SW_HIDE)
        if dib:
            gdi32.DeleteObject(dib)
        if mem_dc:
            gdi32.DeleteDC(mem_dc)


class CursorTakeover:
    """Subscribe to control state changes: hide the system pointer only while AI owns input."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._hidden = False
        self._generation = -1
        self._controller = None
        self._pointer: AiPointer | None = None
        try:
            from windows_mcp.desktop.control import get_controller
            self._controller = get_controller()
            self._controller.set_health_probe(self.healthy)
        except ImportError:
            pass
        try:
            restore_system_pointer()
        except Exception:
            logger.exception("startup pointer restore failed")
        atexit.register(self.restore)

    def on_state(self, status: dict) -> None:
        try:
            want_ai = status.get("state") == "ai"
            with self._lock:
                generation = status.get("generation", self._generation)
                if generation < self._generation:
                    return
                self._generation = generation
                if want_ai and (not self._hidden or self._pointer is None or self._pointer._stop.is_set()):
                    if self._pointer is None or self._pointer._stop.is_set():
                        self._pointer = AiPointer()
                    if not self._pointer._ready.is_set() or self._pointer._stop.is_set():
                        raise RuntimeError("AI pointer could not initialize")
                    self._hidden = True
                    hide_system_pointer()
                elif not want_ai and self._hidden:
                    restore_system_pointer()
                    self._hidden = False
                if self._pointer is not None:
                    if not self._pointer.set_visible(want_ai):
                        raise RuntimeError("AI pointer was not shown; refusing input takeover")
                if want_ai and self._controller is not None:
                    self._controller.arm_visible(generation)
        except Exception:
            logger.exception("cursor takeover update failed; restoring system pointer")
            self.restore()
            if self._controller is not None:
                self._controller.fail_open_with_reason("Arena cursor indicator unavailable")

    def healthy(self) -> bool:
        return self._pointer is None or self._pointer.healthy()

    def restore(self) -> None:
        with self._lock:
            try:
                if self._hidden:
                    restore_system_pointer()
                    self._hidden = False
            finally:
                if self._pointer is not None:
                    self._pointer.set_visible(False)

    def close(self) -> None:
        self.restore()
        if self._pointer is not None:
            self._pointer.close()


if __name__ == "__main__":
    import sys
    if sys.argv[1:] == ["--restore"]:
        restore_system_pointer()
