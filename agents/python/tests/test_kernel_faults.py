"""Kernel fault injection, Python part: a real ipykernel started from the running interpreter (the scratch venvs
.venvs/py314-kernel and .venvs/py39-kernel have ipykernel and jupyter_client. Elsewhere these tests do not run).
test/support/kernel_client.py operates it in the same way as executeCode of the Jupyter extension, against
the fake extension.

The test measures "No output" on IOPub: no stream, display_data, execute_result or error message for a request
that Env vieweR caused (the injection snippet), nothing unexpected in user cells, and no output message without a
parent request. When VARPANE_KERNEL_FAULTS_OUT is set, the counts of the run go to it (JSON).
"""

import importlib.util
import json
import os
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
AGENTS = os.path.join(REPO, "agents")
SUPPORT = os.path.join(HERE, "support")
sys.path.insert(0, os.path.join(HERE, ".."))
sys.path.insert(0, SUPPORT)
sys.path.insert(0, os.path.join(REPO, "test", "support"))

HAVE_KERNEL = all(importlib.util.find_spec(m) is not None for m in ("ipykernel", "jupyter_client"))
HAVE_PANDAS = importlib.util.find_spec("pandas") is not None

RESULTS = {"python": sys.version.split()[0], "cases": 0, "injections": 0, "varpane_iopub_outputs": 0, "unexpected_cell_outputs": 0,
           "orphan_outputs": 0, "requests": 0}

LINK = "file:///c%3A/work/analysis.ipynb"


def _kernel_env(ext, **over):
    env = {**ext.env, "VARPANE_AGENT_DIR": AGENTS, "VARPANE_LOG_DIR": os.path.join(tempfile.gettempdir(), "varpane-test-logs"),
           "PYTHONPATH": os.path.join(AGENTS, "python", "bootstrap"), "PYTHONIOENCODING": "utf-8"}
    env.update(over)
    return {k: v for k, v in env.items() if v is not None}


@unittest.skipUnless(HAVE_KERNEL, "ipykernel and jupyter_client are not installed here")
class KernelCase(unittest.TestCase):
    """One real ipykernel for each test class, with the agent injected through the snippet of the bridge."""

    kernel = None
    ext = None
    env_over: dict = {}

    @classmethod
    def setUpClass(cls):
        from fake_extension import FakeExtension
        from kernel_client import KernelSession
        cls.ext = FakeExtension()
        cls.kernel = KernelSession("python", env=_kernel_env(cls.ext, **cls.env_over), log_name=f"py-{cls.__name__}")
        cls.kernel.start()

    @classmethod
    def tearDownClass(cls):
        k = cls.kernel
        if k is not None:
            RESULTS["orphan_outputs"] += len(k.outputs_without_parent())
            k.shutdown()
        if cls.ext is not None:
            cls.ext.close()

    # ---- helpers --------------------------------------------------------------------------------

    def inject(self, link=LINK):
        from kernel_client import python_snippet
        r = self.kernel.run(python_snippet(link), api=True)
        RESULTS["injections"] += 1
        RESULTS["varpane_iopub_outputs"] += len(r["outputs"])
        self.assertEqual(r["outputs"], [], "the injection snippet showed output")
        self.assertEqual(r["status"], "ok")
        return r

    def cell(self, code, expect_outputs=None):
        """A user cell. When `expect_outputs` (a list of message types) is given, the outputs must be exactly these."""
        r = self.kernel.run(code, api=False)
        if expect_outputs is not None:
            got = [o[0] for o in r["outputs"]]
            if got != expect_outputs:
                RESULTS["unexpected_cell_outputs"] += 1
            self.assertEqual(got, expect_outputs, f"cell {code[:40]!r} showed {r['outputs']!r}")
        return r

    def api_exec(self, code):
        """Runs `code` in its own globals, as an API request of the test (not of Env vieweR)."""
        r = self.kernel.run(f"exec({code!r}, {{}})", api=True)
        self.assertEqual(r["status"], "ok", r)
        return r

    def probe(self, expr):
        """Evaluates an expression in the kernel (an API request of the test, not of Env vieweR) and
        returns its JSON value."""
        r = self.kernel.run(f"print('VPJSON' + __import__('json').dumps({expr}, default=str))", api=True)
        text = self.kernel.stdout(r)
        self.assertIn("VPJSON", text, r)
        return json.loads(text.split("VPJSON", 1)[1])

    def req(self, s, method, params, timeout=10.0):
        RESULTS["requests"] += 1
        h = s.request(method, params, timeout).header
        return h.get("result"), h.get("error", {}).get("code")

    def wait_list(self, s, name, timeout=15.0):
        t0 = time.monotonic()
        while True:
            r, e = self.req(s, "list_variables", {})
            if e is None and any(v["name"] == name for v in r["vars"]):
                return r
            if time.monotonic() - t0 > timeout:
                self.fail(f"{name} never listed (last {e or [v['name'] for v in r['vars']]})")
            time.sleep(0.05)

    def no_session(self, wait=1.0):
        import queue
        try:
            s = self.ext.sessions.get(timeout=wait)
        except queue.Empty:
            return
        self.fail(f"an unexpected session connected: {s.hello}")


