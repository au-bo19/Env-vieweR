"""The sort, filter, search and profile engine.

1. Parity: `sf` as a pyarrow Table, a polars DataFrame and pandas frames (backed by Arrow, numpy + masked +
   object strings, pandas string dtypes) gives the same visible rows, through the real Service, as the
   pure-Python reference made from fixture.cell() (engine/pysort.py and filters.py_predicate, which pass
   the shared conformance cases in the REPL run with the standard library only).
2. Property tests with a seeded mix() generator (no Hypothesis): random columns of 0 to 5,000 rows (ties,
   NaN, missing, shared prefixes), and larger columns for the parallel paths: a sort is a permutation in
   order with ties by row. A filter is equal to a simple filter. A narrower filter is equal to a new evaluation.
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


# ---- operate the Service ---------------------------------------------------------------------------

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
        """More rows tie at the k-th key than MAX_CANDIDATES: with one key and the same tied values, the
        first screen is the rows before it and the first tied rows in row order. Strings that are equal only up
        to NULs at the end ("w", "w\\0") are not the same, so the full sort shows the first screen."""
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
        """Each chunk of the job waits a short time (the frame check of the agent is the hook)."""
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
            # the value of the budget was incorrect: no available_bytes (the grid shows "needs more memory than is available")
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


if __name__ == "__main__":
    unittest.main()
