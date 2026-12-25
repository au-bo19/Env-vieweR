"""The agent benchmark: open_view and the first page on tables of 30M rows, and lists of 1,000 variables.

    python bench/python_agent.py [--rows N] [--only pandas,polars,...] [--out FILE]

Run it in a venv with pandas, polars, numpy and pyarrow (bench/.venv or .venvs/py314-new. py310-old for
pandas 2 / polars 1). The reference table is the standard-v1 generator at 30M x 20 (id, then float64 with
NaN, strings with many and with few distinct values and with missing values, int64, tz datetime,
categorical, bool, nullable int64, date, int32, repeated). The benchmark measures each table in two ways:
- agent: Service.handle (the request handler) in this process, timed around the call.
- round trip: through the real named pipe / Unix socket, with the agent threads in this process and a fake
  extension that reads the reply (tests/support/fake_extension.py).
"""

from __future__ import annotations

import argparse
import gc
import json
import os
import platform
import statistics
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
sys.path[:0] = [os.path.join(REPO, "agents", "python"), os.path.join(REPO, "agents", "python", "tests", "support")]

import realtables as rt  # noqa: E402
from fake_extension import FakeExtension  # noqa: E402
from varpane_agent.agent import Agent  # noqa: E402
from varpane_agent.service import Service  # noqa: E402


def stats(xs):
    xs = sorted(xs)
    return {"n": len(xs), "p50": round(statistics.median(xs), 2), "p95": round(xs[int(0.95 * (len(xs) - 1))], 2), "max": round(xs[-1], 2)}


def timed(fn):
    t = time.perf_counter()
    r = fn()
    return (time.perf_counter() - t) * 1000, r


def measure_table(name, obj, reps):
    ns = {"t": obj}
    svc = Service(lambda: ns)
    ncols = svc.handle("open_view", {"path": [{"name": "t"}]})[0]["ncols"]
    cols = list(range(min(ncols, 32)))
    # The agent side: open_view, then the first tile of the grid (256 rows x a group of 32 columns) and a page of 100 rows.
    open_ms, first_tile_ms, page100_ms, deep_ms = [], [], [], []
    for _ in range(reps):
        t_open, (v, _) = timed(lambda: svc.handle("open_view", {"path": [{"name": "t"}]}))
        vid = v["view_id"]
        t_tile, _ = timed(lambda: svc.handle("get_page", {"view_id": vid, "row_start": 0, "row_count": 256, "columns": cols}))
        t_100, _ = timed(lambda: svc.handle("get_page", {"view_id": vid, "row_start": 0, "row_count": 100, "columns": cols}))
        t_deep, _ = timed(lambda: svc.handle("get_page", {"view_id": vid, "row_start": 29_999_744 if v["nrows"] >= 30_000_000 else 0, "row_count": 256, "columns": cols}))
        svc.handle("close_view", {"view_id": vid})
        open_ms.append(t_open)
        first_tile_ms.append(t_open + t_tile)
        page100_ms.append(t_100)
        deep_ms.append(t_deep)
    # The round trip through the socket: open_view and the first tile, as the extension sees it.
    ext = FakeExtension()
    agent = Agent(Service(lambda: ns), "repl", "bench", lambda: "bench", ext.path, ext.token, busy_check=lambda: False)
    agent.start()
    s = ext.next_session()
    rtt = []
    for _ in range(reps):
        t0 = time.perf_counter()
        v = s.request("open_view", {"path": [{"name": "t"}]}).header["result"]
        f = s.request("get_page", {"view_id": v["view_id"], "row_start": 0, "row_count": 256, "columns": cols})
        rtt.append((time.perf_counter() - t0) * 1000)
        assert "result" in f.header, f.header
        s.request("close_view", {"view_id": v["view_id"]})
    agent.stop()
    ext.close()
    return {
        "table": name, "type": type(obj).__module__ + "." + type(obj).__name__, "nrows": v["nrows"], "ncols": ncols,
        "agent_open_view_ms": stats(open_ms),
        "agent_open_view_plus_first_tile_256x32_ms": stats(first_tile_ms),
        "agent_page_100_rows_ms": stats(page100_ms),
        "agent_page_256_rows_at_end_ms": stats(deep_ms),
        "round_trip_open_view_plus_first_tile_ms": stats(rtt),
        "target_ms": 200,
    }


