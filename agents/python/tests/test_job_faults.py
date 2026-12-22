"""Fault injection for jobs, in this process: the threads of the agent over a fake extension, with stdout,
stderr and all exception hooks captured (nothing can reach them), and the engine alone. The kernel cases are
in test_kernel_faults.py.

1. The table is replaced, freed, or changed in place during a sort and a filter: the replies stay valid (a
   permutation), and the session and the agent continue.
2. The socket drops during a sort: the job stops, nothing goes out, and a new connection operates.
3. Cancel at each job phase (snapshot, first screen, sort, refine, filter, search, profile), and after the end.
5. Hostile values: __lt__ that raises or hangs, mixed str/int/bytes, a str subclass with hostile methods.
6. A busy session: the job stops and continues. The command of the user does not become slower.
7. Warnings in a job stay silent.
8. A regex that takes a long time (Python re, a slow pattern on many rows) is cancelled between chunks.
9. A new sort or filter replaces a running job: the view versions never go down, also if the old job ends late.
10. A cancel that comes before the job (or the waiting page) is known, at its end, and over a new connection.
11. The thread pool: enough threads for the tasks, and a task that comes exactly when a thread times out.
"""

import gc
import importlib.util
import io
import os
import sys
import threading
import time
import types
import unittest
import warnings

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
sys.path.insert(0, os.path.join(HERE, "support"))

HAS = {m: importlib.util.find_spec(m) is not None for m in ("numpy", "pandas", "polars", "pyarrow")}

from fake_extension import FakeExtension  # noqa: E402
from varpane_agent import _quiet_warnings, config  # noqa: E402
from varpane_agent.agent import Agent  # noqa: E402
from varpane_agent.deferred import DEFERRED, ReqCtx  # noqa: E402
from varpane_agent.engine import cost, jobs, viewjobs  # noqa: E402
from varpane_agent.errors import ProtoError  # noqa: E402
from varpane_agent.service import Service  # noqa: E402

if HAS["numpy"]:
    import numpy as np


class Captured:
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
            raise AssertionError(f"reached the REPL: output {leaks[:300]!r}, hooks {self.seen[:3]!r}")
        return False


class Hostile:
    """__lt__ raises, __eq__ and __hash__ loop: the engine never calls them."""
    calls = []

    def __lt__(self, other):
        Hostile.calls.append("__lt__")
        raise RuntimeError("__lt__")

    def __eq__(self, other):
        Hostile.calls.append("__eq__")
        while True:
            pass

    def __hash__(self):
        Hostile.calls.append("__hash__")
        raise RuntimeError("__hash__")


class EvilStr(str):
    """A str subclass with hostile methods: only str.__str__ can read it."""
    calls = []

    def __lt__(self, other):
        EvilStr.calls.append("__lt__")
        raise RuntimeError("__lt__")

    def __eq__(self, other):
        EvilStr.calls.append("__eq__")
        raise RuntimeError("__eq__")

    def __hash__(self):
        EvilStr.calls.append("__hash__")
        raise RuntimeError("__hash__")

    def __str__(self):
        EvilStr.calls.append("__str__")
        raise RuntimeError("__str__")


