"""Filters and global search.

All filters combine with AND, and with the search. The behavior (the reference engine,
protocol/conformance/session/reference-engine.ts):
- range: inclusive bounds (numbers, or decimal strings for 64-bit values and "Infinity"). NaN never
  matches. include_missing adds missing values.
- in: a set of values. null matches missing values. Categoricals match by level text.
- contains / starts_with / equals / regex on strings and categorical levels. Not case-sensitive unless
  case_sensitive is true. Missing values never match. Regular expressions use the dialect of the engine: RE2
  for Arrow, Rust regex for polars, Python `re` for other columns. An incorrect pattern is BAD_REQUEST.
- is_missing / not_missing (NaN is not missing). is_true / is_false.
- search: a row passes when a searchable column matches: strings and levels by substring. Numbers
  only when the full query is a number (integers must be equal, floats are rounded at the precision of the
  query). Dates and datetimes only for an ISO date (that day, in the zone of the column).

The result is a bit mask (1 bit for each row, LSB first) and the count of the rows that pass.
"""
from __future__ import annotations

import datetime
import math
import re
import sys
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from ..errors import ProtoError, bad_request, brief
from .columns import ArrowStr, CatCol, ECol, NumCol, ObjStr, PolarsStr, PyCol, np_mod, pa_mod, pc_mod, pl_mod
from .jobs import Job, spans

CHUNK = 1 << 16
ARROW_SLICE = 1 << 21    # pyarrow.compute calls on slices of 2M rows in threads (measured: 33 ms, against 211 ms)

RANGE_TYPES = {"int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64", "float32", "float64",
               "date", "datetime", "duration", "time"}
INT_TYPES = {"int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64"}
FLOAT_TYPES = {"float32", "float64"}
TEXT_OPS = ("contains", "starts_with", "equals", "regex")
NUMBER_RE = re.compile(r"^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$")
DATE_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
PER_SECOND = {"s": 1, "ms": 1000, "us": 1000000, "ns": 1000000000}

Pred = Callable[[Any], Any]  # rows (slice or index array) -> bool array


# ---- parsing -------------------------------------------------------------------------------------

def parse_number(x: Any) -> Optional[Any]:
    """A bound or a value for a numeric column: int (exact, any size), float, or None."""
    if type(x) is bool:
        return None
    if isinstance(x, int):
        return x
    if isinstance(x, float):
        return None if x != x else x
    if not isinstance(x, str):
        return None
    s = x.strip()
    if s in ("Infinity", "+Infinity"):
        return math.inf
    if s == "-Infinity":
        return -math.inf
    if re.fullmatch(r"[+-]?\d+", s):
        return int(s)
    if NUMBER_RE.match(s):
        return float(s)
    return None


class NumberQuery:
    __slots__ = ("q", "int", "half")

    def __init__(self, q: float, i: Optional[int], half: float) -> None:
        self.q, self.int, self.half = q, i, half


def parse_number_query(text: str) -> Optional[NumberQuery]:
    """`3.14` matches floats in [3.135, 3.145). Integers only when the query is an integer."""
    s = text.strip()
    if not NUMBER_RE.match(s):
        return None
    q = float(s)
    if math.isinf(q):
        return None
    m = re.search(r"[eE]([+-]?\d+)$", s)
    exp = int(m.group(1)) if m else 0
    mant = s[:m.start()] if m else s
    dot = mant.find(".")
    frac = 0 if dot < 0 else len(mant) - dot - 1
    d = max(0, frac - exp)
    if dot < 0 and not m:
        i: Optional[int] = int(s)
    elif q.is_integer() and abs(q) < 2.0 ** 63:
        i = int(q)
    else:
        i = None
    return NumberQuery(q, i, 0.5 / (10 ** d))


def parse_date_query(text: str) -> Optional[int]:
    m = DATE_RE.match(text.strip())
    if not m:
        return None
    try:
        d = datetime.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        return None
    return (d - datetime.date(1970, 1, 1)).days