class InjectionIsSilent(KernelCase):
    def test_first_and_second_injection(self):
        RESULTS["cases"] += 1
        self.cell("x = 1", [])
        self.inject()
        s = self.ext.next_session(20)
        h = s.hello
        self.assertEqual((h["kind"], h["frontend"], h["link_id"], h["language"]), ("kernel", "ipykernel", LINK, "python"))
        self.assertEqual(h["label"], f"Python {sys.version_info[0]}.{sys.version_info[1]}")
        r = self.wait_list(s, "x")
        names = [v["name"] for v in r["vars"]]
        # The names of IPython are hidden by identity with user_ns_hidden (In, Out, exit, quit, get_ipython, open).
        for hidden in ("In", "Out", "exit", "quit", "get_ipython", "open"):
            self.assertNotIn(hidden, names)
        self.assertEqual(names, ["x"])
        # The shim is on PYTHONPATH and stayed inactive: no agent before the snippet, and no agent started two times.
        self.inject()
        self.no_session()
        self.assertFalse(s.closed.is_set(), "the second injection must not replace the agent")
        # An `open` of the user shows.
        self.cell("open = 5", [])
        self.wait_list(s, "open")
        # Idle events from the cell hooks.
        before = s.count("idle")
        self.cell("y = 2", [])
        s.wait_more("idle", before, 10)
        self.assertGreaterEqual(s.count("busy"), 1)

    def test_relink_restarts_the_agent(self):
        RESULTS["cases"] += 1
        self.inject("file:///c%3A/work/before.ipynb")
        s1 = self.ext.next_session(20)
        self.inject("file:///c%3A/work/after.ipynb")
        s2 = self.ext.next_session(20)
        self.assertEqual(s2.hello["link_id"], "file:///c%3A/work/after.ipynb")
        self.assertTrue(s1.closed.wait(5), "the old link's agent said goodbye")
        self.cell("z = 3", [])
        self.wait_list(s2, "z")


class InjectionDormantWithoutEnv(KernelCase):
    env_over = {"VARPANE_IPC": None, "VARPANE_TOKEN": None}

    def test_dormant(self):
        RESULTS["cases"] += 1
        self.inject()
        self.no_session(1.5)
        self.assertEqual(self.probe("'varpane_agent' in __import__('sys').modules"), False)
        self.cell("a = 1", [])


class InjectionWithWrongAgentFolder(KernelCase):
    env_over = {"VARPANE_AGENT_DIR": os.path.join(tempfile.gettempdir(), "no-such-varpane-agents")}

    def test_wrong_folder(self):
        RESULTS["cases"] += 1
        self.inject()
        self.no_session(1.5)
        self.cell("a = 1", [])


class HistoryUntouched(KernelCase):
    def test_counts_and_history(self):
        RESULTS["cases"] += 1
        q = ("{'count': get_ipython().execution_count, 'In': len(In), 'Out': sorted(Out), '_': repr(_)[:40], "
             "'ns': sorted(k for k in get_ipython().user_ns if not k.startswith('_')), 'last': hasattr(__import__('sys'), 'last_value')}")
        r1 = self.cell("x = 1", [])
        r2 = self.cell("x + 1", ["execute_result"])
        before = self.probe(q)
        self.inject()
        self.ext.next_session(20)
        after = self.probe(q)
        self.assertEqual(before, after, "the injection changed the user's history or namespace")
        r3 = self.cell("y = 2", [])
        self.assertEqual((r1["execution_count"], r2["execution_count"], r3["execution_count"]), (1, 2, 3), "execution counts have a gap")


