"""Adapters against real pandas, polars, pyarrow and numpy tables with the standard-v1 cells: the test compares
each page at random offsets cell by cell with fixture.cell(). Runs in the scratch venvs (scripts/py-venvs.mjs).
Skipped where a library is not installed."""

import gc
import importlib.util
import math
import os
import random
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
sys.path.insert(0, os.path.join(HERE, "support"))

HAS = {m: importlib.util.find_spec(m) is not None for m in ("numpy", "pandas", "polars", "pyarrow")}

if HAS["numpy"]:
    import numpy as np  # noqa: F401
    import realtables as rt
from pagedecode import decode, payload_of  # noqa: E402
from varpane_agent.service import Service  # noqa: E402

N = 20_000
NCOLS = 11  # id and one column of each kind
KINDS = ["id", "f64", "str_hi", "i64", "dt_tz", "cat", "bool", "i64_null", "date", "str_lo", "i32"]


def same(a, b):
    if isinstance(a, float) and isinstance(b, float) and math.isnan(a) and math.isnan(b):
        return True
    return a == b and type(a) is type(b) or (a == b and not isinstance(a, bool) and not isinstance(b, bool))


class ParityMixin:
    """Opens `self.ns["t"]` and compares the pages with the fixture."""

    index_cols = 0

    def svc(self, ns):
        return Service(lambda: ns)

    def check_table(self, obj, kinds=KINDS, offsets=None, exact_types=True):
        s = self.svc({"t": obj})
        info = s.handle("list_variables", {})[0]["vars"][0]
        self.assertTrue(info["viewable"], info)
        v, _ = s.handle("open_view", {"path": [{"name": "t"}]})
        self.assertEqual(v["nrows"], N)
        ic = self.index_cols
        self.assertEqual(v["ncols"], len(kinds) + ic)
        lt = [c["logical_type"] for c in v["columns"][ic:]]
        self.assertEqual(lt[0], "int64")
        dicts = {}
        rnd = random.Random(7)
        offsets = offsets or [0, 1, N - 100, N - 1] + [rnd.randrange(N) for _ in range(12)]
        cols = list(range(ic, ic + len(kinds)))
        for start in offsets:
            h, parts = s.handle("get_page", {"view_id": v["view_id"], "row_start": start, "row_count": 100, "columns": cols,
                                             "dicts_known": {str(c): d[0] for c, d in dicts.items()}})
            self.assertEqual(h["row_count"], min(100, N - start))
            page = decode(h, payload_of(parts), dicts)
            for j, kind in enumerate(kinds):
                col = page[ic + j]
                for i in range(h["row_count"]):
                    r = start + i
                    want, cut = rt.expected(kind, r, j, col["encoding"])
                    got = col["values"][i]
                    self.assertTrue(same(want, got), f"{kind} row {r}: want {want!r} got {got!r} ({col['encoding']})")
                    self.assertEqual(col["truncated"][i], cut, f"{kind} row {r} truncated flag")
        return s, v


