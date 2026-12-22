"""Column profiles for the filter widgets. They describe the full table, not the filtered view. The view
keeps them for each column until the user runs a command (viewjobs.start_profile).

- range (numbers, dates, datetimes, durations, times): the minimum, the maximum, the missing count, and for
  floats the NaN count. 64-bit values as decimal strings, infinities as "Infinity" / "-Infinity".
- levels: categoricals (all levels in category order, with counts), booleans (false, true), strings
  (the distinct values with counts, sorted by code point. Above 1,000 distinct values, the first 1,000 that
  the profile found, `complete: false`). For object string columns above 5M rows, a sample of 1M rows
  (`complete: false`).
"""
from __future__ import annotations

import math
from typing import Any, Dict, List, Optional, Tuple

from ..errors import ProtoError, bad_request
from .columns import ArrowStr, CatCol, ECol, NumCol, ObjStr, PolarsStr, PyCol, np_mod, pc_mod, pl_mod
from .jobs import Job, spans

MAX_LEVELS = 1000
SAMPLE_OVER = 5_000_000
SAMPLE_ROWS = 1_000_000
CHUNK = 1 << 18
BIG = {"int64", "uint64", "datetime", "duration", "time"}
RANGE_TYPES = {"int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64", "float32", "float64",
               "date", "datetime", "duration", "time"}


def _bound(v: Any, big: bool) -> Any:
    if v is None:
        return None
    if isinstance(v, float):
        if math.isinf(v):
            return "Infinity" if v > 0 else "-Infinity"
        if v == 0:
            return 0
        if big:
            return str(int(v))
        return v
    v = int(v)
    return str(v) if big else v


def check(col: ECol, kind: Any) -> None:
    info = col.info
    lt = info.get("logical_type")
    if not info.get("filterable"):
        raise ProtoError("UNSUPPORTED", f"This column can't be profiled: {info.get('name')} holds mixed values.")
    if kind == "range":
        if lt not in RANGE_TYPES:
            raise bad_request(f"a range profile does not apply to {info.get('name')} ({lt})")
    elif kind == "levels":
        if lt not in ("string", "categorical", "bool"):
            raise bad_request(f"a levels profile does not apply to {info.get('name')} ({lt})")
    else:
        raise bad_request('kind must be "range" or "levels"')


def profile(job: Job, col: ECol, kind: str) -> Dict[str, Any]:
    if kind == "range":
        return _range(job, col)
    return _levels(job, col)


def _range(job: Job, col: ECol) -> Dict[str, Any]:
    lt = col.info.get("logical_type")
    big = lt in BIG
    flt = lt in ("float32", "float64")
    if isinstance(col, PyCol):
        lo = hi = None
        miss = nan = 0
        for i, v in enumerate(col.values):
            if i % CHUNK == 0:
                job.check()
            if v is None:
                miss += 1
            elif v != v:
                nan += 1
            else:
                if lo is None or v < lo:
                    lo = v
                if hi is None or v > hi:
                    hi = v
        out = {"kind": "range", "min": _bound(lo, big), "max": _bound(hi, big), "missing": miss}
        if flt:
            out["nan"] = nan
        return out
    np = np_mod()
    assert isinstance(col, NumCol)
    v = col.values
    fk = v.dtype.kind == "f"

    def one(span: Tuple[int, int]) -> Tuple[Any, Any, int, int]:
        a, b = span
        x = v[a:b]
        m = col.missing(slice(a, b))
        nm = int(m.sum()) if m is not None else 0
        if m is not None and nm:
            x = x[~m]
        nn = 0
        if fk:
            isn = np.isnan(x)
            nn = int(isn.sum())
            if nn:
                x = x[~isn]
        if len(x) == 0:
            return None, None, nm, nn
        return x.min(), x.max(), nm, nn

    parts = job.map(one, spans(col.n, CHUNK), "profile", col.n, lambda s: s[1] - s[0])
    los = [p[0] for p in parts if p[0] is not None]
    his = [p[1] for p in parts if p[1] is not None]
    lo = min(los).item() if los else None
    hi = max(his).item() if his else None
    if v.dtype.kind == "b":
        lo, hi = (int(lo) if lo is not None else None), (int(hi) if hi is not None else None)
    out = {"kind": "range", "min": _bound(lo, big), "max": _bound(hi, big), "missing": sum(p[2] for p in parts)}
    if flt:
        out["nan"] = sum(p[3] for p in parts)
    return out


def _sorted_levels(counts: Dict[str, int]) -> List[Dict[str, Any]]:
    return [{"value": k, "count": counts[k]} for k in sorted(counts)]  # the str order is the code point order


