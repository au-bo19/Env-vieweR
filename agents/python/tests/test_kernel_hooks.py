"""Unit tests for the kernel parts of the agent: KernelHooks against a fake IPython shell, the hidden-name rule,
the run_code frame check, and attach(file). IPython is not necessary."""

import json
import os
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
sys.path.insert(0, os.path.join(HERE, "support"))

import varpane_agent  # noqa: E402
from varpane_agent import hooks  # noqa: E402


class FakeEvents:
    def __init__(self):
        self.callbacks = {"pre_run_cell": [], "post_run_cell": []}

    def register(self, name, f):
        self.callbacks[name].append(f)

    def unregister(self, name, f):
        self.callbacks[name].remove(f)

    def trigger(self, name, *args):
        for f in self.callbacks[name][:]:
            f(*args)


class FakeShell:
    def __init__(self):
        self.events = FakeEvents()
        self.user_ns = {}
        self.user_ns_hidden = {}


class KernelHooksTest(unittest.TestCase):
    def test_edges_and_uninstall(self):
        shell = FakeShell()
        seen = []
        h = hooks.KernelHooks(shell, lambda: seen.append("idle"), lambda: seen.append("busy"))
        h.install()
        shell.events.trigger("pre_run_cell", object())
        shell.events.trigger("post_run_cell", object())
        self.assertEqual(seen, ["busy", "idle"])
        h.uninstall()
        self.assertEqual(shell.events.callbacks, {"pre_run_cell": [], "post_run_cell": []})
        h.uninstall()  # a second call does no harm

    def test_callbacks_never_raise(self):
        shell = FakeShell()

        def boom():
            raise RuntimeError("x")
        h = hooks.KernelHooks(shell, boom, boom)
        h.install()
        shell.events.trigger("pre_run_cell", None)
        shell.events.trigger("post_run_cell", None)

    def test_hidden_by_identity(self):
        shell = FakeShell()
        opener = object()
        shell.user_ns_hidden = {"In": [], "open": opener}
        shell.user_ns.update(shell.user_ns_hidden)
        h = hooks.KernelHooks(shell, lambda: None, lambda: None)
        self.assertTrue(h.is_hidden("open", opener))
        self.assertTrue(h.is_hidden("In", shell.user_ns_hidden["In"]))
        self.assertFalse(h.is_hidden("open", 5), "a user's own open = ... is shown")
        self.assertFalse(h.is_hidden("x", 1))
        shell.user_ns_hidden = None  # broken shells never raise an exception
        self.assertFalse(h.is_hidden("open", opener))

    def test_ipython_shell_is_found_through_sys_modules_only(self):
        self.assertNotIn("IPython", sys.modules)
        self.assertIsNone(hooks.ipython_shell())
        self.assertNotIn("IPython", sys.modules, "looking must not import IPython")


class NativeReplHiddenNames(unittest.TestCase):
    def test_only_the_functions_of_the_server_under_their_own_name(self):
        server = {"json": json, "Path": os.PathLike}
        exec("def input(): pass\ndef other(): pass", server)
        user = {}
        exec("def f(): pass\ndef input(): pass", user)
        h = hooks.NativeReplHooks(lambda: None, lambda: None)
        self.assertFalse(h.is_hidden("input", server["input"]), "before the wrap")
        h.server = server
        self.assertTrue(h.is_hidden("input", server["input"]))
        for name, obj in (("input", user["input"]), ("input", 5), ("f", user["f"]), ("my_input", server["input"]),
                          ("json", json), ("Path", os.PathLike), ("x", 1)):
            self.assertFalse(h.is_hidden(name, obj), name)

    def test_the_events_of_an_execution_that_started_before_the_wrap(self):
        seen, gate, h = [], threading.Event(), hooks.NativeReplHooks(lambda: None, lambda: None)

        def on_busy():
            seen.append("busy")
            gate.set()
        h.on_idle, h.on_busy = lambda: seen.append("idle"), on_busy

        def execute():
            t.start()
            self.assertTrue(gate.wait(10))
            seen.append("end")
        t = threading.Thread(target=h._follow_first, args=(execute.__code__,), daemon=True)
        execute()
        t.join(10)
        self.assertEqual(seen, ["busy", "end", "idle", "idle"], "the last idle event is for a missed execution")

    def test_the_wrapper_takes_over(self):
        seen = []
        h = hooks.NativeReplHooks(lambda: seen.append("idle"), lambda: seen.append("busy"))
        h._called = True
        h._follow_first(None)
        self.assertEqual(seen, [], "no idle event during an execution that the wrapper reported")