@unittest.skipUnless(HAS["numpy"] and HAS["pandas"], "pandas not installed")
class PandasTest(ParityMixin, unittest.TestCase):
    def test_default_strings(self):
        df = rt.pandas_frame(N, NCOLS, "default")
        s, v = self.check_table(df)
        cols = v["columns"]
        self.assertEqual(cols[4]["logical_type"], "datetime")
        self.assertEqual((cols[4]["unit"], cols[4]["tz"]), ("ns", "America/New_York"))
        self.assertEqual(cols[5]["logical_type"], "categorical")
        self.assertEqual(cols[2]["logical_type"], "string")
        self.assertTrue(cols[7]["nullable"])

    @unittest.skipUnless(HAS["pyarrow"], "pyarrow not installed")
    def test_arrow_strings(self):
        self.check_table(rt.pandas_frame(N, NCOLS, "arrow"))

    @unittest.skipUnless(HAS["pyarrow"], "pyarrow not installed")
    def test_str_pyarrow_storage(self):
        self.check_table(rt.pandas_frame(N, NCOLS, "str_pyarrow"))

    def test_object_strings(self):
        self.check_table(rt.pandas_frame(N, NCOLS, "object"))

    def test_series_and_children(self):
        import pandas as pd
        df = rt.pandas_frame(N, NCOLS)
        s = self.svc({"df": df, "ser": df["f64_1"]})
        vars_ = {x["name"]: x for x in s.handle("list_variables", {})[0]["vars"]}
        self.assertEqual(vars_["df"]["kind"], "table")
        self.assertEqual(vars_["df"]["shape"], [N, NCOLS])
        self.assertEqual(vars_["df"]["summary"], f"{N:,} × {NCOLS} DataFrame")
        self.assertGreater(vars_["df"]["size_bytes"], N * 8)
        self.assertEqual(vars_["ser"]["kind"], "array")
        kids = s.handle("get_children", {"path": [{"name": "df"}], "offset": 2, "limit": 3})[0]
        self.assertEqual(kids["total"], NCOLS)
        self.assertEqual([k["name"] for k in kids["items"]], ["str_hi_2", "i64_3", "dt_tz_4"])
        # A column opened from the pane: the path goes through the frame.
        v, _ = s.handle("open_view", {"path": [{"name": "df"}, {"entry": 1}]})
        self.assertEqual((v["nrows"], v["ncols"]), (N, 1))
        gc.collect()  # the view of a derived column holds it through a strong reference
        h, parts = s.handle("get_page", {"view_id": v["view_id"], "row_start": 0, "row_count": 5, "columns": [0]})
        self.assertEqual(h["row_count"], 5)
        self.assertIsInstance(pd.Series, type)

    def test_index_columns_and_get_cell(self):
        import pandas as pd
        df = rt.pandas_frame(N, NCOLS).set_index(pd.Index(range(100, 100 + N), name="key"))
        s = self.svc({"t": df})
        v, _ = s.handle("open_view", {"path": [{"name": "t"}]})
        self.assertEqual(v["columns"][0]["role"], "index")
        self.assertEqual(v["columns"][0]["name"], "key")
        h, parts = s.handle("get_page", {"view_id": v["view_id"], "row_start": 10, "row_count": 2, "columns": [0, 1]})
        page = decode(h, payload_of(parts))
        self.assertEqual(page[0]["values"], [110, 111])
        self.assertEqual(page[1]["values"], [10, 11])
        # get_cell gives the full string after 512 bytes, and datetimes as text in their zone.
        long_row = next(r for r in range(N) if rt.fixture.cell("str_hi", r, 2) and len(rt.fixture.cell("str_hi", r, 2).encode()) > 512)
        c = s.handle("get_cell", {"view_id": v["view_id"], "row": long_row, "col": 3, "max_bytes": 1 << 20})[0]
        self.assertEqual(c, {"text": rt.fixture.cell("str_hi", long_row, 2), "truncated": False})
        c = s.handle("get_cell", {"view_id": v["view_id"], "row": 0, "col": 5, "max_bytes": 100})[0]
        self.assertIn("-04:00", c["text"] + "-04:00" if "-05:00" in c["text"] else c["text"])

    def test_multiindex(self):
        import pandas as pd
        df = rt.pandas_frame(N, 3).set_index(pd.MultiIndex.from_arrays([[i % 7 for i in range(N)], [f"k{i % 3}" for i in range(N)]], names=["a", None]))
        s = self.svc({"t": df})
        v, _ = s.handle("open_view", {"path": [{"name": "t"}]})
        self.assertEqual([c["name"] for c in v["columns"][:2]], ["a", "level_1"])
        h, parts = s.handle("get_page", {"view_id": v["view_id"], "row_start": 5, "row_count": 3, "columns": [0, 1, 2]})
        page = decode(h, payload_of(parts))
        self.assertEqual(page[0]["values"], [5, 6, 0])
        self.assertEqual(page[1]["values"], ["k2", "k0", "k1"])
        self.assertEqual(page[2]["values"], [5, 6, 7])

    def test_category_dictionary_sent_once(self):
        df = rt.pandas_frame(N, NCOLS)
        s = self.svc({"t": df})
        v, _ = s.handle("open_view", {"path": [{"name": "t"}]})
        h, _ = s.handle("get_page", {"view_id": v["view_id"], "row_start": 0, "row_count": 10, "columns": [5]})
        ver = h["columns"][0]["dict_version"]
        self.assertIn("dict", h["columns"][0])
        h, _ = s.handle("get_page", {"view_id": v["view_id"], "row_start": 50, "row_count": 10, "columns": [5], "dicts_known": {"5": ver}})
        self.assertNotIn("dict", h["columns"][0])

    def test_shape_change_in_place_is_stale(self):
        df = rt.pandas_frame(1000, 3)
        s = self.svc({"t": df})
        v, _ = s.handle("open_view", {"path": [{"name": "t"}]})
        df.drop(index=range(10), inplace=True)
        s.generation += 1
        with self.assertRaises(Exception) as cm:
            s.handle("get_page", {"view_id": v["view_id"], "row_start": 0, "row_count": 1, "columns": [0]})
        self.assertEqual(cm.exception.code, "STALE")

    def test_dataframe_freed_when_deleted(self):
        import weakref
        ns = {"t": rt.pandas_frame(1000, 3)}
        s = self.svc(ns)
        s.handle("open_view", {"path": [{"name": "t"}]})
        ref = weakref.ref(ns["t"])
        del ns["t"]
        gc.collect()
        self.assertIsNone(ref(), "an open view must not keep a deleted DataFrame alive")


