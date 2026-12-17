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
