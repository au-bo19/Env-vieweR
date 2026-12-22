"""End to end: real REPLs load the agent through the shim (basic REPL, _pyrepl, IPython, Native REPL server).

Each test runs with the interpreter that runs the tests, so `npm run test:py` covers 3.9 to 3.14
(the basic REPL everywhere, _pyrepl on 3.13 and newer). The REPL itself does not start with -I: it needs
PYTHONPATH for the shim. -s keeps the user site out.

The test counts idle events from the time when a line is typed: the REPL draws the first prompt before the
agent connects, and the agent does not keep events while it is disconnected.
"""

import glob
import importlib.util
import json
import os
import shutil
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


def _ipython_exe():
    p = os.path.join(os.path.dirname(sys.executable), "ipython.exe" if sys.platform == "win32" else "ipython")
    return p if os.path.exists(p) else None


@unittest.skipIf(importlib.util.find_spec("IPython") is None, "IPython is not installed")
class IPythonRepl(unittest.TestCase):
    def setUp(self):
        self.ext = FakeExtension()
        self.addCleanup(self.ext.close)
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.env = repl_env(self.ext, IPYTHONDIR=os.path.join(self.tmp, "ipython"))

    def script(self, body):
        path = os.path.join(self.tmp, "script.py")
        with open(path, "w") as f:
            f.write(body)
        return path

    def start(self, *cmd):
        """IPython with a pipe for stdin: -i makes it interactive, as for `python -i`."""
        p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=self.env)
        self.addCleanup(close_proc, p)
        out = []
        th = threading.Thread(target=lambda: out.append(p.stdout.read()), daemon=True)
        th.start()

        def send(line):
            p.stdin.write((line + "\n").encode())
            p.stdin.flush()

        def finish():
            send("exit")
            p.wait(20)
            th.join(5)
            return b"".join(out).decode("utf-8", "replace")
        return send, finish

    def check_session(self, *cmd):
        send, finish = self.start(*cmd)
        s = self.ext.next_session(30)
        self.assertEqual((s.hello["kind"], s.hello["frontend"]), ("repl", "ipython"))
        first = listing(s)
        self.assertNotIn("In", first, "the names of IPython are hidden")
        idle, busy = s.count("idle"), s.count("busy")
        send("x = 41 + 1")
        s.wait_more("busy", busy)
        s.wait_more("idle", idle)
        self.assertEqual(listing(s)["x"]["summary"], "42")
        self.assertEqual(s.count("idle"), idle + 1, "one idle event for each command")
        # The shim leaves nothing behind: no finder, no wrap, no name in the namespace.
        send("import sys; from IPython.terminal.ipapp import TerminalIPythonApp as A; "
             "print('TRACE', [type(f).__module__ for f in sys.meta_path if 'sitecustomize' in type(f).__module__], "
             "A.start.__module__, [n for n in globals() if 'vp' in n or 'varpane' in n])")
        out = finish()
        self.assertIn("TRACE [] IPython.terminal.ipapp []", out)
        self.assertNotIn("Traceback", out)
        s.wait_event("bye", 1, timeout=5)
        with self.assertRaises(Exception):
            self.ext.next_session(0.3)  # one connection for each process
        return first

    def test_module(self):
        self.check_session(sys.executable, "-s", "-m", "IPython", "-i", "--simple-prompt")

    @unittest.skipIf(_ipython_exe() is None, "no ipython program next to this Python")
    def test_program_with_a_script(self):
        first = self.check_session(_ipython_exe(), "--simple-prompt", "-i", self.script("from_script = 7\n"))
        self.assertEqual(first["from_script"]["summary"], "7")

    def test_python_prompt_after_ipython(self):
        send, finish = self.start(sys.executable, "-s", "-q", "-i", "-m", "IPython", "-i", "--simple-prompt")
        s = self.ext.next_session(30)
        listing(s)
        send("exit")
        s2 = self.ext.next_session(15)
        self.assertEqual(s2.hello["frontend"], "basic")
        send("z = 3")
        self.assertEqual(listing(s2, lambda v: "z" in v)["z"]["summary"], "3")
        send("exit()")

    @unittest.skipUnless(sys.platform == "win32", "a real console (Windows)")
    def test_real_console(self):
        # Without -i and with the prompt of prompt_toolkit. The driver starts `python -s -i -q`: replace that command.
        cmd = [sys.executable, "-s", "-m", "IPython"]
        path = self.script(json.dumps([["x = 1\n", 1.0], ["y = [1, 2]\n", 1.0], ["exit\n", 0.5]]))
        code = ("import subprocess, sys; sys.path.insert(0, %r); import console_repl; popen = subprocess.Popen; "
                "subprocess.Popen = lambda args, **kw: popen(%r, **kw); console_repl.main()"
                % (os.path.join(HERE, "support"), cmd))
        drv = subprocess.Popen([sys.executable, "-I", "-c", code, sys.executable, path],
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=self.env)
        self.addCleanup(close_proc, drv)
        s = self.ext.next_session(30)
        self.assertEqual((s.hello["kind"], s.hello["frontend"]), ("repl", "ipython"))
        listing(s)
        time.sleep(1.0)  # prompt_toolkit prepares the console after the agent connects
        drv.stdin.write(b"go\n")
        drv.stdin.flush()
        self.assertEqual(listing(s, lambda v: "y" in v)["y"]["summary"], "[1, 2]")
        self.assertEqual(s.count("idle"), 2)
        s.wait_event("bye", 1, timeout=15)
        drv.wait(30)

    def test_other_uses_of_ipython_do_not_start_the_agent(self):
        loaded = "import sys; print('LOADED', 'varpane_agent' in sys.modules)"
        script = self.script("import IPython.terminal.ipapp\n" + loaded + "\n")
        embed = os.path.join(self.tmp, "embed.py")
        with open(embed, "w") as f:
            f.write("import IPython\nIPython.start_ipython(argv=['-i', '--simple-prompt', '--no-banner'])\n")
        py = [sys.executable, "-s"]
        for cmd, stdin in (
                (py + [script], None),
                (py + ["-m", "IPython", "-c", loaded], None),
                (py + ["-m", "IPython", script], None),
                (py + ["-m", "IPython", "--simple-prompt"], loaded + "\nexit\n"),  # stdin is a pipe and there is no -i
                (py + [embed], loaded + "\nexit\n"),
                (py + ["-c", "import IPython; IPython.embed(simple_prompt=True)"], loaded + "\nexit\n")):
            with self.subTest(cmd=cmd[2:]):
                r = subprocess.run(cmd, input=(stdin or "").encode(), stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                   env=self.env, timeout=60)
                self.assertIn("LOADED False", r.stdout.decode("utf-8", "replace"))
        with self.assertRaises(Exception):
            self.ext.next_session(0.3)