@unittest.skipUnless(HAS["numpy"], "numpy is not installed")
class Faults(unittest.TestCase):
    N = 400_000

    def setUp(self):
        cost.reset()
        _quiet_warnings()
        rng = np.random.default_rng(1)
        self.ns = {"a": rng.random(self.N), "keep": None}
        self.cap = Captured().__enter__()
        self.ext = FakeExtension()
        self.busy = threading.Event()
        self.slow = 0.0
        self.service = Service(lambda: self.ns)
        self.agent = Agent(self.service, "repl", "job_faults", lambda: "test", self.ext.path, self.ext.token,
                           busy_check=self._busy)
        self.saved_delays = config.RECONNECT_DELAYS_S
        config.RECONNECT_DELAYS_S = (0.05, 0.1)
        self.agent.start()
        self.s = self.ext.next_session()

    def _busy(self):
        # The frame check: also the hook that makes jobs slower for the cancel tests (they check it for each chunk).
        if self.slow:
            time.sleep(self.slow)
        return self.busy.is_set()

    def tearDown(self):
        self.busy.clear()
        self.slow = 0.0
        self.agent.stop()
        self.ext.close()
        config.RECONNECT_DELAYS_S = self.saved_delays
        time.sleep(0.05)
        self.cap.__exit__(None, None, None)

    def req(self, method, params, timeout=30.0, s=None):
        h = (s or self.s).request(method, params, timeout).header
        return h.get("result"), h.get("error", {}).get("code")

    def open(self, name):
        r, e = self.req("open_view", {"path": [{"name": name}]})
        self.assertIsNone(e)
        return r["view_id"]

    def rows(self, vid, n):
        out = []
        while len(out) < n:
            h = self.s.request("get_page", {"view_id": vid, "row_start": len(out), "row_count": min(10000, n - len(out)), "columns": [0]}, 30)
            self.assertIn("result", h.header, h.header)
            hdr = h.header["result"]
            ri = hdr["row_ids"]
            a = np.frombuffer(bytes(h.payload)[ri["values"]["offset"]:ri["values"]["offset"] + ri["values"]["length"]], dtype="<i4" if ri["encoding"] == "i32" else "<i8")
            out.extend(a.tolist())
        return out

    def phase_then(self, rid, phase, action, timeout=20):
        """Waits for a progress event of `phase` for request rid, then does action()."""
        t0 = time.monotonic()
        while time.monotonic() - t0 < timeout:
            for e in list(self.s.events):
                if e.get("method") == "progress" and e["params"]["id"] == rid and e["params"].get("phase") == phase:
                    action()
                    return True
            time.sleep(0.002)
        return False

    # ---- 1. changes ---------------------------------------------------------------------------

    def test_values_changed_in_place_mid_sort_still_give_a_permutation(self):
        vid = self.open("a")
        self.slow = 0.002
        rid = self.s.send_request("set_sort", {"view_id": vid, "keys": [{"col": 0, "desc": False, "nulls_last": True}]})
        a = self.ns["a"]
        for _ in range(20):  # the code of the user writes into the array while the sort reads it
            a[np.random.default_rng().integers(0, self.N, 50000)] = np.random.default_rng().random(50000)
            time.sleep(0.005)
        h = self.s.wait_response(rid, 60).header
        self.assertIn("result", h, h)
        self.slow = 0.0
        got = self.rows(vid, self.N)
        self.assertEqual(sorted(got), list(range(self.N)), "a permutation")
        self.assertIsNone(self.req("list_variables", {})[1])

    def test_table_replaced_and_freed_mid_filter_and_sort(self):
        vid = self.open("a")
        self.slow = 0.002
        rid = self.s.send_request("set_filter", {"view_id": vid, "filters": [{"col": 0, "op": "range", "max": 0.5}]})
        time.sleep(0.02)
        self.ns["a"] = np.zeros(10)  # a new value. The old array stays alive while the job holds it
        rid2 = self.s.send_request("set_sort", {"view_id": vid, "keys": [{"col": 0, "desc": True, "nulls_last": True}]})
        for r in (rid, rid2):
            code = self.s.wait_response(r, 60).header.get("error", {}).get("code")
            self.assertIn(code, (None, "CANCELLED", "STALE"))
        self.slow = 0.0
        del self.ns["a"]
        gc.collect()
        self.agent.on_idle()  # an idle event: view_stale for the table with a new value (or freed)
        ev = self.s.wait_event("view_stale", 1, 10)[-1]["params"]
        self.assertIn(ev["reason"], ("removed", "data_changed"))
        code = self.req("get_page", {"view_id": vid, "row_start": 0, "row_count": 1, "columns": [0]})[1]
        self.assertEqual(code, "STALE" if ev["reason"] == "removed" else None)
        self.assertIsNone(self.req("list_variables", {})[1])

    # ---- 2. the socket drops during a sort -----------------------------------------------------

    def test_socket_dropped_mid_sort(self):
        vid = self.open("a")
        self.slow = 0.005
        self.s.send_request("set_sort", {"view_id": vid, "keys": [{"col": 0, "desc": False, "nulls_last": True}]})
        time.sleep(0.1)
        v = self.service.views.views.get(vid)
        job = v.job
        self.s.close()
        s2 = self.ext.next_session(20)
        self.assertTrue(job is None or job.done.wait(10), "the job stopped")
        self.assertTrue(job is None or job.cancelled)
        self.slow = 0.0
        self.assertIsNone(self.req("list_variables", {}, s=s2)[1])
        self.assertEqual(self.req("get_page", {"view_id": vid, "row_start": 0, "row_count": 1, "columns": [0]}, s=s2)[1], "NOT_FOUND")

    # ---- 3. cancel at each job phase -----------------------------------------------------------

    def job_of(self, rid):
        f = self.service.inflight.get(rid)
        return getattr(f, "__self__", None)

    def cancel_at(self, method, params, phase, name=None, timeout=30):
        """Starts a request and waits until its job is in `phase` (each chunk is slower). Then sends a real
        cancel. Returns (true if the job got to the phase, the response header, the view ID)."""
        vid = self.open(name or "a")
        self.slow = 0.004
        rid = self.s.send_request(method, dict(params, view_id=vid))
        hit = False
        t0 = time.monotonic()
        while time.monotonic() - t0 < timeout:
            job = self.job_of(rid)
            p = job.progress if job is not None else None
            if job is not None and phase == "first_screen":
                hit = getattr(job, "first", None) is not None
            elif p is not None:
                hit = p[2] == phase
            if hit:
                self.s.send_request("cancel", {"id": rid})
                break
            if rid in self.s.responses:
                break
            time.sleep(0.0005)
        h = self.s.wait_response(rid, 60).header
        self.slow = 0.0
        return hit, h, vid

    def test_cancel_in_each_phase(self):
        rng = np.random.default_rng(2)
        cases = [
            ("set_sort", {"keys": [{"col": 0, "desc": False, "nulls_last": True}]}, "first_screen", "a"),
            ("set_sort", {"keys": [{"col": 0, "desc": True, "nulls_last": True}]}, "sort", "a"),
            ("set_filter", {"filters": [{"col": 0, "op": "range", "min": 0.2}]}, "filter", "a"),
            ("column_profile", {"col": 0, "kind": "range"}, "profile", "a"),
        ]
        if HAS["pandas"]:
            import pandas as pd
            words = np.array([f"https://example.com/items/{i % 3}/{'x' * 12}/{i % 50000:05d}" for i in range(self.N)], dtype=object)
            self.ns["df"] = pd.DataFrame({"s": pd.Series(words, dtype=object), "x": rng.random(self.N)})
            cases += [
                ("set_sort", {"keys": [{"col": 0, "desc": False, "nulls_last": True}]}, "snapshot", "df"),
                ("set_filter", {"filters": [], "search": {"text": "items/12"}}, "search", "df"),
            ]
            if HAS["pyarrow"]:
                import pyarrow  # noqa: F401
                self.ns["dfa"] = pd.DataFrame({"s": pd.array(words, dtype="string[pyarrow]")})
                cases.append(("set_sort", {"keys": [{"col": 0, "desc": False, "nulls_last": True}]}, "refine", "dfa"))
        from varpane_agent.engine import strings
        for method, params, phase, name in cases:
            with self.subTest(method=method, phase=phase, table=name):
                saved = strings.BOUNCE_ROWS
                if phase == "refine":
                    strings.BOUNCE_ROWS = 100  # tied buckets come back: the separate refine step runs
                try:
                    hit, h, vid = self.cancel_at(method, params, phase, name)
                finally:
                    strings.BOUNCE_ROWS = saved
                self.assertTrue(hit, f"the job never reached phase {phase}: {h}")
                self.assertEqual(h.get("error", {}).get("code"), "CANCELLED", h)
                # The view still replies.
                r, e = self.req("get_page", {"view_id": vid, "row_start": 0, "row_count": 3, "columns": [0]})
                self.assertIsNone(e)

    def test_cancel_while_the_worker_prepares_the_job(self):
        # Before, this cancel was lost: the reader thread found no job, and the worker did not look again.
        vid = self.open("a")
        real = viewjobs.engine_columns
        entered, gate = threading.Event(), threading.Event()

        def engine_columns(*args):
            entered.set()
            gate.wait(30)
            self.busy.set()  # the job stops at its first check, so it cannot complete before the cancel
            return real(*args)

        viewjobs.engine_columns = engine_columns
        try:
            for method, params in (("set_sort", {"keys": [{"col": 0, "desc": False, "nulls_last": True}]}),
                                   ("set_filter", {"filters": [{"col": 0, "op": "range", "min": 0.2}]}),
                                   ("column_profile", {"col": 0, "kind": "range"})):
                with self.subTest(method=method):
                    entered.clear()
                    gate.clear()
                    rid = self.s.send_request(method, dict(params, view_id=vid))
                    self.assertTrue(entered.wait(10))
                    self.assertEqual(self.req("cancel", {"id": rid}), ({}, None))
                    gate.set()
                    try:
                        h = self.s.wait_response(rid, 5).header
                    finally:
                        self.busy.clear()
                    self.assertEqual(h.get("error", {}).get("code"), "CANCELLED", h)
                    # One reply only, and the view is as before.
                    r, e = self.req("get_page", {"view_id": vid, "row_start": 0, "row_count": 1, "columns": [0]})
                    self.assertIsNone(e)
                    self.assertEqual(r["nrows_visible"], self.N)
                    self.assertNotIn("row_ids", r)
                    self.assertNotIn(rid, self.s.responses)
                    self.assertNotIn(rid, self.agent.cancelled)
        finally:
            gate.set()
            viewjobs.engine_columns = real

    def test_cancel_before_a_page_waits_for_the_first_screen(self):
        vid = self.open("a")
        v = self.service.views.views[vid]
        job = viewjobs.ViewJob("sort", lambda: False, lambda *a: None)  # a sort that shows its first 10 rows
        job.first, job.first_version, job.first_visible = np.arange(10), 2, self.N
        v.job = job
        real = self.service.views.get_page
        entered, gate = threading.Event(), threading.Event()

        def get_page(*args):
            entered.set()
            gate.wait(30)
            return real(*args)

        self.service.views.get_page = get_page
        rid = self.s.send_request("get_page", {"view_id": vid, "row_start": 100, "row_count": 1, "columns": [0]})
        self.assertTrue(entered.wait(10))
        self.assertEqual(self.req("cancel", {"id": rid}), ({}, None))
        gate.set()
        try:
            h = self.s.wait_response(rid, 5).header
        finally:
            v.job = None
        self.assertEqual(h.get("error", {}).get("code"), "CANCELLED", h)
        self.assertEqual(job.waiting, [])

    def test_cancel_after_completion_is_harmless(self):
        vid = self.open("a")
        r, e = self.req("set_sort", {"view_id": vid, "keys": [{"col": 0, "desc": False, "nulls_last": True}]})
        self.assertIsNone(e)
        rid = 999999
        self.assertEqual(self.req("cancel", {"id": rid}), ({}, None))
        self.assertEqual(self.req("get_page", {"view_id": vid, "row_start": 0, "row_count": 1, "columns": [0]})[0]["view_version"], r["view_version"])

    # ---- 5. hostile values -------------------------------------------------------------------

    @unittest.skipUnless(HAS["pandas"], "needs pandas")
    def test_hostile_values_are_never_compared(self):
        import pandas as pd
        Hostile.calls.clear()
        EvilStr.calls.clear()
        self.ns["h"] = pd.DataFrame({"o": [Hostile() for _ in range(50)], "m": ["a", 1, b"x"] * 16 + ["z", "y"]})
        vid = self.open("h")
        r, _ = self.req("get_children", {"path": [{"name": "h"}], "offset": 0, "limit": 10})
        for col in (0, 1):
            self.assertEqual(self.req("set_sort", {"view_id": vid, "keys": [{"col": col, "desc": False, "nulls_last": True}]})[1], "UNSUPPORTED")
            self.assertEqual(self.req("set_filter", {"view_id": vid, "filters": [{"col": col, "op": "is_missing"}]})[1], "UNSUPPORTED")
        self.assertEqual(Hostile.calls, [])
        # A str subclass: sorted and filtered only through str.__str__, never through its own methods.
        self.ns["e"] = pd.DataFrame({"s": [EvilStr(f"v{i % 7}") for i in range(3000)]})
        vid = self.open("e")
        r, e = self.req("set_sort", {"view_id": vid, "keys": [{"col": 0, "desc": True, "nulls_last": True}]})
        self.assertIsNone(e)
        r, e = self.req("set_filter", {"view_id": vid, "filters": [{"col": 0, "op": "contains", "text": "V3"}]})
        self.assertIsNone(e)
        self.assertEqual(r["nrows_visible"], len([i for i in range(3000) if i % 7 == 3]))
        self.assertEqual([c for c in EvilStr.calls if c != "__str__"], [], EvilStr.calls)

    # ---- 6. a busy session -------------------------------------------------------------------

    def test_jobs_pause_for_the_users_command(self):
        def command():
            t0 = time.perf_counter()
            x = 0
            for i in range(2_000_000):
                x += i
            return time.perf_counter() - t0

        alone = min(command() for _ in range(3))
        vid = self.open("a")
        self.slow = 0.003
        rid = self.s.send_request("set_sort", {"view_id": vid, "keys": [{"col": 0, "desc": False, "nulls_last": True}]})
        time.sleep(0.05)  # the job runs
        self.busy.set()  # the command of the user starts: the job stops at its next chunk
        time.sleep(0.05)
        during = min(command() for _ in range(3))
        v = self.service.views.views[vid]
        self.assertIsNotNone(v.job, "still paused, not finished")
        self.assertLessEqual(during, alone * 1.05 + 0.002, f"alone {alone:.3f}s, during {during:.3f}s")
        self.slow = 0.0
        self.busy.clear()  # idle: the job continues and replies
        h = self.s.wait_response(rid, 60).header
        self.assertIn("result", h, h)

    # ---- 7. warnings in jobs -----------------------------------------------------------------

    def test_warnings_in_a_job_stay_silent(self):
        # A library deprecation and a RuntimeWarning, both assigned to their caller (the engine, on a job
        # thread), as numpy assigns the RuntimeWarning of a ufunc to the Python code that called it.
        orig = np.unique
        src = ("def unique(*a, **k):\n"
               "    warnings.warn('VP_FUTURE', FutureWarning, stacklevel=2)\n"
               "    warnings.warn('VP_RUNTIME', RuntimeWarning, stacklevel=2)\n"
               "    return _orig(*a, **k)\n")
        g = {"warnings": warnings, "np": np, "_orig": orig}
        exec(compile(src, np.__file__, "exec"), g)
        np.unique = g["unique"]
        try:
            vid = self.open("a")
            r, e = self.req("set_sort", {"view_id": vid, "keys": [{"col": 0, "desc": False, "nulls_last": True}]})
            self.assertIsNone(e)
        finally:
            np.unique = orig
        # Captured.__exit__ (tearDown) fails the test if something reached stderr.

    # ---- 8. a slow regular expression ---------------------------------------------------------

    @unittest.skipUnless(HAS["pandas"], "needs pandas")
    def test_a_slow_regex_is_cancellable(self):
        import pandas as pd
        # Each row is a different text of 1,500 characters: `.*x` tries it from each position (about 1 ms).
        self.ns["r"] = pd.DataFrame({"s": pd.Series([f"{i:05}" + "a" * 1500 for i in range(60000)], dtype=object)})
        vid = self.open("r")
        # RE2 and Rust regex have no backtracking. Thus use the re of Python through a session without these
        # libraries: remove them from the view of this agent.
        saved = {m: sys.modules.pop(m) for m in ("pyarrow", "polars") if m in sys.modules}
        try:
            _, e = self.req("set_filter", {"view_id": vid, "filters": [{"col": 0, "op": "regex", "text": "(a+)+$"}]})
            self.assertEqual(e, "BAD_REQUEST", "exponential backtracking: refused")
            rid = self.s.send_request("set_filter", {"view_id": vid, "filters": [{"col": 0, "op": "regex", "text": ".*x"}]})
            time.sleep(0.5)
            t0 = time.monotonic()
            self.assertIsNone(self.req("list_variables", {})[1])
            self.assertLess(time.monotonic() - t0, 5, "the session answers during the filter")
            t0 = time.monotonic()
            self.s.send_request("cancel", {"id": rid})
            h = self.s.wait_response(rid, 60).header
            self.assertEqual(h.get("error", {}).get("code"), "CANCELLED", h)
            self.assertLess(time.monotonic() - t0, 10, "cancelled between chunks")
        finally:
            sys.modules.update(saved)
        self.assertIsNone(self.req("list_variables", {})[1])


