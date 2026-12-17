"""Fault injection: one or more tests for each safety rule (refer to "Safety rules" in docs/DESIGN.md).

Two levels:
- in this process: the agent (threads, transport) against a fake extension, over hostile namespaces,
  with sys.stdout, sys.stderr, sys.excepthook, threading.excepthook and sys.unraisablehook
  captured: none of them can see anything.
- end to end: a real `python -i` with the shim, where the REPL of the user must show no traceback and
  no sys.last_value after the agent served hostile requests.
When VARPANE_FAULTS_OUT is set, the test writes the counts of the run to it (JSON), for the benchmark report.
"""

import gc
import io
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
sys.path.insert(0, os.path.join(HERE, ".."))
sys.path.insert(0, os.path.join(HERE, "support"))

import fixture  # noqa: E402
import hostile  # noqa: E402
from fake_extension import FakeExtension  # noqa: E402
from varpane_agent import adapters, config, log  # noqa: E402
from varpane_agent.agent import Agent  # noqa: E402
from varpane_agent.service import Service  # noqa: E402

RESULTS = {"cases": 0, "requests": 0, "repl_runs": 0, "tracebacks": 0, "leaks": 0}


class Captured:
    """All data that could reach the REPL of the user from the agent."""

    def __enter__(self):
        self.out, self.err = io.StringIO(), io.StringIO()
        self.seen = []
        self.saved = (sys.stdout, sys.stderr, sys.excepthook, threading.excepthook, sys.unraisablehook)
        sys.stdout, sys.stderr = self.out, self.err
        sys.excepthook = lambda *a: self.seen.append(("excepthook", a))
        threading.excepthook = lambda a: self.seen.append(("threading.excepthook", a))
        sys.unraisablehook = lambda a: self.seen.append(("unraisablehook", a))
        return self

    def __exit__(self, *exc):
        sys.stdout, sys.stderr, sys.excepthook, threading.excepthook, sys.unraisablehook = self.saved
        leaks = self.out.getvalue() + self.err.getvalue()
        if leaks or self.seen:
            RESULTS["leaks"] += 1
            raise AssertionError(f"reached the REPL: output {leaks[:300]!r}, hooks {self.seen[:3]!r}")
        return False


class Boom:
    """A value whose adapter raises in each method (rule 1)."""


class BoomAdapter(adapters.Adapter):
    names = (f"{__name__}.Boom",)

    def info(self, obj):
        raise RuntimeError("info")

    def children(self, obj, offset, limit):
        raise RuntimeError("children")

    def child(self, obj, elem):
        raise RuntimeError("child")

    def open(self, obj):
        raise RuntimeError("open")


class BoomOnPage:
    pass


class BoomPageAdapter(adapters.Adapter):
    names = (f"{__name__}.BoomOnPage",)

    def info(self, obj):
        return {"kind": "table", "summary": "boom", "shape": [10, 1], "has_children": False, "viewable": True}

    def open(self, obj):
        class S(adapters.Source):
            nrows = 10
            columns = [adapters.column_info("x", "int64", "int64", False)]

            def fingerprint(self, o):
                return (10,)

            def write_column(self, o, w, col, start, count, dk):
                raise RuntimeError("write_column")

            def cell_text(self, o, row, col):
                raise RuntimeError("cell_text")

        return S()


class AgentFixture(unittest.TestCase):
    """An agent in this process, on a fake extension, over `self.ns`."""

    def setUp(self):
        fixture.register()
        adapters.register(BoomAdapter())
        adapters.register(BoomPageAdapter())
        hostile.CALLS.clear()
        self.ns = hostile.build()
        hostile.BadKey.armed = True
        self.ns.update({"boom": Boom(), "boom_page": BoomOnPage(), "big": fixture.VirtualTable.standard(30_000_000, 30)})
        self.cap = Captured().__enter__()
        self.ext = FakeExtension()
        self.service = Service(lambda: self.ns)
        self.agent = Agent(self.service, "repl", "faults", lambda: "test", self.ext.path, self.ext.token, busy_check=lambda: False)
        self.saved_delays = config.RECONNECT_DELAYS_S
        config.RECONNECT_DELAYS_S = (0.05, 0.1)
        self.agent.start()
        self.s = self.ext.next_session()
        RESULTS["cases"] += 1

    def tearDown(self):
        self.agent.stop()
        self.ext.close()
        config.RECONNECT_DELAYS_S = self.saved_delays
        hostile.BadKey.armed = False
        time.sleep(0.05)
        self.cap.__exit__(None, None, None)

    def req(self, method, params, s=None, timeout=10.0):
        RESULTS["requests"] += 1
        h = (s or self.s).request(method, params, timeout).header
        return h.get("result"), h.get("error", {}).get("code")