def _levels(job: Job, col: ECol) -> Dict[str, Any]:
    lt = col.info.get("logical_type")
    np = np_mod()
    if isinstance(col, CatCol):
        codes = col.values

        def one(span: Tuple[int, int]) -> Any:
            a, b = span
            return np.bincount(codes[a:b].astype(np.int64) + 1, minlength=len(col.levels) + 1)

        tot = sum(job.map(one, spans(col.n, CHUNK * 4), "profile", col.n, lambda s: s[1] - s[0]))
        if not hasattr(tot, "tolist"):
            tot = np.zeros(len(col.levels) + 1, np.int64)
        tot = tot.tolist()
        return {"kind": "levels", "levels": [{"value": lv, "count": int(tot[i + 1])} for i, lv in enumerate(col.levels)],
                "complete": True, "missing": int(tot[0])}
    if isinstance(col, PyCol):
        missing = 0
        if lt == "categorical":
            cnt = [0] * len(col.levels or [])
            for v in col.values:
                if v is None:
                    missing += 1
                else:
                    cnt[v] += 1
            return {"kind": "levels", "levels": [{"value": lv, "count": cnt[i]} for i, lv in enumerate(col.levels or [])], "complete": True, "missing": missing}
        if lt == "bool":
            n1 = sum(1 for v in col.values if v is not None and v)
            missing = sum(1 for v in col.values if v is None)
            return {"kind": "levels", "levels": [{"value": False, "count": col.n - n1 - missing}, {"value": True, "count": n1}], "complete": True, "missing": missing}
        counts: Dict[str, int] = {}
        for i, v in enumerate(col.values):
            if i % CHUNK == 0:
                job.check()
            if v is None:
                missing += 1
            elif v in counts:
                counts[v] += 1
            elif len(counts) >= MAX_LEVELS:
                return {"kind": "levels", "levels": [{"value": k} for k in counts], "complete": False, "missing": missing}
            else:
                counts[v] = 1
        return {"kind": "levels", "levels": _sorted_levels(counts), "complete": True, "missing": missing}
    if isinstance(col, NumCol):  # bool
        v = col.values

        def oneb(span: Tuple[int, int]) -> Tuple[int, int]:
            a, b = span
            m = col.missing(slice(a, b))
            x = v[a:b].astype(bool, copy=False)
            if m is not None:
                return int((x & ~m).sum()), int(m.sum())
            return int(x.sum()), 0

        parts = job.map(oneb, spans(col.n, CHUNK * 4), "profile", col.n, lambda s: s[1] - s[0])
        n1, miss = sum(p[0] for p in parts), sum(p[1] for p in parts)
        return {"kind": "levels", "levels": [{"value": False, "count": col.n - n1 - miss}, {"value": True, "count": n1}], "complete": True, "missing": miss}
    if isinstance(col, ArrowStr):
        pc = pc_mod()
        arr = col.arr
        counts = {}
        missing = 0
        for a, b in spans(col.n, CHUNK):
            job.check()
            job.set_progress(a, col.n, "profile")
            x = arr.slice(a, b - a)
            missing += x.null_count
            vc = pc.value_counts(x)
            vals = vc.field("values").to_pylist()
            cs = vc.field("counts").to_pylist()
            for k, c in zip(vals, cs):
                if k is None:
                    continue
                if k in counts:
                    counts[k] += c
                elif len(counts) >= MAX_LEVELS:
                    return {"kind": "levels", "levels": [{"value": k2} for k2 in counts], "complete": False, "missing": missing}
                else:
                    counts[k] = c
        return {"kind": "levels", "levels": _sorted_levels(counts), "complete": True, "missing": missing}
    if isinstance(col, PolarsStr):
        pl = pl_mod()
        s = col.s
        if str(s.dtype) not in ("String", "Utf8"):
            s = s.cast(pl.String)
        counts = {}
        missing = 0
        for a, b in spans(col.n, CHUNK):
            job.check()
            job.set_progress(a, col.n, "profile")
            x = s.slice(a, b - a)
            missing += x.null_count()
            vc = x.drop_nulls().value_counts()
            for k, c in zip(vc[vc.columns[0]].to_list(), vc[vc.columns[1]].to_list()):
                if k in counts:
                    counts[k] += c
                elif len(counts) >= MAX_LEVELS:
                    return {"kind": "levels", "levels": [{"value": k2} for k2 in counts], "complete": False, "missing": missing}
                else:
                    counts[k] = c
        return {"kind": "levels", "levels": _sorted_levels(counts), "complete": True, "missing": missing}
    if isinstance(col, ObjStr):
        from ..adapters._common import is_missing
        vals = col.values
        sampled = col.n > SAMPLE_OVER
        n = SAMPLE_ROWS if sampled else col.n
        counts = {}
        missing = 0
        for a, b in spans(n, 1 << 16):
            job.check()
            job.set_progress(a, n, "profile")
            for x in vals[a:b]:
                if type(x) is not str:
                    if is_missing(x):
                        missing += 1
                        continue
                    raise ProtoError("UNSUPPORTED", f"This column can't be profiled: {col.info.get('name')} holds mixed values.")
                if x in counts:
                    counts[x] += 1
                elif len(counts) >= MAX_LEVELS:
                    return {"kind": "levels", "levels": [{"value": k2} for k2 in counts], "complete": False, "missing": missing}
                else:
                    counts[x] = 1
        if sampled:
            return {"kind": "levels", "levels": [{"value": k} for k in sorted(counts)], "complete": False, "missing": missing}
        return {"kind": "levels", "levels": _sorted_levels(counts), "complete": True, "missing": missing}
    raise ProtoError("UNSUPPORTED", "This column can't be profiled.")
