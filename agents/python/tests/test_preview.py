"""Previews of lazy queries and their size estimates, with real polars (scratch venvs, scripts/py-venvs.mjs)."""

import gc
import importlib.util
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
sys.path.insert(0, os.path.join(HERE, "support"))

from varpane_agent import config  # noqa: E402
from varpane_agent.deferred import DEFERRED, ReqCtx  # noqa: E402
from varpane_agent.engine import lazy, lazy_polars  # noqa: E402
from varpane_agent.errors import ProtoError  # noqa: E402
from varpane_agent.service import Service  # noqa: E402

HAS_POLARS = importlib.util.find_spec("polars") is not None and importlib.util.find_spec("numpy") is not None
if HAS_POLARS:
    import numpy as np
    import polars as pl

N = 200_000


def wait(pred, s=20.0):
    t = time.monotonic()
    while not pred():
        if time.monotonic() - t > s:
            raise AssertionError("timeout")
        time.sleep(0.002)


def frame(n=N):
    r = np.random.default_rng(1)
    words = pl.Series(["short", "a somewhat longer text value", "x" * 60, None])
    return pl.DataFrame({
        "i": pl.Series(np.arange(n), dtype=pl.Int64), "f": r.random(n), "b": r.random(n) < 0.5,
        "txt": words.gather(r.integers(0, 4, n)),
        "uniq": pl.Series([f"{k * 10 ** 6}-{'y' * (k % 40)}" for k in range(n)]),  # the head is not typical
        "lst": pl.Series([[k] * (k % 5) for k in range(n)], dtype=pl.List(pl.Int64)),
        "st": pl.DataFrame({"x": np.arange(n), "y": r.random(n)}).to_struct(),
    })


class Base(unittest.TestCase):
    def setUp(self):
        self.ns = {}
        self.busy = False
        self.s = Service(lambda: self.ns)
        self.s.busy_check = lambda: self.busy
        self.rid = 0

    def start(self, method, params):
        self.rid += 1
        ctx = self.s.ctx = ReqCtx(self.rid)
        self.assertIs(self.s.handle(method, params), DEFERRED)
        return ctx

    def answer(self, ctx):
        wait(lambda: ctx.replies)
        result, error, _ = ctx.replies[0]
        if error is not None:
            raise error
        return result

    def preview(self, name="q", **extra):
        return self.answer(self.start("open_view", {"path": [{"name": name}], "preview": True, **extra}))

    def estimate(self, v, full=None):
        p = {"view_id": v["view_id"]}
        if full is not None:
            p["full"] = full
        return self.answer(self.start("estimate_collect", p))


class NoPolars(Base):
    def test_other_values_have_no_preview(self):
        self.ns["g"] = (i for i in range(3))
        info = self.s.handle("list_variables", {})[0]["vars"][0]
        self.assertEqual(info["kind"], "lazy")
        self.assertNotIn("previewable", info)
        for bad, code in ((True, "UNSUPPORTED"), (None, "UNSUPPORTED"), (1, "BAD_REQUEST"), ("yes", "BAD_REQUEST")):
            with self.subTest(preview=bad), self.assertRaises(ProtoError) as c:
                self.s.handle("open_view", {"path": [{"name": "g"}], "preview": bad})
            self.assertEqual(c.exception.code, code)
        self.assertEqual(next(self.ns["g"]), 0, "the generator did not advance")

    def test_the_message_of_a_failed_query_is_one_short_sentence(self):
        class Bad(Exception):
            def __str__(self):
                raise RuntimeError
        for e in (KeyError("x"), ValueError("a:\n\nb"), ValueError("w" * 900), ValueError(), Bad()):
            m = lazy.query_failed(e).message
            self.assertTrue(m.startswith("The query failed: ") and m.endswith(".") and "\n" not in m and len(m) <= 160, m)


