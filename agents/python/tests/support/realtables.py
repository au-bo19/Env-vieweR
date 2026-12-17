"""Real pandas, polars, pyarrow and numpy tables with the standard-v1 cells (fixture.cell), made with vectorized
numpy (and pyarrow compute for strings when it is available), so that 30M rows take seconds. The adapter
parity tests (small tables), bench/python_agent.py and `npm run conformance:py:real` (30M x 30) use them.
"""

from __future__ import annotations

import datetime
import sys
from typing import Any, Dict, List, Tuple

import numpy as np

import fixture
from fixture import CATEGORIES, CYCLE, SYL, TZ, WORDS


def mix(a: Any, b: Any) -> Any:
    """fixture.mix over uint32 arrays (wrapping arithmetic)."""
    a = np.asarray(a).astype(np.uint32)
    b = np.asarray(b).astype(np.uint32)
    with np.errstate(over="ignore"):
        h = (a ^ np.uint32(0x9E3779B9)) * np.uint32(0x85EBCA6B)
        h ^= (b + np.uint32(0x632BE5AB)) * np.uint32(0xC2B2AE35)
        h ^= h >> np.uint32(16)
        h *= np.uint32(0x7FEB352D)
        h ^= h >> np.uint32(15)
        h *= np.uint32(0x846CA68B)
        h ^= h >> np.uint32(16)
    return h


_POW10 = np.array([10.0 ** k for k in range(9)])


def kinds(ncols: int) -> List[str]:
    return ["id"] + [CYCLE[(c - 1) % len(CYCLE)] for c in range(1, ncols)]


def names(ncols: int) -> List[str]:
    return ["id" if c == 0 else f"{k}_{c}" for c, k in enumerate(kinds(ncols))]


class Col:
    """One generated column: numpy values and `present` (None when no value is missing)."""

    def __init__(self, kind: str, values: Any, present: Any = None) -> None:
        self.kind = kind
        self.values = values
        self.present = present


def _hi_strings(r: Any, c: int, pa: Any) -> Any:
    """str_hi as a pyarrow StringArray (vectorized), or a list of str without pyarrow."""
    x = mix(r, c)
    n = 1 + (x % 6)
    long = mix(r, c + 1000) % 97 == 0
    missing = mix(r, c + 2000) % 33 == 0
    if pa is None:
        return [None if missing[i] else fixture.hi_string(int(r[i]), c) for i in range(len(r))]
    import pyarrow.compute as pc
    syl = pa.array(SYL)
    parts = []
    for k in range(6):
        idx = pa.array((x % len(SYL)).astype(np.int32), mask=np.asarray(k >= n))
        parts.append(pc.take(syl, idx))
        x = mix(x, k + 1)
    s = pc.binary_join_element_wise(*parts, "", null_handling="skip")
    # Repeat element by element (60 or 1): a repeat of all strings 60 times would overflow an array of 30M rows.
    s = pc.binary_repeat(s, pa.array(np.where(long, 60, 1).astype(np.int64)))
    return pc.if_else(pa.array(missing), pa.scalar(None, pa.string()), s)


def generate(nrows: int, ncols: int, seed: int = 0, with_strings: bool = True) -> List[Col]:
    pa = sys.modules.get("pyarrow")
    r = np.arange(nrows, dtype=np.int64)
    cols: List[Col] = []
    for c, kind in enumerate(kinds(ncols)):
        hc = c + seed
        h = mix(r, hc) if kind != "id" else None
        if kind == "id":
            cols.append(Col(kind, r))
        elif kind == "f64":
            v = (h / 4294967296 - 0.5) * _POW10[h % 9]
            v[h % 37 == 0] = np.nan
            cols.append(Col(kind, v))
        elif kind == "str_hi":
            cols.append(Col(kind, _hi_strings(r, hc, pa) if with_strings else None))
        elif kind == "i64":
            cols.append(Col(kind, h.astype(np.int64) * 2147483647 - 4611686018427387904))
        elif kind == "dt_tz":
            cols.append(Col(kind, 1_500_000_000_000_000_000 + h.astype(np.int64) * 100_000_000))
        elif kind == "cat":
            codes = (h % len(CATEGORIES)).astype(np.int8)
            codes[mix(r, hc + 3000) % 20 == 0] = -1
            cols.append(Col(kind, codes))
        elif kind == "bool":
            cols.append(Col(kind, (h & 1) == 1))
        elif kind == "i64_null":
            cols.append(Col(kind, (h % 2000001).astype(np.int64) - 1000000, ~(mix(r, hc + 4000) % 20 == 0)))
        elif kind == "date":
            cols.append(Col(kind, (10957 + h % 9000).astype(np.int32)))
        elif kind == "str_lo":
            codes = (h % len(WORDS)).astype(np.int8)
            codes[mix(r, hc + 5000) % 20 == 0] = -1
            cols.append(Col(kind, codes))
        elif kind == "i32":
            cols.append(Col(kind, h.view(np.int32)))
    return cols


def _strings_from_codes(codes: Any, levels: List[str], pa: Any) -> Any:
    if pa is None:
        lv = np.array(levels, dtype=object)
        out = lv[np.maximum(codes, 0)]
        out[codes < 0] = None
        return list(out)
    d = pa.DictionaryArray.from_arrays(pa.array(codes.astype(np.int32), mask=codes < 0), pa.array(levels))
    return d.cast(pa.string())


# ---- builders -----------------------------------------------------------------------------------