class Gated:
    """A request on the Service whose job stops at two points until the test opens them: before its first chunk
    (`begin`), and immediately after its first screen (`rest`, where a cancel cannot stop it)."""

    def __init__(self, service, method, params, begin_open=False):
        self.begin, self.rest, self.first, self.replied = (threading.Event() for _ in range(4))
        if begin_open:
            self.begin.set()
        self.result = self.error = self.visible = None
        self.replies = 0
        service.busy_check = lambda: not self.begin.wait(30)
        service.ctx = ReqCtx(1, self._reply, self._progress)
        assert service.handle(method, params) is DEFERRED

    def _reply(self, result=None, error=None, parts=None):
        self.result, self.error = result, error
        self.replies += 1
        self.replied.set()

    def _progress(self, done, total, phase):
        if phase == "first_screen":
            self.visible = total
            self.first.set()
            self.rest.wait(30)

    def open(self):
        self.begin.set()
        self.rest.set()


@unittest.skipUnless(HAS["numpy"], "numpy is not installed")
class ReplacedJobs(unittest.TestCase):
    """9. Job A shows its first screen, then job B replaces it. The gates give the order of all steps."""
    N = 20_000

    def setUp(self):
        cost.reset()
        self.a = np.random.default_rng(3).random(self.N)
        self.service = Service(lambda: {"a": self.a})
        self.vid = self.service.handle("open_view", {"path": [{"name": "a"}]})[0]["view_id"]
        self.view = self.service.views.views[self.vid]
        self.gated = []
        self.versions = [1]  # as the client sees them, in results and pages

    def tearDown(self):
        for g in self.gated:
            g.open()

    def start(self, method, begin_open=False, **params):
        g = Gated(self.service, method, dict(params, view_id=self.vid), begin_open)
        self.gated.append(g)
        return g

    def sort(self, desc, **kw):
        return self.start("set_sort", keys=[{"col": 0, "desc": desc, "nulls_last": True}], **kw)

    def wait(self, event):
        self.assertTrue(event.wait(30), "timeout")

    def page(self):
        """The first 5 rows. The grid discards a page with a lower version than it saw before."""
        self.service.ctx = ReqCtx(2)
        h, parts = self.service.handle("get_page", {"view_id": self.vid, "row_start": 0, "row_count": 5, "columns": [0]})
        self.versions.append(h["view_version"])
        self.assertEqual(self.versions, sorted(self.versions), "the versions never go down")
        if "row_ids" not in h:
            return h, list(range(5))
        ref = h["row_ids"]["values"]
        data = b"".join(bytes(p) for p in parts)[ref["offset"]:ref["offset"] + ref["length"]]
        return h, np.frombuffer(data, dtype="<i4").tolist()

    def finish(self, b, rows):
        """B completes: its result and the pages after it agree."""
        b.open()
        self.wait(b.replied)
        self.assertIsNone(b.error)
        self.versions.append(b.result["view_version"])
        h, got = self.page()
        self.assertEqual(h["view_version"], b.result["view_version"])
        self.assertEqual(h["nrows_visible"], b.result["nrows_visible"])
        self.assertEqual(got, rows)

    def cases(self):
        """(name, how to start job B, the first rows after it)"""
        a = self.a
        yield "sort", lambda: self.sort(True), np.argsort(-a)[:5].tolist()
        yield "clear the sort", lambda: self.start("set_sort", keys=[]), list(range(5))
        yield ("filter", lambda: self.start("set_filter", filters=[{"col": 0, "op": "range", "max": 0.5}]),
               np.flatnonzero(a <= 0.5)[:5].tolist())

    def replace(self, start_b):
        self.setUp()
        a = self.sort(False, begin_open=True)
        self.wait(a.first)
        h, rows = self.page()
        self.assertEqual(rows, np.argsort(self.a)[:5].tolist())
        self.assertGreater(h["view_version"], 1)
        return a, start_b()

    def end(self, a):
        a.open()
        self.wait(a.replied)
        self.assertEqual(a.error.code, "CANCELLED")

    def test_the_old_rows_come_back_when_the_new_job_starts(self):
        a, b = self.replace(lambda: self.sort(True))
        shown = self.versions[-1]
        h, rows = self.page()
        self.assertGreater(h["view_version"], shown)
        self.assertEqual(rows, list(range(5)))
        self.end(a)
        self.finish(b, np.argsort(-self.a)[:5].tolist())

    def test_old_job_ends_before_the_new_one_commits(self):
        for name, start_b, rows in self.cases():
            with self.subTest(b=name):
                a, b = self.replace(start_b)
                self.end(a)
                self.page()
                if name == "sort":
                    b.begin.set()
                    self.wait(b.first)
                    self.assertEqual(self.page()[1], rows)
                self.finish(b, rows)

    def test_old_job_ends_during_the_first_screen_of_the_new_one(self):
        a, b = self.replace(lambda: self.sort(True))
        rows = np.argsort(-self.a)[:5].tolist()
        shown = self.versions[-1]
        b.begin.set()
        self.wait(b.first)
        h, got = self.page()
        self.assertEqual(got, rows)
        self.assertGreater(h["view_version"], shown, "different rows, a different version")
        self.end(a)
        self.assertEqual(self.page()[1], rows)
        self.finish(b, rows)

    def test_old_job_ends_after_the_new_one_commits(self):
        for name, start_b, rows in self.cases():
            with self.subTest(b=name):
                a, b = self.replace(start_b)
                self.finish(b, rows)
                state = self.view.state
                self.end(a)
                self.assertIs(self.view.state, state, "the old job changes nothing")
                self.assertEqual(self.page()[0]["view_version"], b.result["view_version"])

    def test_cancel_then_a_new_sort_before_the_revert(self):
        # The grid sends the cancel first, then the new request.
        a = self.sort(False, begin_open=True)
        self.wait(a.first)
        self.page()
        self.view.job.cancel()
        b = self.sort(True)
        self.end(a)
        self.page()
        self.finish(b, np.argsort(-self.a)[:5].tolist())

    def test_a_filter_that_commits_while_a_sort_starts_is_not_lost(self):
        a = self.start("set_filter", filters=[{"col": 0, "op": "range", "max": 0.5}])
        real = viewjobs.engine_columns

        def engine_columns(*args):  # the sort reads its columns, and the filter completes in the meantime
            a.open()
            self.wait(a.replied)
            return real(*args)

        viewjobs.engine_columns = engine_columns
        try:
            b = self.sort(True)
        finally:
            viewjobs.engine_columns = real
        self.assertIsNone(a.error)
        self.versions.append(a.result["view_version"])
        order = np.argsort(-self.a)
        self.finish(b, order[self.a[order] <= 0.5][:5].tolist())
        self.assertGreater(b.result["view_version"], a.result["view_version"])
        self.assertEqual(b.result["nrows_visible"], a.result["nrows_visible"])

    def filtered(self):
        """A filter, and then a command that changes the array in place. Returns (the old rows, the new rows)."""
        f = self.start("set_filter", begin_open=True, filters=[{"col": 0, "op": "range", "max": 0.3}])
        self.wait(f.replied)
        self.versions.append(f.result["view_version"])
        old = np.flatnonzero(self.a <= 0.3)
        self.change()
        new = np.flatnonzero(self.a <= 0.3)
        self.assertNotEqual(len(old), len(new))
        return old, new

    def change(self):
        self.a[:] = 1 - self.a ** 2
        self.service.generation += 1

    def test_the_first_screen_has_the_count_of_the_filter_that_ran_again(self):
        for end in ("commit", "cancel"):
            with self.subTest(end):
                self.setUp()
                old, new = self.filtered()
                gen = self.view.state.mask_gen
                b = self.sort(True, begin_open=True)
                self.wait(b.first)
                rows = new[np.argsort(-self.a[new])][:5].tolist()
                h, got = self.page()
                self.assertEqual((h["nrows_visible"], got, b.visible), (len(new), rows, len(new)))
                if end == "commit":
                    self.finish(b, rows)
                    self.assertEqual(b.result["nrows_visible"], len(new))
                    continue
                self.view.job.cancel()
                self.end(b)
                h, got = self.page()
                self.assertEqual((h["nrows_visible"], got), (len(old), old[:5].tolist()))
                self.assertEqual(self.view.state.mask_gen, gen, "the next sort runs the filter again")

    def commits_first(self):
        """Filter A commits after the sort reads the state of the view and before the sort is the job of the
        view. A command then changes the values that made its mask."""
        a = self.start("set_filter", filters=[{"col": 0, "op": "range", "max": 0.3}])
        self.service.generation += 1
        real = viewjobs.begin_job

        def begin_job(*args):
            viewjobs.begin_job = real
            a.open()
            self.wait(a.replied)
            self.a[:] = 1 - self.a ** 2
            return real(*args)

        viewjobs.begin_job = begin_job
        self.addCleanup(setattr, viewjobs, "begin_job", real)
        return a

    def test_an_old_filter_that_commits_while_a_sort_starts_runs_again(self):
        for keys in ([{"col": 0, "desc": True, "nulls_last": True}], []):
            with self.subTest(keys=keys):
                self.setUp()
                a = self.commits_first()
                b = self.start("set_sort", keys=keys)
                self.assertIsNone(a.error)
                self.versions.append(a.result["view_version"])
                new = np.flatnonzero(self.a <= 0.3)
                self.finish(b, (new[np.argsort(-self.a[new])] if keys else new)[:5].tolist())
                self.assertEqual(b.result["nrows_visible"], len(new))

    def test_an_error_after_the_sort_is_the_job_gives_one_reply(self):
        for keys in ([{"col": 0, "desc": True, "nulls_last": True}], []):
            for error, code in ((ProtoError("UNSUPPORTED", "x"), "UNSUPPORTED"), (MemoryError(), "TOO_LARGE")):
                with self.subTest(keys=keys, code=code):
                    self.setUp()
                    a = self.commits_first()
                    real = viewjobs.engine_columns

                    def engine_columns(*args, error=error, a=a, real=real):
                        if a.replied.is_set():
                            raise error
                        return real(*args)

                    viewjobs.engine_columns = engine_columns
                    try:
                        b = self.start("set_sort", begin_open=True, keys=keys)
                    finally:
                        viewjobs.engine_columns = real
                    self.wait(b.replied)
                    self.assertEqual((b.error and b.error.code, b.replies), (code, 1))
                    self.assertIsNone(self.view.job)
                    self.assertEqual(self.service.inflight, {})
                    self.assertEqual(self.view.state.version, a.result["view_version"])