class Rule1EveryEntryPointCatches(AgentFixture):
    def test_adapter_that_raises_everywhere(self):
        r, e = self.req("list_variables", {})
        boom = next(v for v in r["vars"] if v["name"] == "boom")
        self.assertEqual(boom["summary"], "<Boom>")
        for method, params in [
            ("get_children", {"path": [{"name": "boom"}], "offset": 0, "limit": 10}),
            ("get_children", {"path": [{"name": "boom"}, {"entry": 0}], "offset": 0, "limit": 10}),
            ("open_view", {"path": [{"name": "boom"}]}),
            ("get_value_preview", {"path": [{"name": "boom"}], "max_chars": 50}),
        ]:
            r, e = self.req(method, params)
            self.assertIn(e, (None, "INTERNAL", "NOT_FOUND", "UNSUPPORTED"), (method, e))
        v, e = self.req("open_view", {"path": [{"name": "boom_page"}]})
        self.assertIsNone(e)
        self.assertEqual(self.req("get_page", {"view_id": v["view_id"], "row_start": 0, "row_count": 5, "columns": [0]})[1], "INTERNAL")
        self.assertEqual(self.req("get_cell", {"view_id": v["view_id"], "row": 0, "col": 0, "max_bytes": 5})[1], "INTERNAL")
        self.assertGreaterEqual(self.agent.stats["errors"], 3)  # each replied with INTERNAL. None went out

    def test_malformed_frames_and_params(self):
        for method, params in [("get_page", None), ("get_page", []), ("get_page", {"view_id": None}),
                               ("get_children", {"path": [{"name": 5}], "offset": 0, "limit": 1}),
                               ("get_children", {"path": [{"index": -1}], "offset": 0, "limit": 1}),
                               ("get_value_preview", {"path": [{"name": "x"}], "max_chars": "5"})]:
            r, e = self.req(method, params)
            self.assertIn(e, ("BAD_REQUEST", "NOT_FOUND"), (method, params, e))
        # Not a request: the agent ignores it and continues to serve.
        from varpane_agent.protocol import encode_frame
        self.s.pipe.write(encode_frame({"type": "event", "method": "idle", "params": {}}))
        self.s.pipe.write(encode_frame({"type": "request", "id": "x", "method": "list_variables"}))
        self.assertIsNone(self.req("list_variables", {})[1])

    def test_unwritable_log_directory(self):
        f = tempfile.NamedTemporaryFile(delete=False)
        f.close()
        saved = (log._path, log._failed, os.environ.get("VARPANE_LOG_DIR"))
        try:
            log._path, log._failed = None, False
            os.environ["VARPANE_LOG_DIR"] = os.path.join(f.name, "sub")  # a file, not a directory
            log.error("nowhere to go")
            log.exception("still nowhere")
            self.assertIsNone(self.req("list_variables", {})[1])
        finally:
            log._path, log._failed = saved[0], saved[1]
            if saved[2] is None:
                os.environ.pop("VARPANE_LOG_DIR", None)
            else:
                os.environ["VARPANE_LOG_DIR"] = saved[2]
            os.unlink(f.name)


