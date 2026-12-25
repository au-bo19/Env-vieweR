"""The sort, filter, search and profile engine.

1. Parity: `sf` as a pyarrow Table, a polars DataFrame and pandas frames (backed by Arrow, numpy + masked + object
   strings, pandas string dtypes) gives the same visible rows, through the real Service, as the pure-Python reference
   made from fixture.cell(). The reference is engine/pysort.py and filters.py_predicate, which pass the shared
   conformance cases in the REPL run with the standard library only.
2. Property tests with a seeded mix() generator (no Hypothesis): random columns of 0 to 5,000 rows (ties, NaN, missing,
   shared prefixes), and larger columns for the parallel paths. A sort is an ordered permutation with ties by row. A
   filter gives the same result as a simple filter. A narrower filter gives the same result as a new evaluation.
3. Jobs: versions, the first screen, cancel and revert, TOO_SLOW and the confirmation, TOO_LARGE from
   the budget and from MemoryError, one job for each view.
Skipped where numpy (or a library) is not installed.
"""

import importlib.util
import math
import os
import sys
import threading
import time
import unittest
from array import array

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
sys.path.insert(0, os.path.join(HERE, "support"))

HAS = {m: importlib.util.find_spec(m) is not None for m in ("numpy", "pandas", "polars", "pyarrow")}

import fixture  # noqa: E402
from fixture import SF_KINDS, SF_NAMES, SF_ROWS, SF_SEED, cell, levels_of, mix  # noqa: E402
from varpane_agent.adapters import column_info  # noqa: E402
from varpane_agent.deferred import DEFERRED, ReqCtx  # noqa: E402
from varpane_agent.engine import columns as ec  # noqa: E402
from varpane_agent.engine import cost, jobs  # noqa: E402
from varpane_agent.engine.filters import narrows, py_predicate  # noqa: E402
from varpane_agent.engine.jobs import Job  # noqa: E402
from varpane_agent.engine.pysort import order_values  # noqa: E402
from varpane_agent.errors import ProtoError  # noqa: E402
from varpane_agent.service import Service  # noqa: E402

if HAS["numpy"]:
    import numpy as np


# ---- the reference: pure Python over fixture cells ------------------------------------------------

class Ref:
    """sf (or any VirtualTable) as PyCol columns: sorts and filters by engine/pysort and py_predicate."""

    def __init__(self, t: "fixture.VirtualTable") -> None:
        self.n = t.nrows
        self.cols = []
        for c, kind in enumerate(t.kinds):
            info = column_info(t.names[c], **fixture.INFO[kind])
            vals = [cell(kind, r, c + t.seed) for r in range(t.nrows)]
            self.cols.append(ec.PyCol(info, vals, levels_of(kind) if kind in ("cat", "cat2") else None))

    def sort(self, keys, rows=None):
        rr = list(range(self.n)) if rows is None else list(rows)
        o = order_values([[self.cols[k["col"]].values[r] for r in rr] for k in keys], [(k["desc"], k["nulls_last"]) for k in keys])
        return [rr[i] for i in o]

    def visible(self, keys=(), filters=(), search=None):
        pred = py_predicate(dict(enumerate(self.cols)), list(filters), search,
                            {c: x for c, x in enumerate(self.cols) if x.info.get("filterable")})
        rows = [r for r in range(self.n) if pred(r)]
        return self.sort(list(keys), rows) if keys else rows


SF_REF = Ref(fixture.VirtualTable(SF_ROWS, list(SF_KINDS), list(SF_NAMES), SF_SEED))


# ---- drive the Service ---------------------------------------------------------------------------

def call(svc, method, params, timeout=60.0):
    ctx = ReqCtx(abs(hash((method, time.monotonic()))) % 100000 + 1)
    svc.ctx = ctx
    out = svc.handle(method, params)
    if out is not DEFERRED:
        return out[0]
    t0 = time.monotonic()
    while not ctx.replies:
        if time.monotonic() - t0 > timeout:
            raise AssertionError(f"{method} did not answer within {timeout} s")
        time.sleep(0.002)
    result, err, _ = ctx.replies[0]
    if err is not None:
        raise err
    return result


def row_ids_of(header, parts):
    payload = b"".join(bytes(p) for p in parts)
    ri = header.get("row_ids")
    if ri is None:
        return list(range(header["row_start"], header["row_start"] + header["row_count"]))
    a = array("i" if ri["encoding"] == "i32" else "q")
    ref = ri["values"]
    a.frombytes(payload[ref["offset"]:ref["offset"] + ref["length"]])
    return list(a)


def visible_rows(svc, vid, total):
    rows = []
    while len(rows) < total:
        svc.ctx = ReqCtx(1)
        h, parts = svc.handle("get_page", {"view_id": vid, "row_start": len(rows), "row_count": min(10000, total - len(rows)), "columns": [0]})
        assert h["row_count"] > 0
        rows.extend(row_ids_of(h, parts))
    return rows


K = lambda col, desc=False, nl=True: {"col": col, "desc": desc, "nulls_last": nl}  # noqa: E731

FILTERS = [
    [{"col": 1, "op": "range", "min": -2.5, "max": 3.14159, "include_missing": True}],
    [{"col": 1, "op": "range", "min": 20, "max": "Infinity"}],
    [{"col": 2, "op": "range", "min": "9007199254740993", "max": "9223372036854775806"}],
    [{"col": 3, "op": "range", "max": -50}],
    [{"col": 8, "op": "range", "min": 12000, "max": 14000}],
    [{"col": 9, "op": "range", "min": "1700000000000000000", "max": "1800000000000000000"}],
    [{"col": 5, "op": "in", "values": ["apple", "Apple", None]}],
    [{"col": 6, "op": "in", "values": ["critical", "low"]}],
    [{"col": 7, "op": "in", "values": [False]}],
    [{"col": 10, "op": "in", "values": [0, 9, "3"]}],
    [{"col": 4, "op": "contains", "text": "ÉCLAIR"}],
    [{"col": 4, "op": "contains", "text": "Écl", "case_sensitive": True}],
    [{"col": 4, "op": "starts_with", "text": "https://example.com/items/1"}],
    [{"col": 5, "op": "equals", "text": "APPLE"}],
    [{"col": 4, "op": "equals", "text": "", "case_sensitive": True}],
    [{"col": 4, "op": "regex", "text": "^(ab|z)[a-c]*$", "case_sensitive": True}],
    [{"col": 6, "op": "regex", "text": "i[cg]"}],
    [{"col": 6, "op": "contains", "text": "MED"}],
    [{"col": 1, "op": "is_missing"}],
    [{"col": 4, "op": "not_missing"}],
    [{"col": 7, "op": "is_true"}],
    [{"col": 10, "op": "range", "min": 2, "max": 7}, {"col": 5, "op": "not_missing"}, {"col": 7, "op": "is_false"}],
]
SEARCHES = [{"text": "éclair"}, {"text": "Éclair", "case_sensitive": True}, {"text": "3.14"}, {"text": "-5"}, {"text": "2020-02-29"}]
GRADUAL = [["3", "31", "31."], ["3", "3.", "3.1", "3.14"], ["-", "-5", "-50"], ["2020-02", "2020-02-2", "2020-02-29"], ["é", "éc", "éclair"]]
MULTI = [[K(10), K(1, True)], [K(5, False, False), K(7, True), K(10)], [K(6, True), K(4)], [K(7), K(9, True)], [K(2, True), K(3, False, False)]]


@unittest.skipUnless(HAS["numpy"], "numpy is not installed")
class ParityBase:
    """Subclasses set `make()` -> (table, sf column of each table column)."""

    def setUp(self):
        t, self.which = self.make()
        self.ns = {"t": t}
        self.svc = Service(lambda: self.ns)
        r = call(self.svc, "open_view", {"path": [{"name": "t"}]})
        self.vid = r["view_id"]
        self.cols = r["columns"]
        self.pos = {sf: i for i, sf in enumerate(self.which)}  # sf column -> table column

    def tc(self, sf_col):
        return self.pos[sf_col]

    def keys(self, ks):
        return [dict(k, col=self.tc(k["col"])) for k in ks]

    def filt(self, fs):
        return [dict(f, col=self.tc(f["col"])) for f in fs]

    def has(self, *sf_cols):
        return all(c in self.pos for c in sf_cols)

    def test_sorts(self):
        for c in self.which:
            if not self.cols[self.tc(c)]["sortable"]:
                continue
            for desc in (False, True):
                for nl in (True, False):
                    ks = [K(c, desc, nl)]
                    with self.subTest(col=SF_NAMES[c], desc=desc, nulls_last=nl):
                        call(self.svc, "set_sort", {"view_id": self.vid, "keys": self.keys(ks)})
                        self.assertEqual(visible_rows(self.svc, self.vid, SF_ROWS), SF_REF.visible(ks))

    def test_multi_key_sorts(self):
        for ks in MULTI:
            if not self.has(*[k["col"] for k in ks]):
                continue
            with self.subTest(keys=ks):
                call(self.svc, "set_sort", {"view_id": self.vid, "keys": self.keys(ks)})
                self.assertEqual(visible_rows(self.svc, self.vid, SF_ROWS), SF_REF.visible(ks))

    def test_filters_and_search(self):
        call(self.svc, "set_sort", {"view_id": self.vid, "keys": self.keys([K(1, True)])})
        for fs in FILTERS:
            if not self.has(*[f["col"] for f in fs]):
                continue
            with self.subTest(filters=fs):
                r = call(self.svc, "set_filter", {"view_id": self.vid, "filters": self.filt(fs)})
                want = SF_REF.visible([K(1, True)], fs)
                self.assertEqual(r["nrows_visible"], len(want))
                self.assertEqual(visible_rows(self.svc, self.vid, len(want)), want)
        for s in SEARCHES:
            if not self.has(*range(11)) and s["text"] in ("2020-02-29",):
                continue
            with self.subTest(search=s):
                r = call(self.svc, "set_filter", {"view_id": self.vid, "filters": [], "search": s})
                # The reference searches all sf columns. Tables without some columns search fewer.
                want = Ref_visible_subset(self.which, [K(1, True)], [], s)
                self.assertEqual(visible_rows(self.svc, self.vid, r["nrows_visible"]), want)

    def test_search_typed_gradually(self):
        """Each step on the result of the step before it: the same rows as the direct search."""
        for texts in GRADUAL:
            call(self.svc, "set_filter", {"view_id": self.vid, "filters": []})
            for text in texts:
                if not self.has(*range(11)) and text in ("2020-02-29",):
                    continue
                with self.subTest(texts=texts, text=text):
                    r = call(self.svc, "set_filter", {"view_id": self.vid, "filters": [], "search": {"text": text}})
                    want = Ref_visible_subset(self.which, [], [], {"text": text})
                    self.assertEqual(visible_rows(self.svc, self.vid, r["nrows_visible"]), want)

    def test_profiles(self):
        from varpane_agent.engine.profile import profile as py_profile
        for c, kind in ((1, "range"), (2, "range"), (3, "range"), (8, "range"), (9, "range"), (10, "range"), (5, "levels"), (6, "levels"), (7, "levels"), (4, "levels")):
            if not self.has(c):
                continue
            if kind == "range" and self.cols[self.tc(c)]["logical_type"] != fixture.INFO[SF_KINDS[c]]["logical_type"]:
                continue  # pandas has no date type
            with self.subTest(col=SF_NAMES[c], kind=kind):
                got = call(self.svc, "column_profile", {"view_id": self.vid, "col": self.tc(c), "kind": kind})
                want = py_profile(Job("t"), SF_REF.cols[c], kind)
                self.assertEqual(got, want)