@unittest.skipUnless(HAS["numpy"] and HAS["polars"], "polars not installed")
class PolarsTest(ParityMixin, unittest.TestCase):
    def test_enum(self):
        s, v = self.check_table(rt.polars_frame(N, NCOLS, "enum"))
        self.assertEqual((v["columns"][4]["unit"], v["columns"][4]["tz"]), ("ns", "America/New_York"))

    def test_categorical(self):
        self.check_table(rt.polars_frame(N, NCOLS, "categorical"))

    def test_lazyframe_is_never_evaluated(self):
        import polars as pl
        calls = []

        def spy(df):
            calls.append(1)
            return df

        lz = pl.LazyFrame({"a": [1, 2, 3]}).map_batches(spy)
        s = self.svc({"lz": lz})
        vars_ = {x["name"]: x for x in s.handle("list_variables", {})[0]["vars"]}
        self.assertEqual(vars_["lz"]["kind"], "lazy")
        self.assertFalse(vars_["lz"]["viewable"])
        s.handle("get_value_preview", {"path": [{"name": "lz"}], "max_chars": 1000})
        with self.assertRaises(Exception):
            s.handle("open_view", {"path": [{"name": "lz"}]})
        self.assertEqual(calls, [])


@unittest.skipUnless(HAS["numpy"] and HAS["pyarrow"], "pyarrow not installed")
class ArrowTest(ParityMixin, unittest.TestCase):
    def test_table(self):
        self.check_table(rt.arrow_table(N, NCOLS))

    def test_chunked(self):
        import pyarrow as pa
        t = rt.arrow_table(N, NCOLS)
        chunked = pa.concat_tables([t.slice(0, 7000), t.slice(7000, 6000), t.slice(13000)])
        # Pages that go across chunk boundaries.
        self.check_table(chunked, offsets=[6950, 12990, 12999, 0, N - 100])


