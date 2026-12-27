"""Previews of DuckDB relations and their size estimates, with real DuckDB (scratch venvs, scripts/py-venvs.mjs)."""

import datetime
import gc
import importlib.util
import os
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
sys.path.insert(0, os.path.join(HERE, "support"))

from test_preview import Base, wait  # noqa: E402
from varpane_agent import adapters, config  # noqa: E402
from varpane_agent.engine import lazy_duckdb  # noqa: E402
from varpane_agent.errors import ProtoError  # noqa: E402

if importlib.util.find_spec("duckdb") is not None:
    import duckdb
    VERSION = int(duckdb.__version__.split(".")[0])
else:
    VERSION = 0
HAS_ARROW = importlib.util.find_spec("pyarrow") is not None and importlib.util.find_spec("polars") is not None
SLOW = "SELECT sum(a.range * b.range) x FROM range(60000) a, range(400000) b"


@unittest.skipUnless(VERSION == 1, "DuckDB 1 is not installed")
class DuckDB1(Base):
    def test_no_preview_and_no_damage_to_an_unfinished_result(self):
        con = duckdb.connect()
        self.ns["q"] = con.sql("SELECT * FROM range(5000)")
        cur = con.execute("SELECT * FROM range(5000)")
        cur.fetchone()
        info = self.s.handle("list_variables", {})[0]["vars"][0]
        self.assertEqual((info["kind"], info["summary"]), ("lazy", "DuckDBPyRelation (not evaluated)"))
        self.assertTrue(info["previewable"], "a double-click opens a tab, which tells the reason")
        with self.assertRaises(ProtoError) as c:
            self.preview()
        self.assertEqual((c.exception.code, c.exception.message), ("UNSUPPORTED", lazy_duckdb.VERSION_1))
        self.assertEqual(self.s.views.views, {})
        self.assertEqual(len(cur.fetchall()), 4999)


class DuckBase(Base):
    def setUp(self):
        super().setUp()
        self.con = duckdb.connect()
        self.addCleanup(self.con.close)
        self.addCleanup(lambda: self.assertEqual(lazy_duckdb._runs, set()))

    def refused(self, text, code="UNSUPPORTED", name="q"):
        with self.assertRaises(ProtoError) as c:
            self.preview(name)
        self.assertEqual(c.exception.code, code, c.exception.message)
        self.assertIn(text, c.exception.message)
        self.assertLessEqual(len(c.exception.message), 200)

    def cell(self, v, row, col):
        return self.s.handle("get_cell", {"view_id": v["view_id"], "row": row, "col": col, "max_bytes": 9999})[0]["text"]


