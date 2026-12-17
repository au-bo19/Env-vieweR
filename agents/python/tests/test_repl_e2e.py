"""End to end: real REPLs load the agent through the shim (basic REPL, _pyrepl, Native REPL server).

Each test runs with the interpreter that runs the tests, so `npm run test:py` covers 3.9 to 3.14
(the basic REPL everywhere, _pyrepl on 3.13 and newer). The REPL itself does not start with -I: it needs
PYTHONPATH for the shim. -s keeps the user site out.

The test counts idle events from the time when a line is typed: the REPL draws the first prompt before the
agent connects, and the agent does not keep events while it is disconnected.
"""

import glob
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
AGENTS = os.path.abspath(os.path.join(HERE, "..", ".."))
SHIM = os.path.join(AGENTS, "python", "bootstrap")
sys.path.insert(0, os.path.join(HERE, ".."))
sys.path.insert(0, os.path.join(HERE, "support"))

from fake_extension import FakeExtension  # noqa: E402


def repl_env(ext, **extra):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("PYTHON", "VARPANE"))}
    env.update(ext.env)
    env.update(PYTHONPATH=SHIM, VARPANE_AGENT_DIR=AGENTS, PYTHONIOENCODING="utf-8", PYTHONUNBUFFERED="1",
               VARPANE_LOG_DIR=os.path.join(tempfile.gettempdir(), "varpane-test-logs"))
    env.update(extra)
    return env


def listing(s, until=None, timeout=10.0):
    """{name: VarInfo}, with a new try while BUSY, and until `until(vars)` is true when it is given."""
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        h = s.request("list_variables", {}).header
        if "result" in h:
            v = {x["name"]: x for x in h["result"]["vars"]}
            if until is None or until(v):
                return v
        time.sleep(0.05)
    raise AssertionError("listing never matched")


def close_proc(p):
    for f in (p.stdin, p.stdout, p.stderr):
        try:
            if f:
                f.close()
        except OSError:
            pass
    try:
        p.kill()
    except OSError:
        pass
    p.wait(5)


