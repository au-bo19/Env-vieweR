"""A test table to try Env vieweR by hand: 1,000,000 rows x 10 columns (pandas).

In a Python REPL (terminal, Native REPL or notebook), with <repo> as the path of this repository:

    exec(open(r"<repo>\\scripts\\try\\make_table.py").read())

This defines `df` (1M rows) and two functions:

    df2 = make_table(5_000_000)        # a different size
    t = load_table(r"C:\\data\\x.csv")   # a file: .csv, .tsv, .parquet, .feather, .xlsx (the files that pandas can read)

The values come only from the row number, with the same formulas as make_table.jl, so the Julia table
is the same table. Columns: id, value (float with NaN), count (int32), maybe (int with missing), flag,
city (8 words), name (50,000 words), day (date), stamp (datetime), score (float in [0, 1)).
"""
import time as _time

import numpy as _np
import pandas as _pd

_CITIES = ["Amsterdam", "Berlin", "Cairo", "Delhi", "Lima", "Oslo", "Seoul", "Tokyo"]


def make_table(n=1_000_000):
    """A pandas DataFrame with n rows and 10 columns."""
    i = _np.arange(n, dtype=_np.int64)
    value = ((i * 7919) % 1_000_003) * 0.001 - 500.0
    value[i % 37 == 5] = _np.nan
    words = _np.array([f"w{k:05d}" for k in range(50_000)], dtype=object)
    maybe = _pd.array((i % 1000) - 500, dtype="Int64")
    maybe[i % 20 == 7] = _pd.NA
    return _pd.DataFrame({
        "id": i,
        "value": value,
        "count": ((i * 31) % 100_000).astype(_np.int32),
        "maybe": maybe,
        "flag": i % 3 == 0,
        "city": _pd.Categorical.from_codes(((i * 7) % 8).astype(_np.int8), _CITIES),
        "name": words[(i * 7919) % 50_000],
        "day": _np.datetime64("2000-01-01") + (i % 9000).astype("timedelta64[D]"),
        "stamp": _np.datetime64("2020-01-01T00:00:00") + i.astype("timedelta64[s]"),
        "score": ((i * 2654435761) % 4294967296) / 4294967296.0,
    })


def load_table(path, **kwargs):
    """A table from a file, by its extension. The keyword arguments go to the pandas reader."""
    p = str(path).lower()
    if p.endswith((".csv", ".txt")):
        return _pd.read_csv(path, **kwargs)
    if p.endswith(".tsv"):
        return _pd.read_csv(path, sep="\t", **kwargs)
    if p.endswith((".parquet", ".pq")):
        return _pd.read_parquet(path, **kwargs)  # needs pyarrow
    if p.endswith((".feather", ".arrow")):
        return _pd.read_feather(path, **kwargs)  # needs pyarrow
    if p.endswith((".xlsx", ".xls")):
        return _pd.read_excel(path, **kwargs)  # needs openpyxl
    raise ValueError(f"unknown file type: {path}")


_t0 = _time.perf_counter()
df = make_table()
print(f"df: {df.shape[0]:,} rows x {df.shape[1]} columns, built in {_time.perf_counter() - _t0:.1f} s")