class Rule2Allocations(AgentFixture):
    def test_page_over_budget(self):
        v, _ = self.req("open_view", {"path": [{"name": "big"}]})
        old = config.PAGE_MAX_BYTES
        config.PAGE_MAX_BYTES = 64 * 1024
        try:
            r, e = self.req("get_page", {"view_id": v["view_id"], "row_start": 0, "row_count": 5000, "columns": list(range(30))})
            self.assertEqual(e, "TOO_LARGE")
        finally:
            config.PAGE_MAX_BYTES = old
        self.assertEqual(self.req("get_page", {"view_id": v["view_id"], "row_start": 0, "row_count": 10001, "columns": [0]})[1], "BAD_REQUEST")


class Rule3ListingIsCheap(AgentFixture):
    def test_listing_springs_no_trap(self):
        t0 = time.perf_counter()
        r, e = self.req("list_variables", {})
        ms = (time.perf_counter() - t0) * 1000
        self.assertIsNone(e)
        self.assertEqual(hostile.CALLS, {}, "listing called user code")
        self.assertLess(ms, 500)
        by = {v["name"]: v for v in r["vars"]}
        self.assertEqual(by["hanging_len"]["shape"], [3], "length via list.__len__, not the override")
        self.assertEqual(by["class_property"]["type_name"], "ClassProperty")
        self.assertTrue(by["raising_property"]["has_children"])
        self.assertEqual(by["big_int"]["summary"], f"<int with {(10 ** 5000).bit_length():,} bits>")

    def test_children_spring_no_trap(self):
        for name in ("raising_property", "hanging_getattr", "slots", "bad_keys", "missing_dict", "raising_len", "hanging_len"):
            r, e = self.req("get_children", {"path": [{"name": name}], "offset": 0, "limit": 100})
            self.assertIsNone(e, name)
        kids = self.req("get_children", {"path": [{"name": "raising_property"}], "offset": 0, "limit": 10})[0]["items"]
        self.assertEqual([k["name"] for k in kids], [".plain"], "properties are not evaluated")
        kids = self.req("get_children", {"path": [{"name": "slots"}], "offset": 0, "limit": 10})[0]["items"]
        self.assertEqual([k["name"] for k in kids], [".a"])
        self.assertEqual(self.req("get_children", {"path": [{"name": "missing_dict"}, {"key": "nope"}], "offset": 0, "limit": 1})[1], "NOT_FOUND")
        self.assertEqual(self.req("get_children", {"path": [{"name": "hanging_getattr"}, {"attr": "nope"}], "offset": 0, "limit": 1})[1], "NOT_FOUND")
        self.assertEqual(hostile.CALLS, {})

    def test_thousand_hostile_objects(self):
        self.ns.clear()
        for i in range(1000):
            self.ns[f"h{i}"] = [hostile.HangingLen([1]), hostile.ReprCounted(), hostile.RaisingProperty(), hostile.ClassProperty()][i % 4]
        t0 = time.perf_counter()
        r, e = self.req("list_variables", {})
        self.assertIsNone(e)
        self.assertEqual(len(r["vars"]), 1000)
        self.assertLess((time.perf_counter() - t0) * 1000, 200)
        self.assertEqual(hostile.CALLS, {})


class Rule4NoLazyEvaluation(AgentFixture):
    def test_generators_and_iterators(self):
        r, _ = self.req("list_variables", {})
        by = {v["name"]: v for v in r["vars"]}
        self.assertEqual((by["gen"]["kind"], by["iter_spy"]["kind"]), ("lazy", "lazy"))
        for name in ("gen", "iter_spy"):
            self.req("get_value_preview", {"path": [{"name": name}], "max_chars": 100})
            self.req("get_children", {"path": [{"name": name}], "offset": 0, "limit": 10})
            self.assertEqual(self.req("open_view", {"path": [{"name": name}]})[1], "UNSUPPORTED")
        self.assertEqual(hostile.CALLS, {})