def _python_server():
    found = sorted(glob.glob(os.path.expanduser("~/.vscode/extensions/ms-python.python-*/python_files/python_server.py")))
    return found[-1] if found else None


# A stand-in for python_server.py: it executes the lines of stdin. The first execution always starts before the wrap:
# the switch interval keeps the other threads out, and nothing releases the GIL between `def execute` and the call.
STAND_IN = """
import sys, time
import json
first = sys.stdin.readline()
sys.setswitchinterval(1000)
USER_GLOBALS = {}
def custom_input(prompt=""):
    return ""
USER_GLOBALS["input"] = custom_input
input = custom_input
def execute(request, user_globals):
    exec(request["params"][0], user_globals)
    print("done", flush=True)
execute({"params": [json.loads(first)]}, USER_GLOBALS)
for line in sys.stdin:
    execute({"params": [json.loads(line)]}, USER_GLOBALS)
"""


class NativeReplStandIn(unittest.TestCase):
    """The first request is in stdin before the process starts, and it runs before the agent can wrap `execute`."""

    def start(self, first):
        ext = FakeExtension()
        self.addCleanup(ext.close)
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, True)
        os.mkdir(os.path.join(d, "python_files"))
        path = os.path.join(d, "python_files", "python_server.py")
        with open(path, "w", encoding="utf-8") as f:
            f.write(STAND_IN)
        p = subprocess.Popen([sys.executable, path], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, env=repl_env(ext))
        self.addCleanup(close_proc, p)
        self.send(p, first)
        return p, ext.next_session(15)

    def send(self, p, code):
        p.stdin.write(json.dumps(code).encode() + b"\n")
        p.stdin.flush()

    def test_the_first_execution_ends_before_the_wrap(self):
        p, s = self.start("import json\nx = 41\ndef f(): pass\ng = input")
        v = listing(s, lambda v: "x" in v)
        self.assertEqual(sorted(v), ["f", "g", "json", "x"], "the names of the user show, and only they")
        self.send(p, "sys = __import__('sys'); sys.setswitchinterval(0.005); y = 2")
        s.wait_event("busy")
        self.assertIn("y", listing(s, lambda v: "y" in v))

    def test_a_slow_first_execution(self):
        p, s = self.start("import sys, time, os\nx = 41\nsys.setswitchinterval(0.005)\n"
                          "while not os.path.exists(%r): time.sleep(0.01)" % (self.gate(),))
        # The agent can connect before the server gets to the first request.
        t0 = time.monotonic()
        while s.request("list_variables", {}).header.get("error", {}).get("code") != "BUSY":
            self.assertLess(time.monotonic() - t0, 10, "the first execution never ran")
            time.sleep(0.01)
        time.sleep(0.2)  # longer than the interval between two checks of the agent
        idle = s.count("idle")
        open(self.gate(), "w").close()
        s.wait_more("idle", idle)
        v = listing(s)
        self.assertEqual(v["x"]["summary"], "41")
        self.assertNotIn("input", v)

    def gate(self):
        if not hasattr(self, "_gate"):
            d = tempfile.mkdtemp()
            self.addCleanup(shutil.rmtree, d, True)
            self._gate = os.path.join(d, "go")
        return self._gate


@unittest.skipIf(_python_server() is None, "the Python extension's python_server.py is not installed")
class NativeRepl(unittest.TestCase):
    def send(self, p, i, code):
        body = json.dumps({"jsonrpc": "2.0", "id": i, "method": "execute", "params": [code]}).encode()
        p.stdin.write(b"Content-Length: %d\r\n\r\n" % len(body) + body)
        p.stdin.flush()

    def call(self, p, i, code):
        self.send(p, i, code)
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

    def test_the_first_request_is_in_stdin_at_the_start(self):
        for code in ("import json\nx = 41", "import json, time\nx = 41\ntime.sleep(0.5)"):
            with self.subTest(code=code):
                ext = FakeExtension()
                p = subprocess.Popen([sys.executable, _python_server()], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, env=repl_env(ext))
                try:
                    self.send(p, 1, code)
                    s = ext.next_session(15)
                    v = listing(s, lambda v: "x" in v)
                    self.assertIn("json", v)
                    self.assertNotIn("input", v)
                finally:
                    close_proc(p)
                    ext.close()


if __name__ == "__main__":
    unittest.main()