def thousand_vars():
    import numpy as np
    import pandas as pd
    import polars as pl
    ns = {}
    for i in range(1000):
        k = i % 20
        if k < 6:
            ns[f"i{i}"] = i
        elif k < 9:
            ns[f"f{i}"] = i * 0.5
        elif k < 12:
            ns[f"s{i}"] = f"value {i} " * (i % 7)
        elif k == 12:
            ns[f"l{i}"] = list(range(i % 50))
        elif k == 13:
            ns[f"d{i}"] = {"a": i, "b": [1, 2, {"c": 3}], "e": "x"}
        elif k == 14:
            ns[f"a{i}"] = np.arange(1000.0)
        elif k == 15:
            ns[f"t{i}"] = (i, "x", None)
        elif k == 16:
            ns[f"fn{i}"] = (lambda x, y=2: x)
        elif k == 17:
            ns[f"m{i}"] = np.zeros((10, 10))
        else:
            ns[f"o{i}"] = object()
    for j in range(20):
        ns[f"df{j}"] = pd.DataFrame({"a": np.arange(10000), "b": np.arange(10000.0), "c": ["x"] * 10000})
    for j in range(5):
        ns[f"pl{j}"] = pl.DataFrame({"a": np.arange(10000), "b": ["x"] * 10000})
    ns["lazy"] = pl.LazyFrame({"a": [1, 2, 3]})
    # Keep exactly 1,000 names.
    names = list(ns)[:1000]
    ns = {k: ns[k] for k in names}
    svc = Service(lambda: ns)
    svc.handle("list_variables", {})  # warm the caches (type info, DataFrame sizes), as after the first list
    full, diff = [], []
    for i in range(100):
        t, r = timed(lambda: svc.handle("list_variables", {})[0])
        full.append(t)
        g = r["generation"]
        ns[names[i % 300]] = i  # one change, as after a command
        svc.generation += 1
        t, r = timed(lambda: svc.handle("list_variables", {"since_generation": g})[0])
        diff.append(t)
    cold = Service(lambda: ns)
    t_cold, _ = timed(lambda: cold.handle("list_variables", {}))
    return {"variables": len(ns), "first_listing_cold_ms": round(t_cold, 2), "full_listing_ms": stats(full),
            "diff_listing_ms": stats(diff), "target_ms": 20}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rows", type=int, default=30_000_000)
    ap.add_argument("--cols", type=int, default=20)
    ap.add_argument("--reps", type=int, default=30)
    ap.add_argument("--only", default="pandas_str_pyarrow,pandas_str_python,polars,pyarrow,listing")
    ap.add_argument("--out")
    a = ap.parse_args()
    only = set(a.only.split(","))
    import numpy as np  # noqa: F401
    import pandas as pd
    import polars as pl
    import pyarrow as pa
    res = {"python": sys.version.split()[0], "platform": platform.platform(), "machine": platform.machine(),
           "cpus": os.cpu_count(), "versions": {"pandas": pd.__version__, "polars": pl.__version__, "pyarrow": pa.__version__, "numpy": np.__version__},
           "rows": a.rows, "cols": a.cols, "tables": [], "started": time.strftime("%Y-%m-%dT%H:%M:%S")}
    builders = [
        ("pandas_str_pyarrow", lambda: rt.pandas_frame(a.rows, a.cols, "str_pyarrow")),
        ("pandas_str_python", lambda: rt.pandas_frame(a.rows, a.cols, "object")),
        ("polars", lambda: rt.polars_frame(a.rows, a.cols, "enum")),
        ("pyarrow", lambda: rt.arrow_table(a.rows, a.cols)),
    ]
    for name, build in builders:
        if name not in only:
            continue
        t_build, obj = timed(build)
        print(f"{name}: built {a.rows:,} x {a.cols} in {t_build / 1000:.1f} s", flush=True)
        r = measure_table(name, obj, a.reps)
        r["build_s"] = round(t_build / 1000, 1)
        res["tables"].append(r)
        print(f"  open_view + first tile: agent p50 {r['agent_open_view_plus_first_tile_256x32_ms']['p50']} ms, p95 {r['agent_open_view_plus_first_tile_256x32_ms']['p95']} ms; "
              f"round trip p50 {r['round_trip_open_view_plus_first_tile_ms']['p50']} ms, p95 {r['round_trip_open_view_plus_first_tile_ms']['p95']} ms", flush=True)
        del obj
        gc.collect()
    if "listing" in only:
        res["listing"] = thousand_vars()
        L = res["listing"]
        print(f"1,000 variables: full p50 {L['full_listing_ms']['p50']} ms, p95 {L['full_listing_ms']['p95']} ms, max {L['full_listing_ms']['max']} ms; "
              f"diff p50 {L['diff_listing_ms']['p50']} ms; first (cold) {L['first_listing_cold_ms']} ms", flush=True)
    if a.out:
        with open(a.out, "w") as f:
            json.dump(res, f, indent=1)
            f.write("\n")
        print(f"wrote {a.out}")


if __name__ == "__main__":
    main()