@unittest.skipUnless(HAS_POLARS, "polars and numpy are not installed")
class Preview(Base):
    def test_the_first_rows_only_and_only_on_request(self):
        calls = []
        self.ns["q"] = pl.LazyFrame({"a": range(5000)}).map_batches(lambda d: (calls.append(1), d)[1])
        info = self.s.handle("list_variables", {})[0]["vars"][0]
        self.assertEqual((info["kind"], info["viewable"], info["previewable"]), ("lazy", False, True))
        with self.assertRaises(ProtoError):
            self.s.handle("open_view", {"path": [{"name": "q"}]})
        self.assertEqual(calls, [])
        v = self.preview()
        self.assertEqual((v["nrows"], v["ncols"], v["preview"]), (config.PREVIEW_ROWS, 1, {"complete": False, "collect_call": "collect()"}))
        self.assertEqual(len(calls), 1)
        h, _ = self.s.handle("get_page", {"view_id": v["view_id"], "row_start": 990, "row_count": 100, "columns": [0]})
        self.assertEqual((h["row_count"], h["nrows_visible"]), (10, config.PREVIEW_ROWS))
        self.answer(self.start("set_sort", {"view_id": v["view_id"], "keys": [{"col": 0, "desc": True, "nulls_last": True}]}))
        self.assertEqual(self.s.handle("get_cell", {"view_id": v["view_id"], "row": 0, "col": 0, "max_bytes": 99})[0]["text"], "999")
        self.assertEqual(self.estimate(v), {"complete": False}, "the quick estimate does not run a Python function")
        self.assertEqual(len(calls), 1)

    def test_a_small_query_is_complete(self):
        for n in (0, 7):
            self.ns["q"] = pl.LazyFrame({"a": range(7)}).filter(pl.col.a < n)
            v = self.preview()
            self.assertEqual((v["nrows"], v["preview"]), (n, {"complete": True, "collect_call": "collect()"}))
            r = self.estimate(v)
            self.assertEqual((r["complete"], r["nrows"]), (True, n))

    def test_a_lazyframe_in_a_container(self):
        self.ns["d"] = {"q": pl.LazyFrame({"a": [1, 2]})}
        v = self.answer(self.start("open_view", {"path": [{"name": "d"}, {"key": "q"}], "preview": True}))
        self.assertEqual(self.s.stale_views(), [])
        self.ns["d"] = {}
        self.assertEqual(self.s.stale_views(), [(v["view_id"], "removed")])

    def test_errors_of_the_query(self):
        def boom(d):
            raise KeyError("my bug")
        lf = pl.LazyFrame({"a": ["x"]})
        for q, text in ((lf.select("nope"), "ColumnNotFound"), (lf.map_batches(boom), "KeyError"),
                        (lf.select(pl.col.a.cast(pl.Int64)), "InvalidOperation"), (pl.scan_parquet("C:/nope/n.parquet"), "FileNotFound")):
            self.ns["q"] = q
            with self.subTest(text), self.assertRaises(ProtoError) as c:
                self.preview()
            self.assertEqual(c.exception.code, "QUERY_FAILED")
            self.assertIn(text, c.exception.message)
            self.assertEqual((self.s.views.views, self.s.inflight), ({}, {}))

    def test_stale(self):
        self.ns["q"] = pl.LazyFrame({"a": [1, 2]})
        v = self.preview()
        vid = v["view_id"]
        self.ns["other"] = 1
        self.assertEqual(self.s.stale_views(), [])
        self.ns["q"] = self.ns["q"].filter(pl.col.a > 1)
        self.assertEqual(self.s.stale_views(), [(vid, "data_changed")])
        del self.ns["q"]
        gc.collect()
        self.assertEqual(self.s.stale_views(), [(vid, "removed")])
        h, _ = self.s.handle("get_page", {"view_id": vid, "row_start": 0, "row_count": 9, "columns": [0]})
        self.assertEqual(h["row_count"], 2, "the preview keeps its rows")
        with self.assertRaises(ProtoError) as c:
            self.estimate(v)
        self.assertEqual(c.exception.code, "STALE")

    def test_the_view_does_not_keep_the_query_alive(self):
        self.ns["q"] = pl.LazyFrame({"a": [1, 2]})
        v = self.preview()
        self.s.ctx = None
        origin = self.s.views.views[v["view_id"]].origin
        wait(lambda: not any(t.name.startswith("varpane-job") for t in threading.enumerate()))
        self.assertIsNotNone(origin())
        del self.ns["q"]
        gc.collect()
        self.assertIsNone(origin())

    def test_cancel(self):
        gate = threading.Event()
        self.addCleanup(gate.set)
        self.ns["q"] = pl.LazyFrame({"a": [1]}).map_batches(lambda d: (gate.wait(20), d)[1])
        ctx = self.start("open_view", {"path": [{"name": "q"}], "preview": True})
        self.assertTrue(self.s.cancel(self.rid))
        with self.assertRaises(ProtoError) as c:
            self.answer(ctx)
        self.assertEqual(c.exception.code, "CANCELLED")
        self.assertEqual(self.s.views.views, {})

    def test_a_query_that_continues_after_a_cancel_does_not_stop_the_process(self):
        # collect(background=True) stopped it: polars panicked when nobody waited for the result.
        for _ in range(3):
            self.ns["q"] = pl.LazyFrame({"a": [1]}).map_batches(lambda d: (time.sleep(0.2), d)[1])
            ctx = self.start("open_view", {"path": [{"name": "q"}], "preview": True})
            time.sleep(0.05)
            self.s.cancel(self.rid)
            wait(lambda: ctx.replies)
            del ctx
        gc.collect()
        time.sleep(0.5)

    def test_the_session_can_exit_during_a_query(self):
        code = ("import sys, time; sys.path.insert(0, sys.argv[1]); import polars as pl\n"
                "from varpane_agent.service import Service\n"
                "s = Service(lambda: {'q': pl.LazyFrame({'a': range(9)}).map_batches(lambda d: (time.sleep(1), d)[1])})\n"
                "s.handle('open_view', {'path': [{'name': 'q'}], 'preview': True}); time.sleep(0.2); print('end')")
        r = subprocess.run([sys.executable, "-I", "-c", code, os.path.join(HERE, "..")], capture_output=True, text=True, timeout=60)
        self.assertEqual((r.returncode, r.stdout.strip(), r.stderr.strip()), (0, "end", ""))


