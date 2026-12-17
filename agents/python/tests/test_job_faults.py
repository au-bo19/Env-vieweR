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
8. A regex that takes a long time (Python re, catastrophic backtracking) is cancelled between chunks.
"""

import gc
import importlib.util
import io
import os
import sys
import threading
import time
import unittest
import warnings

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
sys.path.insert(0, os.path.join(HERE, "support"))

HAS = {m: importlib.util.find_spec(m) is not None for m in ("numpy", "pandas", "polars", "pyarrow")}

from fake_extension import FakeExtension  # noqa: E402
from varpane_agent import _quiet_warnings, config  # noqa: E402
from varpane_agent.agent import Agent  # noqa: E402
from varpane_agent.engine import cost, jobs  # noqa: E402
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
    def test_catastrophic_regex_is_cancellable(self):
        import pandas as pd
        self.ns["r"] = pd.DataFrame({"s": pd.Series(["a" * 17 + "!"] * 20000, dtype=object)})
        vid = self.open("r")
        if HAS["pyarrow"]:
            # These venvs load pyarrow: the engine converts the column, and RE2 has no backtracking. Thus
            # use the re of Python through a session without pyarrow: remove pyarrow from the view of this agent.
            saved = sys.modules.pop("pyarrow")
        try:
            rid = self.s.send_request("set_filter", {"view_id": vid, "filters": [{"col": 0, "op": "regex", "text": "(a+)+$"}]})
            time.sleep(0.5)
            t0 = time.monotonic()
            self.s.send_request("cancel", {"id": rid})
            h = self.s.wait_response(rid, 60).header
            self.assertEqual(h.get("error", {}).get("code"), "CANCELLED", h)
            self.assertLess(time.monotonic() - t0, 10, "cancelled between chunks")
        finally:
            if HAS["pyarrow"]:
                sys.modules["pyarrow"] = saved
        self.assertIsNone(self.req("list_variables", {})[1])


if __name__ == "__main__":
    unittest.main()