@unittest.skipUnless(HAS["numpy"], "numpy not installed")
class NumpyTest(unittest.TestCase):
    def test_arrays(self):
        import numpy as np
        ns = {"v": np.arange(10.0), "m": np.arange(12, dtype=np.int32).reshape(4, 3), "cube": np.zeros((2, 2, 2)),
              "d": np.array(["2020-01-01", "NaT"], dtype="M8[s]"),
              "rec": np.array([(1, 2.5), (3, 4.5)], dtype=[("a", "i4"), ("b", "f8")]),
              "ma": np.ma.masked_array([1, 2, 3], mask=[0, 1, 0])}
        s = Service(lambda: ns)
        vars_ = {x["name"]: x for x in s.handle("list_variables", {})[0]["vars"]}
        self.assertEqual(vars_["v"]["summary"], "float64[10] 0.0, 1.0, 2.0, …")
        self.assertFalse(vars_["cube"]["viewable"])
        v, _ = s.handle("open_view", {"path": [{"name": "m"}]})
        self.assertEqual((v["nrows"], v["ncols"]), (4, 3))
        h, parts = s.handle("get_page", {"view_id": v["view_id"], "row_start": 1, "row_count": 2, "columns": [2, 0]})
        page = decode(h, payload_of(parts))
        self.assertEqual((page[2]["values"], page[0]["values"]), ([5, 8], [3, 6]))
        v, _ = s.handle("open_view", {"path": [{"name": "d"}]})
        self.assertEqual((v["columns"][0]["logical_type"], v["columns"][0]["unit"]), ("datetime", "s"))
        h, parts = s.handle("get_page", {"view_id": v["view_id"], "row_start": 0, "row_count": 2, "columns": [0]})
        self.assertEqual(decode(h, payload_of(parts))[0]["values"], [1577836800, None])
        v, _ = s.handle("open_view", {"path": [{"name": "rec"}]})
        self.assertEqual([c["name"] for c in v["columns"]], ["a", "b"])
        v, _ = s.handle("open_view", {"path": [{"name": "ma"}]})
        h, parts = s.handle("get_page", {"view_id": v["view_id"], "row_start": 0, "row_count": 3, "columns": [0]})
        self.assertEqual(decode(h, payload_of(parts))[0]["values"], [1, None, 3])


