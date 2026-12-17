"""Windows only: runs `python -i -q` in a hidden new console and types into it, so that the new REPL
(_pyrepl, 3.13 and newer) runs as in a real terminal. It runs as its own process, because it detaches from its
console. Usage: python console_repl.py <python-exe> <script.json>
script.json: [[text, pause_seconds], ...]. The REPL gets the environment.
"""

import ctypes
import json
import subprocess
import sys
import time
from ctypes import wintypes

k32 = ctypes.WinDLL("kernel32", use_last_error=True)
u32 = ctypes.WinDLL("user32", use_last_error=True)


class KEY_EVENT_RECORD(ctypes.Structure):
    _fields_ = [("bKeyDown", wintypes.BOOL), ("wRepeatCount", wintypes.WORD), ("wVirtualKeyCode", wintypes.WORD),
                ("wVirtualScanCode", wintypes.WORD), ("uChar", wintypes.WCHAR), ("dwControlKeyState", wintypes.DWORD)]


class INPUT_RECORD(ctypes.Structure):
    class _U(ctypes.Union):
        _fields_ = [("KeyEvent", KEY_EVENT_RECORD), ("_pad", ctypes.c_byte * 16)]

    _fields_ = [("EventType", wintypes.WORD), ("Event", _U)]


def type_text(handle, text):
    recs = []
    for ch in text:
        vk = 0x0D if ch == "\n" else u32.VkKeyScanW(ord(ch)) & 0xFF
        c = "\r" if ch == "\n" else ch
        for down in (True, False):
            r = INPUT_RECORD()
            r.EventType = 1
            r.Event.KeyEvent = KEY_EVENT_RECORD(down, 1, vk, 0, c, 0)
            recs.append(r)
    arr = (INPUT_RECORD * len(recs))(*recs)
    n = wintypes.DWORD()
    if not k32.WriteConsoleInputW(handle, arr, len(recs), ctypes.byref(n)):
        raise ctypes.WinError(ctypes.get_last_error())


def main():
    py, script = sys.argv[1], json.load(open(sys.argv[2], encoding="utf-8"))
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0  # SW_HIDE
    p = subprocess.Popen([py, "-s", "-i", "-q"], creationflags=subprocess.CREATE_NEW_CONSOLE, startupinfo=si)
    print(json.dumps({"event": "started", "pid": p.pid}), flush=True)
    # Wait for "go" on stdin: the test sends it when the REPL is ready (its agent connected), because
    # _pyrepl can discard the keys that come before it prepares the console.
    sys.stdin.readline()
    time.sleep(0.5)
    k32.FreeConsole()
    if not k32.AttachConsole(p.pid):
        raise ctypes.WinError(ctypes.get_last_error())
    k32.CreateFileW.restype = wintypes.HANDLE
    conin = k32.CreateFileW("CONIN$", 0xC0000000, 3, None, 3, 0, None)
    for text, pause in script:
        type_text(conin, text)
        time.sleep(pause)
    try:
        code = p.wait(timeout=10)
    except subprocess.TimeoutExpired:
        p.kill()
        code = None
    k32.FreeConsole()
    print(json.dumps({"event": "exited", "code": code}), flush=True)


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        import traceback
        # stdout is a pipe to the test, so this continues to operate after FreeConsole.
        print(json.dumps({"event": "error", "traceback": traceback.format_exc()}), flush=True)
