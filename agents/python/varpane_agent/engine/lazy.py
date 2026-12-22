"""Previews of lazy queries (polars LazyFrame), and the estimate of the size of their full result.

This is the only code that evaluates a lazy object, and only after a request of the user (open_view with
`preview`). The variable list never does it.

Preview: `head(PREVIEW_ROWS)` of the query, collected on a thread of the agent. The view holds the small result.
A query with a sort, a join or a group-by can still read all its input to make these rows.

Stop: polars has no reliable way to stop a query that it collects. After a cancel, the agent discards the result,
but the query can continue to its end. Thus nothing that can be slow starts without the user, and counts use `collect_batches`: polars
makes the next batches only while the agent takes them. A count thus really stops, and pauses while user code runs.

Estimate: rows * bytes for each row.
- Rows: from the metadata of the source (a parquet file, a DataFrame) when the plan drops no rows. If not, a
  count of the batches of the query, with only the columns that it needs.
- Bytes: the width of columns with a fixed width comes from the preview. For strings and lists of numbers, the same
  pass adds up their real lengths. Other nested columns use their average size in the preview.
The unit is that of `estimated_size()`, which the Size column of the pane shows for a collected table. It counts the
text of strings, but not the 16 bytes that polars also keeps for each string.

The quick mode does only work that has a time limit and a small memory use: _simple() examines the plan that
polars prints, and refuses all that it does not know (sorts, joins, group-bys, Python functions).
"""
from __future__ import annotations

import re
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple

from .. import config, log
from ..classify import TypeInfo, qualname
from ..errors import ProtoError
from .jobs import Cancelled, Job, run_job

PREVIEW_NAMES = {"polars.lazyframe.frame.LazyFrame", "polars.LazyFrame"}



def previewable(ti: TypeInfo) -> bool:
    return ti.lazy and ti.base_type is not None and qualname(ti.base_type) in PREVIEW_NAMES


def query_failed(e: BaseException) -> ProtoError:
    """The first line of an error of the query, as one sentence of 160 characters at most."""
    try:
        text = (str(e).strip().splitlines() or [""])[0].strip().rstrip(".:")
    except BaseException:
        text = ""
    name = type(e).__name__
    s = f"The query failed: {name}{': ' if text else ''}{text}"
    return ProtoError("QUERY_FAILED", (s if len(s) <= 158 else s[:158] + "\u2026") + ".")


# ---- the queries -------------------------------------------------------------------------------------

def _collect(job: Job, q: Any, limit_s: Optional[float] = None) -> Any:
    """Collects a small result on a helper thread. None after `limit_s`. Raises Cancelled after a cancel. In both
    cases, polars continues, and the helper thread discards the late result.

    Do not use `collect(background=True)`: when its handle goes away before the end of the query, polars panics on
    a thread of its pool and stops the process of the user."""
    box: List[Any] = []
    done = threading.Event()

    def run() -> None:
        try:
            r = (q.collect(), None)
        except BaseException as e:  # noqa: BLE001 - the job gets the error
            r = (None, e)
        if not job.cancelled:
            box.append(r)
        done.set()

    t0 = time.monotonic()
    threading.Thread(target=run, name="varpane-query", daemon=True).start()
    while not done.wait(0.01):
        if job.cancelled:
            raise Cancelled(job.reason)
        if limit_s is not None and time.monotonic() - t0 > limit_s:
            return None
    if not box:
        raise Cancelled(job.reason)
    df, e = box.pop()
    if e is not None:
        raise e
    return df


def _count(job: Job, q: Any, limit_s: Optional[float]) -> Tuple[int, int, bool]:
    """(rows, the sum of column "x", complete) of a query with one column, batch by batch."""
    rows = total = 0
    t0, paused0 = time.monotonic(), job.paused_s
    batches = iter(q.collect_batches(maintain_order=False))
    while True:
        job.check()  # waits while user code runs. polars then makes no more batches
        b = next(batches, None)
        if b is None:
            return rows, total, True
        rows += b.height
        total += int(b.to_series(0).sum() or 0)
        job.set_progress(rows, 0, "count")
        if limit_s is not None and time.monotonic() - t0 - (job.paused_s - paused0) > limit_s:
            return rows, total, False