def local_midnight(day: int, tz: Optional[str]) -> Optional[int]:
    """The UTC seconds of the local midnight at the start of day `day` in IANA zone tz (UTC when absent). Uses
    zoneinfo of the standard library, else the zone code of pandas or polars when the session loaded them. None
    when no zone database is available."""
    local = day * 86400
    if not tz or tz == "UTC":
        return local
    naive = datetime.datetime(1970, 1, 1) + datetime.timedelta(seconds=local)
    try:
        import zoneinfo  # the standard library, 3.9 and newer
        z = zoneinfo.ZoneInfo(tz)
        return int(naive.replace(tzinfo=z).timestamp())
    except BaseException:
        pass
    pd = sys.modules.get("pandas")
    if pd is not None:
        try:
            return int(pd.Timestamp(naive).tz_localize(tz, nonexistent="shift_forward", ambiguous=True).value // 10 ** 9)
        except BaseException:
            pass
    pl = pl_mod()
    if pl is not None:
        try:
            s = pl.Series([naive]).dt.replace_time_zone(tz, non_existent="null", ambiguous="earliest")
            v = s.dt.epoch("s")[0]
            if v is not None:
                return int(v)
        except BaseException:
            pass
    return None


# ---- validation ----------------------------------------------------------------------------------

def check_filters(infos: List[Dict[str, Any]], filters: Any, search: Any, regex_check: Callable[[int, str, bool], None]) -> None:
    """Validates the params against the columns. Raises BAD_REQUEST or UNSUPPORTED (as the reference does)."""
    if type(filters) is not list:
        raise bad_request("filters must be an array")
    if search is not None and (type(search) is not dict or type(search.get("text")) is not str):
        raise bad_request("search.text must be a string")
    for f in filters:
        if type(f) is not dict:
            raise bad_request("each filter must be an object")
        c = f.get("col")
        if type(c) is not int or not 0 <= c < len(infos):
            raise bad_request(f"no column {brief(c)}")
        info = infos[c]
        lt = info.get("logical_type")
        if not info.get("filterable"):
            raise ProtoError("UNSUPPORTED", f"This column can't be filtered: {info.get('name')} holds mixed values.")
        op = f.get("op")
        wrong = bad_request(f"a {brief(op, quote=False)} filter does not apply to {info.get('name')} ({lt})")
        if op == "range":
            if lt not in RANGE_TYPES:
                raise wrong
            for b in ("min", "max"):
                v = f.get(b)
                if v is not None and parse_number(v) is None:
                    raise bad_request("range bounds must be numbers or decimal strings")
        elif op == "in":
            if type(f.get("values")) is not list:
                raise bad_request("values must be an array")
            if lt not in RANGE_TYPES and lt not in ("string", "categorical", "bool"):
                raise wrong
        elif op in TEXT_OPS:
            if lt not in ("string", "categorical"):
                raise wrong
            if type(f.get("text")) is not str:
                raise bad_request("text must be a string")
            if op == "regex":
                regex_check(c, f["text"], f.get("case_sensitive") is True)
        elif op in ("is_missing", "not_missing"):
            pass
        elif op in ("is_true", "is_false"):
            if lt != "bool":
                raise wrong
        else:
            raise bad_request(f"unknown filter op {brief(op)}")


def invalid_regex(msg: str) -> ProtoError:
    msg = str(msg).strip().splitlines()[0] if str(msg).strip() else "invalid pattern"
    return ProtoError("BAD_REQUEST", f"Invalid regular expression: {msg}")


# ---- predicates per column ----------------------------------------------------------------------

def _text_match_py(op: str, text: str, cs: bool) -> Callable[[str], bool]:
    if op == "regex":
        try:
            rx = re.compile(text, 0 if cs else re.IGNORECASE)
        except re.error as e:
            raise invalid_regex(e) from None
        return lambda s: rx.search(s) is not None
    if cs:
        if op == "contains":
            return lambda s: text in s
        if op == "starts_with":
            return lambda s: s.startswith(text)
        return lambda s: s == text
    t = text.casefold()
    if op == "contains":
        return lambda s: t in s.casefold()
    if op == "starts_with":
        return lambda s: s.casefold().startswith(t)
    return lambda s: s.casefold() == t


def _level_lut(col: CatCol, match: Callable[[str], bool], missing: bool = False) -> Any:
    np = np_mod()
    lut = np.zeros(len(col.levels) + 1, bool)
    for i, s in enumerate(col.levels):
        lut[i] = match(s)
    lut[-1] = missing  # code -1
    return lut


def _lut_pred(col: CatCol, lut: Any) -> Pred:
    """lut[code], where code -1 (missing) reads the last slot (measured: 25 ms, against 233 ms for np.isin)."""
    def p(idx: Any) -> Any:
        return lut[col.values[idx]]
    return p


def _arrow_text(op: str, text: str, cs: bool) -> Callable[[Any], Any]:
    """A pyarrow.compute call for one Arrow slice -> bool numpy array (null -> False)."""
    pc = pc_mod()
    if op == "contains":
        f = lambda x: pc.match_substring(x, text, ignore_case=not cs)  # noqa: E731
    elif op == "starts_with":
        f = lambda x: pc.starts_with(x, text, ignore_case=not cs)  # noqa: E731
    elif op == "equals":
        if cs:
            f = lambda x: pc.equal(x, text)  # noqa: E731
        else:
            pat = "^" + re.escape(text) + "$"
            f = lambda x: pc.match_substring_regex(x, pat, ignore_case=True)  # noqa: E731
    else:
        f = lambda x: pc.match_substring_regex(x, text, ignore_case=not cs)  # noqa: E731
    return lambda x: f(x).fill_null(False).to_numpy(zero_copy_only=False)


def _polars_text(op: str, text: str, cs: bool) -> Callable[[Any], Any]:
    pl = pl_mod()
    flags = "" if cs else "(?i)"
    if op == "contains":
        f = (lambda s: s.str.contains(text, literal=True)) if cs else (lambda s: s.str.contains(flags + re.escape(text)))
    elif op == "starts_with":
        f = (lambda s: s.str.starts_with(text)) if cs else (lambda s: s.str.contains(flags + "^" + re.escape(text)))
    elif op == "equals":
        f = (lambda s: s == text) if cs else (lambda s: s.str.contains(flags + "^" + re.escape(text) + "$"))
    else:
        f = lambda s: s.str.contains(flags + text)  # noqa: E731

    def g(s: Any) -> Any:
        if not isinstance(s.dtype, pl.String) and str(s.dtype) not in ("String", "Utf8"):
            s = s.cast(pl.String)
        return f(s).fill_null(False).to_numpy()
    return g


class Plan:
    """The compiled filters and search: the engine evaluates `preds` for each chunk of rows and combines them with
    AND. `anyof` (the search) is combined with OR, then with AND."""

    def __init__(self) -> None:
        self.preds: List[Pred] = []
        self.anyof: Optional[List[Pred]] = None
        self.uses_arrow = False

    @property
    def empty(self) -> bool:
        return not self.preds and self.anyof is None


def _missing_pred(col: ECol, want_missing: bool) -> Pred:
    np = np_mod()
    if isinstance(col, NumCol):
        def p(idx: Any) -> Any:
            m = col.missing(idx)
            n = len(col.values[idx]) if not isinstance(idx, slice) else idx.stop - idx.start
            if m is None:
                m = np.zeros(n, bool)
            return m if want_missing else ~m
        return p
    if isinstance(col, ArrowStr):
        arr = col.arr

        def p(idx: Any) -> Any:
            x = arr.slice(idx.start, idx.stop - idx.start) if isinstance(idx, slice) else arr.take(idx)
            v = x.is_valid().to_numpy(zero_copy_only=False)
            return ~v if want_missing else v
        return p
    if isinstance(col, PolarsStr):
        def p(idx: Any) -> Any:
            s = col.s.slice(idx.start, idx.stop - idx.start) if isinstance(idx, slice) else col.s.gather(idx)
            return (s.is_null() if want_missing else s.is_not_null()).to_numpy()
        return p
    if isinstance(col, ObjStr):
        from ..adapters._common import is_missing
        vals = col.values

        def p(idx: Any) -> Any:
            xs = vals[idx]
            return np.fromiter((is_missing(x) == want_missing for x in xs), bool, len(xs))
        return p
    raise ProtoError("UNSUPPORTED", "This column can't be filtered.")


def compile_plan(cols: Dict[int, ECol], filters: List[Dict[str, Any]], search: Optional[Dict[str, Any]],
                 search_cols: Dict[int, ECol]) -> Plan:
    """Compiles a validated filter set for numpy columns. `cols` holds the filtered columns (strings
    already as ArrowStr, PolarsStr or ObjStr). `search_cols` holds all searchable columns."""
    np = np_mod()
    plan = Plan()
    for f in filters:
        col = cols[f["col"]]
        op = f["op"]
        info = col.info
        lt = info.get("logical_type")
        if op in ("is_missing", "not_missing"):
            plan.preds.append(_missing_pred(col, op == "is_missing"))
        elif op in ("is_true", "is_false"):
            want = op == "is_true"
            assert isinstance(col, NumCol)

            def p(idx: Any, col: NumCol = col, want: bool = want) -> Any:
                v = col.values[idx].astype(bool, copy=False)
                r = v if want else ~v
                m = col.missing(idx)
                return r & ~m if m is not None else r
            plan.preds.append(p)
        elif op == "range":
            plan.preds.append(_range_pred(col, f))
        elif op == "in":
            plan.preds.append(_in_pred(col, f))
        else:
            plan.preds.append(_text_pred(col, op, f["text"], f.get("case_sensitive") is True))
        if isinstance(col, (ArrowStr,)):
            plan.uses_arrow = True
    if search and search.get("text"):
        plan.anyof = _search_preds(search_cols, search["text"], search.get("case_sensitive") is True)
    return plan


def _range_pred(col: ECol, f: Dict[str, Any]) -> Pred:
    np = np_mod()
    assert isinstance(col, NumCol)
    lo = parse_number(f.get("min")) if f.get("min") is not None else None
    hi = parse_number(f.get("max")) if f.get("max") is not None else None
    v = col.values
    kind = v.dtype.kind
    if kind in "iu":
        info = np.iinfo(v.dtype)
        # Integer columns: round float bounds inward, and limit them to the dtype (no overflow in comparisons).
        if lo is not None:
            lo = -math.inf if lo == -math.inf else (math.inf if lo == math.inf else math.ceil(lo))
        if hi is not None:
            hi = math.inf if hi == math.inf else (-math.inf if hi == -math.inf else math.floor(hi))
        empty = (lo is not None and lo > info.max) or (hi is not None and hi < info.min)
        lo = None if lo is None or lo <= info.min else int(lo)
        hi = None if hi is None or hi >= info.max else int(hi)
    else:
        empty = False
    with_missing = f.get("include_missing") is True

    def p(idx: Any) -> Any:
        x = v[idx]
        if empty:
            r = np.zeros(len(x), bool)
        else:
            r = np.ones(len(x), bool)
            if lo is not None:
                r &= x >= lo
            if hi is not None:
                r &= x <= hi
        m = col.missing(idx)
        if m is not None:
            r = (r | m) if with_missing else (r & ~m)
        return r
    return p


def _in_pred(col: ECol, f: Dict[str, Any]) -> Pred:
    np = np_mod()
    values = f["values"]
    with_missing = any(x is None for x in values)
    if isinstance(col, CatCol):
        want = set(x for x in values if isinstance(x, str))
        return _lut_pred(col, _level_lut(col, lambda s: s in want, with_missing))
    if isinstance(col, NumCol):
        v = col.values
        if v.dtype.kind == "b":
            wt, wf = True in [x for x in values if type(x) is bool], False in [x for x in values if type(x) is bool]

            def pb(idx: Any) -> Any:
                x = v[idx].astype(bool, copy=False)
                r = (x & wt) | (~x & wf)
                m = col.missing(idx)
                return (r | m) if (m is not None and with_missing) else (r & ~m if m is not None else r)
            return pb
        nums = [parse_number(x) for x in values if x is not None]
        nums = [x for x in nums if x is not None]
        if v.dtype.kind in "iu":
            info = np.iinfo(v.dtype)
            wanted = np.array(sorted({int(x) for x in nums if (isinstance(x, int) or (isinstance(x, float) and x.is_integer())) and info.min <= x <= info.max}), dtype=v.dtype)
        else:
            wanted = np.array([float(x) for x in nums], dtype=np.float64)

        def p(idx: Any) -> Any:
            x = v[idx]
            r = np.isin(x, wanted) if len(wanted) else np.zeros(len(x), bool)
            m = col.missing(idx)
            if m is not None:
                r = (r | m) if with_missing else (r & ~m)
            return r
        return p
    strs = [x for x in values if isinstance(x, str)]
    if isinstance(col, ArrowStr):
        pa, pc = pa_mod(), pc_mod()
        vs = pa.array(strs, type=col.arr.type)

        def pa_(x: Any) -> Any:
            r = pc.is_in(x, value_set=vs, skip_nulls=True).fill_null(False).to_numpy(zero_copy_only=False)
            if with_missing and x.null_count:
                r |= ~x.is_valid().to_numpy(zero_copy_only=False)
            return r
        return _arrow_pred(col, pa_)
    if isinstance(col, PolarsStr):
        pl = pl_mod()

        def pp(s: Any) -> Any:
            if str(s.dtype) not in ("String", "Utf8"):
                s = s.cast(pl.String)
            r = s.is_in(strs).fill_null(False).to_numpy()
            if with_missing:
                r |= s.is_null().to_numpy()
            return r
        return _polars_pred(col, pp)
    raise ProtoError("UNSUPPORTED", "This column can't be filtered.")


def _text_pred(col: ECol, op: str, text: str, cs: bool) -> Pred:
    if isinstance(col, CatCol):
        return _lut_pred(col, _level_lut(col, _text_match_py(op, text, cs)))
    if isinstance(col, ArrowStr):
        return _arrow_pred(col, _arrow_text(op, text, cs))
    if isinstance(col, PolarsStr):
        return _polars_pred(col, _polars_text(op, text, cs))
    if isinstance(col, ObjStr):
        np = np_mod()
        m = _text_match_py(op, text, cs)
        vals = col.values

        def p(idx: Any) -> Any:
            xs = vals[idx]
            return np.fromiter((type(x) is str and m(x) for x in xs), bool, len(xs))
        p.slow = True  # type: ignore[attr-defined]  # Python row by row: small chunks, so that a cancel stays fast
        return p
    raise ProtoError("UNSUPPORTED", "This column can't be filtered.")


def _arrow_pred(col: ArrowStr, f: Callable[[Any], Any]) -> Pred:
    arr = col.arr

    def p(idx: Any) -> Any:
        x = arr.slice(idx.start, idx.stop - idx.start) if isinstance(idx, slice) else arr.take(idx)
        return f(x)
    p.arrow = True  # type: ignore[attr-defined]
    return p


def _polars_pred(col: PolarsStr, f: Callable[[Any], Any]) -> Pred:
    def p(idx: Any) -> Any:
        s = col.s.slice(idx.start, idx.stop - idx.start) if isinstance(idx, slice) else col.s.gather(idx)
        return f(s)
    p.whole = True  # type: ignore[attr-defined]
    return p


def _search_preds(cols: Dict[int, ECol], text: str, cs: bool) -> List[Pred]:
    np = np_mod()
    out: List[Pred] = []
    num = parse_number_query(text)
    day = parse_date_query(text)
    for c, col in sorted(cols.items()):
        lt = col.info.get("logical_type")
        if lt in ("string", "categorical"):
            out.append(_text_pred(col, "contains", text, cs))
        elif num is not None and lt in INT_TYPES and isinstance(col, NumCol):
            if num.int is None:
                continue
            v = col.values
            ii = np.iinfo(v.dtype)
            if not ii.min <= num.int <= ii.max:
                continue
            want = num.int
            out.append(lambda idx, v=v, want=want, col=col: _and_present(col, idx, v[idx] == want))
        elif num is not None and lt in FLOAT_TYPES and isinstance(col, NumCol):
            lo, hi = num.q - num.half, num.q + num.half
            out.append(lambda idx, v=col.values, lo=lo, hi=hi, col=col: _and_present(col, idx, (v[idx] >= lo) & (v[idx] < hi)))
        elif day is not None and lt == "date" and isinstance(col, NumCol):
            out.append(lambda idx, v=col.values, day=day, col=col: _and_present(col, idx, v[idx] == day))
        elif day is not None and lt == "datetime" and isinstance(col, NumCol):
            per = PER_SECOND.get(col.info.get("unit") or "ns", 10 ** 9)
            a, b = local_midnight(day, col.info.get("tz")), local_midnight(day + 1, col.info.get("tz"))
            if a is None or b is None:
                continue
            out.append(lambda idx, v=col.values, s=a * per, e=b * per, col=col: _and_present(col, idx, (v[idx] >= s) & (v[idx] < e)))
    return out


def _and_present(col: NumCol, idx: Any, r: Any) -> Any:
    m = col.missing(idx)
    return r & ~m if m is not None else r


# ---- evaluation ----------------------------------------------------------------------------------

def evaluate(job: Job, plan: Plan, n: int, rows: Any = None, phase: str = "filter") -> Tuple[Any, int]:
    """(bit mask over all n rows, count of the rows that pass). With `rows` (a narrower filter), the engine
    evaluates only those rows (ascending row numbers). The other rows do not pass."""
    np = np_mod()
    mask = np.zeros((n + 7) >> 3, np.uint8)
    m = n if rows is None else len(rows)
    allp = plan.preds + (plan.anyof or [])
    whole = any(getattr(p, "whole", False) for p in allp)
    arrowish = any(getattr(p, "arrow", False) for p in allp)
    slow = any(getattr(p, "slow", False) for p in allp)
    # polars runs on its own threads: one call for each filter over all rows. Arrow on slices of 2M rows.
    # Python row by row in small chunks.
    size = 64 if slow else m if whole else (ARROW_SLICE if arrowish else CHUNK * 4)
    size = max(8, (size + 7) & ~7)

    def one(span: Tuple[int, int]) -> int:
        a, b = span
        idx = slice(a, b) if rows is None else rows[a:b]
        r: Any = None
        for p in plan.preds:
            x = p(idx)
            r = x if r is None else (r & x)
            if not r.any():
                break
        if plan.anyof is not None and (r is None or r.any()):
            s = None
            for p in plan.anyof:
                x = p(idx)
                s = x if s is None else (s | x)
            if s is None:
                s = np.zeros(b - a, bool)
            r = s if r is None else (r & s)
        if r is None:
            r = np.ones(b - a, bool)
        if rows is None:
            mask[a >> 3:(b + 7) >> 3] = np.packbits(r, bitorder="little")
        else:
            hit = np.asarray(idx)[r]
            np.bitwise_or.at(mask, hit >> 3, (np.uint8(1) << (hit & 7).astype(np.uint8)))
        return int(r.sum())

    if rows is not None:
        # A narrower filter writes bits of random bytes: the ascending rows and the byte-aligned spans make sure
        # that only one task at a time writes to each byte range
        spans_ = _aligned_spans(rows, size)
    else:
        spans_ = spans(m, size)
    counts = job.map(one, spans_, phase, m, lambda s: s[1] - s[0])
    return mask, int(sum(counts))


def _aligned_spans(rows: Any, size: int) -> List[Tuple[int, int]]:
    """The spans of `rows` (ascending), cut where the byte of the mask changes, so that no two tasks share a byte."""
    np = np_mod()
    out = []
    m = len(rows)
    a = 0
    while a < m:
        b = min(m, a + size)
        while b < m and (int(rows[b]) >> 3) == (int(rows[b - 1]) >> 3):
            b += 1
        out.append((a, b))
        a = b
    return out


def mask_bits(mask: Any, rows: Any) -> Any:
    """The bit of the mask for each row number in `rows`."""
    np = np_mod()
    r = np.asarray(rows)
    return ((mask[r >> 3] >> (r & 7).astype(np.uint8)) & 1).astype(bool)


def visible_rows(job: Job, mask: Any, count: int, perm: Any, n: int) -> Any:
    """The rows that pass, in sort order (perm) or in row order: int32 (int64 above 2^31 rows)."""
    np = np_mod()
    dt = np.int32 if n < 2 ** 31 else np.int64
    out = np.empty(count, dt)
    if perm is None:
        def part(span: Tuple[int, int]) -> Any:
            a, b = span
            bits = np.unpackbits(mask[a >> 3:(b + 7) >> 3], bitorder="little")[: b - a].astype(bool)
            return (np.flatnonzero(bits) + a).astype(dt)
        parts = job.map(part, spans(n, CHUNK * 8))
    else:
        def part(span: Tuple[int, int]) -> Any:
            a, b = span
            p = perm[a:b]
            return p[mask_bits(mask, p)].astype(dt, copy=False)
        parts = job.map(part, spans(len(perm), CHUNK * 8))
    o = 0
    for p in parts:
        out[o:o + len(p)] = p
        o += len(p)
    return out


def rows_of_mask(job: Job, mask: Any, count: int, n: int) -> Any:
    """The rows that pass, ascending."""
    return visible_rows(job, mask, count, None, n)


# ---- narrower filters -------------------------------------------------------------------------------

def narrows(old_f: List[Dict[str, Any]], old_s: Optional[Dict[str, Any]], new_f: List[Dict[str, Any]], new_s: Optional[Dict[str, Any]]) -> bool:
    """True when the new filter set can only remove rows that the old set kept. Then the engine evaluates it
    only over the current visible rows. A longer search text finds fewer strings, but not fewer numbers or
    dates, which match by value ("31" finds the number 31, "3" does not)."""
    if not old_f and not (old_s and old_s.get("text")):
        return False
    ot = (old_s or {}).get("text") or ""
    nt = (new_s or {}).get("text") or ""
    if ot:
        if (old_s or {}).get("case_sensitive") is True and (new_s or {}).get("case_sensitive") is not True:
            return False  # the matches without case are a superset of the matches with case
        if ot not in nt:
            return False
        values = _value_query(nt)
        if values != (None, None) and values != _value_query(ot):
            return False
    for f in old_f:
        if not any(_tighter(g, f) for g in new_f):
            return False
    return True


def _value_query(text: str) -> Tuple[Any, Any]:
    """What a search text finds in the columns that match by value (numbers and dates), from the parsers of the
    search. (None, None) when it finds only text."""
    num = parse_number_query(text)
    return None if num is None else (num.q, num.int, num.half), parse_date_query(text)


def _tighter(g: Dict[str, Any], f: Dict[str, Any]) -> bool:
    if g.get("col") != f.get("col"):
        return False
    if repr(g) == repr(f):  # not ==: in Python, 0 == False, but they are different values for a filter
        return True
    op = f.get("op")
    if g.get("op") != op:
        return False
    if op == "range":
        if f.get("include_missing") is not True and g.get("include_missing") is True:
            return False
        flo, fhi = parse_number(f["min"]) if f.get("min") is not None else None, parse_number(f["max"]) if f.get("max") is not None else None
        glo, ghi = parse_number(g["min"]) if g.get("min") is not None else None, parse_number(g["max"]) if g.get("max") is not None else None
        if flo is not None and (glo is None or glo < flo):
            return False
        if fhi is not None and (ghi is None or ghi > fhi):
            return False
        return True
    if op in ("contains", "starts_with"):
        if (f.get("case_sensitive") is True) != (g.get("case_sensitive") is True):
            return False
        a, b = f.get("text", ""), g.get("text", "")
        return (a in b) if op == "contains" else b.startswith(a)
    if op == "in":
        try:
            return set(map(repr, g.get("values", []))) <= set(map(repr, f.get("values", [])))
        except BaseException:
            return False
    return False


# ---- without numpy ---------------------------------------------------------------------------------

def py_predicate(cols: Dict[int, PyCol], filters: List[Dict[str, Any]], search: Optional[Dict[str, Any]], search_cols: Dict[int, PyCol]) -> Callable[[int], bool]:
    """The same behavior for PyCol columns, one row at a time."""
    preds: List[Callable[[int], bool]] = []
    for f in filters:
        col = cols[f["col"]]
        vals = col.values
        op = f["op"]
        lt = col.info.get("logical_type")
        if op == "is_missing":
            preds.append(lambda r, vals=vals: vals[r] is None)
        elif op == "not_missing":
            preds.append(lambda r, vals=vals: vals[r] is not None)
        elif op in ("is_true", "is_false"):
            want = op == "is_true"
            preds.append(lambda r, vals=vals, want=want: vals[r] is not None and bool(vals[r]) == want)
        elif op == "range":
            lo = parse_number(f.get("min")) if f.get("min") is not None else None
            hi = parse_number(f.get("max")) if f.get("max") is not None else None
            wm = f.get("include_missing") is True

            def pr(r: int, vals: Any = vals, lo: Any = lo, hi: Any = hi, wm: bool = wm) -> bool:
                v = vals[r]
                if v is None:
                    return wm
                if v != v:
                    return False
                return (lo is None or v >= lo) and (hi is None or v <= hi)
            preds.append(pr)
        elif op == "in":
            values = f["values"]
            wm = any(x is None for x in values)
            if lt == "categorical":
                lv = col.levels or []
                want = set(x for x in values if isinstance(x, str))
                ok = [s in want for s in lv]
                preds.append(lambda r, vals=vals, ok=ok, wm=wm: wm if vals[r] is None else ok[vals[r]])
            elif lt == "string":
                want = set(x for x in values if isinstance(x, str))
                preds.append(lambda r, vals=vals, want=want, wm=wm: wm if vals[r] is None else vals[r] in want)
            elif lt == "bool":
                want = set(x for x in values if type(x) is bool)
                preds.append(lambda r, vals=vals, want=want, wm=wm: wm if vals[r] is None else bool(vals[r]) in want)
            else:
                nums = [parse_number(x) for x in values if x is not None]
                want = set(x for x in nums if x is not None)
                preds.append(lambda r, vals=vals, want=want, wm=wm: wm if vals[r] is None else (vals[r] in want))
        else:
            m = _text_match_py(op, f["text"], f.get("case_sensitive") is True)
            if lt == "categorical":
                ok = [m(s) for s in (col.levels or [])]
                preds.append(lambda r, vals=vals, ok=ok: vals[r] is not None and ok[vals[r]])
            else:
                preds.append(lambda r, vals=vals, m=m: vals[r] is not None and m(vals[r]))
    if search and search.get("text"):
        text = search["text"]
        cs = search.get("case_sensitive") is True
        num = parse_number_query(text)
        day = parse_date_query(text)
        alts: List[Callable[[int], bool]] = []
        for c, col in sorted(search_cols.items()):
            vals = col.values
            lt = col.info.get("logical_type")
            if lt == "string":
                m = _text_match_py("contains", text, cs)
                alts.append(lambda r, vals=vals, m=m: vals[r] is not None and m(vals[r]))
            elif lt == "categorical":
                m = _text_match_py("contains", text, cs)
                ok = [m(s) for s in (col.levels or [])]
                alts.append(lambda r, vals=vals, ok=ok: vals[r] is not None and ok[vals[r]])
            elif num is not None and lt in INT_TYPES:
                if num.int is not None:
                    alts.append(lambda r, vals=vals, w=num.int: vals[r] is not None and vals[r] == w)
            elif num is not None and lt in FLOAT_TYPES:
                lo, hi = num.q - num.half, num.q + num.half
                alts.append(lambda r, vals=vals, lo=lo, hi=hi: vals[r] is not None and lo <= vals[r] < hi)
            elif day is not None and lt == "date":
                alts.append(lambda r, vals=vals, d=day: vals[r] == d)
            elif day is not None and lt == "datetime":
                per = PER_SECOND.get(col.info.get("unit") or "ns", 10 ** 9)
                a, b = local_midnight(day, col.info.get("tz")), local_midnight(day + 1, col.info.get("tz"))
                if a is not None and b is not None:
                    alts.append(lambda r, vals=vals, s=a * per, e=b * per: vals[r] is not None and s <= vals[r] < e)
        preds.append(lambda r: any(a(r) for a in alts))
    return lambda r: all(p(r) for p in preds)