@unittest.skipUnless(VERSION >= 2, "DuckDB 2 is not installed")
class Preview(DuckBase):
    def test_the_first_rows_only_and_only_on_request(self):
        calls = []
        self.con.create_function("f", lambda x: (calls.append(1), x)[1], ["BIGINT"], "BIGINT")
        self.ns["q"] = self.con.sql("SELECT f(range) a, range b FROM range(5000)")
        info = self.s.handle("list_variables", {})[0]["vars"][0]
        self.assertEqual((info["kind"], info["viewable"], info["previewable"], info["summary"]),
                         ("lazy", False, True, "DuckDBPyRelation (not evaluated)"))
        self.assertEqual(self.s.handle("get_value_preview", {"path": [{"name": "q"}], "max_chars": 500})[0]["text"],
                         "DuckDBPyRelation (not evaluated)")
        with self.assertRaises(ProtoError):
            self.s.handle("open_view", {"path": [{"name": "q"}]})
        self.assertEqual(calls, [])
        v = self.preview()
        self.assertEqual((v["nrows"], v["ncols"], v["preview"]["complete"]), (config.PREVIEW_ROWS, 2, False))
        self.assertTrue(calls)
        h, _ = self.s.handle("get_page", {"view_id": v["view_id"], "row_start": 990, "row_count": 100, "columns": [0, 1]})
        self.assertEqual((h["row_count"], h["nrows_visible"]), (10, config.PREVIEW_ROWS))
        for method, p in (("set_sort", {"keys": [{"col": 0, "desc": True, "nulls_last": True}]}),
                          ("set_filter", {"filters": [{"col": 1, "op": "range", "max": 499}]})):
            self.answer(self.start(method, {"view_id": v["view_id"], **p}))
        self.assertEqual(self.cell(v, 0, 0), "499")
        n = len(calls)
        self.assertEqual(self.estimate(v), {"complete": False}, "the quick estimate does not run a Python function")
        self.assertEqual(len(calls), n)

    def test_all_types(self):
        self.con.execute("SET TimeZone = 'America/New_York'")
        self.ns["q"] = self.con.sql("""SELECT * FROM (VALUES (1::TINYINT, 2::UBIGINT, 1.5::FLOAT, true, 'é', DATE '2020-01-02',
            TIMESTAMP '2020-01-02 03:04:05.123456', TIMESTAMP_NS '2020-01-02 03:04:05.123456789', TIMESTAMPTZ '2020-01-02 00:00:00+00',
            TIME '01:02:03', INTERVAL '1 month 2 days', 1.50::DECIMAL(9,2), 5::HUGEINT, 12345678901234567890123::HUGEINT, 'b'::ENUM('a', 'b'),
            '6bbfed2e-ef82-44ea-bd5b-eaa08f7158f7'::UUID, '\\xAA'::BLOB, [1, 2], {'a': 1, 'b': 'x'}, MAP {'k': 1}, [1.5, 2]::FLOAT[2],
            '101'::BIT, union_value(k := 1), NULL, TIMETZ '01:02:03+02', '{"a": 1}'::JSON, TIMESTAMP 'infinity')) t""")
        types = self.ns["q"].types
        self.ns["q"] = self.ns["q"].union(self.con.sql("SELECT " + ", ".join(f"NULL::{t}" if t.id != "null" else "NULL" for t in types)))
        v = self.preview()
        got = [(c["logical_type"], c.get("unit"), c["nullable"]) for c in v["columns"]]
        want = ["int8", "uint64", "float32", "bool", "string", "date", "datetime us", "datetime ns", "datetime us", "time us", "object",
                "decimal", "int64", "decimal", "categorical", "string", "object", "object", "object", "object", "object", "object",
                "object", "object", "object", "string", "object"]
        self.assertEqual([lt + (f" {u}" if u else "") for lt, u, _ in got], want)
        self.assertTrue(all(n for _, _, n in got))
        self.assertEqual(v["columns"][8]["tz"], "America/New_York")
        cells = [self.cell(v, 0, c) for c in range(27)]
        self.assertEqual(cells[4:16], ["é", "2020-01-02", "2020-01-02 03:04:05.123456", "2020-01-02 03:04:05.123456789", "2020-01-01 19:00:00-05",
                                       "01:02:03", "1 month 2 days", "1.50", "5", "12345678901234567890123", "b", "6bbfed2e-ef82-44ea-bd5b-eaa08f7158f7"])
        self.assertEqual((cells[17], cells[24], cells[26]), ("[1, 2]", "01:02:03+02", "infinity"))
        src = self.s.views.views[v["view_id"]].ref().cols
        micros = 1577934245123456
        self.assertEqual([src[c].values[0] for c in (5, 6, 7, 8, 9)],
                         [(datetime.date(2020, 1, 2) - datetime.date(1970, 1, 1)).days, micros, micros * 1000 + 789, 1577923200 * 10 ** 6, 3723 * 10 ** 6])
        h, parts = self.s.handle("get_page", {"view_id": v["view_id"], "row_start": 0, "row_count": 2, "columns": list(range(27))})
        self.assertEqual(len(h["columns"]), 27)
        self.assertTrue(all("validity" in c for c in h["columns"]))
        sortable = [i for i, c in enumerate(v["columns"]) if c["sortable"]]
        for i in sortable:
            self.answer(self.start("set_sort", {"view_id": v["view_id"], "keys": [{"col": i, "desc": False, "nulls_last": False}]}))
            h, _ = self.s.handle("get_page", {"view_id": v["view_id"], "row_start": 0, "row_count": 2, "columns": [i]})

    def test_names_that_occur_two_times(self):
        self.ns["q"] = self.con.sql("""SELECT 1 a, 'x' a, 3 "we""ird" """)
        v = self.preview()
        self.assertEqual([c["name"] for c in v["columns"]], ["a", "a", 'we"ird'])
        self.assertEqual([self.cell(v, 0, c) for c in range(3)], ["1", "x", "3"])
        self.assertEqual(v["preview"], {"complete": True, "collect_call": lazy_duckdb.collect_call()})
        self.assertEqual(self.estimate(v)["nrows"], 1)

    def test_no_library_is_imported(self):
        code = ("import sys, time; sys.path.insert(0, sys.argv[1]); import duckdb\n"
                "from varpane_agent.service import Service\nfrom varpane_agent.deferred import ReqCtx\n"
                "q = duckdb.sql(\"SELECT range i, 'x' s, now() t FROM range(2000)\"); s = Service(lambda: {'q': q})\n"
                "def ask(m, p):\n    s.ctx = c = ReqCtx(1); s.handle(m, p)\n    while not c.replies: time.sleep(.01)\n    r, e, _ = c.replies[0]; assert e is None, e; return r\n"
                "v = ask('open_view', {'path': [{'name': 'q'}], 'preview': True}); e = ask('estimate_collect', {'view_id': v['view_id'], 'full': True})\n"
                "s.handle('get_page', {'view_id': v['view_id'], 'row_start': 0, 'row_count': 9, 'columns': [0, 1, 2]})\n"
                "print(v['nrows'], e['nrows'], [m for m in ('numpy', 'pandas', 'polars', 'pyarrow') if m in sys.modules])")
        r = subprocess.run([sys.executable, "-I", "-c", code, os.path.join(HERE, "..")], capture_output=True, text=True, timeout=60)
        self.assertEqual((r.stdout.strip(), r.stderr.strip()), ("1000 2000 []", ""))

    def test_an_unfinished_result_of_the_user_stays_complete(self):
        self.ns["q"] = self.con.sql("SELECT * FROM range(5000)")
        cur = self.con.execute("SELECT * FROM range(50000)")
        cur.fetchone()
        self.refused("unfinished result")
        self.assertEqual(len(cur.fetchall()), 49_999)
        self.assertEqual(self.preview()["nrows"], 1000)

    def test_an_open_transaction_is_not_touched(self):
        self.con.execute("CREATE TABLE t AS SELECT 'x' s")
        self.ns["q"] = self.con.sql("SELECT s::INT FROM t")
        self.ns["ok"] = self.con.sql("SELECT * FROM t")
        v = self.preview("ok")
        self.con.execute("BEGIN")
        self.con.execute("INSERT INTO t VALUES ('y')")
        self.refused("open transaction")
        self.s.views.views[v["view_id"]].complete = False
        with self.assertRaises(ProtoError) as c:
            self.estimate(v, full=True)
        self.assertIn("open transaction", c.exception.message)
        self.con.execute("COMMIT")
        self.assertEqual(self.con.execute("SELECT count(*) FROM t").fetchall(), [(2,)])
        self.refused("ConversionException", "QUERY_FAILED")

    @unittest.skipUnless(HAS_ARROW, "pyarrow and polars are not installed")
    def test_a_stream_is_not_used_up(self):
        import polars as pl
        import pyarrow as pa
        t = pa.table({"a": range(3000)})
        ns = self.ns
        rd = ns["rd"] = pa.RecordBatchReader.from_batches(t.schema, t.to_batches(max_chunksize=500))
        ns["q"] = self.con.sql("SELECT * FROM rd WHERE a >= 0")
        self.refused("only one time")
        ns["sub"] = ns["q"].filter("a > 5").order("a")
        self.refused("only one time", name="sub")
        ns["rd"] = 1
        self.refused("only one time")
        lf = ns["lf"] = pl.LazyFrame({"a": range(3000)})
        self.con.register("vw", pa.RecordBatchReader.from_batches(t.schema, t.to_batches()))
        ns["mix"] = self.con.sql("SELECT * FROM vw UNION ALL SELECT * FROM lf")
        self.refused("only one time", name="mix")
        self.assertEqual(ns["q"].aggregate("count(*)").fetchall(), [(3000,)], "the stream of the user is complete")
        one = ns["one"] = pl.DataFrame({"a": [7]})
        for name, src, n in (("l", "lf", 1000), ("t", "t", 1000), ("o", "one", 1)):
            ns["t"] = t
            ns[name + "q"] = self.con.sql(f"SELECT * FROM {src}")
            self.assertEqual(self.preview(name + "q")["nrows"], n)
        del rd, lf, one

    def test_a_grouped_relation_tells_that_it_has_no_rows(self):
        self.ns["q"] = self.con.sql("SELECT * FROM range(9)").group_by("range")
        info = self.s.handle("list_variables", {})[0]["vars"][0]
        self.assertEqual((info["kind"], info["summary"], info["previewable"]), ("lazy", "GroupedRelation (not evaluated)", True))
        self.refused("Call agg()")

    def test_errors(self):
        self.ns["q"] = self.con.sql("SELECT error('my text') FROM range(3)")
        self.refused("my text", "QUERY_FAILED")
        self.ns["q"] = self.con.sql("SELECT 1")
        self.con.close()
        self.refused("closed", "QUERY_FAILED")
        self.assertEqual((self.s.views.views, self.s.inflight), ({}, {}))

    def test_stale(self):
        self.ns["q"] = self.con.sql("SELECT 1 a")
        vid = self.preview()["view_id"]
        self.assertEqual(self.s.stale_views(), [])
        self.ns["q"] = self.con.sql("SELECT 2 a")
        self.assertEqual(self.s.stale_views(), [(vid, "data_changed")])
        origin = self.s.views.views[vid].origin
        gc.collect()
        self.assertIsNone(origin(), "the view does not keep the relation alive")

    def test_cancel_really_stops_the_query(self):
        self.ns["q"] = self.con.sql(SLOW)
        ctx = self.start("open_view", {"path": [{"name": "q"}], "preview": True})
        time.sleep(0.2)
        t0 = time.monotonic()
        self.s.cancel(self.rid)
        with self.assertRaises(ProtoError) as c:
            self.answer(ctx)
        self.assertEqual(c.exception.code, "CANCELLED")
        self.assertEqual(self.con.sql("SELECT 42").fetchall(), [(42,)], "the connection is free")
        self.assertLess(time.monotonic() - t0, 2)

    def test_a_command_of_the_user_gets_the_connection(self):
        self.ns["q"] = self.con.sql(SLOW)
        for wait_s in (0.0, 0.002, 0.02, 0.2):
            ctx = self.start("open_view", {"path": [{"name": "q"}], "preview": True})
            time.sleep(wait_s)
            t0 = time.monotonic()
            lazy_duckdb.give_back_connections()  # the hook before a command
            self.busy = True
            took = time.monotonic() - t0
            self.assertEqual(self.con.execute("SELECT 42").fetchall(), [(42,)])
            self.assertLess(took, config.GIVE_BACK_S + 0.05)
            with self.assertRaises(ProtoError) as c:
                self.answer(ctx)
            self.assertEqual(c.exception.code, "BUSY")
            self.busy = False
        # Without the hook (the basic REPL), the agent finds the command itself.
        ctx = self.start("open_view", {"path": [{"name": "q"}], "preview": True})
        time.sleep(0.05)
        self.busy = True
        with self.assertRaises(ProtoError) as c:
            self.answer(ctx)
        self.assertEqual(c.exception.code, "BUSY")

    def test_no_progress_bar_in_the_terminal_of_the_user(self):
        # DuckDB turns on its progress bar in an interactive session (here: python -c).
        code = ("import sys, time; sys.path.insert(0, sys.argv[1]); import duckdb\n"
                "from varpane_agent.engine import lazy_duckdb\n"
                "from varpane_agent.service import Service\n"
                "bar = lambda: duckdb.sql(\"SELECT current_setting('enable_progress_bar')\").fetchall()[0][0]\n"
                "assert bar(), 'the session is not interactive'\n"
                "duckdb.sql('SET progress_bar_time = 10')\n"
                f"s = Service(lambda: {{'q': duckdb.sql('{SLOW}')}})\n"
                "for _ in range(5):\n"
                "    s.handle('open_view', {'path': [{'name': 'q'}], 'preview': True}); time.sleep(0.3)\n"
                "    assert lazy_duckdb._runs, 'the query runs'\n"
                "    lazy_duckdb.give_back_connections()\n"
                "    assert bar(), 'the setting of the user is back'\n"
                "print('end')")
        r = subprocess.run([sys.executable, "-I", "-c", code, os.path.join(HERE, "..")], capture_output=True, text=True, encoding="utf-8", timeout=60)
        self.assertEqual((r.returncode, r.stdout.strip(), r.stderr.strip()), (0, "end", ""))

    def test_the_session_can_exit_during_a_query(self):
        code = ("import sys, time; sys.path.insert(0, sys.argv[1]); import duckdb\n"
                "from varpane_agent.service import Service\n"
                f"s = Service(lambda: {{'q': duckdb.sql('{SLOW}')}})\n"
                "s.handle('open_view', {'path': [{'name': 'q'}], 'preview': True}); time.sleep(0.2); print('end')")
        r = subprocess.run([sys.executable, "-I", "-c", code, os.path.join(HERE, "..")], capture_output=True, text=True, timeout=60)
        self.assertEqual((r.returncode, r.stdout.strip(), r.stderr.strip()), (0, "end", ""))