def Ref_visible_subset(which, keys, filters, search):
    """The reference with only the columns of a backend (the search looks at all its columns)."""
    sub = {c: SF_REF.cols[c] for c in which}
    pred = py_predicate(sub, filters, search, {c: x for c, x in sub.items() if x.info.get("filterable")})
    rows = [r for r in range(SF_ROWS) if pred(r)]
    return SF_REF.sort(keys, rows) if keys else rows


@unittest.skipUnless(HAS["numpy"] and HAS["pyarrow"], "needs numpy and pyarrow")
class ArrowParity(ParityBase, unittest.TestCase):
    def make(self):
        import pyarrow  # noqa: F401  (the session loaded it)
        import sfreal
        return sfreal.arrow_table(), list(range(11))


@unittest.skipUnless(HAS["numpy"] and HAS["polars"], "needs numpy and polars")
class PolarsParity(ParityBase, unittest.TestCase):
    def make(self):
        import polars  # noqa: F401
        import sfreal
        return sfreal.polars_frame(), list(range(11))


@unittest.skipUnless(HAS["numpy"] and HAS["pandas"] and HAS["pyarrow"], "needs pandas and pyarrow")
class PandasArrowParity(ParityBase, unittest.TestCase):
    def make(self):
        import pandas  # noqa: F401
        import pyarrow  # noqa: F401
        import sfreal
        return sfreal.pandas_arrow(), list(range(11))


@unittest.skipUnless(HAS["numpy"] and HAS["pandas"], "needs pandas")
class PandasObjectParity(ParityBase, unittest.TestCase):
    def make(self):
        import pandas  # noqa: F401
        import sfreal
        return sfreal.pandas_native(strings="object")


@unittest.skipUnless(HAS["numpy"] and HAS["pandas"] and HAS["pyarrow"], "needs pandas and pyarrow")
class PandasStringParity(ParityBase, unittest.TestCase):
    def make(self):
        import pandas  # noqa: F401
        import pyarrow  # noqa: F401
        import sfreal
        return sfreal.pandas_native(strings="string[pyarrow]")


# ---- property tests ---------------------------------------------------------------------------------

class Gen:
    """A seeded generator over mix()."""

    def __init__(self, seed):
        self.seed = seed
        self.i = 0

    def next(self):
        self.i += 1
        return mix(self.seed, self.i)

    def below(self, n):
        return self.next() % n

    def chance(self, p):
        return self.next() / 4294967296 < p