class Rule5SafePreviews(AgentFixture):
    def preview(self, name, n=200):
        t0 = time.perf_counter()
        r, e = self.req("get_value_preview", {"path": [{"name": name}], "max_chars": n})
        return r, e, (time.perf_counter() - t0) * 1000

    def test_broken_reprs(self):
        for name, sprung in [("repr_raises", 1), ("repr_not_str", 1), ("repr_loops", 1), ("repr_huge", 1)]:
            r, e, ms = self.preview(name)
            self.assertIsNone(e, name)
            self.assertTrue(r["text"].startswith("<"), (name, r["text"][:50]))
            self.assertLess(ms, 1000, name)
        r, e, ms = self.preview("repr_loops")
        self.assertLess(ms, 200, "a looping __repr__ is cut at REPR_TIMEOUT_MS")

    def test_known_types_never_call_user_repr(self):
        self.preview("nested_reprs")
        self.req("list_variables", {})
        self.assertEqual(hostile.CALLS, {}, "nested unknown objects show their type name")
        r, _, _ = self.preview("repr_counted")
        self.assertEqual(r["text"], "counted")


class Rule6DepthAndCycles(AgentFixture):
    def test_cycles_and_depth(self):
        r, _ = self.req("list_variables", {})
        by = {v["name"]: v for v in r["vars"]}
        self.assertEqual(by["cyclic"]["summary"], "[1, 2, [...]]")
        self.assertLessEqual(len(by["deep"]["summary"]), config.SUMMARY_MAX_CHARS + 1)
        path = [{"name": "deep"}] + [{"key": "k"}] * 64
        self.assertEqual(self.req("get_children", {"path": path, "offset": 0, "limit": 1})[1], "BAD_REQUEST")
        path = [{"name": "cyclic"}] + [{"index": 2}] * 50
        r, e = self.req("get_children", {"path": path, "offset": 0, "limit": 5})
        self.assertIsNone(e)
        self.assertEqual(r["total"], 3)


class Rule7NeverDelayTheUser(AgentFixture):
    def test_busy_is_immediate_and_late_results_are_dropped(self):
        self.agent.busy_check = lambda: True
        t0 = time.perf_counter()
        self.assertEqual(self.req("list_variables", {})[1], "BUSY")
        self.assertLess((time.perf_counter() - t0) * 1000, 100)
        flag = {"n": 0}

        def busy_after_start():
            flag["n"] += 1
            return flag["n"] > 2  # the reader check and the first worker check: idle. After that: busy

        self.agent.busy_check = busy_after_start
        self.assertEqual(self.req("list_variables", {})[1], "BUSY")

    def test_requests_stay_within_budget(self):
        v, _ = self.req("open_view", {"path": [{"name": "big"}]})
        for _ in range(5):
            self.req("list_variables", {})
            self.req("get_page", {"view_id": v["view_id"], "row_start": 12_345_678, "row_count": 100, "columns": list(range(30))})
        self.assertEqual(self.agent.stats["overruns"], 0)


class Rule8Cancellation(AgentFixture):
    def test_cancel_running_request(self):
        gate = threading.Event()
        orig = self.service.m_get_children

        def slow(p):
            gate.wait(5)
            return orig(p)

        self.service.m_get_children = slow
        rid = self.s.send_request("get_children", {"path": [{"name": "deep"}], "offset": 0, "limit": 1})
        time.sleep(0.1)  # it runs now
        self.assertEqual(self.req("cancel", {"id": rid}), ({}, None))
        gate.set()
        self.assertEqual(self.s.wait_response(rid).header["error"]["code"], "CANCELLED")

    def test_entry_scan_has_a_budget(self):
        self.ns["huge"] = {i: i for i in range(3_000_000)}
        old = config.ENTRY_SCAN_BUDGET_MS
        config.ENTRY_SCAN_BUDGET_MS = 1
        try:
            r, e = self.req("get_children", {"path": [{"name": "huge"}, {"entry": 2_999_999}], "offset": 0, "limit": 1})
            self.assertEqual(e, "TOO_SLOW")
        finally:
            config.ENTRY_SCAN_BUDGET_MS = old


class Rule9Disconnects(AgentFixture):
    def test_socket_dropped_mid_page(self):
        v, _ = self.req("open_view", {"path": [{"name": "big"}]})
        # A large page (approximately 30 MB). The extension goes away while the agent makes or writes it.
        self.s.send_request("get_page", {"view_id": v["view_id"], "row_start": 0, "row_count": 10000, "columns": list(range(30))})
        time.sleep(0.05)
        self.s.close()
        s2 = self.ext.next_session(20)
        self.assertIsNone(self.req("list_variables", {}, s=s2)[1])
        self.assertEqual(self.req("get_page", {"view_id": v["view_id"], "row_start": 0, "row_count": 1, "columns": [0]}, s=s2)[1], "NOT_FOUND")


