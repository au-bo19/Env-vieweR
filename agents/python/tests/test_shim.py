"""The bootstrap shim: inactive without VARPANE_IPC, never for scripts. It chains the real sitecustomize
(with its errors), and it continues to operate with a broken agent directory (safety rule 12)."""

import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
AGENTS = os.path.abspath(os.path.join(HERE, "..", ".."))
SHIM = os.path.join(AGENTS, "python", "bootstrap")


def run(code, pythonpath, interactive=False, **env_extra):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("PYTHON", "VARPANE"))}
    env["PYTHONPATH"] = pythonpath
    env["PYTHONIOENCODING"] = "utf-8"
    env.update(env_extra)
    if interactive:
        return subprocess.run([sys.executable, "-s", "-i", "-q"], input=code.encode(), capture_output=True, env=env, timeout=60)
    return subprocess.run([sys.executable, "-s", "-c", code], capture_output=True, env=env, timeout=60)


class ShimTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.real = os.path.join(self.tmp, "real")
        os.mkdir(self.real)

    def write_real(self, body):
        with open(os.path.join(self.real, "sitecustomize.py"), "w") as f:
            f.write(body)

    def test_inactive_without_ipc(self):
        r = run("import sys; print('varpane_agent' in sys.modules, hasattr(sys, '__interactivehook__'))", SHIM)
        self.assertEqual(r.stdout.decode().split(), ["False", "True"])
        self.assertEqual(r.stderr, b"")

    def test_scripts_never_load_the_agent(self):
        r = run("import sys; print('varpane_agent' in sys.modules)", SHIM, VARPANE_IPC=r"\\.\pipe\none", VARPANE_TOKEN="x", VARPANE_AGENT_DIR=AGENTS)
        self.assertEqual(r.stdout.decode().strip(), "False")
        self.assertEqual(r.stderr, b"")

    def test_only_an_ipython_command_line_gets_the_import_finder(self):
        # A stand-in for the package IPython: its terminal application says what the shim did.
        app = os.path.join(self.tmp, "IPython", "terminal")
        os.makedirs(app)
        for d in (os.path.dirname(app), app):
            open(os.path.join(d, "__init__.py"), "w").close()
        with open(os.path.join(app, "ipapp.py"), "w") as f:
            f.write("class TerminalIPythonApp:\n    subapp, interact, force_interact = None, True, True\n"
                    "    def start(self):\n        import sys\n        print('varpane_agent' in sys.modules)\n")
        main = ("import sys\nn = len(sys.meta_path)\nfrom IPython.terminal.ipapp import TerminalIPythonApp as A\n"
                "print(n - len(sys.meta_path), A.start.__module__)\nA().start()\nprint(A.start.__module__)\n")
        for path in (os.path.join(self.tmp, "IPython", "__main__.py"), os.path.join(self.tmp, "tool.py"),
                     os.path.join(self.tmp, "ipython-script.py"), os.path.join(self.tmp, "ipython3.12"),
                     os.path.join(self.tmp, "ipython_tool.py")):
            with open(path, "w") as f:
                f.write(main)
        env = {k: v for k, v in os.environ.items() if not k.startswith(("PYTHON", "VARPANE"))}
        env.update(PYTHONPATH=SHIM + os.pathsep + self.tmp, VARPANE_TOKEN="x", VARPANE_AGENT_DIR=AGENTS,
                   VARPANE_IPC=r"\\.\pipe\varpane-none" if sys.platform == "win32" else "/nonexistent/s.sock",
                   VARPANE_LOG_DIR=os.path.join(self.tmp, "logs"))
        name = "IPython.terminal.ipapp"
        yes, no = ["1", "sitecustomize", "True", name], ["0", name, "False", name]
        for args, want in ((["-m", "IPython"], yes), (["ipython-script.py"], yes), (["ipython3.12"], yes),
                           (["tool.py"], no), (["tool.py", "IPython"], no), (["ipython_tool.py"], no)):
            with self.subTest(args=args):
                r = subprocess.run([sys.executable, "-s"] + args, capture_output=True, env=env, cwd=self.tmp, timeout=60)
                self.assertEqual((r.stdout.decode().split(), r.stderr), (want, b""))
        # `-m tool IPython` can get the finder, but the name of the main module stops the agent.
        r = subprocess.run([sys.executable, "-s", "-m", "tool", "IPython"], capture_output=True, env=env, cwd=self.tmp, timeout=60)
        self.assertEqual((r.stdout.decode().split()[2], r.stderr), ("False", b""))

    def test_chains_the_real_sitecustomize(self):
        self.write_real("import builtins\nbuiltins.REAL_SC_RAN = True\n")
        r = run("import sys, builtins; print(getattr(builtins, 'REAL_SC_RAN', False), sys.modules['sitecustomize'].__file__)",
                SHIM + os.pathsep + self.real)
        ran, path = r.stdout.decode().split(None, 1)
        self.assertEqual(ran, "True")
        self.assertEqual(os.path.normcase(path.strip()), os.path.normcase(os.path.join(self.real, "sitecustomize.py")))

    def test_real_sitecustomize_errors_are_reported_as_before(self):
        self.write_real("raise RuntimeError('boom from the real one')\n")
        without = run("print('ok')", self.real)
        with_shim = run("print('ok')", SHIM + os.pathsep + self.real)
        self.assertIn(b"boom from the real one", without.stderr)
        self.assertEqual(with_shim.stdout, without.stdout)
        first = lambda b: b.decode().splitlines()[0] if b else ""  # noqa: E731
        self.assertEqual(first(with_shim.stderr), first(without.stderr))
        self.assertIn(b"boom from the real one", with_shim.stderr)

    def test_broken_agent_dir_changes_nothing(self):
        r = run("x = 1\nprint('value', x)\n", SHIM, interactive=True,
                VARPANE_IPC=r"\\.\pipe\none" if sys.platform == "win32" else "/nonexistent/s.sock",
                VARPANE_TOKEN="x", VARPANE_AGENT_DIR=os.path.join(self.tmp, "missing"))
        self.assertIn(b"value 1", r.stdout)
        self.assertNotIn(b"Traceback", r.stderr)
        self.assertNotIn(b"Error", r.stderr)

    def test_unreachable_extension_changes_nothing(self):
        r = run("x = 1\nprint('value', x)\n", SHIM, interactive=True,
                VARPANE_IPC=r"\\.\pipe\varpane-none" if sys.platform == "win32" else "/nonexistent/s.sock",
                VARPANE_TOKEN="x", VARPANE_AGENT_DIR=AGENTS,
                VARPANE_LOG_DIR=os.path.join(self.tmp, "logs"))
        self.assertIn(b"value 1", r.stdout)
        self.assertNotIn(b"Traceback", r.stderr)
        # The agent loaded and wrote its new tries to the file, not to the terminal.
        self.assertTrue(os.listdir(os.path.join(self.tmp, "logs")))


if __name__ == "__main__":
    unittest.main()
