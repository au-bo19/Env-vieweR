"""The cost model.

Memory: the bytes for each row of the column for each operation (the measured peaks, and the arrays that the
agent keeps). If the estimate is more than the budget (the available memory minus the larger of 1 GB and 10%),
the reply is TOO_LARGE before the agent allocates anything. A later MemoryError (a job limit that the agent cannot
see, behind the launcher of a venv) also becomes TOO_LARGE: the safety net.

Time: a rate for each kind of operation, in ns for each row at 1M rows, scaled by n log n for sorts. It starts
from measured single-thread values divided by the measured speed-up of the pool. The first operation of each
kind on a large table measures a sample of 1M rows of the real column (the calibration). Later operations
refine the rate with their own times. Above 30 s (config.TOO_SLOW_MS, a setting), the reply is TOO_SLOW, unless
the same request comes again within 60 s (protocol/README.md).
"""
from __future__ import annotations

import math
import threading
import time
from typing import Any, Dict, Optional, Tuple

from ..errors import ProtoError
from . import jobs, memory

# The peak bytes for each row (the Python column of the table above).
PEAK = {
    "sort_num": 8.0,       # int32 result, bucket IDs, temporary arrays (measured: 8.1)
    "sort_str": 20.0,      # the limit for strings (measured: 18-19)
    "sort_polars": 64.0,   # measured: 33 on 6-byte words, 64 on str_hi, with missing values
                           # and long repeats)
    "topk": 1.0,
    "filter": 3.0,         # and 4 for each visible row
    "profile": 0.1,
}
KEPT = {"sort": 4.0, "filter_visible": 4.0, "mask": 0.125}

# ns for each row at 1M rows on one thread (measured), and the speed-up of the parallel version on 16 threads.
RATE_1T = {"sort_num": 74.0, "sort_str": 180.0, "sort_polars": 77.0, "to_arrow": 53.0, "sort_py": 1500.0,
           "filter_num": 4.0, "filter_text": 33.0, "filter_py": 400.0, "profile": 3.0}
SPEEDUP_16 = {"sort_num": 7.0, "sort_str": 2.8, "sort_polars": 1.0, "to_arrow": 1.0, "sort_py": 1.0,
              "filter_num": 4.0, "filter_text": 16.0, "filter_py": 1.0, "profile": 5.0}
SORTS = {"sort_num", "sort_str", "sort_polars", "sort_py"}

# The TOO_SLOW limit is a setting: config.TOO_SLOW_MS (30 s by default).
PROGRESS_MS = 3_000
CONFIRM_S = 60.0
CALIBRATE_OVER = 4_000_000
CALIBRATE_ROWS = 1_000_000

_lock = threading.Lock()
_rate: Dict[str, float] = {}
_calibrated: Dict[str, bool] = {}


def speedup(kind: str) -> float:
    s = SPEEDUP_16.get(kind, 1.0)
    return 1.0 + (min(jobs.THREADS, 16) - 1) * (s - 1.0) / 15.0


def rate(kind: str) -> float:
    with _lock:
        r = _rate.get(kind)
    return r if r is not None else RATE_1T.get(kind, 50.0) / speedup(kind)


def _scale(kind: str, n: int) -> float:
    if kind in SORTS and n > 1:
        return n * math.log2(max(n, 2)) / math.log2(1_000_000)
    return float(n)


def estimate_ms(kind: str, n: int) -> float:
    return rate(kind) * _scale(kind, n) / 1e6


def observe(kind: str, n: int, seconds: float) -> None:
    """A completed operation refines the rate of its kind (an exponential average. The newest value has half the weight)."""
    if n < 100_000 or seconds <= 0:
        return
    r = seconds * 1e9 / _scale(kind, n)
    with _lock:
        old = _rate.get(kind)
        _rate[kind] = r if old is None else 0.5 * old + 0.5 * r


def needs_calibration(kind: str, n: int) -> bool:
    with _lock:
        return n > CALIBRATE_OVER and not _calibrated.get(kind)


def calibrated(kind: str, n: int, seconds: float) -> None:
    with _lock:
        _calibrated[kind] = True
    observe(kind, max(n, 100_000), seconds)


def reset() -> None:
    """For tests."""
    with _lock:
        _rate.clear()
        _calibrated.clear()


# ---- memory ------------------------------------------------------------------------------------------

def check_memory(needed: int, verb: str = "This") -> Tuple[int, int]:
    """Raises TOO_LARGE when `needed` bytes are more than the budget. Returns (budget, reserve)."""
    b, reserve, _ = memory.budget(memory.available())
    if needed > b:
        raise too_large(needed, b, verb)
    return b, reserve


def too_large(needed: int, available: int, verb: str = "This") -> ProtoError:
    return ProtoError("TOO_LARGE", f"{verb} needs about {_mb(needed)}, but only {_mb(available)} is available.",
                      {"needed_bytes": int(needed), "available_bytes": int(max(0, available))})


def out_of_memory(needed: int, verb: str = "This") -> ProtoError:
    """TOO_LARGE after an allocation failed (MemoryError): the budget could not see the limit (the launcher of a venv
    hides the limit of a job, or another process took the memory). So there is no correct available value to give.
    Without available_bytes, the grid shows "… needs more memory than is available.\""""
    return ProtoError("TOO_LARGE", f"{verb} ran out of memory. It needs about {_mb(needed)}.", {"needed_bytes": int(needed)})


def too_slow(ms: float, verb: str = "This") -> ProtoError:
    return ProtoError("TOO_SLOW", f"{verb} would take about {max(1, round(ms / 1000))} seconds.", {"estimated_ms": int(ms)})


def _mb(b: float) -> str:
    return f"{b / 1e9:.1f} GB" if b >= 1e9 else f"{max(1, round(b / 1e6)):,} MB"


class Confirmations:
    """The requests that were refused with TOO_SLOW, for each view: the same request within 60 s is the confirmation."""

    def __init__(self) -> None:
        self.refused: Optional[Tuple[str, float]] = None

    def confirmed(self, key: str) -> bool:
        r = self.refused
        if r is not None and r[0] == key and time.monotonic() - r[1] < CONFIRM_S:
            self.refused = None
            return True
        return False

    def refuse(self, key: str) -> None:
        self.refused = (key, time.monotonic())