@unittest.skipUnless(HAS_POLARS, "polars and numpy are not installed")
class Estimate(Base):
    @classmethod
    def setUpClass(cls):
        cls.df = frame()
        cls.dir = tempfile.TemporaryDirectory(ignore_cleanup_errors=True) if sys.version_info >= (3, 10) else tempfile.TemporaryDirectory()
        cls.file = os.path.join(cls.dir.name, "t.parquet")
        cls.df.write_parquet(cls.file)

    @classmethod
    def tearDownClass(cls):
        cls.df = None
        cls.dir.cleanup()

    def near(self, r, q, tolerance=0.01):
        full = q.collect()
        self.assertEqual((r["complete"], r["nrows"]), (True, full.height))
        actual = full.estimated_size()
        self.assertLess(abs(r["bytes"] - actual) / actual, tolerance, (r, actual))

    def test_quick_and_accurate_without_a_question(self):
        scan = pl.scan_parquet(self.file)
        for name, q in {
            "file": scan, "memory": self.df.lazy(), "filter": scan.filter(pl.col.f < 0.3),
            "expressions": scan.with_columns(z=pl.col.i * 2, up=pl.col.uniq.str.to_uppercase()).filter(pl.col.z > 1000),
            "numbers only": scan.select("i", "f"), "slice": scan.slice(500, 50_000), "concat": pl.concat([scan, self.df.lazy()]),
            "nulls": scan.drop_nulls("txt"),
        }.items():
            with self.subTest(name):
                self.ns["q"] = q
                self.near(self.estimate(self.preview()), q)

    def test_a_query_that_must_run_needs_the_user(self):
        scan = pl.scan_parquet(self.file)
        for name, q in {
            "sort then filter": scan.sort("uniq").with_columns(k=pl.col.i.cum_sum()).filter(pl.col.k > 5), "group": scan.group_by("i").agg(pl.col.f.sum()),
            "join": scan.select("i", "f").join(scan.select("i", "txt"), on="i"), "unique": scan.unique("i"),
            "window": scan.with_columns(w=pl.col.f.sum().over("txt")).filter(pl.col.w > 0),
            "python": scan.select("i").filter(pl.col.i.map_batches(lambda s: s > 9, return_dtype=pl.Boolean)),
        }.items():
            with self.subTest(name):
                self.ns["q"] = q
                v = self.preview()
                self.assertEqual(self.estimate(v), {"complete": False})
                self.near(self.estimate(v, full=True), q)

    def test_the_plan_check_refuses_what_it_does_not_know(self):
        ok = 'SELECT [col("a").str.len_bytes().alias("x")]\n  FILTER [(col("sort(")) > (5)]\n  FROM\n    DF ["a"]; PROJECT["a"] 1/1 COLUMNS'
        self.assertTrue(lazy_polars._simple(ok))
        for bad in ("SORT BY [col(\"a\")]", "SOMETHING NEW", 'SELECT [col("a").python_udf()]', 'SELECT [col("a").sort()]',
                    'SELECT [col("a").str.join()]', "INNER JOIN:"):
            self.assertFalse(lazy_polars._simple(ok + "\n" + bad), bad)
        self.assertTrue(lazy_polars._from_metadata('SELECT [len()]\n  DF ["a"]; PROJECT[] 0/1 COLUMNS'))
        self.assertFalse(lazy_polars._from_metadata('SELECT [(col("a") > 5).sum().alias("len")]\n  DF ["a"]; PROJECT["a"] 1/1 COLUMNS'))
        self.assertTrue(lazy_polars._remote("  Parquet SCAN [s3://bucket/a.parquet]"))
        self.assertFalse(lazy_polars._remote("  Parquet SCAN [C:/a.parquet]"))

    def test_the_time_limit(self):
        limit = config.ESTIMATE_LIMIT_S
        self.addCleanup(setattr, config, "ESTIMATE_LIMIT_S", limit)
        config.ESTIMATE_LIMIT_S = -1.0
        self.ns["q"] = self.df.lazy().filter(pl.col.f < 0.9)
        r = self.estimate(self.preview())
        n = self.ns["q"].collect().height
        self.assertTrue(r["complete"] is False and 0 < r["nrows"] <= n and r["bytes"] > 0, r)

    def test_a_count_really_stops_and_pauses(self):
        calls = []

        def slow(s):
            calls.append(1)
            time.sleep(0.25)
            return s >= 0

        def settled():
            """The calls after polars made no new one for 0.6 s."""
            n, t = len(calls), time.monotonic()
            while time.monotonic() - t < 0.6:
                time.sleep(0.02)
                if len(calls) != n:
                    n, t = len(calls), time.monotonic()
            return n
        big = pl.DataFrame({"i": np.arange(40_000_000, dtype=np.int32)}).lazy()
        self.ns["q"] = big.filter(pl.col.i.map_batches(slow, return_dtype=pl.Boolean, is_elementwise=True))
        list(self.ns["q"].select("i").collect_batches(maintain_order=False))
        total = len(calls)
        self.assertGreater(total, 100)
        v = self.preview()
        settled()
        calls.clear()
        ctx = self.start("estimate_collect", {"view_id": v["view_id"], "full": True})
        wait(lambda: any(d > 0 for d, _, _ in ctx.events))
        self.busy = True
        a = settled()
        self.assertLess(a, total * 0.8, "no new batches while user code runs")
        self.busy = False
        wait(lambda: len(calls) > a)
        self.assertEqual(ctx.replies, [])
        self.s.cancel(self.rid)
        wait(lambda: ctx.replies)
        self.assertEqual(ctx.replies[0][1].code, "CANCELLED")
        self.assertLess(settled(), total, "polars stops after a cancel")

    def test_close_and_replace_cancel_the_estimate(self):
        gate = threading.Event()
        self.addCleanup(gate.set)
        armed = []
        self.ns["q"] = pl.LazyFrame({"a": range(3000)}).map_batches(lambda d: (armed and gate.wait(20), d)[1])
        v = self.preview()
        armed.append(1)
        first = self.start("estimate_collect", {"view_id": v["view_id"], "full": True})
        job = self.s.views.views[v["view_id"]].estimate
        second = self.start("estimate_collect", {"view_id": v["view_id"], "full": True})
        self.assertTrue(job.cancelled)
        job = self.s.views.views[v["view_id"]].estimate
        self.s.handle("close_view", {"view_id": v["view_id"]})
        self.assertTrue(job.cancelled)
        gate.set()
        for ctx in (first, second):
            with self.assertRaises(ProtoError) as c:
                self.answer(ctx)
            self.assertEqual(c.exception.code, "CANCELLED")

    def test_only_a_preview_has_an_estimate(self):
        self.ns["t"] = self.df
        v = self.s.handle("open_view", {"path": [{"name": "t"}]})[0]
        with self.assertRaises(ProtoError) as c:
            self.s.handle("estimate_collect", {"view_id": v["view_id"]})
        self.assertEqual(c.exception.code, "UNSUPPORTED")


if __name__ == "__main__":
    unittest.main()