class HooksNeverRaise(KernelCase):
    def test_forced_exceptions_in_both_callbacks(self):
        RESULTS["cases"] += 1
        self.inject()
        s = self.ext.next_session(20)
        self.api_exec("a = __import__('varpane_agent').current()\nh = a.hooks\nh.saved = (h.on_busy, h.on_idle)\n"
                      "def boom(): raise RuntimeError('VP_HOOK')\nh.on_busy = h.on_idle = boom")
        for code in ("x = 1", "1/0", "y = 2"):
            r = self.cell(code)
            self.assertNotIn("VP_HOOK", json.dumps(r["iopub"]), "a hook's exception reached the cell")
        self.assertEqual([o[0] for o in self.cell("z = 3")["outputs"]], [])
        self.api_exec("h = __import__('varpane_agent').current().hooks\nh.on_busy, h.on_idle = h.saved")
        before = s.count("idle")
        self.cell("w = 4", [])
        s.wait_more("idle", before, 10)


class CleanErrorState(KernelCase):
    def test_agent_failures_leave_no_error_state(self):
        RESULTS["cases"] += 1
        self.api_exec(f"import sys\nsys.path.insert(0, {SUPPORT!r})\nsys.path.append({os.path.join(AGENTS, 'python')!r})")
        self.cell("import hostile, fixture; hostile.install(globals()); fixture.install(globals())", [])
        self.inject()
        s = self.ext.next_session(20)
        r = self.wait_list(s, "repr_loops")
        n = 0
        for v in r["vars"]:
            name = v["name"]
            for m, prm in (("get_children", {"path": [{"name": name}], "offset": 0, "limit": 100}),
                           ("get_value_preview", {"path": [{"name": name}], "max_chars": 300}),
                           ("open_view", {"path": [{"name": name}]})):
                res, err = self.req(s, m, prm, 20)
                n += 1
                if m == "open_view" and err is None:
                    vid = res["view_id"]
                    self.req(s, "get_page", {"view_id": vid, "row_start": 0, "row_count": 50, "columns": list(range(res["ncols"]))}, 20)
                    self.req(s, "close_view", {"view_id": vid})
        self.assertGreater(n, 30)
        st = self.probe("{'last_value': hasattr(__import__('sys'), 'last_value'), 'last_exc': hasattr(__import__('sys'), 'last_exc'), "
                        "'calls': sorted(__import__('hostile').CALLS)}")
        self.assertFalse(st["last_value"] or st["last_exc"], "the agent left an error state")
        for trap in ("__len__", "__getattr__", "boom", "__class__", "__next__", "gen.next", "BadKey", "__missing__"):
            self.assertNotIn(trap, " ".join(st["calls"]), trap)
        # After a user cell fails, the agent still gives lists.
        r = self.cell("1/0", ["error"])
        self.assertEqual(r["status"], "error")
        self.cell("after_error = 1", [])
        self.wait_list(s, "after_error")


class Busy(KernelCase):
    def test_busy_during_a_cell_then_answers(self):
        RESULTS["cases"] += 1
        self.inject()
        s = self.ext.next_session(20)
        mid = self.kernel.send("import time\ntime.sleep(1.5)\nslept = 1", api=False)
        time.sleep(0.4)
        t0 = time.perf_counter()
        r, e = self.req(s, "list_variables", {})
        self.assertEqual(e, "BUSY")
        self.assertLess((time.perf_counter() - t0) * 1000, 150, "BUSY must come at once (frame check)")
        self.kernel.wait(mid)
        self.wait_list(s, "slept")
        # A magic compiles its own code (<timed exec>): still busy through run_code.
        mid = self.kernel.send("%time time.sleep(1.0)", api=False)
        time.sleep(0.4)
        self.assertEqual(self.req(s, "list_variables", {})[1], "BUSY")
        self.kernel.wait(mid)


