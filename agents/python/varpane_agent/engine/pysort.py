"""Sorts without numpy: for sessions that never loaded numpy, the virtual tables of the test fixtures, and the
small tie runs of the numpy engine. The same order rules as sort.py: values (ascending, or descending with
ties in row order), then NaN, then missing values. With nulls_last false: missing values, NaN, values.
Python compares str by code point, so strings sort in UTF-8 byte order.
"""
from __future__ import annotations

from typing import Any, List, Optional, Sequence, Tuple

from .jobs import Job

VALUE, NAN, MISSING = 0, 1, 2


def klass(v: Any) -> int:
    if v is None:
        return MISSING
    if type(v) is float and v != v:
        return NAN
    return VALUE


def _norm(v: Any) -> Any:
    """-0.0 sorts as 0.0 (the two values are equal). Booleans sort as ints."""
    return v


def order_values(keys: Sequence[Sequence[Any]], dirs: Sequence[Tuple[bool, bool]], job: Optional[Job] = None) -> List[int]:
    """The positions 0..m-1 in the order of the keys. keys[j][i] is the value of key j in row i. dirs[j] is
    (desc, nulls_last). Stable passes from the last key to the first."""
    m = len(keys[0]) if keys else 0
    pos = list(range(m))
    for j in range(len(keys) - 1, -1, -1):
        if job is not None:
            job.check()
        vals = keys[j]
        desc, nulls_last = dirs[j]
        groups: List[List[int]] = [[], [], []]
        for p in pos:
            groups[klass(vals[p])].append(p)
        values = sorted(groups[VALUE], key=vals.__getitem__, reverse=desc)  # stable, also when reversed
        pos = values + groups[NAN] + groups[MISSING] if nulls_last else groups[MISSING] + groups[NAN] + values
    return pos


def py_order(job: Job, cols: Sequence[Any], dirs: Sequence[Tuple[bool, bool]], rows: Optional[Sequence[int]] = None) -> List[int]:
    """The row numbers in key order for PyCol columns (each with .values)."""
    rr = list(range(cols[0].n)) if rows is None else list(rows)
    keys = [[c.values[r] for r in rr] for c in cols]
    o = order_values(keys, dirs, job)
    return [rr[i] for i in o]
