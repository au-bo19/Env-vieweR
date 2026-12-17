"""Linux and macOS: runs a program on a pseudo-terminal and operates it as a person at a terminal does.

The equivalent of console.py (Windows), with the same commands and events, so that spawnConsole of
test/support/harness.ts operates on all platforms. The REPL of Julia and _pyrepl of Python start only on a
terminal: with piped stdin, `julia -i` evaluates stdin as a script and no REPL hooks run.
Standard library only (pty, termios, fcntl, select).

Usage: python pty.py '<json argv>'          (the program gets the environment)
Commands, one JSON object on each line of stdin:
  {"type": "text"}                 types the text (use "\\n" for Enter)
  {"waitfor": "text", "ms": 20000} waits until the text is on the screen (as typed or printed)
  {"screen": true}                 prints {"event": "screen", "text": ...}
  {"exit": true, "ms": 10000}      waits for the program to stop (kills it after ms)
Events, one JSON object on each line of stdout: started, typed, waited {found}, screen, exited, error.

"The screen" is all the text that the program wrote, without terminal escape sequences and with carriage
returns applied. It is not a terminal emulator, but it is sufficient to wait for prompts and printed text.
"""

import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import sys
import termios
import threading
import time

# CSI and OSC sequences, then all other two-character escapes.
ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]")
KEEP = 256 * 1024


def emit(**kw):
    print(json.dumps(kw), flush=True)


class Screen:
    def __init__(self):
        self.raw = ""
        self.lock = threading.Lock()

    def add(self, text):
        with self.lock:
            self.raw = (self.raw + text)[-KEEP:]

    def text(self):
        with self.lock:
            s = ANSI.sub("", self.raw)
        # A carriage return draws the line again: keep the text after the last one on each line.
        lines = [ln.rstrip("\r").split("\r")[-1] for ln in s.split("\n")]
        return "\n".join(ln.rstrip() for ln in lines).rstrip()


def main():
    argv = json.loads(sys.argv[1])
    env = dict(os.environ)
    env.setdefault("TERM", "xterm-256color")
    pid, fd = pty.fork()
    if pid == 0:
        try:
            os.execvpe(argv[0], argv, env)
        finally:
            os._exit(127)
    # A wide terminal, so that long typed lines do not wrap.
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 250, 0, 0))
    scr = Screen()
    done = threading.Event()

    def reader():
        while not done.is_set():
            try:
                r, _, _ = select.select([fd], [], [], 0.1)
                if not r:
                    continue
                data = os.read(fd, 65536)
            except OSError:
                break
            if not data:
                break
            scr.add(data.decode("utf-8", "replace"))
    t = threading.Thread(target=reader, daemon=True)
    t.start()
    emit(event="started", pid=pid)

    def exited():
        try:
            p, status = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            return True, None
        if p == 0:
            return False, None
        return True, os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else status

    cmd = {}
    code = None
    gone = False
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        cmd = json.loads(line)
        if "type" in cmd:
            # Enter is a carriage return on a terminal.
            data = cmd["type"].replace("\n", "\r").encode()
            for i in range(0, len(data), 512):
                os.write(fd, data[i:i + 512])
            emit(event="typed")
        elif "waitfor" in cmd:
            t0 = time.time()
            limit = cmd.get("ms", 20000) / 1000
            while True:
                if cmd["waitfor"] in scr.text():
                    emit(event="waited", found=True, ms=round((time.time() - t0) * 1000))
                    break
                if not gone:
                    gone, code = exited()
                if time.time() - t0 > limit or gone:
                    emit(event="waited", found=False, screen=scr.text())
                    break
                time.sleep(0.05)
        elif cmd.get("screen"):
            emit(event="screen", text=scr.text())
        elif cmd.get("exit"):
            break
    limit = cmd.get("ms", 10000) / 1000 if cmd.get("exit") else 10
    t0 = time.time()
    while not gone and time.time() - t0 < limit:
        gone, code = exited()
        time.sleep(0.05)
    if not gone:
        try:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
        except OSError:
            pass
        code = None
    time.sleep(0.1)
    done.set()
    text = scr.text()
    try:
        os.close(fd)
    except OSError:
        pass
    emit(event="exited", code=code, screen=text)


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        import traceback
        emit(event="error", traceback=traceback.format_exc())
