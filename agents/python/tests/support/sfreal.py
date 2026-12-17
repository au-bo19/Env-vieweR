"""The `sf` fixture (fixture.SF_*) as real tables, for the engine tests: a pyarrow Table, a polars
DataFrame, and pandas DataFrames with columns backed by Arrow or by numpy/object. Column 11 (mixed objects)
is not included: these libraries cannot hold it. Each builder returns (table, column kinds).

pandas has no date type: its native frame holds `d` as Arrow date32 when pyarrow is available, else it removes it.
"""
from __future__ import annotations

import sys
from typing import Any, List, Tuple

import fixture
from fixture import CATEGORIES_SF, SF_KINDS, SF_NAMES, SF_ROWS, SF_SEED, TZ, cell

KINDS = SF_KINDS[:11]
NAMES = SF_NAMES[:11]


def values(c: int, n: int = SF_ROWS) -> List[Any]:
    return [cell(SF_KINDS[c], r, c + SF_SEED) for r in range(n)]


def arrow_table(n: int = SF_ROWS) -> Any:
    import pyarrow as pa
    cols = []
    for c, kind in enumerate(KINDS):
        v = values(c, n)
        if kind in ("id", "i64x", "g10"):
            a = pa.array(v, pa.int64())
        elif kind == "f64n":
            a = pa.array(v, pa.float64())  # None -> null, NaN stays NaN
        elif kind == "i32n":
            a = pa.array(v, pa.int32())
        elif kind in ("str_sf", "str_lo2"):
            a = pa.array(v, pa.string())
        elif kind == "cat2":
            a = pa.DictionaryArray.from_arrays(pa.array(v, pa.int8()), pa.array(CATEGORIES_SF))
        elif kind == "bool":
            a = pa.array(v, pa.bool_())
        elif kind == "date":
            a = pa.array(v, pa.int32()).cast(pa.date32())
        elif kind == "dt_tz":
            a = pa.array(v, pa.int64()).cast(pa.timestamp("ns", tz=TZ))
        else:
            raise ValueError(kind)
        cols.append(a)
    return pa.table(cols, names=NAMES)


def polars_frame(n: int = SF_ROWS) -> Any:
    import polars as pl
    cols = {}
    for c, kind in enumerate(KINDS):
        v = values(c, n)
        name = NAMES[c]
        if kind in ("id", "i64x", "g10"):
            cols[name] = pl.Series(name, v, dtype=pl.Int64)
        elif kind == "f64n":
            cols[name] = pl.Series(name, v, dtype=pl.Float64, nan_to_null=False)
        elif kind == "i32n":
            cols[name] = pl.Series(name, v, dtype=pl.Int32)
        elif kind in ("str_sf", "str_lo2"):
            cols[name] = pl.Series(name, v, dtype=pl.String)
        elif kind == "cat2":
            cols[name] = pl.Series(name, [None if x is None else CATEGORIES_SF[x] for x in v], dtype=pl.Enum(CATEGORIES_SF))
        elif kind == "bool":
            cols[name] = pl.Series(name, v, dtype=pl.Boolean)
        elif kind == "date":
            cols[name] = pl.Series(name, v, dtype=pl.Int32).cast(pl.Date)
        elif kind == "dt_tz":
            cols[name] = pl.Series(name, v, dtype=pl.Int64).cast(pl.Datetime("ns", "UTC")).dt.convert_time_zone(TZ)
    return pl.DataFrame(cols)


def pandas_arrow(n: int = SF_ROWS) -> Any:
    """All columns backed by Arrow (pd.ArrowDtype)."""
    import pandas as pd
    return arrow_table(n).to_pandas(types_mapper=pd.ArrowDtype)


def pandas_native(n: int = SF_ROWS, strings: str = "object") -> Tuple[Any, List[int]]:
    """numpy, masked, categorical and tz-aware columns. Strings as `strings` ("object" or a pandas
    string dtype). Returns (frame, the sf column of each frame column)."""
    import numpy as np
    import pandas as pd
    cols = {}
    which = []
    for c, kind in enumerate(KINDS):
        v = values(c, n)
        name = NAMES[c]
        if kind in ("id", "i64x", "g10"):
            cols[name] = np.array(v, dtype=np.int64)
        elif kind == "f64n":
            data = np.array([0.0 if x is None else x for x in v], dtype=np.float64)
            mask = np.array([x is None for x in v])
            cols[name] = pd.arrays.FloatingArray(data, mask)  # NaN is a value, NA is missing
        elif kind == "i32n":
            cols[name] = pd.array(v, dtype="Int32")
        elif kind in ("str_sf", "str_lo2"):
            cols[name] = np.array(v, dtype=object) if strings == "object" else pd.array(v, dtype=strings)
        elif kind == "cat2":
            cols[name] = pd.Categorical.from_codes([-1 if x is None else x for x in v], categories=CATEGORIES_SF)
        elif kind == "bool":
            cols[name] = np.array(v, dtype=bool)
        elif kind == "date":
            if "pyarrow" not in sys.modules:
                continue
            import pyarrow as pa
            cols[name] = pd.array(pa.array(v, pa.int32()).cast(pa.date32()), dtype=pd.ArrowDtype(pa.date32()))
        elif kind == "dt_tz":
            cols[name] = pd.to_datetime(np.array(v, dtype=np.int64), unit="ns", utc=True).tz_convert(TZ).array
        which.append(c)
    return pd.DataFrame(cols), which
