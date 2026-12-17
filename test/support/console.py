"""Windows only: runs a program in a hidden new console and operates it as a person at a terminal does.

The REPL of Julia (and _pyrepl of Python) starts only on a real console: with piped stdin, `julia -i` only
evaluates stdin as a script, and no REPL hooks run. This driver gives tests a real console.

Usage: python console.py '<json argv>'          (the program gets the environment)
Commands, one JSON object on each line of stdin:
  {"type": "text"}                 types the text (use "\\n" for Enter)
  {"waitfor": "text", "ms": 20000} waits until the text is on the screen (as typed or printed)
  {"screen": true}                 prints {"event": "screen", "text": ...}
  {"exit": true, "ms": 10000}      waits for the program to stop (kills it after ms)
Events, one JSON object on each line of stdout: started, typed, waited {found}, screen, exited, error.
"""

import ctypes
import json
import subprocess
import sys
import time
from ctypes import wintypes

k32 = ctypes.WinDLL("kernel32", use_last_error=True)
u32 = ctypes.WinDLL("user32", use_last_error=True)
k32.CreateFileW.restype = wintypes.HANDLE


class KEY_EVENT_RECORD(ctypes.Structure):
    _fields_ = [("bKeyDown", wintypes.BOOL), ("wRepeatCount", wintypes.WORD), ("wVirtualKeyCode", wintypes.WORD),
                ("wVirtualScanCode", wintypes.WORD), ("uChar", wintypes.WCHAR), ("dwControlKeyState", wintypes.DWORD)]


class INPUT_RECORD(ctypes.Structure):
    class _U(ctypes.Union):
        _fields_ = [("KeyEvent", KEY_EVENT_RECORD), ("_pad", ctypes.c_byte * 16)]
    _fields_ = [("EventType", wintypes.WORD), ("Event", _U)]


class COORD(ctypes.Structure):
    _fields_ = [("X", wintypes.SHORT), ("Y", wintypes.SHORT)]


class CSBI(ctypes.Structure):
    _fields_ = [("dwSize", COORD), ("dwCursorPosition", COORD), ("wAttributes", wintypes.WORD),
                ("srWindow", wintypes.SHORT * 4), ("dwMaximumWindowSize", COORD)]


def emit(**kw):
    print(json.dumps(kw), flush=True)


def type_text(h, text):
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
    if not k32.WriteConsoleInputW(h, arr, len(recs), ctypes.byref(n)):
        raise ctypes.WinError(ctypes.get_last_error())


def screen(h):
    info = CSBI()
    if not k32.GetConsoleScreenBufferInfo(h, ctypes.byref(info)):
        return ""
    w, rows = info.dwSize.X, info.dwCursorPosition.Y + 1
    buf = ctypes.create_unicode_buffer(w * rows + 1)
    n = wintypes.DWORD()
    k32.ReadConsoleOutputCharacterW(h, buf, w * rows, COORD(0, 0), ctypes.byref(n))
    text = buf.value
    return "\n".join(text[i:i + w].rstrip() for i in range(0, len(text), w)).rstrip()


def main():
    argv = json.loads(sys.argv[1])
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0  # SW_HIDE
    p = subprocess.Popen(argv, creationflags=subprocess.CREATE_NEW_CONSOLE, startupinfo=si)
    time.sleep(0.3)
    k32.FreeConsole()
    for _ in range(50):
        if k32.AttachConsole(p.pid):
            break
        time.sleep(0.1)
    else:
        raise ctypes.WinError(ctypes.get_last_error())
    conin = k32.CreateFileW("CONIN$", 0xC0000000, 3, None, 3, 0, None)
    conout = k32.CreateFileW("CONOUT$", 0xC0000000, 3, None, 3, 0, None)
    emit(event="started", pid=p.pid)
    cmd = {}
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        cmd = json.loads(line)
        if "type" in cmd:
            type_text(conin, cmd["type"])
            emit(event="typed")
        elif "waitfor" in cmd:
            t0 = time.time()
            limit = cmd.get("ms", 20000) / 1000
            while True:
                if cmd["waitfor"] in screen(conout):
                    emit(event="waited", found=True, ms=round((time.time() - t0) * 1000))
                    break
                if time.time() - t0 > limit or p.poll() is not None:
                    emit(event="waited", found=False, screen=screen(conout))
                    break
                time.sleep(0.05)
        elif cmd.get("screen"):
            emit(event="screen", text=screen(conout))
        elif cmd.get("exit"):
            break
    text = screen(conout)
    try:
        code = p.wait(timeout=cmd.get("ms", 10000) / 1000 if cmd.get("exit") else 10)
    except subprocess.TimeoutExpired:
        p.kill()
        code = None
    k32.FreeConsole()
    emit(event="exited", code=code, screen=text)


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        import traceback
        # stdout is a pipe to the test, so this continues to operate after FreeConsole.
        emit(event="error", traceback=traceback.format_exc())