class Rule10NoEval(AgentFixture):
    def test_paths_are_never_code(self):
        canary = os.path.join(tempfile.gettempdir(), f"varpane-canary-{os.getpid()}")
        code = f"__import__('os').mkdir({canary!r})"
        for path in ([{"name": code}], [{"name": "deep"}, {"key": code}], [{"name": "slots"}, {"attr": code}],
                     [{"name": "slots"}, {"attr": "__class__"}], [{"name": "slots"}, {"attr": "__init__"}]):
            r, e = self.req("get_children", {"path": path, "offset": 0, "limit": 1})
            self.assertEqual(e, "NOT_FOUND", path)
        self.assertFalse(os.path.exists(canary))


class Rule11NoImports(unittest.TestCase):
    def test_a_whole_session_imports_no_data_library(self):
        # In a new interpreter: list, expand and preview all values. No data library is imported.
        code = (
            "import sys; sys.path[:0] = [%r, %r]\n"
            "import hostile, fixture\n"
            "from varpane_agent.service import Service\n"
            "ns = hostile.build(); fixture.register(); ns.update(fixture.build())\n"
            "s = Service(lambda: ns)\n"
            "r, _ = s.handle('list_variables', {})\n"
            "for v in r['vars']:\n"
            "    for m, p in (('get_children', {'path': v['path'], 'offset': 0, 'limit': 5}), ('get_value_preview', {'path': v['path'], 'max_chars': 50})):\n"
            "        try: s.handle(m, p)\n"
            "        except Exception: pass\n"
            "v, _ = s.handle('open_view', {'path': [{'name': 'big'}]})\n"
            "s.handle('get_page', {'view_id': v['view_id'], 'row_start': 0, 'row_count': 10, 'columns': list(range(30))})\n"
            "print(sorted(m for m in ('numpy', 'pandas', 'polars', 'pyarrow') if m in sys.modules))\n"
        ) % (os.path.join(HERE, ".."), os.path.join(HERE, "support"))
        out = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, timeout=120)
        self.assertEqual(out.stdout.decode().strip(), "[]", out.stderr.decode()[-2000:])
        RESULTS["cases"] += 1


class Rule12StartupCost(unittest.TestCase):
    def test_agent_import_is_cheap(self):
        code = "import sys, time; sys.path.insert(0, %r); t = time.perf_counter(); import varpane_agent.agent, varpane_agent.service; print((time.perf_counter() - t) * 1000)" % os.path.join(HERE, "..")
        best = min(float(subprocess.run([sys.executable, "-I", "-c", code], capture_output=True).stdout) for _ in range(3))
        self.assertLess(best, 50, f"agent import took {best:.1f} ms")
        RESULTS["cases"] += 1


@unittest.skipUnless(__import__("importlib.util").util.find_spec("pandas") is not None, "pandas not installed")
class MutationDuringPages(unittest.TestCase):
    def test_table_shrinks_while_paged(self):
        import pandas as pd
        import numpy as np
        df = pd.DataFrame({"a": np.arange(1_000_000), "b": np.arange(1_000_000, dtype=np.float64), "c": ["x"] * 1_000_000})
        ns = {"df": df}
        s = Service(lambda: ns)
        v, _ = s.handle("open_view", {"path": [{"name": "df"}]})
        stop = threading.Event()
        dropped = threading.Event()

        def mutate():
            import warnings
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")  # pandas 3.1 deprecates inplace=True
                while not stop.is_set() and len(df) > 1000:
                    df.drop(index=df.index[:1000], inplace=True)
                    dropped.set()

        outcomes = {"ok": 0, "STALE": 0}
        with Captured():
            t = threading.Thread(target=mutate)
            t.start()
            dropped.wait(10)
            try:
                for i in range(300):
                    if not t.is_alive():
                        break
                    try:
                        h, parts = s.handle("get_page", {"view_id": v["view_id"], "row_start": (i * 997) % 900_000, "row_count": 100, "columns": [0, 1, 2]})
                        outcomes["ok"] += 1
                    except Exception as e:
                        self.assertEqual(getattr(e, "code", None), "STALE", repr(e))
                        outcomes["STALE"] += 1
                    s.generation += 1  # as after an idle event: the agent checks the fingerprint again
            finally:
                stop.set()
                t.join()
        self.assertGreater(outcomes["STALE"], 0)
        RESULTS["cases"] += 1


