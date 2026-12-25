"""estimate_size: the deep size of a value, only on request, as a job that can be cancelled.

Known types report their own values, which never run user code:
- numpy arrays: nbytes, and the str and bytes objects of object arrays.
- pandas: memory_usage(deep=True) (one call that cannot be stopped. A late result is discarded).
- polars: estimated_size(). pyarrow: nbytes.
For other values, the function walks the object. It adds up sys.getsizeof of containers (list, tuple, dict, set,
frozenset) and their items, with cycle detection, in chunks that check for a cancel. Objects of other types count only
their own getsizeof (`is_lower_bound`). So no user __sizeof__ or iteration runs, except the calls that getsizeof itself
makes for builtin types.
"""
from __future__ import annotations

import sys
from typing import Any, Callable, Dict, Optional

from .. import log
from ..classify import qualname
from ..errors import ProtoError
from .jobs import Cancelled, Job, run_job

_CONTAINERS = (list, tuple, dict, set, frozenset)
_ATOMS = (int, float, complex, str, bytes, bool, type(None))


def _walk(job: Job, obj: Any) -> Dict[str, Any]:
    seen = set()
    stack = [obj]
    total = 0
    lower = False
    steps = 0
    while stack:
        x = stack.pop()
        if id(x) in seen:
            continue
        seen.add(id(x))
        steps += 1
        if steps % 4096 == 0:
            job.check()
        t = type(x)
        if t in _ATOMS:
            total += sys.getsizeof(x)
            continue
        if t in _CONTAINERS:
            total += sys.getsizeof(x)
            if t is dict:
                for k, v in dict.items(x):
                    stack.append(k)
                    stack.append(v)
            else:
                stack.extend(t.__iter__(x) if t is not tuple else tuple.__iter__(x))
            continue
        known = _known(job, x)
        if known is not None:
            total += known[0]
            lower = lower or known[1]
            continue
        try:
            total += object.__sizeof__(x)
        except BaseException:
            pass
        lower = True
    return {"bytes": int(total), "is_lower_bound": lower}


def _known(job: Job, x: Any) -> Optional[tuple]:
    name = qualname(type(x))
    mod = name.split(".")[0]
    if mod not in sys.modules:
        return None
    try:
        if name == "numpy.ndarray":
            n = int(x.nbytes)
            if x.dtype.kind == "O":
                for i, v in enumerate(x.ravel()):
                    if i % 65536 == 0:
                        job.check()
                    if type(v) in _ATOMS:
                        n += sys.getsizeof(v)
                return n, any(type(v) not in _ATOMS for v in x.ravel()[:1000])
            return n, False
        if mod == "pandas" and hasattr(x, "memory_usage"):
            r = x.memory_usage(deep=True)
            return int(r.sum() if hasattr(r, "sum") else r), False
        if mod == "polars" and hasattr(x, "estimated_size"):
            return int(x.estimated_size()), False
        if mod == "pyarrow" and hasattr(x, "nbytes"):
            return int(x.nbytes), False
    except Cancelled:
        raise
    except BaseException:
        return None
    return None


def start_estimate(obj: Any, ctx: Any, busy_check: Callable[[], bool], register: Callable[[Job], None]) -> None:
    job = Job("estimate_size", busy_check, ctx.progress)
    register(job)

    def done(r: Any, e: Optional[BaseException]) -> None:
        if e is None and not job.cancelled:
            ctx.reply(result=r)
        elif e is None or isinstance(e, Cancelled):
            ctx.reply(error=ProtoError("CANCELLED", "Cancelled."))
        elif isinstance(e, MemoryError):
            ctx.reply(error=ProtoError("TOO_LARGE", "Not enough memory to measure this value.", {"needed_bytes": 0, "available_bytes": 0}))
        else:
            log.exception_of(e, "estimate_size failed")
            ctx.reply(error=ProtoError("INTERNAL", f"The agent failed: {type(e).__name__}."))

    run_job(job, lambda j: _walk(j, obj), done)