class CancelOrders(unittest.TestCase):
    """10. The parts that need no table."""

    def test_a_waiting_page_gets_one_reply_when_the_job_ends_during_the_cancel(self):
        # The job ends between the two steps of the cancel (find the request, remove it).
        replies = []
        ctx = ReqCtx(7, lambda **kw: replies.append(kw["error"].code), later=lambda fn: replies.append("later"))
        view = types.SimpleNamespace(id="v1", lock=threading.Lock(), state=None, new_version=lambda: 3)
        view.state = viewjobs.ViewState(1, 10)
        job = view.job = viewjobs.ViewJob("sort", lambda: False, lambda *a: None)
        end = threading.Thread(target=viewjobs._finish, args=(view, job, ReqCtx(1), None, jobs.Cancelled(), 0, "Sorting"))

        class Waiting(list):
            def remove(self, entry):
                end.start()
                end.join(0.2)  # does not end while the cancel holds the lock
                super().remove(entry)

        job.waiting = Waiting([(ctx, None)])
        service = Service(lambda: {})
        service.views.views["v1"] = view
        service.cancel(7)
        end.join(10)
        self.assertEqual(replies, ["CANCELLED"])

    def test_a_cancel_before_the_job_stops_a_very_fast_job(self):
        # The cancel came while the handler prepared the job, and the job is complete before run_job returns.
        import fixture
        fixture.register()
        t = fixture.VirtualTable.standard(10, 2)
        service = Service(lambda: {"t": t})
        vid = service.handle("open_view", {"path": [{"name": "t"}]})[0]["view_id"]
        real = viewjobs.run_job
        viewjobs.run_job = lambda *a: real(*a).join(30)
        service.is_cancelled = lambda rid: True
        try:
            for method, p in (("set_sort", {"keys": []}), ("set_filter", {"filters": []})):
                with self.subTest(method):
                    service.ctx = ctx = ReqCtx(3)
                    self.assertIs(service.handle(method, dict(p, view_id=vid)), DEFERRED)
                    self.assertEqual([e and e.code for _, e, _ in ctx.replies], ["CANCELLED"])
                    self.assertEqual(service.views.views[vid].state.version, 1)
                    self.assertEqual(service.inflight, {})
        finally:
            viewjobs.run_job = real

    def test_a_new_connection_stops_the_jobs_without_a_view(self):
        service = Service(lambda: {})
        service.ctx = ReqCtx(5)
        old, new = jobs.Job("estimate_size"), jobs.Job("estimate_size")
        service._track(old)
        service.reset()
        self.assertTrue(old.cancelled)
        service._track(new)  # the new connection uses the same request ID
        old.finish()
        self.assertTrue(service.cancel(5), "the end of the old job does not remove the new one")
        self.assertTrue(new.cancelled)
        new.finish()
        self.assertEqual(service.inflight, {})