class RunCodeFrameCheck(unittest.TestCase):
    def _compiled(self, filename, name="run_code"):
        g = {}
        exec(compile(f"def {name}(f):\n    return f()\n", filename, "exec"), g)
        return g[name]

    def test_cells_under_interactiveshell_run_code(self):
        self.assertFalse(hooks.user_code_running())
        run_code = self._compiled(os.path.join("C:", os.sep, "venv", "Lib", "site-packages", "IPython", "core", "interactiveshell.py"))
        self.assertTrue(run_code(hooks.user_code_running), "a cell (any file name) runs under InteractiveShell.run_code")
        run_code_unix = self._compiled("/usr/lib/python3/site-packages/IPython/core/interactiveshell.py")
        self.assertTrue(run_code_unix(hooks.user_code_running))

    def test_other_run_code_functions_do_not_count(self):
        self.assertFalse(self._compiled("/somewhere/else/interactiveshell.py")(hooks.user_code_running))
        self.assertFalse(self._compiled("/x/IPython/core/interactiveshell.py", "run_cell")(hooks.user_code_running))
        self.assertFalse(self._compiled("/x/mylib/run.py")(hooks.user_code_running))

    def test_the_check_on_another_thread_sees_the_main_thread(self):
        run_code = self._compiled("/x/IPython/core/interactiveshell.py")
        out = []
        go = threading.Event()

        def spin():
            go.set()
            t0 = time.monotonic()
            while time.monotonic() - t0 < 0.5:
                pass
        t = threading.Thread(target=lambda: (go.wait(), time.sleep(0.1), out.append(hooks.user_code_running())))
        t.start()
        run_code(spin)
        t.join()
        self.assertEqual(out, [True])


class AttachFile(unittest.TestCase):
    def setUp(self):
        self.saved = {k: os.environ.pop(k) for k in ("VARPANE_IPC", "VARPANE_TOKEN") if k in os.environ}

    def tearDown(self):
        varpane_agent.stop()
        os.environ.update(self.saved)

    def test_attach_reads_and_deletes_the_file(self):
        from fake_extension import FakeExtension
        ext = FakeExtension()
        try:
            fd, path = tempfile.mkstemp(prefix="attach-", suffix=".json")
            with os.fdopen(fd, "w") as f:
                json.dump({"ipc": ext.path, "token": ext.token}, f)
            ns_marker = 42  # noqa: F841 (the globals of the caller are the namespace)
            self.assertIsNone(varpane_agent.attach(path), "attach returns None, so a REPL echoes nothing")
            self.assertFalse(os.path.exists(path), "the agent deletes the attach file after reading it")
            s = ext.next_session(10)
            self.assertEqual(s.hello["token"], ext.token)
            self.assertEqual((s.hello["kind"], s.hello["frontend"]), ("repl", "attach"))
            self.assertNotIn("link_id", s.hello)
            # A second attach in the same process does nothing.
            self.assertIsNone(varpane_agent.attach(path))
        finally:
            varpane_agent.stop()
            ext.close()

    def test_missing_or_broken_file_stays_off(self):
        self.assertIsNone(varpane_agent.attach(os.path.join(tempfile.gettempdir(), "no-such-varpane-attach.json")))
        self.assertIsNone(varpane_agent.current())
        fd, path = tempfile.mkstemp(suffix=".json")
        with os.fdopen(fd, "w") as f:
            f.write("{not json")
        self.assertIsNone(varpane_agent.attach(path))
        self.assertFalse(os.path.exists(path))
        self.assertIsNone(varpane_agent.current())


if __name__ == "__main__":
    unittest.main()
