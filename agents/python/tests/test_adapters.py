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