class PoolThreads(unittest.TestCase):
    """11. The thread pool alone."""

    def setUp(self):
        self.saved = jobs.POOL_IDLE_S
        self.pool = jobs._Pool()
        self.pool.size = 3

    def tearDown(self):
        jobs.POOL_IDLE_S = self.saved

    def until(self, cond):
        t0 = time.monotonic()
        while not cond():
            self.assertLess(time.monotonic() - t0, 10, "timeout")
            time.sleep(0.001)

    def test_one_idle_thread_does_not_get_all_the_tasks(self):
        # Before, submit() saw the idle thread for each task, so three tasks ran on one thread.
        jobs.POOL_IDLE_S = 30
        self.pool.submit(lambda: None)
        self.until(lambda: self.pool.idle == 1)
        together, done = threading.Barrier(3), []

        def task():
            try:
                together.wait(5)
                done.append(True)
            except threading.BrokenBarrierError:
                done.append(False)

        for _ in range(3):
            self.pool.submit(task)
        self.until(lambda: len(done) == 3)
        self.assertEqual(done, [True] * 3)
        self.assertEqual(self.pool.alive, 3)

    def test_a_task_that_comes_at_the_timeout_runs(self):
        pool, ran = self.pool, threading.Event()

        class Late(threading.Condition):
            late = True

            def wait(self, timeout=None):
                super().wait(0)
                if self.late:
                    self.late = False
                    pool.submit(ran.set)  # after the timeout, before the thread looks at the queue again
                return False

        pool.cv = Late()
        pool.submit(lambda: None)
        self.assertTrue(ran.wait(5))
        self.until(lambda: pool.alive == 0)
        self.assertEqual((pool.idle, len(pool.tasks)), (0, 0))

    def test_the_threads_stop_and_start_again(self):
        jobs.POOL_IDLE_S = 0.01
        for _ in range(3):
            ran = threading.Event()
            self.pool.submit(ran.set)
            self.assertTrue(ran.wait(5))
            self.until(lambda: self.pool.alive == 0)
        self.assertEqual(self.pool.idle, 0)


if __name__ == "__main__":
    unittest.main()