class BasicRepl(unittest.TestCase):
    def setUp(self):
        self.ext = FakeExtension()
        self.startup = tempfile.NamedTemporaryFile("w", suffix=".py", delete=False)
        self.startup.write("startup_helper = 41\n")
        self.startup.close()
        self.p = subprocess.Popen([sys.executable, "-s", "-i", "-q"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, env=repl_env(self.ext, PYTHONSTARTUP=self.startup.name))
        self.err = []
        threading.Thread(target=lambda: self.err.append(self.p.stderr.read()), daemon=True).start()
        self.s = self.ext.next_session()
        listing(self.s)  # a round trip: the agent has its welcome and reads

    def tearDown(self):
        close_proc(self.p)
        self.ext.close()
        os.unlink(self.startup.name)

    def type(self, line, s=None):
        """Types a line and waits for the idle event after it."""
        s = s or self.s
        before = s.count("idle")
        self.p.stdin.write((line + "\n").encode())
        self.p.stdin.flush()
        return lambda: s.wait_more("idle", before)

    def test_session(self):
        s = self.s
        self.assertEqual((s.hello["kind"], s.hello["frontend"]), ("repl", "basic"))
        self.type("x = 1")()
        v = listing(s)
        self.assertEqual(v["x"]["summary"], "1")
        self.assertNotIn("startup_helper", v, "names defined before the first prompt are hidden")
        # While a command runs, requests get BUSY immediately.
        done = self.type("import time; time.sleep(0.8)")
        time.sleep(0.3)
        t0 = time.perf_counter()
        self.assertEqual(s.request("list_variables", {}).header["error"]["code"], "BUSY")
        self.assertLess(time.perf_counter() - t0, 0.1)
        done()
        # A new value for a startup name shows it.
        self.type("startup_helper = 42")()
        self.assertEqual(listing(s)["startup_helper"]["summary"], "42")
        # Nothing reached the REPL.
        self.type("import sys; print('LAST', hasattr(sys, 'last_value'), hasattr(sys, 'last_exc'))")()
        self.p.stdin.write(b"exit()\n")
        self.p.stdin.flush()
        out = self.p.stdout.read().decode()
        self.p.wait(10)
        time.sleep(0.1)
        self.assertIn("LAST False False", out)
        self.assertNotIn("Traceback", b"".join(self.err).decode())
        s.wait_event("bye", 1, timeout=5)

    def test_extension_goes_away_and_comes_back(self):
        self.type("a = 1")()
        self.s.close()  # as a window reload: the agent tries again with backoff
        s2 = self.ext.next_session(10)
        listing(s2)
        self.type("y = 2", s2)()
        self.assertEqual(listing(s2)["y"]["summary"], "2")
        self.p.stdin.write(b"exit()\n")
        self.p.stdin.flush()
        self.p.wait(10)
        self.assertNotIn("Traceback", b"".join(self.err).decode())


@unittest.skipUnless(sys.platform == "win32" and sys.version_info >= (3, 13), "_pyrepl in a real console (Windows, 3.13+)")
class PyRepl(unittest.TestCase):
    def test_session(self):
        self.run_session()

    @unittest.skipIf(not glob.glob(os.path.expanduser("~/.vscode/extensions/ms-python.python-*/python_files/pythonrc.py")),
                     "the Python extension's pythonrc.py is not installed")
    def test_session_with_vscode_pythonrc(self):
        # As in a VS Code terminal: the PYTHONSTARTUP of the Python extension wraps multiline_input first.
        rc = sorted(glob.glob(os.path.expanduser("~/.vscode/extensions/ms-python.python-*/python_files/pythonrc.py")))[-1]
        self.run_session(PYTHONSTARTUP=rc)

    def run_session(self, **env):
        ext = FakeExtension()
        # vp_pyrepl: the code runs in the console of _pyrepl, so _pyrepl did not change to the basic REPL.
        script = [["x = 1\n", 1.5], ["import time; time.sleep(2.0)\n", 2.5], ["y = [1, 2]\n", 1.0],
                  ["import sys, traceback; vp_last = hasattr(sys, 'last_value'); "
                   "vp_pyrepl = any('_pyrepl' in f.filename for f in traceback.extract_stack())\n", 1.0], ["exit()\n", 0.5]]
        f = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
        json.dump(script, f)
        f.close()
        drv = subprocess.Popen([sys.executable, "-I", os.path.join(HERE, "support", "console_repl.py"), sys.executable, f.name],
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=repl_env(ext, **env))
        out = []
        threading.Thread(target=lambda: out.extend(ln.decode().strip() for ln in iter(drv.stdout.readline, b"")), daemon=True).start()
        try:
            s = ext.next_session(15)
            self.assertEqual(s.hello["frontend"], "pyrepl")
            listing(s)
            drv.stdin.write(b"go\n")
            drv.stdin.flush()
            try:
                self.assertEqual(listing(s, lambda v: "x" in v)["x"]["summary"], "1")
            except AssertionError:
                raise AssertionError(f"the REPL did not run the typed line; driver said {out}") from None
            # The sleep: a busy event from the return of multiline_input, then BUSY replies.
            s.wait_event("busy", 2, timeout=10)
            time.sleep(0.5)
            self.assertEqual(s.request("list_variables", {}).header["error"]["code"], "BUSY")
            v = listing(s, lambda v: "y" in v)
            self.assertEqual(v["y"]["summary"], "[1, 2]")
            # Each key draws the prompt again, but idle events come one time for each command.
            self.assertLessEqual(s.count("idle"), 4)
            v = listing(s, lambda v: "vp_last" in v)
            self.assertEqual(v["vp_last"]["summary"], "False")
            self.assertEqual(v["vp_pyrepl"]["summary"], "True", "_pyrepl fell back to the basic REPL")
            drv.wait(30)
        finally:
            close_proc(drv)
            ext.close()
            os.unlink(f.name)


def _python_server():
    found = sorted(glob.glob(os.path.expanduser("~/.vscode/extensions/ms-python.python-*/python_files/python_server.py")))
    return found[-1] if found else None


@unittest.skipIf(_python_server() is None, "the Python extension's python_server.py is not installed")
class NativeRepl(unittest.TestCase):
    def call(self, p, i, code):
        body = json.dumps({"jsonrpc": "2.0", "id": i, "method": "execute", "params": [code]}).encode()
        p.stdin.write(b"Content-Length: %d\r\n\r\n" % len(body) + body)
        p.stdin.flush()
        hdr = b""
        while not hdr.endswith(b"\r\n\r\n"):
            c = p.stdout.read(1)
            if not c:
                raise EOFError
            hdr += c
        n = int(hdr.split(b":")[1].split(b"\r\n")[0])
        return json.loads(p.stdout.read(n))

    def test_session(self):
        ext = FakeExtension()
        # As the Python extension does it: spawn(python, [python_server.py]) with the environment of the host.
        p = subprocess.Popen([sys.executable, _python_server()], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, env=repl_env(ext))
        try:
            s = ext.next_session(15)
            self.assertEqual((s.hello["kind"], s.hello["frontend"]), ("native_repl", "python_server"))
            time.sleep(0.3)  # the agent wraps execute within approximately 100 ms of the start
            idle0, busy0 = s.count("idle"), s.count("busy")
            self.call(p, 1, "x = 41")
            s.wait_more("busy", busy0)
            s.wait_more("idle", idle0)
            v = listing(s)
            self.assertEqual(v["x"]["summary"], "41")
            self.assertNotIn("input", v, "the server's own input() is hidden")
            idle1, busy1 = s.count("idle"), s.count("busy")
            th = threading.Thread(target=self.call, args=(p, 2, "import time; time.sleep(0.8)"), daemon=True)
            th.start()
            s.wait_more("busy", busy1)
            time.sleep(0.2)
            self.assertEqual(s.request("list_variables", {}).header["error"]["code"], "BUSY")
            th.join(5)
            s.wait_more("idle", idle1)
            r = self.call(p, 3, "input = 5\nimport sys\nprint(hasattr(sys, 'last_value'))")
            self.assertIn("False", json.dumps(r))
            self.assertNotIn("Traceback", json.dumps(r))
            self.assertEqual(listing(s, lambda v: "input" in v)["input"]["summary"], "5", "a rebound input is shown")
        finally:
            close_proc(p)
            ext.close()


if __name__ == "__main__":
    unittest.main()