@unittest.skipUnless(VERSION >= 2, "DuckDB 2 is not installed")
class Estimate(DuckBase):
    def setUp(self):
        super().setUp()
        self.con.execute("CREATE TABLE t AS SELECT range i, random() f, range % 2 = 0 b, repeat('é', (range % 40)::INT) s, "
                         "range(range % 5) l, {'x': range, 'y': random()} st, CASE WHEN range % 3 = 0 THEN 'abc' END n FROM range(300000)")
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.file = os.path.join(d.name, "t.parquet").replace("\\", "/")
        self.con.execute(f"COPY t TO '{self.file}'")

    def near(self, r, rel):
        self.assertEqual((r["complete"], r["nrows"]), (True, rel.aggregate("count(*)").fetchall()[0][0]))
        if HAS_ARROW:
            actual = rel.pl().estimated_size()
            self.assertLess(abs(r["bytes"] - actual) / actual, 0.03, (r, actual))

    def test_quick_and_accurate(self):
        for q in ("FROM t", "SELECT i, f FROM t", "SELECT * FROM t WHERE f < 0.3", f"FROM '{self.file}'", f"SELECT s FROM '{self.file}' WHERE i > 9",
                  "SELECT upper(s) u, i * 2 k FROM t WHERE k > 4", "SELECT i FROM t UNION ALL SELECT i FROM t", "SELECT n, st FROM t"):
            with self.subTest(q):
                self.ns["q"] = self.con.sql(q)
                self.near(self.estimate(self.preview()), self.ns["q"])

    def test_a_query_that_must_run_needs_the_user(self):
        for q in ("FROM t ORDER BY f", "SELECT i, count(*) c FROM t GROUP BY i", "SELECT a.i, a.s FROM t a JOIN t b USING (i)", "SELECT DISTINCT i FROM t"):
            with self.subTest(q):
                self.ns["q"] = self.con.sql(q)
                v = self.preview()
                self.assertEqual(self.estimate(v), {"complete": False})
                self.near(self.estimate(v, full=True), self.ns["q"])

    def test_the_check_for_functions_of_the_user(self):
        def functions():
            return self.con.sql(lazy_duckdb._USER_FUNCTIONS).fetchall()[0][0]
        self.assertEqual(functions(), 0)
        self.con.execute("CREATE MACRO m(x) AS x + 1")
        self.assertEqual(functions(), 0)
        calls = []
        self.con.create_function("pf", lambda x: (calls.append(1), x)[1], ["VARCHAR"], "VARCHAR")
        self.assertEqual(functions(), 1)
        self.con.execute("CREATE VIEW vw AS SELECT pf(s) p FROM t LIMIT 5000")  # the plan shows only the alias `p`
        self.ns["q"] = self.con.sql("SELECT p FROM vw")
        v = self.preview()
        n = len(calls)
        self.assertEqual(self.estimate(v).get("bytes"), None)
        self.assertEqual(len(calls), n)

    def test_the_time_limit(self):
        self.addCleanup(setattr, config, "DUCKDB_LIMIT_S", config.DUCKDB_LIMIT_S)
        config.DUCKDB_LIMIT_S = 0.2
        self.ns["q"] = self.con.sql("SELECT md5(md5(md5(range::VARCHAR))) h FROM range(2000000000)")
        v = self.preview()
        t0 = time.monotonic()
        r = self.estimate(v)
        self.assertLess(time.monotonic() - t0, 2)
        self.assertIn(r["complete"], (True, False))
        self.assertEqual(self.con.sql("SELECT 42").fetchall(), [(42,)])

    def test_close_stops_the_count(self):
        self.ns["q"] = self.con.sql("SELECT a.range FROM range(60000) a JOIN range(400000) b ON a.range * b.range % 7 = 3")
        v = self.preview()
        ctx = self.start("estimate_collect", {"view_id": v["view_id"], "full": True})
        time.sleep(0.1)
        self.s.handle("close_view", {"view_id": v["view_id"]})
        wait(lambda: ctx.replies)
        self.assertEqual(ctx.replies[0][1].code, "CANCELLED")
        self.assertEqual(self.con.sql("SELECT 42").fetchall(), [(42,)])


class RowsTable(unittest.TestCase):
    def test_the_adapter(self):
        from varpane_agent.adapters.rows_ import Col, Rows
        t = Rows([Col(adapters.column_info("a", "int64", "BIGINT", True), [1, None])], 2, 8.0)
        a = adapters.match("varpane_agent.adapters.rows_.Rows")
        self.assertEqual(a.info(t)["shape"], [2, 1])
        self.assertEqual([a.open(t).cell_text(t, r, 0) for r in (0, 1)], ["1", None])


if __name__ == "__main__":
    unittest.main()
