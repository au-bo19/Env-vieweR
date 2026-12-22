"""Previews of lazy queries, and the estimate of the size of their full result.

This is the only code that evaluates a lazy object, and only after a request of the user (open_view with
`preview`). The variable list never does it.

Preview: the first PREVIEW_ROWS rows of the query, made on a thread of the agent. The view holds the small result.
A query with a sort, a join or a group-by can still read all its input to make these rows.

Estimate: rows * bytes for each row. The quick mode does only work that is local, cheap and has a time limit.

Each library has a provider, a module with these functions:
    preview(job, obj, namespace)    -> a small table that has an adapter. `namespace`: the variables of the user
    estimate(job, obj, table, full) -> the result of estimate_collect. `table` is the preview
    size(table)                     -> the bytes of a preview that has all rows
    collect_call()                  -> the method that gives the user all rows, for the texts of the viewer
"""
from __future__ import annotations

from typing import Any, Callable, Dict, Optional

from .. import log
from ..classify import TypeInfo, qualname
from ..errors import ProtoError
from . import lazy_duckdb, lazy_polars
from .jobs import Cancelled, Job, run_job

PROVIDERS: Dict[str, Any] = {
    "polars.lazyframe.frame.LazyFrame": lazy_polars, "polars.LazyFrame": lazy_polars,
    "duckdb._relation.DuckDBPyRelation": lazy_duckdb,
    # These have no preview. The tab tells the user why.
    "duckdb._relation.GroupedRelation": lazy_duckdb.NoPreview(lazy_duckdb.GROUPED),
    **{name: lazy_duckdb.NoPreview(lazy_duckdb.VERSION_1)
       for name in ("_duckdb.DuckDBPyRelation", "duckdb.duckdb.DuckDBPyRelation", "duckdb.DuckDBPyRelation")},
}


def provider(ti: TypeInfo) -> Any:
    """The provider for a lazy type, or None when the viewer does not open it."""
    return PROVIDERS.get(qualname(ti.base_type)) if ti.lazy and ti.base_type is not None else None


def previewable(ti: TypeInfo) -> bool:
    return provider(ti) is not None


def query_failed(e: BaseException) -> ProtoError:
    """The first line of an error of the query, as one sentence of 160 characters at most."""
    try:
        text = (str(e).strip().splitlines() or [""])[0].strip().rstrip(".:")
    except BaseException:
        text = ""
    name = type(e).__name__
    s = f"The query failed: {name}{': ' if text else ''}{text}"
    return ProtoError("QUERY_FAILED", (s if len(s) <= 158 else s[:158] + "\u2026") + ".")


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


def start_preview(p: Any, obj: Any, namespace: Dict[str, Any], open_preview: Callable[[Any], Dict[str, Any]], ctx: Any,
                  busy_check: Callable[[], bool], register: Callable[[Job], None]) -> None:
    """Runs the preview query with the provider `p`. `open_preview(table)` then makes the view on the worker thread."""
    job = Job("preview", busy_check, ctx.progress)
    job.set_progress(0, 0, "query")  # one sign of life, so that the session does not show as busy
    register(job)

    def done(table: Any, e: Optional[BaseException]) -> None:
        if not _finish(job, ctx, e):
            ctx.later(lambda: (open_preview(table), None))

    run_job(job, lambda j: p.preview(j, obj, namespace), done)


def start_estimate(v: Any, p: Any, obj: Any, full: bool, ctx: Any, busy_check: Callable[[], bool],
                   register: Callable[[Job], None]) -> None:
    """estimate_collect: a new estimate replaces the running one of the view."""
    if v.estimate is not None:
        v.estimate.cancel()
    job = v.estimate = Job("estimate_collect", busy_check, ctx.progress)
    job.set_progress(0, 0, "count")
    register(job)
    table = v.ref()

    def done(r: Any, e: Optional[BaseException]) -> None:
        if v.estimate is job:
            v.estimate = None
        if not _finish(job, ctx, e):
            ctx.reply(result=r)

    def body(j: Job) -> Dict[str, Any]:
        if v.complete:  # the preview has all rows
            return {"complete": True, "nrows": v.source.nrows, "bytes": p.size(table)}
        return p.estimate(j, obj, table, full)

    run_job(job, body, done)