# ---- the plan ----------------------------------------------------------------------------------------

_QUOTED = re.compile(r'"(?:[^"\\]|\\.)*"')
_CALL = re.compile(r"\.([A-Za-z_][\w.]*)\(")
# The lines of a plan that streams its rows with a small memory use. All other lines make a plan "not simple".
_STREAMING_LINE = re.compile(
    r"^(SELECT \[|simple \u03c0 |WITH_COLUMNS:$|\[|(Parquet|IPC|Csv|CSV|NDJSON) SCAN \[|PROJECT[ (\[*]|ESTIMATED ROWS: |"
    r"SELECTION: |FILTER |FROM$|DF \[|SLICE|UNION|PLAN \d+:$|END UNION|ROW INDEX )")
# The lines of a plan that only needs the row counts in the metadata of its sources. The SELECT line must match
# completely: polars can move a filter into it, as SELECT [(col("a") > 5).sum()].
_METADATA_LINE = re.compile(
    r"^(SELECT \[(len\(\)|col\(\"len\"\)\.cast\(\w+\)\.sum\(\)\.strict_cast\(\w+\))(\.alias\(\"len\"\))?\]$|simple \u03c0 |(Parquet|IPC) SCAN \[|PROJECT[ (\[*]|ESTIMATED ROWS: |DF \[|SLICE|UNION|PLAN \d+:$|END UNION)")
_ELEMENTWISE = {"alias", "cast", "strict_cast", "is_null", "is_not_null", "is_in", "is_between", "not", "abs", "round",
                "floor", "ceil", "fill_null", "is_nan", "is_not_nan", "is_finite", "is_infinite", "then", "otherwise",
                "list.len", "list.length", "sum_horizontal", "all_horizontal", "any_horizontal", "clip", "starts_with", "ends_with"}
_NOT_ELEMENTWISE = {"str.join", "str.concat"}


def _lines(plan: str) -> List[str]:
    return [s for s in (ln.strip() for ln in plan.splitlines()) if s]


def _simple(plan: str) -> bool:
    """True when the plan has only scans, filters and expressions that polars calculates row by row."""
    for ln in _lines(plan):
        if not _STREAMING_LINE.match(ln):
            return False
        if " SCAN [" in ln:
            continue  # a path is not an expression
        for f in _CALL.findall(_QUOTED.sub('""', ln)):
            if f in _NOT_ELEMENTWISE or not (f in _ELEMENTWISE or f.startswith(("str.", "dt.", "bin."))):
                return False
    return True


def _from_metadata(plan: str) -> bool:
    return all(_METADATA_LINE.match(ln) for ln in _lines(plan))


def _remote(plan: str) -> bool:
    return any(" SCAN [" in ln and "://" in ln for ln in _lines(plan))


# ---- the size ----------------------------------------------------------------------------------------

def _row_size(pl: Any, df: Any) -> Tuple[float, Any]:
    """(the constant bytes of each row, the expression "x" with the variable bytes of a row or None), from the preview."""
    fixed = 0.0
    parts = []
    h = df.height
    for s in df.get_columns():
        c, dt = pl.col(s.name), s.dtype
        valid = 0.125 if s.null_count() else 0.0
        if dt == pl.String or dt == pl.Binary:
            fixed += valid
            parts.append((c.str.len_bytes() if dt == pl.String else c.bin.size()).cast(pl.UInt64).fill_null(0))
        elif isinstance(dt, pl.List) and dt.inner.is_numeric():
            width = pl.Series([0], dtype=dt.inner).estimated_size()
            fixed += 8 + valid
            parts.append(c.list.len().cast(pl.UInt64).fill_null(0) * width)
        else:
            fixed += s.estimated_size() / h
    return fixed, pl.sum_horizontal(parts).alias("x") if parts else None


