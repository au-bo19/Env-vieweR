"""Linux and macOS: runs a program on a pseudo-terminal and drives it as a person at a terminal does.

The equivalent of console.py (Windows), with the same commands and events, so that spawnConsole of
test/support/harness.ts works on all platforms. The REPL of Julia and _pyrepl of Python start only on a terminal: with
piped stdin, `julia -i` evaluates stdin as a script and no REPL hooks run. Standard library only (pty, termios, fcntl,
select).

Usage: python pty_console.py '<json argv>'          (the program gets the environment)
Commands, one JSON object on each line of stdin:
  {"type": "text"}                 types the text (use "\\n" for Enter)
  {"waitfor": "text", "ms": 20000} waits until the text is on the screen (as typed or printed)
  {"screen": true}                 prints {"event": "screen", "text": ...}
  {"exit": true, "ms": 10000}      waits for the program to stop (kills it after ms)
Events, one JSON object on each line of stdout: started, typed, waited {found}, screen, exited, error.

"The screen" is the text as a person sees it, with the lines that scrolled off: a small terminal emulator applies the
cursor movements of the program. Julia and IPython draw their prompt and input line again and again.

This file must not have the name pty.py: `import pty` would then import this file.
"""

import codecs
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

ROWS, COLS = 50, 250  # a wide terminal, so that long typed lines do not wrap
# A CSI sequence, an OSC sequence, a character set, all other two-character escapes, one control character, or text.
TOKEN = re.compile(r"\x1b\[([0-?]*)[ -/]*([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()].|\x1b[^\[\]()]|[\x00-\x1a\x1c-\x1f\x7f]|[^\x00-\x1f\x7f]+")


def emit(**kw):
    print(json.dumps(kw), flush=True)


class Screen:
    """The lines on the screen and all lines that scrolled off. It knows the sequences that the REPLs use: cursor
    movement, erase, insert and delete. It ignores colors and modes."""

    def __init__(self, reply):
        self.lines = [[]]
        self.x = self.y = self.top = 0  # y and top count from the first line that the program wrote
        self.rest = ""  # the start of a sequence that is not complete
        self.reply = reply
        self.lock = threading.Lock()

    def add(self, text):
        with self.lock:
            text, at = self.rest + text, 0
            while at < len(text):
                m = TOKEN.match(text, at)
                if m is None:
                    break
                at = m.end()
                if m.group(2):
                    self._csi(m.group(1), m.group(2))
                elif text[m.start()] >= " " and text[m.start()] != "\x7f":
                    self._write(m.group())
                else:
                    self._control(m.group())
            self.rest = text[at:]

    def _move(self, x, y):
        self.x = max(0, min(x, COLS - 1))
        self.y = max(self.top, min(y, self.top + ROWS - 1))
        while len(self.lines) <= self.y:
            self.lines.append([])

    def _newline(self):
        if self.y == self.top + ROWS - 1:
            self.top += 1
        self._move(self.x, self.y + 1)

    def _write(self, text):
        for ch in text:
            if self.x >= COLS:
                self.x = 0
                self._newline()
            ln = self.lines[self.y]
            ln.extend(" " * (self.x + 1 - len(ln)))
            ln[self.x] = ch
            self.x += 1

    def _control(self, c):
        if c == "\r":
            self.x = 0
        elif c in ("\n", "\x1bD"):
            self._newline()
        elif c == "\b":
            self._move(self.x - 1, self.y)
        elif c == "\t":
            self._move((self.x // 8 + 1) * 8, self.y)
        elif c == "\x1bM":
            self._move(self.x, self.y - 1)

    def _csi(self, params, final):
        if params[:1] in ("?", ">", "<", "="):
            return
        ps = [int(p) if p.isdigit() else 0 for p in params.split(";")]
        n = max(1, ps[0])
        ln = self.lines[self.y]
        if final in "AF":
            self._move(0 if final == "F" else self.x, self.y - n)
        elif final in "BE":
            self._move(0 if final == "E" else self.x, self.y + n)
        elif final == "C":
            self._move(self.x + n, self.y)
        elif final == "D":
            self._move(self.x - n, self.y)
        elif final == "G":
            self._move(n - 1, self.y)
        elif final == "d":
            self._move(self.x, self.top + n - 1)
        elif final in "Hf":
            self._move(max(1, ps[1] if len(ps) > 1 else 1) - 1, self.top + n - 1)
        elif final in "KJ":
            if ps[0] == 0:
                del ln[self.x:]
            elif ps[0] == 1:
                ln[:self.x + 1] = " " * min(self.x + 1, len(ln))
            else:
                ln.clear()
            if final == "J":
                for other in self.lines[self.y + 1:] if ps[0] == 0 else self.lines[self.top:self.y] if ps[0] == 1 else self.lines[self.top:]:
                    other.clear()
        elif final == "P":
            del ln[self.x:self.x + n]
        elif final == "X":
            ln[self.x:self.x + n] = " " * len(ln[self.x:self.x + n])
        elif final == "@":
            ln[self.x:self.x] = " " * n
        elif final == "L":
            self.lines[self.y:self.y] = [[] for _ in range(n)]
        elif final == "M":
            del self.lines[self.y:self.y + n]
            self._move(self.x, self.y)
        elif final == "n" and ps[0] == 6:  # IPython asks for the position of the cursor
            self.reply(f"\x1b[{self.y - self.top + 1};{min(self.x, COLS - 1) + 1}R")

    def text(self):
        with self.lock:
            return "\n".join("".join(ln).rstrip() for ln in self.lines).rstrip()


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
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
    scr = Screen(lambda text: os.write(fd, text.encode()))
    decode = codecs.getincrementaldecoder("utf-8")("replace").decode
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
            scr.add(decode(data))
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