def rand_values(g, kind, n):
    """Ties, NaN, missing values, shared prefixes."""
    vals = []
    distinct = 1 + g.below(50) if g.chance(0.5) else 1 + g.below(100000)
    for _ in range(n):
        if g.chance(0.05):
            vals.append(None)
            continue
        h = g.below(distinct)
        if kind == "float":
            vals.append(float("nan") if g.chance(0.03) else (-0.0 if h == 0 and g.chance(0.5) else (h - distinct / 2) / 7))
        elif kind == "int":
            vals.append(h - distinct // 2)
        elif kind == "str":
            pre = "https://example.com/catalog/items/" if g.chance(0.5) else ""
            tail = "".join(chr(97 + (h >> (4 * k)) % 6) for k in range(h % 5)) + ("é" if h % 7 == 0 else "") + ("😀" if h % 11 == 0 else "")
            vals.append(pre + tail + ("\u0000" if h % 13 == 0 else ""))
        else:
            vals.append(h % 2 == 0)
    return vals


@unittest.skipUnless(HAS["numpy"], "numpy is not installed")
class Properties(unittest.TestCase):
    def numcol(self, kind, vals):
        info = column_info("x", {"float": "float64", "int": "int64", "bool": "bool"}[kind], "t", True)
        dt = {"float": np.float64, "int": np.int64, "bool": bool}[kind]
        data = np.array([(0 if kind != "bool" else False) if v is None else v for v in vals], dtype=dt)
        valid = np.array([v is not None for v in vals])
        return ec.NumCol(info, data, valid if not valid.all() else None)

    def strcol(self, vals):
        import pyarrow as pa
        return ec.ArrowStr(column_info("s", "string", "str", True), pa.array(vals, pa.large_string() if len(vals) % 2 else pa.string()))

    def check_order(self, cols, values, specs, n):
        from varpane_agent.engine.sort import Spec, order
        job = Job("t")
        got = order(job, [Spec(c, d, nl) for c, (d, nl) in zip(cols, specs)])
        want = order_values(values, specs)
        self.assertEqual(sorted(got.tolist()), list(range(n)), "a permutation")
        self.assertEqual(got.tolist(), want)

    def test_small_random_sorts(self):
        for seed in range(40):
            g = Gen(seed + 1)
            n = g.below(5001)
            nk = 1 + g.below(3)
            kinds = [["float", "int", "bool", "str"][g.below(4 if HAS["pyarrow"] else 3)] for _ in range(nk)]
            values = [rand_values(g, k, n) for k in kinds]
            cols = [self.strcol(v) if k == "str" else self.numcol(k, v) for k, v in zip(kinds, values)]
            specs = [(g.chance(0.5), g.chance(0.7)) for _ in kinds]
            with self.subTest(seed=seed, n=n, kinds=kinds, specs=specs):
                self.check_order(cols, values, specs, n)

    def test_parallel_numeric_sort(self):
        # Large enough for the bucketed path (more than one 64k chunk), with many ties and NaN.
        g = Gen(99)
        n = 300_000
        for kind in ("float", "int"):
            vals = rand_values(g, kind, n)
            for desc, nl in ((False, True), (True, False)):
                with self.subTest(kind=kind, desc=desc):
                    self.check_order([self.numcol(kind, vals)], [vals], [(desc, nl)], n)

    @unittest.skipUnless(HAS["pyarrow"], "needs pyarrow")
    def test_parallel_string_sort_with_long_ties(self):
        import pyarrow  # noqa: F401
        from varpane_agent.engine import strings
        g = Gen(7)
        n = 200_000
        base = rand_values(g, "str", n)
        # long repeated strings (full comparison after 32 bytes) and runs larger than the batch size
        vals = [None if v is None else (v * 9 if i % 97 == 0 else v) for i, v in enumerate(base)]
        old = (strings.BIG_RUN, strings.BOUNCE_ROWS, strings.BATCH)
        strings.BIG_RUN, strings.BOUNCE_ROWS, strings.BATCH = 5000, 4000, 1024
        try:
            for desc in (False, True):
                with self.subTest(desc=desc):
                    self.check_order([self.strcol(vals)], [vals], [(desc, True)], n)
        finally:
            strings.BIG_RUN, strings.BOUNCE_ROWS, strings.BATCH = old

    def test_top_k_is_the_head_of_the_sort(self):
        from varpane_agent.engine.sort import Spec, order, top_k
        g = Gen(5)
        n = 100_000
        for kind in ("float", "int"):
            vals = rand_values(g, kind, n)
            col = self.numcol(kind, vals)
            for desc in (False, True):
                specs = [Spec(col, desc, True)]
                first = top_k(Job("t"), specs, None, 512)
                full = order(Job("t"), specs)
                if first is not None:
                    self.assertEqual(first.tolist(), full[:512].tolist())

    @unittest.skipUnless(HAS["pyarrow"], "needs pyarrow")
    def test_string_top_k_is_the_head_of_the_sort(self):
        """Prefix keys after the common prefix. Ties at the k-th key (a\\0 endings, long equal heads),
        missing values, a filter mask, and a second key all give the head of the full order."""
        from varpane_agent.engine.sort import Spec, order, top_k
        g = Gen(11)
        n = 60_000
        base = rand_values(g, "str", n)
        shared = [None if v is None else "https://example.com/items/" + v + ("\0" if i % 5 == 0 else "") for i, v in enumerate(base)]
        tiny = [None if v is None else v[:1] for v in base]  # many ties at 8 bytes: the second key decides
        second = self.numcol("float", rand_values(g, "float", n))
        mask = np.array([g.chance(0.6) for _ in range(n)])
        visible = lambda a, b: mask[a:b]  # noqa: E731
        got_some = 0
        cases = [(name, vals, self.strcol(vals)) for name, vals in (("random", base), ("shared prefix", shared), ("ties", tiny))]
        if HAS["polars"]:
            import polars as pl
            info = column_info("s", "string", "str", True)
            cases += [(f"polars {name}", vals, ec.PolarsStr(info, pl.Series("s", vals, dtype=pl.String))) for name, vals in (("random", base), ("ties", tiny))]
        for name, vals, col in cases:
            for desc in (False, True):
                for keys, vis in (([Spec(col, desc, True)], None), ([Spec(col, desc, True), Spec(second, not desc, True)], visible)):
                    with self.subTest(name=name, desc=desc, keys=len(keys), masked=vis is not None):
                        first = top_k(Job("t"), keys, vis, 512)
                        full = order(Job("t"), keys)
                        if vis is not None:
                            full = full[mask[full]]
                        if first is not None:
                            got_some += 1
                            self.assertEqual(first.tolist(), full[:512].tolist())
        self.assertGreaterEqual(got_some, 8, "the cheap path ran for the random and shared-prefix columns")
        # missing values first: no fast top-k (the full sort shows the first screen)
        self.assertIsNone(top_k(Job("t"), [Spec(self.strcol(base), False, False)], None, 512))

    def test_top_k_with_heavy_ties(self):
        """More rows tie at the k-th key than MAX_CANDIDATES. With one key and the same tied values, the first screen is
        the rows before it, then the first tied rows in row order. Strings that are equal only up to NULs at the end
        ("w", "w\\0") are not the same, so the full sort shows the first screen."""
        from varpane_agent.engine import sort as S
        from varpane_agent.engine.sort import Spec, order, top_k
        g = Gen(23)
        n = 300_000
        ints = [None if g.chance(0.02) else g.below(4) for _ in range(n)]
        bools = [g.chance(0.5) for _ in range(n)]
        words = [None if g.chance(0.03) else ["pear", "apple", "fig", "kiwi"][g.below(4)] for _ in range(n)]
        nul = [["w", "w\0", "x"][g.below(3)] for _ in range(n)]
        mask = np.array([g.chance(0.7) for _ in range(n)])
        visible = lambda a, b: mask[a:b]  # noqa: E731
        cols = [("int", self.numcol("int", ints), True), ("bool", self.numcol("bool", bools), True)]
        if HAS["pyarrow"]:
            cols += [("words", self.strcol(words), True), ("w and w\\0", self.strcol(nul), False)]
        if HAS["polars"]:
            import polars as pl
            info = column_info("s", "string", "str", True)
            cols += [("polars words", ec.PolarsStr(info, pl.Series("s", words, dtype=pl.String)), True)]
        for name, col, cheap in cols:
            for desc in (False, True):
                for vis in (None, visible):
                    with self.subTest(name=name, desc=desc, masked=vis is not None):
                        keys = [Spec(col, desc, True)]
                        first = top_k(Job("t"), keys, vis, 512)
                        full = order(Job("t"), keys)
                        if vis is not None:
                            full = full[mask[full]]
                        if cheap:
                            self.assertIsNotNone(first)
                        if first is not None:
                            self.assertEqual(first.tolist(), full[:512].tolist())
        self.assertGreater(n, S.MAX_CANDIDATES)

    def test_filters_equal_naive_and_narrowing_equals_fresh(self):
        from varpane_agent.engine.filters import compile_plan, evaluate, rows_of_mask
        for seed in range(25):
            g = Gen(1000 + seed)
            n = g.below(5001)
            fv, iv = rand_values(g, "float", n), rand_values(g, "int", n)
            cols = {0: self.numcol("float", fv), 1: self.numcol("int", iv)}
            py = {0: ec.PyCol(cols[0].info, fv), 1: ec.PyCol(cols[1].info, iv)}
            lo, hi = sorted([(g.below(200) - 100) / 7, (g.below(200) - 100) / 7])
            f1 = [{"col": 0, "op": "range", "min": lo, "max": hi, "include_missing": g.chance(0.5)}]
            f2 = f1 + [{"col": 1, "op": "range", "min": g.below(50) - 25}]
            with self.subTest(seed=seed):
                for fs in (f1, f2):
                    mask, count = evaluate(Job("t"), compile_plan(cols, fs, None, {}), n)
                    got = rows_of_mask(Job("t"), mask, count, n).tolist()
                    pred = py_predicate(py, fs, None, {})
                    self.assertEqual(got, [r for r in range(n) if pred(r)])
                m1, c1 = evaluate(Job("t"), compile_plan(cols, f1, None, {}), n)
                narrow, cn = evaluate(Job("t"), compile_plan(cols, f2, None, {}), n, rows_of_mask(Job("t"), m1, c1, n))
                fresh, cf = evaluate(Job("t"), compile_plan(cols, f2, None, {}), n)
                self.assertEqual(cn, cf)
                self.assertEqual(bytes(narrow), bytes(fresh))


# ---- narrower filters --------------------------------------------------------------------------------

class Narrowing(unittest.TestCase):
    """narrows() is true only when each row of the new set is also in the old set."""

    def test_search(self):
        def n(old, new, old_cs=False, new_cs=False):
            return narrows([], {"text": old, "case_sensitive": old_cs}, [], {"text": new, "case_sensitive": new_cs})
        for old, new in (("a", "ab"), ("b", "ab"), ("3", "3a"), ("3", "3 a"), ("2024-01-01", "2024-01-01T"), ("2024-0", "2024-02-3x"), ("a", "a"),
                         # the same value as before: only the text part changes
                         ("3", "3"), ("3", " 3"), ("2024-01-01", "2024-01-01 ")):
            with self.subTest(old=old, new=new):
                self.assertTrue(n(old, new))
        for old, new in (("ab", "a"), ("a", "b"), ("a", ""), ("", "a"),
                         # the new text finds other numbers or dates
                         ("3", "31"), ("1", "31"), ("3", "3.1"), ("3", "3.0"), ("-", "-5"), ("e", "1e3"), (" ", " 3"),
                         ("2024-01-0", "2024-01-01")):
            with self.subTest(old=old, new=new):
                self.assertFalse(n(old, new))
        self.assertTrue(n("a", "ab", new_cs=True))
        self.assertFalse(n("a", "ab", old_cs=True))
        f = {"col": 0, "op": "range", "min": 0}
        self.assertTrue(narrows([], {"text": "3"}, [f], {"text": "3"}), "a filter in addition to a number search")
        self.assertFalse(narrows([f], {"text": "3"}, [f], None))
        self.assertFalse(narrows([f], None, [], {"text": "a"}))
        self.assertTrue(narrows([f], None, [f], {"text": "31"}), "no search before")

    def table(self):
        """A column of each type that a filter or the search treats differently, with missing values and NaN."""
        nan, inf = float("nan"), math.inf
        text = [None, "", "3", "31", "a31", "3.14", "2024-01-01", "x 2024-01-01T", "Éa", "éA", "ab", "true", "-5", "1e3", " 3 "]
        nums = [None, 0, 1, 3, 31, 314, -5, 1000, 20240101]
        cols = [("string", text, None),
                ("categorical", [None] + list(range(len(text) - 1)), text[1:]),
                ("int64", nums, None),
                ("float64", [None, nan, inf, -inf, -0.0, 3.0, 3.1, 3.14159, 31.0, 31.4, -5.0, 1000.0], None),
                ("date", [None, 19722, 19723, 19724, 3, 31], None),
                ("datetime", [None, 1704067200000, 1704067200000 - 1, 1704153600000, 31], None),
                ("bool", [None, True, False], None),
                ("duration", nums, None)]
        n = 720
        out = {}
        for c, (lt, vals, levels) in enumerate(cols):
            info = column_info(lt, lt, lt, True)
            if lt == "datetime":
                info["unit"] = "ms"
            # each value of a column is on rows where the other columns are different
            out[c] = ec.PyCol(info, [vals[mix(r, c) % len(vals)] for r in range(n)], levels)
        return n, out

    def check_subsets(self, n, cols, specs):
        """All (old, new) pairs of (filters, search). Returns the number of pairs that narrow."""
        rows = []
        for fs, s in specs:
            pred = py_predicate(cols, fs, s, {c: x for c, x in cols.items() if x.info["logical_type"] not in ("bool", "duration")})
            rows.append({r for r in range(n) if pred(r)})
        got = 0
        for (of, os_), old in zip(specs, rows):
            for (nf, ns), new in zip(specs, rows):
                if narrows(of, os_, nf, ns):
                    got += 1
                    if not new <= old:
                        self.fail(f"not a subset: {of} {os_} -> {nf} {ns}")
        return got

    def test_a_narrower_search_is_a_subset(self):
        n, cols = self.table()
        texts = ["", " ", "-", "3", " 3", "3 ", "3a", "31", "31.", "3.", "3.0", "3.1", "3.14", ".1", "1", "a31", "-5", "+3", "1e", "1e3", "e3", "e",
                 "2024", "2024-01-0", "2024-01-01", " 2024-01-01", "2024-01-01T", "2024-01-011", "2024-02-31", "É", "é", "éa", "ÉA", "a", "A", "ab",
                 "true", "Infinity", "nan"]
        got = self.check_subsets(n, cols, [([], {"text": t, "case_sensitive": cs}) for t in texts for cs in (False, True)])
        self.assertGreater(got, 100, "the common cases still narrow")

    def test_a_narrower_filter_is_a_subset(self):
        n, cols = self.table()
        fs = [{"col": 0, "op": op, "text": t, "case_sensitive": cs} for op in ("contains", "starts_with", "equals", "regex")
              for t in ("", "3", "31", "a", "É", "éa", "[^a]") for cs in (False, True)]
        fs += [{"col": 1, "op": "contains", "text": t} for t in ("3", "31")]
        fs += [dict({"col": c, "op": "range", "include_missing": m}, **b) for c in (2, 3, 4, 7) for m in (False, True)
               for b in ({}, {"min": 3}, {"min": "3.5"}, {"max": 31}, {"min": 3, "max": 31}, {"min": "-Infinity"}, {"max": "Infinity"})]
        fs += [{"col": c, "op": "in", "values": v} for c in (0, 2, 3, 6) for v in ([], [None], [3], ["3"], ["3", None], [3, 31], [0], [1], [False], [True], [True, False])]
        fs += [{"col": c, "op": op} for c in range(8) for op in ("is_missing", "not_missing")]
        fs += [{"col": 6, "op": op} for op in ("is_true", "is_false")]
        got = self.check_subsets(n, cols, [([f], None) for f in fs])
        self.assertGreater(got, len(fs), "more than each filter with itself")


# ---- jobs --------------------------------------------------------------------------------------------

@unittest.skipUnless(HAS["numpy"], "numpy is not installed")
class Jobs(unittest.TestCase):
    """Versions, the first screen, cancel and revert, TOO_SLOW, TOO_LARGE, one job for each view."""

    def setUp(self):
        cost.reset()
        self.n = 200_000
        g = Gen(3)
        vals = np.array([g.below(1000) / 3 for _ in range(self.n)], dtype=np.float64)
        self.ns = {"a": vals}
        self.svc = Service(lambda: self.ns)
        self.vid = call(self.svc, "open_view", {"path": [{"name": "a"}]})["view_id"]

    def start(self, method, params, rid):
        ctx = ReqCtx(rid)
        self.svc.ctx = ctx
        self.assertIs(self.svc.handle(method, params), DEFERRED)
        return ctx

    def wait(self, ctx, timeout=30):
        t0 = time.monotonic()
        while not ctx.replies:
            self.assertLess(time.monotonic() - t0, timeout)
            time.sleep(0.002)
        return ctx.replies[0]

    def slow_down(self, seconds):
        """Each chunk of the job waits a short time (the agent's frame check is the hook)."""
        self.svc.busy_check = lambda: (time.sleep(seconds / 50), False)[1]

    def test_version_first_screen_and_result(self):
        ctx = self.start("set_sort", {"view_id": self.vid, "keys": [K(0)]}, 7)
        r, err, _ = self.wait(ctx)
        self.assertIsNone(err)
        self.assertEqual(r["view_version"], 2)
        self.assertIn((512, self.n, "first_screen"), ctx.events)
        self.assertEqual(self.svc.views.views[self.vid].state.version, 2)

    def test_cancel_after_first_screen_reverts_under_a_new_version(self):
        v = self.svc.views.views[self.vid]
        self.slow_down(2.0)
        ctx = self.start("set_sort", {"view_id": self.vid, "keys": [K(0, True)]}, 8)
        t0 = time.monotonic()
        while v.job is None or v.job.first is None:
            self.assertLess(time.monotonic() - t0, 30, "no first screen")
            time.sleep(0.002)
        # A page after the first screen waits for the job.
        page = ReqCtx(9)
        self.svc.ctx = page
        self.assertIs(self.svc.handle("get_page", {"view_id": self.vid, "row_start": 100000, "row_count": 5, "columns": [0]}), DEFERRED)
        self.assertTrue(self.svc.cancel(8))
        r, err, _ = self.wait(ctx)
        self.assertEqual(err.code, "CANCELLED")
        self.assertEqual(v.state.version, 3, "revert: V+2")
        self.assertIsNone(v.state.perm)
        h, perr, _ = self.wait(page)
        self.assertIsNone(perr)
        self.assertEqual(h["view_version"], 3)
        self.assertEqual(h["row_start"], 100000)
        self.assertNotIn("row_ids", h)

    def test_a_new_request_cancels_the_running_one(self):
        self.slow_down(2.0)
        a = self.start("set_sort", {"view_id": self.vid, "keys": [K(0)]}, 10)
        time.sleep(0.05)
        self.svc.busy_check = lambda: False
        b = self.start("set_filter", {"view_id": self.vid, "filters": [{"col": 0, "op": "range", "max": 10}]}, 11)
        self.assertEqual(self.wait(a)[1].code, "CANCELLED")
        r, err, _ = self.wait(b)
        self.assertIsNone(err)
        self.assertLess(r["nrows_visible"], self.n)

    def test_too_slow_then_the_identical_request_confirms(self):
        old = dict(cost.RATE_1T)
        cost.RATE_1T["sort_num"] = 1e7  # each numeric sort "takes" hours
        try:
            keys = [K(0, True)]
            r, err, _ = self.wait(self.start("set_sort", {"view_id": self.vid, "keys": keys}, 12))
            self.assertEqual(err.code, "TOO_SLOW")
            self.assertGreater(err.detail["estimated_ms"], 30000)
            r, err, _ = self.wait(self.start("set_sort", {"view_id": self.vid, "keys": [K(0)]}, 13))
            self.assertEqual(err.code, "TOO_SLOW", "a different request is not a confirmation")
            r, err, _ = self.wait(self.start("set_sort", {"view_id": self.vid, "keys": [K(0)]}, 14))
            self.assertIsNone(err, "the repeat confirms")
        finally:
            cost.RATE_1T.clear()
            cost.RATE_1T.update(old)
            cost.reset()

    def test_the_two_settings(self):
        """The settings envViewer.memoryReserveMB and envViewer.slowOperationSeconds."""
        from varpane_agent import config
        from varpane_agent.engine import memory
        st = {"total": 64 << 30, "available": 10 << 30}
        try:
            config.load_settings({})
            self.assertEqual((config.MEMORY_RESERVE_BYTES, config.TOO_SLOW_MS), (0, 30000.0))
            self.assertEqual(memory.budget(st)[1], int(0.1 * (64 << 30)), "automatic: max(1 GB, 10%)")
            config.load_settings({"VARPANE_MEMORY_RESERVE_MB": "2048", "VARPANE_TOO_SLOW_S": "5"})
            self.assertEqual(memory.budget(st)[:2], ((8 << 30), 2 << 30))
            self.assertEqual(config.TOO_SLOW_MS, 5000.0)
            self.assertEqual(memory.budget(st, reserve_min=0, reserve_frac=0.0)[1], 0, "explicit arguments win")
            config.load_settings({"VARPANE_MEMORY_RESERVE_MB": "10", "VARPANE_TOO_SLOW_S": "0"})
            self.assertEqual((config.MEMORY_RESERVE_BYTES, config.TOO_SLOW_MS), (256 << 20, 1000.0), "clamped")
            config.load_settings({"VARPANE_MEMORY_RESERVE_MB": "lots", "VARPANE_TOO_SLOW_S": "nan"})
            self.assertEqual((config.MEMORY_RESERVE_BYTES, config.TOO_SLOW_MS), (0, 30000.0), "not numbers: defaults")
            # the attach file supplies the values that the environment does not have
            config.load_settings({"VARPANE_TOO_SLOW_S": "7"}, attach_data={"memory_reserve_mb": "512", "too_slow_s": "99"})
            self.assertEqual((config.MEMORY_RESERVE_BYTES, config.TOO_SLOW_MS), (512 << 20, 7000.0))
            # TOO_SLOW uses this limit
            config.load_settings({"VARPANE_TOO_SLOW_S": "86400"})
            old = dict(cost.RATE_1T)
            cost.RATE_1T["sort_num"] = 1e7
            try:
                r, err, _ = self.wait(self.start("set_sort", {"view_id": self.vid, "keys": [K(0, True)]}, 19))
                self.assertIsNone(err, "an estimate of hours is under a one-day threshold")
            finally:
                cost.RATE_1T.clear()
                cost.RATE_1T.update(old)
                cost.reset()
        finally:
            config.load_settings({})

    def test_too_large_from_the_budget(self):
        from varpane_agent.engine import memory
        old = memory.available
        memory.available = lambda: {"total": 8 << 30, "available": (1 << 30) + 1000, "source": "test", "details": {}}
        try:
            self.svc.ctx = ReqCtx(15)
            with self.assertRaises(ProtoError) as e:
                self.svc.handle("set_sort", {"view_id": self.vid, "keys": [K(0)]})
            self.assertEqual(e.exception.code, "TOO_LARGE")
            self.assertEqual(e.exception.detail["available_bytes"], 1000)
            self.assertIn("needs about", e.exception.message)
        finally:
            memory.available = old

    def test_memory_error_becomes_too_large_and_the_view_survives(self):
        from varpane_agent.engine import viewjobs
        old = viewjobs.order

        def boom(*a, **k):
            raise MemoryError("Unable to allocate 229 MiB")
        viewjobs.order = boom
        try:
            r, err, _ = self.wait(self.start("set_sort", {"view_id": self.vid, "keys": [K(0)]}, 16))
            self.assertEqual(err.code, "TOO_LARGE")
            # the value of the budget was wrong: no available_bytes (the grid shows "needs more memory than is
            # available")
            self.assertEqual(set(err.detail), {"needed_bytes"})
        finally:
            viewjobs.order = old
        r, err, _ = self.wait(self.start("set_sort", {"view_id": self.vid, "keys": [K(0)]}, 17))
        self.assertIsNone(err)

    def test_jobs_pause_while_user_code_runs(self):
        busy = threading.Event()
        busy.set()
        self.svc.busy_check = busy.is_set
        ctx = self.start("set_filter", {"view_id": self.vid, "filters": [{"col": 0, "op": "range", "max": 100}]}, 18)
        time.sleep(0.3)
        self.assertEqual(ctx.replies, [], "paused while busy")
        busy.clear()
        r, err, _ = self.wait(ctx)
        self.assertIsNone(err)

    def test_object_column_with_other_values_is_unsupported(self):
        self.ns["o"] = np.array(["a", 1, "b"] * 400, dtype=object)
        if not HAS["pandas"]:
            return
        import pandas as pd
        self.ns["df"] = pd.DataFrame({"s": ["x"] * 1500 + [3] + ["y"] * 10})
        vid = call(self.svc, "open_view", {"path": [{"name": "df"}]})["view_id"]
        cols = self.svc.views.views[vid].source.columns
        self.assertTrue(cols[0]["sortable"], "the first 1,000 values are strings")
        with self.assertRaises(ProtoError) as e:
            call(self.svc, "set_sort", {"view_id": vid, "keys": [K(0)]})
        self.assertEqual(e.exception.code, "UNSUPPORTED")


@unittest.skipUnless(HAS["numpy"] and HAS["pyarrow"], "needs numpy and pyarrow")
class ArrowMemory(unittest.TestCase):
    """Arrow columns in chunks (parquet files, concat): no copy before the memory check, and the check counts
    the copies of the job."""

    def table(self, n, sizes=(50_000,)):
        """(the table in chunks, the same table in one chunk). The chunks have different dictionaries."""
        import pyarrow as pa
        g = Gen(11)
        h = [g.below(1 << 30) for _ in range(n)]
        data = {
            "s": pa.array([None if x % 13 == 0 else f"text {x % 5000}" for x in h]),
            "i": pa.array([None if x % 11 == 0 else x % 1000 for x in h], pa.int64()),
            "f": pa.array([x / 7 for x in h], pa.float64()),
            "b": pa.array([None if x % 7 == 0 else x % 2 == 0 for x in h], pa.bool_()),
            "t": pa.array([x % 86400 for x in h], pa.time32("s")),
            "d": pa.array([(x % 1000) * 86400000 for x in h], pa.date64()),
        }
        cat = [None if x % 17 == 0 else f"level {x % 9}" for x in h]
        bounds, k = [0], 0
        while bounds[-1] < n:
            bounds.append(min(n, bounds[-1] + sizes[k % len(sizes)]))
            k += 1
        cut = {c: pa.chunked_array([v.slice(a, b - a) for a, b in zip(bounds, bounds[1:])]) for c, v in data.items()}
        cut["c"] = pa.chunked_array([pa.array(cat[a:b], pa.string()).dictionary_encode() for a, b in zip(bounds, bounds[1:]) if b > a])
        return pa.table(cut), pa.table({**data, "c": pa.array(cat).dictionary_encode()})

    def open(self, **ns):
        svc = Service(lambda: ns)
        return svc, {k: call(svc, "open_view", {"path": [{"name": k}]})["view_id"] for k in ns}

    def test_chunked_columns_give_the_results_of_one_chunk(self):
        n = 9000
        many, one = self.table(n, (1, 0, 700, 3000, 64))
        svc, ids = self.open(many=many, one=one)
        names = many.schema.names
        filters = [
            ([], {"text": "42"}), ([], {"text": "LEVEL 3"}), ([{"col": 0, "op": "contains", "text": "xt 1"}], None),
            ([{"col": 0, "op": "contains", "text": "xt 1"}, {"col": 1, "op": "range", "max": 500}], None),  # narrower
            ([{"col": 0, "op": "is_missing"}], None), ([{"col": 0, "op": "in", "values": ["text 7", None]}], None),
            ([{"col": 0, "op": "regex", "text": "1.3$"}], None),
            ([{"col": 1, "op": "range", "min": 10, "max": 400, "include_missing": True}], None),
            ([{"col": 3, "op": "is_true"}], None), ([{"col": 6, "op": "in", "values": ["level 1", None]}], None),
            ([{"col": 6, "op": "is_missing"}, {"col": 3, "op": "not_missing"}], None),
        ]
        for keys in [[K(c, desc)] for c in range(len(names)) for desc in (False, True)] + [[K(6), K(1, True), K(0)]]:
            got = {}
            for k, vid in ids.items():
                call(svc, "set_filter", {"view_id": vid, "filters": []})
                call(svc, "set_sort", {"view_id": vid, "keys": keys})
                got[k] = visible_rows(svc, vid, n)
            self.assertEqual(got["many"], got["one"], keys)
        for f, s in filters:
            got = {}
            for k, vid in ids.items():
                p = {"view_id": vid, "filters": f}
                call(svc, "set_filter", {**p, "search": s} if s else p)
                got[k] = visible_rows(svc, vid, svc.views.views[vid].state.nvisible)
            self.assertEqual(got["many"], got["one"], (f, s))
            self.assertGreater(len(got["one"]), 0, (f, s))
        for c, kind in [(0, "levels"), (1, "range"), (2, "range"), (3, "levels"), (4, "range"), (5, "range"), (6, "levels")]:
            got = {k: call(svc, "column_profile", {"view_id": vid, "col": c, "kind": kind}) for k, vid in ids.items()}
            if c == 6:  # the order of the levels depends on the dictionaries
                got = {k: {x["value"]: x["count"] for x in r["levels"]} for k, r in got.items()}
            elif c == 0:
                got = {k: (r["complete"], r["missing"] if r["complete"] else 0) for k, r in got.items()}
            self.assertEqual(got["many"], got["one"], names[c])

    def test_nothing_large_is_allocated_before_the_memory_check(self):
        import tracemalloc
        import pyarrow as pa
        n = 200_000
        many, one = self.table(n)
        svc, ids = self.open(many=many, one=one)
        seen = []
        real = cost.check_memory

        def check(needed, verb="This"):
            seen.append((needed, pa.total_allocated_bytes() - a0, tracemalloc.get_traced_memory()[1] - t0))
            raise cost.too_large(needed, 0, verb)

        cost.check_memory = check
        tracemalloc.start()
        try:
            for vid in ids.values():
                for method, p in [("set_sort", {"keys": [K(c)]}) for c in range(7)] + [
                        ("set_filter", {"filters": [], "search": {"text": "42"}}),
                        ("set_filter", {"filters": [{"col": 0, "op": "regex", "text": "4.$"}]})]:
                    a0 = pa.total_allocated_bytes()
                    tracemalloc.reset_peak()
                    t0 = tracemalloc.get_traced_memory()[0]
                    before = len(seen)
                    with self.assertRaises(ProtoError) as e:
                        call(svc, method, {"view_id": vid, **p})
                    self.assertEqual(e.exception.code, "TOO_LARGE")
                    self.assertEqual(len(seen), before + 1)
                    needed, arrow, python = seen[-1]
                    self.assertLess(arrow + python, 100_000, (method, p))  # one byte for each row is 200 kB
                    self.assertGreaterEqual(needed, 7 * n)
        finally:
            tracemalloc.stop()
            cost.check_memory = real

    def test_the_copy_for_a_sort_is_in_the_estimate(self):
        from varpane_agent.engine import memory
        n = 100_000
        many, one = self.table(n)
        svc, ids = self.open(many=many, one=one)
        old, cols = memory.available, {}
        room = [0]
        memory.available = lambda: {"total": 8 << 30, "available": (1 << 30) + room[0], "source": "test", "details": {}}
        try:
            for k, vid in ids.items():
                with self.assertRaises(ProtoError) as e:
                    call(svc, "set_sort", {"view_id": vid, "keys": [K(0)]})
                cols[k] = e.exception.detail["needed_bytes"]
            size = many.column(0).nbytes
            self.assertGreaterEqual(cols["many"] - cols["one"], size)
            room[0] = cols["one"] + size // 2  # enough for the sort, but not for the copy
            call(svc, "set_sort", {"view_id": ids["one"], "keys": [K(0)]})
            with self.assertRaises(ProtoError) as e:
                call(svc, "set_sort", {"view_id": ids["many"], "keys": [K(0)]})
            self.assertEqual(e.exception.code, "TOO_LARGE")
        finally:
            memory.available = old

    def test_a_filter_does_not_copy_a_chunked_string_column(self):
        import pyarrow as pa
        n = 300_000
        t = pa.table({"s": pa.chunked_array([pa.array([f"{i:0100d}" for i in range(a, a + 100_000)]) for a in range(0, n, 100_000)])})
        svc, ids = self.open(t=t)
        pool = pa.proxy_memory_pool(pa.default_memory_pool())
        old = pa.default_memory_pool()
        pa.set_memory_pool(pool)
        try:
            r = call(svc, "set_filter", {"view_id": ids["t"], "filters": [], "search": {"text": "77"}})
        finally:
            pa.set_memory_pool(old)
        self.assertGreater(r["nrows_visible"], 0)
        self.assertLess(pool.max_memory(), t.nbytes / 10)

    def test_strings_above_the_32_bit_offsets(self):
        """Arrow cannot join `string` chunks above 2 GB. (The limit is lower here.)"""
        import pyarrow as pa
        vals = [f"v{(i * 7919) % 5000:05d}" for i in range(5000)]
        t = pa.table({"s": pa.chunked_array([vals[:2000], vals[2000:]], pa.string())})
        svc, ids = self.open(t=t)
        old, real = ec.OFFSET32_MAX, pa.concat_arrays
        ec.OFFSET32_MAX = 20_000

        def concat(arrays, *a, **k):
            arrays = list(arrays)
            if pa.types.is_string(arrays[0].type) and sum(x.nbytes for x in arrays) > ec.OFFSET32_MAX:
                raise pa.ArrowInvalid("offset overflow while concatenating arrays")
            return real(arrays, *a, **k)
        pa.concat_arrays = concat
        try:
            call(svc, "set_sort", {"view_id": ids["t"], "keys": [K(0)]})
        finally:
            ec.OFFSET32_MAX, pa.concat_arrays = old, real
        self.assertEqual([vals[r] for r in visible_rows(svc, ids["t"], 5000)], sorted(vals))


def strings(vals):
    import pandas as pd
    return pd.Series(vals, dtype=object)  # pandas 3 changes a list or an object array to `str`


@unittest.skipUnless(HAS["numpy"] and HAS["pandas"], "needs pandas")
class ReplacedColumns(unittest.TestCase):
    """The view keeps the converted object strings and the profiles only while the column has the same values."""

    def setUp(self):
        import pandas as pd
        self.df = pd.DataFrame({"s": strings(["b", "a", "c"]), "n": [1, 2, 3], "o": strings(["x", "y", "z"])})
        self.ns = {"df": self.df}
        self.svc = Service(lambda: self.ns)
        self.vid = call(self.svc, "open_view", {"path": [{"name": "df"}]})["view_id"]
        self.view = self.svc.views.views[self.vid]

    def shown(self, desc=False):
        call(self.svc, "set_sort", {"view_id": self.vid, "keys": [K(0, desc)]})
        return [self.df["s"].iloc[r] for r in visible_rows(self.svc, self.vid, len(self.df))]

    def test_a_sort_after_a_replacement_uses_the_new_strings(self):
        self.assertEqual(self.shown(), ["a", "b", "c"])
        kept = self.view.converted[0]
        self.df["n"] = [4, 5, 6]
        self.assertEqual(self.shown(True), ["c", "b", "a"])
        self.assertIs(self.view.converted[0], kept, "the same strings: one conversion")
        for new in (["c", "z", "b"], ["m", "l", "k"], ["q", "r", "p"]):
            self.df["s"] = strings(new)
            self.assertEqual(self.shown(), sorted(new))
        self.assertIsNot(self.view.converted[0], kept)

    def test_a_filter_after_a_replacement_uses_the_new_strings(self):
        f = {"view_id": self.vid, "filters": [{"col": 0, "op": "in", "values": ["b"]}]}
        call(self.svc, "set_filter", f)
        call(self.svc, "set_filter", {"view_id": self.vid, "filters": []})
        self.df["s"] = strings(["c", "z", "b"])
        call(self.svc, "set_filter", f)
        self.assertEqual(visible_rows(self.svc, self.vid, 1), [2])

    def test_a_profile_after_a_command_uses_the_new_values(self):
        def profile(c, kind):
            return call(self.svc, "column_profile", {"view_id": self.vid, "col": c, "kind": kind})
        self.assertEqual(profile(1, "range")["max"], "3")
        first = profile(0, "levels")
        self.assertIs(profile(0, "levels"), first, "no command: the same profile")
        self.df["s"] = strings(["c", "z", "b"])
        self.df["n"] = [7, 8, 9]
        self.svc.generation += 1  # the command
        self.assertEqual([x["value"] for x in profile(0, "levels")["levels"]], ["b", "c", "z"])
        self.assertEqual(profile(1, "range")["max"], "9")

    def test_the_conversion_does_not_keep_the_old_column(self):
        import gc
        import weakref
        self.shown()
        origin = self.view.converted[0][0][0]
        self.assertIsInstance(origin, weakref.ref)
        self.df["s"] = strings(["c", "z", "b"])
        self.df["o"] = 1
        gc.collect()
        self.assertIsNone(origin())

    def test_index_levels_are_converted_one_time(self):
        import pandas as pd
        self.df = self.ns["df"] = pd.DataFrame({"n": [1, 2, 3]}, index=pd.MultiIndex.from_arrays(
            [strings(["b", "a", "c"]), np.array([1, 2, 3])], names=["k", "j"]))
        vid = call(self.svc, "open_view", {"path": [{"name": "df"}]})["view_id"]
        view = self.svc.views.views[vid]
        call(self.svc, "set_sort", {"view_id": vid, "keys": [K(0)]})
        kept = dict(view.converted)
        call(self.svc, "set_sort", {"view_id": vid, "keys": [K(0, True)]})
        self.assertEqual(visible_rows(self.svc, vid, 3), [2, 0, 1])
        for c, x in kept.items():
            self.assertIs(view.converted[c], x)


@unittest.skipUnless(HAS["numpy"], "needs numpy")
class ConvertedNumpyColumns(unittest.TestCase):
    """Columns that the job converts: datetimes in units that the protocol does not have, and MultiIndex levels."""

    def open(self, obj):
        self.svc = Service(lambda: {"x": obj})
        self.vid = call(self.svc, "open_view", {"path": [{"name": "x"}]})["view_id"]

    def sort(self, col, n, **k):
        call(self.svc, "set_sort", {"view_id": self.vid, "keys": [K(col, **k)]})
        return visible_rows(self.svc, self.vid, n)

    def filter(self, *filters, search=None):
        p = {"view_id": self.vid, "filters": list(filters)}
        r = call(self.svc, "set_filter", {**p, "search": {"text": search}} if search else p)
        return visible_rows(self.svc, self.vid, r["nrows_visible"])

    def test_datetime_units(self):
        text = ["3000-01-01", "NaT", "1500-01-01", "2024-02-01", "1970-01-01"]
        for unit, lt in [("Y", "date"), ("M", "date"), ("W", "date"), ("D", "date"), ("h", "datetime"), ("m", "datetime"), ("25s", "datetime")]:
            with self.subTest(unit):
                a = np.array(text, "M8[D]").astype(f"M8[{unit}]")
                self.open(a)
                per = 1 if lt == "date" else 86400
                days = a.astype("M8[D]").astype("i8").tolist()
                self.assertEqual(self.sort(0, 5), [2, 4, 3, 0, 1])
                self.assertEqual(self.sort(0, 5, desc=True, nl=False), [1, 0, 3, 4, 2])
                call(self.svc, "set_sort", {"view_id": self.vid, "keys": []})
                p = call(self.svc, "column_profile", {"view_id": self.vid, "col": 0, "kind": "range"})
                bound = int if lt == "date" else str
                self.assertEqual((p["min"], p["max"], p["missing"]), (bound(days[2] * per), bound(days[0] * per), 1))
                self.assertEqual(self.filter({"col": 0, "op": "range", "min": 1, "max": days[0] * per}), [0, 3])
                self.assertEqual(self.filter({"col": 0, "op": "is_missing"}), [1])
                self.assertEqual(self.filter(search=str(a[0].astype("M8[D]"))), [0])

    def test_durations(self):
        self.open(np.array([300_000, "NaT", -1, 5], "m8[D]"))
        self.assertEqual(self.sort(0, 4), [2, 3, 0, 1])
        self.assertEqual(self.filter({"col": 0, "op": "range", "min": str(300_000 * 86400)}), [0])

    def test_datetimes_are_converted_in_the_job(self):
        import tracemalloc
        n = 200_000
        seen = []
        real = cost.check_memory

        def check(needed, verb="This"):
            seen.append((needed, tracemalloc.get_traced_memory()[1] - t0))
            raise cost.too_large(needed, 0, verb)

        cost.check_memory = check
        tracemalloc.start()
        try:
            for dtype in ("M8[D]", "M8[h]"):  # the same data: without and with a conversion
                self.open(np.arange(n, dtype=np.int64).view(dtype))
                tracemalloc.reset_peak()
                t0 = tracemalloc.get_traced_memory()[0]
                with self.assertRaises(ProtoError):
                    self.sort(0, n)
        finally:
            tracemalloc.stop()
            cost.check_memory = real
        self.assertGreaterEqual(seen[1][0] - seen[0][0], 8 * n)
        self.assertLess(max(x[1] for x in seen), 100_000)

    @unittest.skipUnless(HAS["pandas"], "needs pandas")
    def test_multiindex_levels_with_missing_values(self):
        import pandas as pd
        big = 2 ** 53
        mi = pd.MultiIndex(levels=[[big, big + 1, big + 2], [False, True], [0.5, 1.5]],
                           codes=[[2, 1, -1, 0, 1], [1, -1, 0, 1, 0], [-1, 0, 1, 1, 0]])
        self.open(pd.DataFrame({"v": range(5)}, index=mi))
        self.assertEqual(self.sort(0, 5), [3, 1, 4, 0, 2])
        self.assertEqual(self.sort(1, 5, desc=True), [0, 3, 2, 4, 1])
        self.assertEqual(self.sort(2, 5, nl=False), [0, 1, 4, 2, 3])
        call(self.svc, "set_sort", {"view_id": self.vid, "keys": []})
        self.assertEqual(self.filter({"col": 0, "op": "range", "min": str(big + 1), "max": str(big + 1)}), [1, 4])
        self.assertEqual(self.filter({"col": 0, "op": "in", "values": [str(big + 2), None]}), [0, 2])
        self.assertEqual(self.filter(search=str(big + 1)), [1, 4])
        for c in range(3):
            self.assertEqual(self.filter({"col": c, "op": "is_missing"}), [[2], [1], [0]][c])
        self.assertEqual(self.filter({"col": 1, "op": "is_false"}), [2, 4])
        profile = lambda c, kind: call(self.svc, "column_profile", {"view_id": self.vid, "col": c, "kind": kind})  # noqa: E731
        self.assertEqual(profile(0, "range"), {"kind": "range", "min": str(big), "max": str(big + 2), "missing": 1})
        self.assertEqual(profile(1, "levels")["missing"], 1)
        self.assertEqual(profile(2, "range"), {"kind": "range", "min": 0.5, "max": 1.5, "missing": 1, "nan": 0})


# ---- regular expressions with `re`, and number queries ------------------------------------------------

class RegexLimits(unittest.TestCase):
    """Python `re` holds the GIL during a match and backtracks: no pattern can stop the user's session."""

    SAFE = [r"^abc.*\d+$", "foo|bar", r"[a-z]+@[a-z]+\.com", "(ab)+", r"\d+$", ".*x", "foo.*bar", "foo.*bar.*baz", r"^(\d{1,3}\.){3}\d{1,3}$",
            r"(\w+\s+)*\w+$", '("[^"]*",)*x', "([^a]+a)*$", "(foo|foobar)+x", r"^[\w.]+@[\w.]+\.\w+$", r"\bfoo\b", r"(-?\d+(\.\d+)?,)*z",
            "(?=.*x).*y", r"(\w)\1", "(?i:a+)b", "a{0,5000}b", "", "^$", "é+x", r"[^\W\d]+ "]
    DANGEROUS = ["(a+)+$", "(a*)*b", "(a|a)*b", "(a|b|ab)*c", r"(\w+\s?)*$", "(x.*){10}", r"(\d+|\d+x)+$", "(k+K)+$", r"([\w-]+)*!", r"(\d+\w)+$",
                 "(?:a?){30}a{30}", r"^(([a-z])+.)+[A-Z]([a-z])+$", "(k+[\u212a])+$", r"(?=(a+)+$)", ".*.*.*.*.*.*x", r"(.*)(\1+)+$"]

    def setUp(self):
        from unittest import mock
        from varpane_agent.engine import filters
        self.f = filters
        for name in ("pa_mod", "pl_mod"):  # as in a session that did not load them
            p = mock.patch.object(filters, name, lambda: None)
            p.start()
            self.addCleanup(p.stop)

    def pred(self, text, vals, levels=None, cs=False, check=None):
        lt = "string" if levels is None else "categorical"
        col = ec.PyCol(column_info("s", lt, lt, True), vals, levels)
        return self.f.py_predicate({0: col}, [{"col": 0, "op": "regex", "text": text, "case_sensitive": cs}], None, {}, check)

    def refused(self, fn):
        with self.assertRaises(ProtoError) as e:
            fn()
        self.assertEqual(e.exception.code, "BAD_REQUEST")
        self.assertTrue(e.exception.message.startswith("Invalid regular expression: "), e.exception.message)
        self.assertLessEqual(len(e.exception.message), 200)  # errorText.ts shows it only up to this length

    def test_the_analysis_of_patterns(self):
        for t in self.SAFE:
            with self.subTest(safe=t):
                self.f.check_pattern(t, False)
        for t in self.DANGEROUS + ["(", "x*" * 30 + "y", "(" * 50 + "a+" + ")+" * 50]:
            with self.subTest(dangerous=t[:40]):
                self.refused(lambda: self.f.check_pattern(t, False))
        self.f.check_pattern("(k+K)+$", True)

    def test_no_match_stops_another_thread(self):
        worst, stop = [0.0], threading.Event()

        def watch():
            last = time.perf_counter()
            while not stop.wait(0.001):
                now = time.perf_counter()
                worst[0], last = max(worst[0], now - last), now
        t = threading.Thread(target=watch)
        t.start()
        try:
            self.refused(lambda: self.pred("(a+)+$", [0], ["a" * 26 + "!"])(0))
            self.refused(lambda: self.pred(".*.*x", ["a" * 4000])(0))
            self.assertFalse(self.pred(".*x", ["a" * 5000])(0))
            self.assertFalse(self.pred(r"^a.*\d+$", ["a" + "1" * 1500 + "x"])(0))
        finally:
            stop.set()
            t.join()
        self.assertLess(worst[0], 1.5)

    def test_a_long_text(self):
        long = "a" * 20000
        self.assertTrue(self.pred(r"a\b.*x$", [long + " " + long + "x"])(0), "the same result position by position")
        self.assertFalse(self.pred("^b|a^", [long])(0))
        calls = []

        def check():
            calls.append(1)
            if len(calls) == 3:
                raise jobs.Cancelled()
        with self.assertRaises(jobs.Cancelled):
            self.pred(".*x", [long], check=check)(0)

    def test_strings_and_levels(self):
        texts = ["Abc", "xbc", "", "é1"]
        for t, want in (("^a", [0]), ("[bx]c$", [0, 1]), (r"\w\d", [3]), ("^$", [2])):
            p, q = self.pred(t, texts + [None]), self.pred(t, [3, 2, 1, 0, None], texts)
            self.assertEqual([r for r in range(5) if p(r)], want)
            self.assertEqual([r for r in range(5) if q(r)], sorted(3 - r for r in want))

    @unittest.skipUnless(HAS["numpy"], "numpy is not installed")
    def test_cancel_stops_the_levels(self):
        levels = ["a" * 1500 + str(i) for i in range(200)]
        col = ec.CatCol(column_info("c", "categorical", "cat", True), np.arange(200, dtype=np.int32), levels)
        job, seen = Job("t"), []
        real = job.check

        def check():
            seen.append(1)
            if len(seen) == 3:
                job.cancel()
            real()
        job.check = check
        plan = self.f.compile_plan({0: col}, [{"col": 0, "op": "regex", "text": ".*x"}], None, {})
        with self.assertRaises(jobs.Cancelled):
            self.f.evaluate(job, plan, 200)
        self.assertEqual(len(seen), 3)

    def test_a_loaded_library_does_the_work(self):
        from unittest import mock
        texts = ["a" * 40 + "!", "Foo", "\ud800x", "é"]
        for lib in ("pyarrow", "polars"):
            if not HAS[lib]:
                continue
            m = __import__(lib)
            with self.subTest(lib=lib), mock.patch.object(self.f, {"pyarrow": "pa_mod", "polars": "pl_mod"}[lib], lambda m=m: m):
                p = self.pred("(a+)+$", texts + [None])
                self.assertEqual([p(r) for r in range(5)], [False] * 5)
                q = self.pred("^foo|x$", [1, 2, None, 0], texts)
                self.assertEqual([q(r) for r in range(4)], [True, True, False, False])
                self.refused(lambda: self.pred("(?=a)a", texts))
                if HAS["numpy"]:
                    col = ec.CatCol(column_info("c", "categorical", "cat", True), np.array([3, 1, -1, 0], np.int32), texts)
                    plan = self.f.compile_plan({0: col}, [{"col": 0, "op": "regex", "text": "FOO|a!$"}], None, {})
                    mask, count = self.f.evaluate(Job("t"), plan, 4)
                    self.assertEqual((np.unpackbits(mask, bitorder="little")[:4].tolist(), count), ([0, 1, 0, 1], 2))

    def service(self, **ns):
        """A Service without pyarrow and polars (see setUp), with a view of the table `t`."""
        from unittest import mock
        from varpane_agent.engine import viewjobs
        p = mock.patch.object(viewjobs, "pa_mod", lambda: None)
        p.start()
        self.addCleanup(p.stop)
        svc = Service(lambda: ns)
        return svc, call(svc, "open_view", {"path": [{"name": "t"}]})["view_id"]

    @unittest.skipUnless(HAS["pandas"], "needs pandas")
    def test_a_filter_on_long_texts_has_no_time_limit(self):
        import pandas as pd
        from unittest import mock
        svc, vid = self.service(t=pd.DataFrame({"s": pd.Series(["a" * 30_000, "a" * 5000 + "x"], dtype=object)}))
        f = {"view_id": vid, "filters": [{"col": 0, "op": "regex", "text": ".*x"}]}
        with mock.patch.object(self.f, "RE_VALUE_S", 0.0):  # each time limit would fail at once
            self.assertEqual(call(svc, "set_filter", f)["nrows_visible"], 1)

    @unittest.skipUnless(HAS["pandas"], "needs pandas")
    def test_cancel_stops_a_filter_in_a_long_text(self):
        import pandas as pd
        svc, vid = self.service(t=pd.DataFrame({"s": pd.Series(["a" * 100_000] * 16, dtype=object)}))
        svc.ctx = ctx = ReqCtx(7)
        self.assertIs(svc.handle("set_filter", {"view_id": vid, "filters": [{"col": 0, "op": "regex", "text": ".*x"}]}), DEFERRED)
        time.sleep(0.3)
        self.assertFalse(ctx.replies)
        t0 = time.monotonic()
        svc.views.views[vid].job.cancel()
        while not ctx.replies and time.monotonic() - t0 < 60:
            time.sleep(0.002)
        self.assertEqual(ctx.replies[0][1].code, "CANCELLED")
        self.assertLess(time.monotonic() - t0, 3)  # the 16 rows together need about 60 s

    @unittest.skipUnless(HAS["pandas"], "needs pandas")
    def test_the_dialect_on_a_categorical(self):
        import pandas as pd
        from unittest import mock
        svc, vid = self.service(t=pd.DataFrame({"c": pd.Categorical(["é", "1", "b"])}))
        f = {"view_id": vid, "filters": [{"col": 0, "op": "regex", "text": r"^\pL$"}]}
        svc.ctx = ReqCtx(8)
        self.refused(lambda: svc.handle("set_filter", f))  # at once, not from the job
        for lib in ("pyarrow", "polars"):
            if HAS[lib]:
                m = __import__(lib)
                with self.subTest(lib=lib), mock.patch.object(self.f, {"pyarrow": "pa_mod", "polars": "pl_mod"}[lib], lambda m=m: m):
                    r = call(svc, "set_filter", f)
                    self.assertEqual(visible_rows(svc, vid, r["nrows_visible"]), [0, 2])

    def test_number_queries_with_large_exponents(self):
        q = self.f.parse_number_query
        for text, value, i, half in (("1e-400", 0.0, 0, 0.0), ("1e-999999999", 0.0, 0, 0.0), ("1e-" + "9" * 5000, 0.0, 0, 0.0),
                                     ("1e-308", 1e-308, None, 0.5 / 10 ** 308), ("0e999999999", 0.0, 0, 0.5), ("1.5e1", 15.0, 15, 0.5),
                                     ("3.14", 3.14, None, 0.005)):
            with self.subTest(text=text[:20]):
                n = q(text)
                self.assertEqual((n.q, n.int, n.half), (value, i, half))
        self.assertIsNone(q("1e999999999"))

    # Bounds as the webview sends them, with their exact values: infinite, past 64 bits, fractional
    BOUNDS = [None, "Infinity", "-Infinity", "1e309", "-1e309", 0, 1, "-1", 0.5, -0.5, 0.1, -0.1, "0.1", 126.5, 127, "127.5", -128.5, 255, 255.5,
              32767.5, 65535, 2 ** 31 - 1, "2147483647.5", "4294967295", 16777217, 1e39, -1e39, 1e300, -1e300, 1e-50, -1e-50, 3.4028235677973366e38,
              "9007199254740993", "9223372036854775807", "9223372036854775808", "-9223372036854775808", "-9223372036854775809", 2.0 ** 63,
              "18446744073709551615", "18446744073709551616", "1" + "0" * 400, "-1" + "0" * 5000]

    @staticmethod
    def exact(x, is_float):
        """A bound as a Fraction, or an infinite float. The reference reads the bounds of a float column as float64."""
        from fractions import Fraction
        if isinstance(x, str) and ("Inf" in x or "e309" in x or len(x) > 4000):
            return -math.inf if x[0] == "-" else math.inf
        f = Fraction(x)
        if not is_float:
            return f
        try:
            return Fraction(float(f))
        except OverflowError:
            return math.inf if f > 0 else -math.inf

    def ranges(self, make, vals, is_float, bounds=None):
        """Compares each pair of bounds with an exact calculation."""
        from fractions import Fraction
        exact = [x if x is None or x != x or abs(x) == math.inf else Fraction(x) for x in vals]
        bounds = bounds or self.BOUNDS
        for lo in bounds:
            for hi in bounds:
                a = -math.inf if lo is None else self.exact(lo, is_float)
                b = math.inf if hi is None else self.exact(hi, is_float)
                for wm in (False, True):
                    want = [r for r, x in enumerate(exact) if (wm if x is None else x == x and a <= x <= b)]
                    got = make({"col": 0, "op": "range", "min": lo, "max": hi, "include_missing": wm})
                    if got != want:
                        self.fail(f"{str(lo)[:30]} to {str(hi)[:30]}, missing {wm}: {got}, expected {want}")

    def test_range_bounds_are_exact_without_numpy(self):
        for lt, vals in (("int64", [None, -2 ** 63, -1, 0, 1, 127, 2 ** 53 + 1, 2 ** 63 - 1]), ("uint64", [0, 1, 2 ** 64 - 1]),
                         ("float64", [None, math.nan, math.inf, -math.inf, 0.1, 0.0, 1e300, 2.0 ** 53])):
            cols = {0: ec.PyCol(column_info("x", lt, lt, True), vals)}
            with self.subTest(type=lt):
                self.ranges(lambda f: [r for r in range(len(vals)) if py_predicate(cols, [f], None, {})(r)], vals, lt == "float64")

    @unittest.skipUnless(HAS["numpy"], "numpy is not installed")
    def test_range_bounds_are_exact(self):
        def rows(col):
            def go(f):
                mask, _ = self.f.evaluate(Job("t"), self.f.compile_plan({0: col}, [f], None, {}), col.n)
                return np.flatnonzero(np.unpackbits(mask, bitorder="little")[:col.n]).tolist()
            return go
        for lt in ("int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64"):
            i = np.iinfo(lt)
            vals = sorted({i.min, i.min + 1, 0, 1, 100, i.max - 1, i.max})
            for valid in (None, np.arange(len(vals)) != 1):
                col = ec.NumCol(column_info("x", lt, lt, True), np.array(vals, lt), valid)
                with self.subTest(type=lt, nullable=valid is not None):
                    self.ranges(rows(col), [None if valid is not None and r == 1 else x for r, x in enumerate(vals)], False)
        for lt in ("float32", "float64"):
            f = np.finfo(lt)
            arr = np.array([math.nan, math.inf, -math.inf, 0.1, -0.1, 0.5, 0, 1, f.max, f.min, 2 ** 24, 2 ** 24 + 2, 2.0 ** 63, f.tiny], lt)
            with self.subTest(type=lt):
                self.ranges(rows(ec.NumCol(column_info("x", lt, lt, True), arr)), [float(x) for x in arr], True)

    @unittest.skipUnless(HAS["numpy"], "numpy is not installed")
    def test_the_search_on_float32_is_exact(self):
        x = np.float32(3.145)
        arr = np.array([x, np.nextafter(x, np.float32(4)), np.nextafter(x, np.float32(0)), 3.135, 3.14, 16777216, 16777218, math.inf, math.nan, 0], np.float32)
        cols = {0: ec.NumCol(column_info("x", "float32", "float32", True), arr)}
        for text in ("3.14", "3.1", "3.145", "16777217", "16777216.5", "0", "1e-400", "1e300", "3.1350000001"):
            q = self.f.parse_number_query(text)
            want = [r for r, v in enumerate(arr.tolist()) if q.q - q.half <= v < q.q + q.half]
            mask, _ = self.f.evaluate(Job("t"), self.f.compile_plan({}, [], {"text": text}, cols), len(arr))
            with self.subTest(text=text):
                self.assertEqual(np.flatnonzero(np.unpackbits(mask, bitorder="little")[:len(arr)]).tolist(), want)

    @unittest.skipUnless(HAS["pandas"] or HAS["polars"], "needs pandas or polars")
    def test_infinite_bounds_on_tables(self):
        ns, t = {}, np.array([0, 1, 2], "datetime64[ns]")
        if HAS["pandas"]:
            import pandas as pd
            ns["pandas"] = pd.DataFrame({"i": [1, 2, 3], "n": pd.array([1, None, 3], "Int64"), "u": np.arange(3, dtype=np.uint8),
                                         "t": t, "d": t - t[0], "f": np.arange(3, dtype=np.float32)})
        if HAS["polars"]:
            import datetime
            import polars as pl
            day = datetime.date(2024, 1, 1)
            ns["polars"] = pl.DataFrame({"i": [1, 2, 3], "n": [1, None, 3], "day": [day] * 3, "t": [datetime.datetime(2024, 1, 1)] * 3,
                                         "d": [datetime.timedelta(1)] * 3, "time": [datetime.time(1)] * 3})
        svc = Service(lambda: ns)
        for name in ns:
            view = call(svc, "open_view", {"path": [{"name": name}]})
            for c, info in enumerate(view["columns"]):
                if info["logical_type"] not in self.f.RANGE_TYPES:
                    continue
                full = 2 if info["name"] == "n" else 3
                for lo, hi, want in (("Infinity", None, 0), ("1e309", None, 0), (None, "-Infinity", 0), ("-Infinity", "Infinity", full), ("Infinity", "-Infinity", 0)):
                    with self.subTest(table=name, column=info["name"], lo=lo, hi=hi):
                        r = call(svc, "set_filter", {"view_id": view["view_id"], "filters": [{"col": c, "op": "range", "min": lo, "max": hi}]})
                        self.assertEqual(r["nrows_visible"], want)

    @unittest.skipUnless(HAS["numpy"], "numpy is not installed")
    def test_a_range_without_bounds_removes_nan(self):
        vals = [1.0, math.nan, math.inf, 2.0]
        tables = {"numpy": np.array(vals)[:, None]}
        if HAS["pandas"]:
            import pandas as pd
            tables["pandas"] = pd.DataFrame({"x": vals})
        if HAS["polars"]:
            import polars as pl
            tables["polars"] = pl.DataFrame({"x": vals})
        if HAS["pyarrow"]:
            import pyarrow as pa
            tables["pyarrow"] = pa.table({"x": pa.array(vals, from_pandas=False)})
        svc = Service(lambda: tables)
        for name in tables:
            for extra in ({}, {"min": None, "max": None}):
                with self.subTest(table=name, extra=extra):
                    vid = call(svc, "open_view", {"path": [{"name": name}]})["view_id"]
                    r = call(svc, "set_filter", {"view_id": vid, "filters": [dict({"col": 0, "op": "range"}, **extra)]})
                    self.assertEqual(visible_rows(svc, vid, r["nrows_visible"]), [0, 2, 3])


if __name__ == "__main__":
    unittest.main()
