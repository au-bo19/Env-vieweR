"""Tables for the integration checks and the grid benchmark, made in a real REPL.

    import sys; sys.path.insert(0, r"<repo>/bench"); from frames import *

- light_pandas(n), light_polars(n): 8 columns (id, float64, int32, tz datetime, categorical, string backed by Arrow,
  bool, nullable int64), made in a few seconds at 30M rows. Column 0 is the row number, which the grid smoke checks read
  back.
- reference_pandas(n), reference_polars(n): the standard-v1 reference table (30M x 20), from
  agents/python/tests/support/realtables.py.
"""

import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
_SUPPORT = os.path.join(os.path.dirname(_HERE), "agents", "python", "tests", "support")

__all__ = ["light_pandas", "light_polars", "reference_pandas", "reference_pandas_object", "reference_polars"]


def _columns(n):
    import numpy as np
    import pyarrow as pa
    r = np.arange(n, dtype=np.int64)
    words = pa.array([f"w{i:05d}" for i in range(50000)])
    strings = pa.DictionaryArray.from_arrays(pa.array((r * 7919 % 50000).astype(np.int32)), words).cast(pa.string())
    missing = (r % 20) == 7
    return {
        "id": r,
        "value": (r % 1000003) * 0.25 - 1000.0,
        "count": (r % 100000).astype(np.int32),
        "ts": 1_500_000_000_000_000_000 + r * 1_000_000_000,
        "cat": (r % 8).astype(np.int8),
        "word": strings,
        "flag": (r % 3) == 0,
        "maybe": ((r % 1000) - 500, missing),
    }


def light_pandas(n):
    import numpy as np
    import pandas as pd
    c = _columns(n)
    vals, miss = c["maybe"]
    return pd.DataFrame({
        "id": c["id"],
        "value": c["value"],
        "count": c["count"],
        "ts": pd.Series(pd.DatetimeIndex(c["ts"].view("M8[ns]"), tz="UTC").tz_convert("America/New_York")),
        "cat": pd.Categorical.from_codes(c["cat"], ["red", "green", "blue", "cyan", "magenta", "yellow", "black", "white"]),
        "word": pd.Series(pd.array(c["word"], dtype=pd.StringDtype("pyarrow", na_value=np.nan))),
        "flag": c["flag"],
        "maybe": pd.arrays.IntegerArray(vals.astype(np.int64), miss),
    })


def light_polars(n):
    import polars as pl
    c = _columns(n)
    vals, miss = c["maybe"]
    maybe = pl.Series("maybe", vals)
    return pl.DataFrame([
        pl.Series("id", c["id"]),
        pl.Series("value", c["value"]),
        pl.Series("count", c["count"]),
        pl.Series("ts", c["ts"]).cast(pl.Datetime("ns")).dt.replace_time_zone("UTC").dt.convert_time_zone("America/New_York"),
        pl.Series("cat", c["cat"]).cast(pl.UInt8).replace_strict(list(range(8)), ["red", "green", "blue", "cyan", "magenta", "yellow", "black", "white"]).cast(pl.Categorical),
        pl.from_arrow(c["word"]).alias("word"),
        pl.Series("flag", c["flag"]),
        pl.select(pl.when(pl.lit(pl.Series(~miss))).then(pl.lit(maybe))).to_series().alias("maybe"),
    ])


def _rt():
    if _SUPPORT not in sys.path:
        sys.path.insert(0, _SUPPORT)
    import realtables
    return realtables


def reference_pandas(n, cols=20):
    return _rt().pandas_frame(n, cols, "str_pyarrow")


def reference_pandas_object(n, cols=20):
    """The reference table with object strings (the engine converts them to Arrow at the first use)."""
    return _rt().pandas_frame(n, cols, "object")


def reference_polars(n, cols=20):
    return _rt().polars_frame(n, cols, "enum")