def pandas_frame(nrows: int, ncols: int, strings: str = "default", seed: int = 0) -> Any:
    """strings:
    - "default": the inference of pandas from Python str (pandas 3: str. pandas 2: object). Slow at 30M rows.
    - "str_pyarrow": StringDtype("pyarrow", na_value=nan), the default `str` of pandas 3 with pyarrow.
    - "arrow": ArrowDtype(string).
    - "object": object dtype."""
    import pandas as pd
    pa = sys.modules.get("pyarrow")
    data: Dict[str, Any] = {}
    for name, col in zip(names(ncols), generate(nrows, ncols, seed)):
        k = col.kind
        if k in ("str_hi", "str_lo"):
            vals = col.values if k == "str_hi" else _strings_from_codes(col.values, WORDS, pa)
            if strings == "arrow":
                data[name] = pd.Series(pd.arrays.ArrowExtensionArray(vals))
            elif strings == "str_pyarrow":
                data[name] = pd.Series(pd.array(vals, dtype=pd.StringDtype("pyarrow", na_value=np.nan)))
            else:
                lst = vals if isinstance(vals, list) else vals.to_pylist()
                data[name] = pd.Series(lst, dtype=object) if strings == "object" else pd.Series(lst)
        elif k == "dt_tz":
            data[name] = pd.Series(pd.DatetimeIndex(col.values.view("M8[ns]"), tz="UTC").tz_convert(TZ))
        elif k == "cat":
            data[name] = pd.Categorical.from_codes(col.values, CATEGORIES)
        elif k == "i64_null":
            data[name] = pd.arrays.IntegerArray(col.values, ~col.present)
        elif k == "date":
            if pa is not None:
                data[name] = pd.Series(pd.arrays.ArrowExtensionArray(pa.array(col.values, pa.date32())))
            else:
                epoch = datetime.date(1970, 1, 1)
                data[name] = pd.Series([epoch + datetime.timedelta(days=int(d)) for d in col.values], dtype=object)
        else:
            data[name] = col.values
    return pd.DataFrame(data)


def polars_frame(nrows: int, ncols: int, categorical: str = "enum", seed: int = 0) -> Any:
    """categorical: "enum" (pl.Enum, dict32) or "categorical" (pl.Categorical, text)."""
    import polars as pl
    pa = sys.modules.get("pyarrow")
    series = []
    for name, col in zip(names(ncols), generate(nrows, ncols, seed)):
        k = col.kind
        if k in ("str_hi", "str_lo"):
            vals = col.values if k == "str_hi" else _strings_from_codes(col.values, WORDS, pa)
            s = pl.Series(name, vals) if isinstance(vals, list) else pl.from_arrow(vals).alias(name)
        elif k == "cat":
            vals = _strings_from_codes(col.values, CATEGORIES, pa)
            s = (pl.Series(name, vals) if isinstance(vals, list) else pl.from_arrow(vals).alias(name))
            s = s.cast(pl.Enum(CATEGORIES)) if categorical == "enum" else s.cast(pl.Categorical)
        elif k == "dt_tz":
            s = pl.Series(name, col.values).cast(pl.Datetime("ns")).dt.replace_time_zone("UTC").dt.convert_time_zone(TZ)
        elif k == "i64_null":
            s = pl.Series(name, col.values)
            s = pl.select(pl.when(pl.lit(pl.Series(col.present))).then(pl.lit(s))).to_series().alias(name)
        elif k == "date":
            s = pl.Series(name, col.values).cast(pl.Date)
        else:
            s = pl.Series(name, col.values)
        series.append(s)
    return pl.DataFrame(series)


def arrow_table(nrows: int, ncols: int, seed: int = 0) -> Any:
    import pyarrow as pa
    arrays, ns = [], names(ncols)
    for col in generate(nrows, ncols, seed):
        k = col.kind
        if k == "str_hi":
            arrays.append(col.values)
        elif k == "str_lo":
            arrays.append(_strings_from_codes(col.values, WORDS, pa))
        elif k == "cat":
            arrays.append(pa.DictionaryArray.from_arrays(pa.array(col.values.astype(np.int32), mask=col.values < 0), pa.array(CATEGORIES)))
        elif k == "dt_tz":
            arrays.append(pa.array(col.values, pa.timestamp("ns", tz=TZ)))
        elif k == "i64_null":
            arrays.append(pa.array(col.values, mask=~col.present))
        elif k == "date":
            arrays.append(pa.array(col.values, pa.date32()))
        else:
            arrays.append(pa.array(col.values))
    return pa.table(arrays, names=ns)


# ---- expected values --------------------------------------------------------------------------

def cut(s: str, limit: int = 512) -> str:
    b = s.encode()
    if len(b) <= limit:
        return s
    end = limit
    while end > 0 and (b[end] & 0xC0) == 0x80:
        end -= 1
    return b[:end].decode()


def expected(kind: str, r: int, c: int, encoding: str) -> Tuple[Any, bool]:
    """(the decoded value that a page must hold, and if the page must flag it as truncated)."""
    v = fixture.cell(kind, r, c)
    if v is None:
        return None, False
    if kind == "cat":
        return CATEGORIES[v], False
    if kind == "date" and encoding == "utf8":
        return (datetime.date(1970, 1, 1) + datetime.timedelta(days=v)).isoformat(), False
    if kind in ("str_hi", "str_lo"):
        return cut(v), len(v.encode()) > 512
    return v, False