@unittest.skipUnless(HAVE_PANDAS, "pandas not installed")
class WarningsFromAgentThreads(KernelCase):
    PATCH = ("import pandas as pd, warnings\n"
             "from pandas.util._exceptions import find_stack_level\n"
             "src = 'def memory_usage(self, *a, **k):\\n    warnings.warn(\"VP_FUTURE: deprecated\", FutureWarning, stacklevel=find_stack_level())\\n    return _orig(self, *a, **k)\\n'\n"
             "g = {'warnings': warnings, 'find_stack_level': find_stack_level, '_orig': pd.DataFrame.memory_usage}\n"
             "exec(compile(src, pd.core.frame.__file__, 'exec'), g)\n"
             "pd.DataFrame.memory_usage = g['memory_usage']\n")

    def test_pandas_future_warning_in_an_adapter(self):
        RESULTS["cases"] += 1
        # A pandas deprecation inside DataFrame.memory_usage (which the adapter calls for the list), compiled
        # with the file name of pandas. Thus find_stack_level of pandas assigns the warning to the first frame
        # outside pandas, the adapter of the agent, as a real deprecation would.
        self.api_exec(self.PATCH)
        self.inject()
        s = self.ext.next_session(20)
        self.cell("import pandas as pd\ndf = pd.DataFrame({'a': [1, 2, 3]})", [])
        r = self.wait_list(s, "df")
        self.assertEqual(next(v for v in r["vars"] if v["name"] == "df")["shape"], [3, 1])
        self.cell("df2 = df.copy()", [])
        self.wait_list(s, "df2")
        self.cell("pass", [])
        time.sleep(0.3)
        everything = json.dumps(self.kernel.all_iopub())
        self.assertNotIn("VP_FUTURE", everything, "a warning raised on an agent thread reached a cell")
        # The same warning from a call of the user shows, as without Env vieweR.
        r = self.cell("df.memory_usage()")
        self.assertIn("VP_FUTURE", json.dumps(r["outputs"]))


@unittest.skipUnless(HAVE_PANDAS, "pandas not installed")
class SortFilterJobs(KernelCase):
    """Jobs on agent threads in a kernel. Warnings on a job thread never reach a cell. A cell that runs while a
    job runs gets its normal reply (the job stops for that time). A cancel replies with CANCELLED. Nothing is
    printed anywhere."""

    PATCH = ("import numpy as np, warnings\n"
             "src = 'def unique(*a, **k):\\n    warnings.warn(\"VP_FUTURE in a job\", FutureWarning, stacklevel=2)\\n"
             "    warnings.warn(\"VP_RUNTIME in a job\", RuntimeWarning, stacklevel=2)\\n    return _orig(*a, **k)\\n'\n"
             "g = {'warnings': warnings, '_orig': np.unique}\n"
             "exec(compile(src, np.__file__, 'exec'), g)\n"
             "np.unique = g['unique']\n")

    def test_jobs_in_a_kernel(self):
        RESULTS["cases"] += 1
        self.inject()
        s = self.ext.next_session(20)
        self.cell("import numpy as np, pandas as pd\n"
                  "df = pd.DataFrame({'x': np.random.default_rng(1).random(3_000_000), 's': pd.Series(['w%d' % (i % 997) for i in range(3_000_000)], dtype=object)})", [])
        self.wait_list(s, "df")
        self.api_exec(self.PATCH)
        v, e = self.req(s, "open_view", {"path": [{"name": "df"}]})
        self.assertIsNone(e)
        vid = v["view_id"]
        # A sort whose job raises the two warnings on its threads, while a cell runs.
        rid = s.send_request("set_sort", {"view_id": vid, "keys": [{"col": 0, "desc": True, "nulls_last": True}]})
        r = self.cell("total = int(df['x'].size)\nprint('VP_CELL', total)", ["stream"])
        self.assertIn("VP_CELL 3000000", json.dumps(r["outputs"]))
        h = s.wait_response(rid, 120).header
        self.assertIn("result", h, h)
        self.assertGreaterEqual(h["result"]["view_version"], 2)
        # A string sort (object strings converted to Arrow, or sorted in Python), cancelled during the sort.
        rid = s.send_request("set_sort", {"view_id": vid, "keys": [{"col": 1, "desc": False, "nulls_last": True}]})
        time.sleep(0.05)
        self.req(s, "cancel", {"id": rid})
        code = s.wait_response(rid, 120).header.get("error", {}).get("code")
        self.assertIn(code, ("CANCELLED", None))  # None: the job was complete before the cancel arrived
        # A filter and a profile, then pages of the filtered view.
        h = s.request("set_filter", {"view_id": vid, "filters": [{"col": 0, "op": "range", "max": 0.25}], "search": {"text": "w99"}}, 120).header
        self.assertIn("result", h, h)
        r2, e = self.req(s, "column_profile", {"view_id": vid, "col": 0, "kind": "range"}, 60)
        self.assertIsNone(e)
        p, e = self.req(s, "get_page", {"view_id": vid, "row_start": 0, "row_count": 50, "columns": [0, 1]})
        self.assertIsNone(e)
        self.assertIn("row_ids", p)
        self.cell("after = 1", [])
        self.wait_list(s, "after")
        time.sleep(0.3)
        everything = json.dumps(self.kernel.all_iopub())
        self.assertNotIn("VP_FUTURE", everything, "a warning raised on a job thread reached a cell")
        self.assertNotIn("VP_RUNTIME", everything, "a warning raised on a job thread reached a cell")
        self.assertNotIn("Traceback", everything)
        self.api_exec("import numpy as np\nnp.unique = np.unique.__globals__['_orig'] if hasattr(np.unique, '__globals__') and '_orig' in np.unique.__globals__ else np.unique")