@unittest.skipUnless(HAS["numpy"], "numpy not installed")
class CellTest(unittest.TestCase):
    """Pages and get_cell of special types: the info of the column, the encoding and the text agree."""

    def open(self, obj):
        self.s = Service(lambda: {"t": obj})
        self.v = self.s.handle("open_view", {"path": [{"name": "t"}]})[0]
        return self.v["columns"]

    def page(self, n, start=0):
        h, parts = self.s.handle("get_page", {"view_id": self.v["view_id"], "row_start": start, "row_count": n,
                                              "columns": list(range(self.v["ncols"]))})
        return decode(h, payload_of(parts))

    def rows(self, obj, rows):
        """The page of a sorted view: the rows `rows`."""
        from varpane_agent.page import PageWriter
        src = self.s.views.views[self.v["view_id"]].source
        w = PageWriter(len(rows))
        for c in range(len(src.columns)):
            src.write_rows(obj, w, c, np.array(rows, np.int32), {})
        return decode({"row_count": len(rows), "columns": w.columns}, payload_of(w.parts))

    def cell(self, row, col=0):
        return self.s.handle("get_cell", {"view_id": self.v["view_id"], "row": row, "col": col, "max_bytes": 1000})[0]["text"]

    def test_datetime_units(self):
        day = 86400
        for dtype, vals, lt, unit, want in [
                ("M8[Y]", ["3000", "NaT", "0001"], "date", None, [376200, None, -719162]),
                ("M8[M]", ["3000-02", "NaT", "1969-12"], "date", None, [376231, None, -31]),
                ("M8[W]", ["1970-01-08", "NaT", "1969-12-25"], "date", None, [7, None, -7]),
                ("M8[D]", ["3000-01-01", "NaT", "1500-01-01"], "date", None, [376200, None, -171664]),
                ("M8[h]", ["3000-01-01T05", "NaT"], "datetime", "s", [376200 * day + 5 * 3600, None]),
                ("M8[m]", ["1500-01-01T00:07", "NaT"], "datetime", "s", [-171664 * day + 420, None]),
                ("M8[s]", ["3000-01-01", "NaT"], "datetime", "s", [376200 * day, None]),
                (">M8[s]", ["3000-01-01", "NaT"], "datetime", "s", [376200 * day, None]),
                ("M8[25s]", ["1970-01-01T00:00:50", "NaT"], "datetime", "s", [50, None]),
                ("M8[ps]", ["1970-01-01T00:00:00.000000001999", "NaT", "1969-12-31T23:59:59.999999999999"], "datetime", "ns", [1, None, -1]),
                ("M8[fs]", ["1970-01-01T00:00:00.000001", "NaT"], "datetime", "ns", [1000, None]),
                ("M8[as]", ["1970-01-01T00:00:00.000001", "NaT"], "datetime", "ns", [1000, None]),
                ("m8[Y]", [1, "NaT"], "duration", "s", [31556952, None]),
                ("m8[W]", [-2, "NaT"], "duration", "s", [-14 * day, None]),
                ("m8[D]", [200_000, "NaT"], "duration", "s", [200_000 * day, None]),
                ("m8[h]", [10 ** 10, "NaT"], "duration", "s", [36 * 10 ** 12, None]),
                ("m8[10ms]", [-3, "NaT"], "duration", "ms", [-30, None]),
                ("m8[ps]", [5_000, "NaT"], "duration", "ns", [5, None])]:
            with self.subTest(dtype):
                a = np.array(vals, dtype=dtype)
                info = self.open(a)[0]
                self.assertEqual((info["logical_type"], info.get("unit"), info["type_name"]), (lt, unit, str(a.dtype)))
                col = self.page(len(a))[0]
                self.assertEqual((col["values"], col["encoding"]), (want, "i32" if lt == "date" else "i64"))
                self.assertEqual(self.rows(a, [1, 0])[0]["values"], want[1::-1])
                self.assertEqual((self.cell(0), self.cell(1)), (str(a[0]), "NA"))

    def test_datetimes_out_of_range_do_not_wrap(self):
        big = 2 ** 62
        for dtype, step in [("M8[D]", 0), ("M8[W]", 0), ("M8[M]", 0), ("M8[Y]", 0), ("M8[h]", 3600), ("m8[D]", 86400), ("m8[Y]", 31556952), ("m8[7ms]", 7)]:
            with self.subTest(dtype):
                self.open(np.array([big, -big], np.int64).view(dtype))
                # the largest dates (int32), or the largest count of the unit that int64 can hold
                lim = (2 ** 63 - 1) // step * step if step else 0
                self.assertEqual(self.page(2)[0]["values"], [lim, -lim] if step else [2 ** 31 - 1, -(2 ** 31)])

    def test_datetime_units_in_records_and_columns(self):
        rec = np.array([(1, "3000-01-01", 2), (2, "NaT", -1)], dtype=[("a", "i1"), ("d", "M8[D]"), ("h", "m8[h]")])
        self.assertEqual([c["logical_type"] for c in self.open(rec)], ["int8", "date", "duration"])
        page = self.page(2)
        self.assertEqual((page[1]["values"], page[2]["values"]), ([376200, None], [7200, -3600]))
        self.open(np.array([["1970-01-02", "1970-01-03"], ["1970-01-04", "1970-01-05"]], "M8[D]"))
        self.assertEqual(self.page(2)[1]["values"], [2, 4])
        self.open(np.ma.masked_array(np.array([5, 6], "M8[D]"), mask=[1, 0]))
        self.assertEqual(self.page(2)[0]["values"], [None, 6])

    @unittest.skipUnless(HAS["pandas"], "pandas not installed")
    def test_datetime_units_in_pandas(self):
        import pandas as pd
        a = np.array(["2200-01-01", "NaT"], "M8[D]")
        df = pd.DataFrame({"a": a, "b": np.array([3, "NaT"], "m8[h]")}, index=pd.Index(a, name="k"))
        cols = self.open(df)
        page = self.page(2)
        for c, days in ((0, 84006), (1, 84006)):
            per = {"s": 1, "ms": 10 ** 3, "us": 10 ** 6, "ns": 10 ** 9}[cols[c]["unit"]]
            self.assertEqual(page[c]["values"], [days * 86400 * per, None])

    @unittest.skipUnless(HAS["pandas"], "pandas not installed")
    def test_multiindex_levels_with_missing_values(self):
        import pandas as pd
        big = 2 ** 53 + 1
        levels = [
            (pd.Index([big, 7]), "int64", "i64", [big, None, 7]), (pd.Index(np.array([2 ** 64 - 1, 7], "u8")), "uint64", "u64", [2 ** 64 - 1, None, 7]),
            (pd.Index(np.array([5, 7], "i1")), "int8", "i8", [5, None, 7]), (pd.Index([0.1, 7]), "float64", "f64", [0.1, None, 7]),
            (pd.Index([True, False]), "bool", "bool", [True, None, False]), (pd.Index(["x", "y"]), "string", "utf8", ["x", None, "y"]),
            (pd.CategoricalIndex(["x", "y"]), "categorical", "dict32", ["x", None, "y"]), (pd.Index(pd.array([big, 7], "Int64")), "int64", "i64", [big, None, 7]),
            (pd.DatetimeIndex(["1970-01-02", "1970-01-03"]).as_unit("s"), "datetime", "i64", [86400, None, 172800]),
            (pd.to_timedelta([1, 2], unit="s").as_unit("s"), "duration", "i64", [1, None, 2]),
            (pd.Index(["1970-01-02", "1970-01-03"], dtype="datetime64[s, UTC]"), "datetime", "i64", [86400, None, 172800]),
        ]
        n = len(levels)
        mi = pd.MultiIndex(levels=[x[0] for x in levels] + [pd.Index([], dtype="int64")], codes=[[0, -1, 1]] * n + [[-1] * 3], names=range(n + 1))
        df = pd.DataFrame({"v": [1, 2, 3]}, index=mi)
        cols = self.open(df)
        page, back = self.page(3), self.rows(df, [2, 1, 0])
        for c, (_, lt, enc, want) in enumerate(levels):
            with self.subTest(c=c, type=lt):
                self.assertEqual((cols[c]["logical_type"], cols[c]["nullable"]), (lt, True))
                self.assertEqual((page[c]["encoding"], page[c]["values"]), (enc, want))
                self.assertEqual((back[c]["encoding"], back[c]["values"]), (enc, want[::-1]))
                self.assertEqual(self.cell(1, c), "NA")
        self.assertEqual((page[n]["encoding"], page[n]["values"], self.cell(0, n)), ("i64", [None] * 3, "NA"))
        self.assertEqual((self.cell(0, 0), self.cell(0, 3)), (str(big), "0.1"))

    # the same texts as fmtFloatFull and fmtFloat32Full in test/grid/format.test.ts
    F32 = [(0.1, "0.1"), (16777216.0, "16777216"), (123456792.0, "123456792"), (2.0 ** 50, "1.1258999e+15"), (1.5e-6, "1.5e-6"), (2.0 ** -12, "0.00024414063"),
           (3.4028234663852886e38, "3.4028235e+38"), (1.401298464324817e-45, "1e-45"), (-0.0, "-0"), (-2.5, "-2.5"),
           (math.nan, "NaN"), (math.inf, "Inf"), (-math.inf, "-Inf")]
    F64 = [(0.1, "0.1"), (0.1 + 0.2, "0.30000000000000004"), (3.0, "3"), (1.5e-5, "0.000015"), (9.5e-6, "9.5e-6"), (999999999999999.0, "999999999999999"),
           (1e15, "1e+15"), (1234567890123456.0, "1.234567890123456e+15"), (1e22, "1e+22"), (-0.0, "-0"), (math.nan, "NaN"), (-math.inf, "-Inf")]

    def check_floats(self, make):
        """make(values, "f4" or "f8") -> the variable"""
        for dt, cases in (("f4", self.F32), ("f8", self.F64)):
            self.open(make([x for x, _ in cases], dt))
            for r, (_, want) in enumerate(cases):
                self.assertEqual(self.cell(r), want, dt)

    def test_float_text_numpy(self):
        self.check_floats(lambda v, dt: np.array(v, dt))
        self.open(np.array([0.1, 65504, np.nan], "f2"))
        self.assertEqual([self.cell(r) for r in range(3)], ["0.099975586", "65504", "NaN"])
        self.open(np.ma.masked_array(np.array([0.1, 0.2], "f4"), mask=[0, 1]))
        self.assertEqual([self.cell(0), self.cell(1)], ["0.1", "NA"])

    @unittest.skipUnless(HAS["pandas"], "pandas not installed")
    def test_float_text_pandas(self):
        import pandas as pd
        self.check_floats(lambda v, dt: pd.Series(np.array(v, dt)))
        self.open(pd.Series([0.1, None], dtype="Float32"))
        self.assertEqual([self.cell(0), self.cell(1)], ["0.1", "NA"])

    @unittest.skipUnless(HAS["polars"], "polars not installed")
    def test_float_text_polars(self):
        import polars as pl
        self.check_floats(lambda v, dt: pl.Series(v, dtype=pl.Float32 if dt == "f4" else pl.Float64))
        self.open(pl.Series([0.1, None], dtype=pl.Float32))
        self.assertEqual([self.cell(0), self.cell(1)], ["0.1", "NA"])

    @unittest.skipUnless(HAS["pyarrow"], "pyarrow not installed")
    def test_float_text_pyarrow(self):
        import pyarrow as pa
        self.check_floats(lambda v, dt: pa.array(v, pa.float32() if dt == "f4" else pa.float64()))
        self.open(pa.array([np.float16(0.1), None], pa.float16()))
        self.assertEqual([self.cell(0), self.cell(1)], ["0.099975586", "NA"])

    @unittest.skipUnless(HAS["pyarrow"], "pyarrow not installed")
    def test_rows_of_types_without_take(self):
        import pyarrow as pa
        import pyarrow.compute as pc
        text = ["a", None, "a long text that is not inline", "b"]
        t = pa.table({"s": pa.array(text, pa.string_view()), "b": pa.array([x and x.encode() for x in text], pa.binary_view()),
                      "l": pa.array([x and [x] for x in text], pa.list_(pa.string_view())), "r": pc.run_end_encode(pa.array([1, 1, 2, 2]))})
        for obj in (t, pa.concat_tables([t.slice(0, 1), t.slice(1, 0), t.slice(1)])):
            self.open(obj)
            page, back = self.page(4), self.rows(obj, [2, 0, 3, 1, 2])
            self.assertEqual(page[0]["values"], text)
            for c in range(4):
                self.assertEqual(back[c]["values"], [page[c]["values"][r] for r in (2, 0, 3, 1, 2)])
        if HAS["pandas"]:
            import pandas as pd
            ser = pd.Series(pd.arrays.ArrowExtensionArray(t.column("s")))
            self.open(ser)
            self.assertEqual(self.rows(ser, [2, 1, 0])[0]["values"], [text[2], None, "a"])


@unittest.skipUnless(HAS["numpy"], "numpy not installed")
class GeneratorTest(unittest.TestCase):
    def test_vectorized_generator_matches_fixture(self):
        cols = rt.generate(3000, NCOLS)
        for j, col in enumerate(cols):
            for r in range(0, 3000, 7):
                want = rt.fixture.cell(col.kind, r, j)
                if col.kind == "str_hi":
                    got = col.values[r] if isinstance(col.values, list) else col.values[r].as_py()
                elif col.kind in ("cat", "str_lo"):
                    code = int(col.values[r])
                    got = None if code < 0 else (code if col.kind == "cat" else rt.WORDS[code])
                elif col.kind == "i64_null":
                    got = int(col.values[r]) if col.present[r] else None
                elif col.kind == "bool":
                    got = bool(col.values[r])
                elif col.kind == "f64":
                    got = float(col.values[r])
                else:
                    got = int(col.values[r])
                self.assertTrue(same(want, got) or (want == got), (col.kind, r, want, got))


if __name__ == "__main__":
    unittest.main()
