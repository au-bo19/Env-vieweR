"""The session part of the soak test (src/dev/soak.ts).

The driver types one line for each action into a Python session (terminal REPL, Native REPL, notebook cell):
`import soak as _sk` once, then `_sk.<helper>(globals(), ...)`. The helpers never raise: if an exception reaches the
session, the driver did not cause it, and the soak test counts it. Each variable that the driver makes has a name sk_*.
The reference tables are ref_pandas, ref_polars and nr_pandas (5M x 20, bench/frames.py).
"""
import ctypes
import gc
import json
import os
import re
import sys
import time

BASE_SMALL = ("sk_x", "sk_t", "sk_d", "sk_l")


def _small(g):
    g["sk_x"] = 1
    g["sk_t"] = (1, 2, 3)
    g["sk_d"] = {"a": [1, 2, 3], "b": {"c": "text"}}
    g["sk_l"] = list(range(50))


def setup(g, nrows, tables):
    """Makes the reference tables named in `tables` ("ref_pandas", "ref_polars", "nr_pandas") and the small
    variables. A second call is safe: it keeps the tables that exist."""
    from frames import reference_pandas, reference_polars
    for name in tables:
        if name in g:
            continue
        g[name] = reference_polars(nrows) if "polars" in name else reference_pandas(nrows)
    _small(g)


def rebind(g, src, how):
    """sk_tab from a reference table: the same shape class (200,000 rows), a different shape (1,000 rows), or
    different columns (5 of them, with new names)."""
    t = g.get(src)
    if t is None:
        return
    pandas = hasattr(t, "iloc")
    try:
        if how == "same":
            g["sk_tab"] = t.head(200_000).copy() if pandas else t.head(200_000).clone()
        elif how == "shape":
            g["sk_tab"] = t.head(1000)
        else:
            cols = list(t.columns)[1:6]
            names = {c: f"{c}_x" for c in cols}
            g["sk_tab"] = t.head(100_000)[cols].rename(columns=names) if pandas else t.head(100_000).select(cols).rename(names)
    except Exception as e:  # probe() reports it to the driver
        g.setdefault("_sk_errors", []).append(repr(e))


def change(g, name="sk_tab"):
    """Changes values in place: one cell of a pandas frame, a column of a polars frame (polars frames get new
    columns one by one, as users do it), an item of the small containers."""
    t = g.get(name)
    try:
        if t is None:
            # A delete action can remove sk_l. Then it comes back.
            l = g.get("sk_l")
            if isinstance(l, list) and l:
                l[0] += 1
            else:
                g["sk_l"] = [0]
        elif hasattr(t, "iloc"):
            t.iloc[0, 0] = t.iloc[0, 0]
            t.iloc[0, 1] = t.iloc[1, 1]
        elif hasattr(t, "with_columns"):
            import polars as pl
            c = t.columns[0]
            g[name] = t.with_columns(pl.col(c).reverse())
    except Exception as e:  # pragma: no cover
        g.setdefault("_sk_errors", []).append(repr(e))


def delete(g, name):
    if name.startswith("sk_"):
        g.pop(name, None)


def bulk(g, n=1000):
    for i in range(n):
        g[f"sk_v{i}"] = i


def unbulk(g):
    for k in [k for k in g if k.startswith("sk_v")]:
        del g[k]


def busy(kind, seconds):
    """User code that keeps the session busy: a pure-Python loop, a numpy loop that uses much memory, or a sleep."""
    end = time.perf_counter() + seconds
    if kind == "loop":
        n = 0
        while time.perf_counter() < end:
            n += 1
    elif kind == "numpy":
        import numpy as np
        while time.perf_counter() < end:
            a = np.ones(32 * 1024 * 1024)  # 256 MB
            a *= 2.0
            del a
    else:
        time.sleep(seconds)


def reset(g):
    """The checkpoint state: all sk_* variables removed except the small ones, which get their values again. A garbage collection."""
    for k in [k for k in g if k.startswith("sk_") and k not in BASE_SMALL]:
        del g[k]
    g.pop("_sk_errors", None)
    _small(g)
    gc.collect()


def live_bytes():
    """The private memory in use, on Linux: the resident anonymous memory without the free memory that glibc keeps.

    glibc has one arena for each worker thread and keeps much of the memory that a thread freed. So the private bytes go
    up and down by more than 100 MB, but the memory in use stays the same. Only the free blocks of glibc are left out. All
    other memory counts (Arrow, polars, the objects of Python, malloc blocks in use), so a leak there still shows.
    None on other systems."""
    if sys.platform != "linux":
        return None
    try:
        class Info(ctypes.Structure):
            _fields_ = [(n, ctypes.c_size_t) for n in ("arena", "ordblks", "smblks", "hblks", "hblkhd", "usmblks",
                                                       "fsmblks", "uordblks", "fordblks", "keepcost")]
        mallinfo2 = ctypes.CDLL(None).mallinfo2  # glibc 2.33
        mallinfo2.restype = Info
        free = mallinfo2().fordblks  # in all arenas
        with open("/proc/self/status", encoding="ascii", errors="replace") as f:
            anon = int(re.search(r"RssAnon:\s+(\d+) kB", f.read())[1]) * 1024
    except (OSError, AttributeError, TypeError):
        return None
    return max(0, anon - free)


def probe(g, path):
    """The one-line liveness probe: writes the data that the driver checks (an exception left in the session, the errors
    of the driver's helpers) to `path`, from the session's thread."""
    last = getattr(sys, "last_exc", None) or getattr(sys, "last_value", None)
    with open(path + ".tmp", "w", encoding="utf-8") as f:
        json.dump({"pid": os.getpid(), "last": None if last is None else repr(last)[:500],
                   "helperErrors": g.get("_sk_errors", [])[:20], "t": time.time(), "live": live_bytes()}, f)
    os.replace(path + ".tmp", path)
    # Reported once: the next probe sees only the exceptions and helper errors that occurred after this probe.
    g.pop("_sk_errors", None)
    for a in ("last_exc", "last_value", "last_type", "last_traceback"):
        if getattr(sys, a, None) is not None:
            setattr(sys, a, None)