class Disconnect(KernelCase):
    def test_socket_dropped_mid_page(self):
        RESULTS["cases"] += 1
        self.api_exec(f"import sys\nsys.path.insert(0, {SUPPORT!r})\nsys.path.append({os.path.join(AGENTS, 'python')!r})")
        self.cell("import fixture; fixture.register(); big = fixture.VirtualTable.standard(30_000_000, 30)", [])
        self.inject()
        s = self.ext.next_session(20)
        self.api_exec("import varpane_agent.config as c\nc.RECONNECT_DELAYS_S = (0.05, 0.1)")
        self.wait_list(s, "big")
        v, e = self.req(s, "open_view", {"path": [{"name": "big"}]})
        self.assertIsNone(e)
        s.send_request("get_page", {"view_id": v["view_id"], "row_start": 0, "row_count": 10000, "columns": list(range(30))})
        time.sleep(0.05)
        s.close()
        s2 = self.ext.next_session(20)
        self.assertEqual(s2.hello["link_id"], LINK)
        self.assertEqual(self.req(s2, "get_page", {"view_id": v["view_id"], "row_start": 0, "row_count": 1, "columns": [0]})[1], "NOT_FOUND")
        for i in range(3):
            self.cell(f"c{i} = {i}", [])
        self.wait_list(s2, "c2")


class Restart(KernelCase):
    def test_restart_and_reinject(self):
        RESULTS["cases"] += 1
        self.inject()
        s1 = self.ext.next_session(20)
        self.cell("before = 1", [])
        self.wait_list(s1, "before")
        self.kernel.restart()
        self.assertTrue(s1.closed.wait(10), "the old agent's socket closed with its kernel")
        self.cell("after = 2", [])
        self.inject()
        s2 = self.ext.next_session(20)
        self.assertEqual(s2.hello["link_id"], LINK)
        self.assertNotEqual(s2.hello["pid"], s1.hello["pid"])
        r = self.wait_list(s2, "after")
        self.assertNotIn("before", [v["name"] for v in r["vars"]])


class Interrupt(KernelCase):
    def test_interrupt_during_a_cell(self):
        RESULTS["cases"] += 1
        self.inject()
        s = self.ext.next_session(20)
        mid = self.kernel.send("import time\ntime.sleep(10)", api=False)
        time.sleep(0.5)
        codes = [self.req(s, "list_variables", {})[1] for _ in range(3)]
        self.assertEqual(codes, ["BUSY"] * 3)
        self.kernel.interrupt()
        r = self.kernel.wait(mid, 20)
        self.assertEqual(r["status"], "error")
        self.assertEqual(r["ename"], "KeyboardInterrupt")
        self.cell("survived = 1", [])
        self.wait_list(s, "survived")


def tearDownModule():
    out = os.environ.get("VARPANE_KERNEL_FAULTS_OUT")
    if out and HAVE_KERNEL:
        with open(out, "w") as f:
            json.dump(RESULTS, f)


if __name__ == "__main__":
    unittest.main()