def _estimate(job: Job, lf: Any, df: Any, full: bool) -> Dict[str, Any]:
    import sys
    pl = sys.modules["polars"]
    unknown: Dict[str, Any] = {"complete": False}
    if df.height == 0 or df.width == 0:
        return unknown
    fixed, var = _row_size(pl, df)
    # Without a variable part, the pass needs one column to count its rows.
    q = lf.select(var if var is not None else pl.col(df.columns[0]).is_null().alias("x"))
    count = lf.select(pl.len())
    has_batches = hasattr(lf, "collect_batches")
    limit = None if full else config.ESTIMATE_LIMIT_S

    def size(rows: int, extra: float) -> int:
        return int(rows * fixed + extra)

    plan = count.explain()
    rows: Optional[int] = None
    if _from_metadata(plan):
        r = _collect(job, count, limit)
        rows = None if r is None else int(r.item())
        if rows is not None and var is None:
            return {"complete": True, "nrows": rows, "bytes": size(rows, 0)}
    scan = q.explain()
    if has_batches and (full or (_simple(scan) and not _remote(scan))):
        n, extra, complete = _count(job, q, limit)
        if complete:
            return {"complete": True, "nrows": n, "bytes": size(n, extra)}
        if rows is None:
            return {"complete": False, "nrows": n, "bytes": size(n, extra)}
        if n:
            return {"complete": True, "nrows": rows, "bytes": size(rows, extra / n * rows)}
    elif full and rows is None:  # an older polars: one query that does not stop and has no progress
        r = _collect(job, count, None)
        rows = int(r.item())
    if rows is None:
        return unknown
    return {"complete": True, "nrows": rows, "bytes": int(rows * (df.estimated_size() / df.height))}


# ---- the requests ------------------------------------------------------------------------------------

def _finish(job: Job, ctx: Any, e: Optional[BaseException]) -> bool:
    """Replies with the error of a job. False when there is none."""
    if job.cancelled or isinstance(e, Cancelled):
        ctx.reply(error=ProtoError("CANCELLED", "Cancelled."))
    elif isinstance(e, ProtoError):
        ctx.reply(error=e.with_traceback(None))
    elif isinstance(e, MemoryError):
        ctx.reply(error=ProtoError("TOO_LARGE", "The query ran out of memory."))
    elif e is not None:
        log.info(f"a {job.kind} query failed: {type(e).__name__}")
        ctx.reply(error=query_failed(e))
    else:
        return False
    return True


def start_preview(lf: Any, open_preview: Callable[[Any], Dict[str, Any]], ctx: Any,
                  register: Callable[[Job], None]) -> None:
    """Runs the preview query. `open_preview(df)` then makes the view on the worker thread."""
    job = Job("preview", send_progress=ctx.progress)
    job.set_progress(0, 0, "query")  # one sign of life, so that the session does not show as busy
    register(job)

    def done(df: Any, e: Optional[BaseException]) -> None:
        if not _finish(job, ctx, e):
            ctx.later(lambda: (open_preview(df), None))

    run_job(job, lambda j: _collect(j, lf.head(config.PREVIEW_ROWS)), done)


def start_estimate(v: Any, lf: Any, full: bool, ctx: Any, busy_check: Callable[[], bool],
                   register: Callable[[Job], None]) -> None:
    """estimate_collect: a new estimate replaces the running one of the view."""
    if v.estimate is not None:
        v.estimate.cancel()
    job = v.estimate = Job("estimate_collect", busy_check, ctx.progress)
    job.set_progress(0, 0, "count")
    register(job)
    df = v.ref()

    def done(r: Any, e: Optional[BaseException]) -> None:
        if v.estimate is job:
            v.estimate = None
        if not _finish(job, ctx, e):
            ctx.reply(result=r)

    def body(j: Job) -> Dict[str, Any]:
        if v.complete:  # the preview has all rows
            return {"complete": True, "nrows": df.height, "bytes": int(df.estimated_size())}
        return _estimate(j, lf, df, full)

    run_job(job, body, done)