class EndToEndRepl(unittest.TestCase):
    """A real REPL with the shim: hostile objects, each kind of request, then no trace in the REPL."""

    def test_repl_shows_nothing(self):
        ext = FakeExtension()
        env = {k: v for k, v in os.environ.items() if not k.startswith(("PYTHON", "VARPANE"))}
        env.update(ext.env, PYTHONPATH=os.path.join(AGENTS, "python", "bootstrap"), VARPANE_AGENT_DIR=AGENTS, PYTHONIOENCODING="utf-8",
                   VARPANE_LOG_DIR=os.path.join(tempfile.gettempdir(), "varpane-test-logs"))
        p = subprocess.Popen([sys.executable, "-s", "-i", "-q"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
        try:
            s = ext.next_session()
            s.request("list_variables", {})
            p.stdin.write(f"import sys; sys.path[:0] = [{os.path.join(HERE, 'support')!r}]; import hostile, fixture; fixture.install(globals()); hostile.install(globals())\n".encode())
            p.stdin.flush()
            t0 = time.monotonic()
            while True:
                h = s.request("list_variables", {}).header
                if "result" in h and any(v["name"] == "repr_loops" for v in h["result"]["vars"]):
                    break
                self.assertLess(time.monotonic() - t0, 20)
                time.sleep(0.05)
            names = [v["name"] for v in h["result"]["vars"]]
            n = 0
            for name in names:
                for m, prm in (("get_children", {"path": [{"name": name}], "offset": 0, "limit": 100}),
                               ("get_value_preview", {"path": [{"name": name}], "max_chars": 300}),
                               ("open_view", {"path": [{"name": name}]})):
                    h = s.request(m, prm, 20).header
                    n += 1
                    if m == "open_view" and "result" in h:
                        vid = h["result"]["view_id"]
                        s.request("get_page", {"view_id": vid, "row_start": 0, "row_count": 50, "columns": list(range(h["result"]["ncols"]))}, 20)
                        s.request("get_cell", {"view_id": vid, "row": 0, "col": 0, "max_bytes": 100}, 20)
                        s.request("close_view", {"view_id": vid})
                        n += 3
            RESULTS["requests"] += n
            p.stdin.write(b"import sys; print('LAST', hasattr(sys, 'last_value'), hasattr(sys, 'last_exc'), sorted(hostile.CALLS))\nexit()\n")
            p.stdin.flush()
            out, err = p.communicate(timeout=60)
            out, err = out.decode(), err.decode()
            RESULTS["repl_runs"] += 1
            RESULTS["tracebacks"] += err.count("Traceback")
            self.assertIn("LAST False False", out)
            self.assertNotIn("Traceback", err)
            self.assertEqual(err.replace(">>> ", "").strip(), "", err[:500])
            # Only the reprs that a preview can run (with a time limit) were triggered.
            sprung = out.split("LAST False False", 1)[1]
            for trap in ("__len__", "__getattr__", "boom", "__class__", "__next__", "gen.next", "BadKey", "__missing__"):
                self.assertNotIn(trap, sprung, trap)
        finally:
            if p.poll() is None:
                p.kill()
            ext.close()
        RESULTS["cases"] += 1


def tearDownModule():
    out = os.environ.get("VARPANE_FAULTS_OUT")
    if out:
        with open(out, "w") as f:
            json.dump({"python": sys.version.split()[0], **RESULTS}, f)


if __name__ == "__main__":
    unittest.main()
