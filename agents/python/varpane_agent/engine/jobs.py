"""Jobs: long sorts, filters and profiles that run outside the agent's worker thread.

- The pool is a set of daemon threads of Env vieweR, min(cpu count, 16). The pool starts at the first heavy
  request and stops after 60 s without work. Python joins `concurrent.futures` threads when the interpreter
  stops, so a running sort would delay `exit()`. Daemon threads never do this.
- Each job has its own driver thread (also a daemon) that calls `Job.map` to spread chunks over the pool.
  Pool tasks never call `map` themselves, so the pool cannot deadlock.
- `Job.check()` runs between chunks: it raises Cancelled after a cancel. While user code runs (the frame
  check), it waits for the idle event and does not hold the GIL. A job that stops for 10 minutes is
  cancelled.
- Progress: the latest (done, total, phase) goes out every 250 ms, from 250 ms after the start.
"""
from __future__ import annotations

import os
import threading
import time
from collections import deque
from typing import Any, Callable, Iterable, List, Optional, Sequence, TypeVar

from .. import log

T = TypeVar("T")
R = TypeVar("R")

THREADS = max(1, min(os.cpu_count() or 4, 16))
POOL_IDLE_S = 60.0
PROGRESS_EVERY_S = 0.25
PAUSE_LIMIT_S = 600.0


class Cancelled(Exception):
    """The job was cancelled (a cancel request, a newer job on the view, a closed view)."""


class _Pool:
    """Daemon worker threads that get work from one queue. Each thread stops after POOL_IDLE_S without work. One lock
    guards the queue and the two counts. A thread stops only while the queue is empty, and submit() starts a thread when
    there are more tasks than waiting threads."""

    def __init__(self) -> None:
        self.tasks: "deque[Callable[[], None]]" = deque()
        self.cv = threading.Condition()
        self.alive = 0
        self.idle = 0  # the threads in cv.wait
        self.size = THREADS

    def submit(self, fn: Callable[[], None]) -> None:
        with self.cv:
            self.tasks.append(fn)
            if len(self.tasks) > self.idle and self.alive < self.size:
                self.alive += 1
                threading.Thread(target=self._main, name=f"varpane-pool-{self.alive}", daemon=True).start()
            self.cv.notify()

    def _main(self) -> None:
        while True:
            with self.cv:
                while not self.tasks:
                    self.idle += 1
                    woken = self.cv.wait(POOL_IDLE_S)
                    self.idle -= 1
                    if not woken and not self.tasks:  # a task can arrive exactly at the timeout
                        self.alive -= 1
                        return
                fn = self.tasks.popleft()
            try:
                fn()
            except BaseException:  # tasks catch their own errors. This is the last protection
                log.exception("pool task failed")
            del fn  # it holds the arrays of its job


_pool: Optional[_Pool] = None
_pool_lock = threading.Lock()


def pool() -> _Pool:
    global _pool
    with _pool_lock:
        if _pool is None:
            _pool = _Pool()
        return _pool


def set_threads(n: int) -> None:
    """For tests and benchmarks: the number of pool threads (1 = all work on the driver of the job)."""
    global THREADS
    THREADS = max(1, n)
    p = pool()
    p.size = THREADS


class Job:
    """One piece of background work that can be cancelled, with progress and pauses."""

    def __init__(self, kind: str, busy_check: Callable[[], bool] = lambda: False,
                 send_progress: Optional[Callable[[int, int, str], None]] = None) -> None:
        self.kind = kind
        self.busy_check = busy_check
        self.send_progress = send_progress
        self.cancel_event = threading.Event()
        self.reason = "Cancelled."
        self.progress: Optional[tuple] = None
        self.started = time.monotonic()
        self.paused_s = 0.0
        self._sent: Optional[tuple] = None
        self._timer: Optional[threading.Thread] = None
        self.done = threading.Event()
        self._finish_cbs: List[Callable[[], None]] = []
        self._cb_lock = threading.Lock()

    # ---- control ----------------------------------------------------------------------------

    def cancel(self, reason: str = "Cancelled.") -> None:
        self.reason = reason
        self.cancel_event.set()

    @property
    def cancelled(self) -> bool:
        return self.cancel_event.is_set()

    def check(self) -> None:
        """Between chunks: raise Cancelled, or wait while user code runs."""
        if self.cancel_event.is_set():
            raise Cancelled(self.reason)
        if self.busy_check():
            t0 = time.monotonic()
            while self.busy_check():
                if self.cancel_event.wait(0.02):
                    raise Cancelled(self.reason)
                if time.monotonic() - t0 > PAUSE_LIMIT_S:
                    self.cancel("The session stayed busy for 10 minutes.")
                    raise Cancelled(self.reason)
            self.paused_s += time.monotonic() - t0

    def set_progress(self, done: int, total: int, phase: str) -> None:
        self.progress = (int(done), int(total), phase)

    def start_progress(self) -> None:
        if self.send_progress is None or self._timer is not None:
            return

        def loop() -> None:
            while not self.done.wait(PROGRESS_EVERY_S):
                p = self.progress
                if p is not None and p != self._sent:
                    self._sent = p
                    try:
                        self.send_progress(*p)  # type: ignore[misc]
                    except BaseException:
                        pass

        self._timer = threading.Thread(target=loop, name="varpane-progress", daemon=True)
        self._timer.start()

    def finish(self) -> None:
        with self._cb_lock:
            self.done.set()
            cbs, self._finish_cbs = self._finish_cbs, []
        for cb in cbs:
            try:
                cb()
            except BaseException:
                pass

    def on_finish(self, cb: Callable[[], None]) -> None:
        """cb() after the job is complete (immediately if it is already complete)."""
        with self._cb_lock:
            if not self.done.is_set():
                self._finish_cbs.append(cb)
                return
        cb()

    # ---- parallel work ------------------------------------------------------------------------

    def map(self, fn: Callable[[T], R], items: Sequence[T], phase: Optional[str] = None,
            total: Optional[int] = None, weight: Optional[Callable[[T], int]] = None, threads: Optional[int] = None) -> List[R]:
        """fn over the items on the pool. The results are in order. Checks for a cancel and pauses between
        items. Raises the first error (or Cancelled) after all started items are complete. `threads`: use fewer threads
        than the pool has."""
        n = len(items)
        if n == 0:
            return []
        self.check()
        if phase is not None and (self.progress is None or self.progress[2] != phase):
            self.set_progress(0, total if total is not None else n, phase)
        results: List[Any] = [None] * n
        limit = THREADS if threads is None else min(threads, THREADS)
        if limit <= 1 or n == 1:
            done_w = 0
            for i, it in enumerate(items):
                self.check()
                results[i] = fn(it)
                if phase is not None:
                    done_w += weight(it) if weight else 1
                    self.set_progress(done_w, total if total is not None else n, phase)
            return results
        state = {"next": 0, "left": n, "err": None, "done_w": 0}
        lock = threading.Lock()
        finished = threading.Event()

        def worker() -> None:
            while True:
                with lock:
                    i = state["next"]
                    if i >= n or state["err"] is not None:
                        # nothing more to start: count the items that never ran
                        if i < n:
                            state["left"] -= n - i
                            state["next"] = n
                        if state["left"] <= 0:
                            finished.set()
                        return
                    state["next"] = i + 1
                try:
                    self.check()
                    results[i] = fn(items[i])
                    err = None
                except BaseException as e:  # noqa: BLE001 - the driver gets the error
                    err = e
                with lock:
                    if err is not None and state["err"] is None:
                        state["err"] = err
                    if phase is not None and err is None:
                        state["done_w"] += weight(items[i]) if weight else 1
                        self.set_progress(state["done_w"], total if total is not None else n, phase)
                    state["left"] -= 1
                    if state["left"] <= 0:
                        finished.set()
                        return

        workers = min(limit, n)
        p = pool()
        for _ in range(workers):
            p.submit(worker)
        finished.wait()
        if state["err"] is not None:
            raise state["err"]
        return results


def spans(n: int, size: int) -> List[tuple]:
    return [(lo, min(n, lo + size)) for lo in range(0, n, size)]


def drop_tracebacks(e: Optional[BaseException]) -> None:
    """Clears the tracebacks of an exception and of its context chain. The error of a job stays after its except block
    (the state of map, the driver's `err`): its traceback holds the frames that hold it. This cycle keeps the arrays of
    the job (and through them the user's buffers) until the cycle collector runs."""
    seen = set()
    while e is not None and id(e) not in seen:
        seen.add(id(e))
        e.__traceback__ = None
        e = e.__cause__ or e.__context__


def run_job(job: Job, body: Callable[[Job], Any], on_done: Callable[[Any, Optional[BaseException]], None]) -> threading.Thread:
    """Runs body(job) on a driver thread. on_done(result, error) runs there after that."""

    def main() -> None:
        result: Any = None
        err: Optional[BaseException] = None
        try:
            job.start_progress()
            result = body(job)
        except BaseException as e:  # noqa: BLE001 - each result goes to on_done
            err = e
        finally:
            job.finish()
        try:
            on_done(result, err)
        except BaseException:
            log.exception("job completion failed")
        finally:
            if err is not None:
                drop_tracebacks(err)

    t = threading.Thread(target=main, name=f"varpane-job-{job.kind}", daemon=True)
    t.start()
    return t


def iter_chunks(job: Job, n: int, size: int, phase: str) -> Iterable[tuple]:
    """Sequential chunks, with a check and progress before each chunk (single-threaded loops)."""
    for lo in range(0, n, size):
        job.check()
        job.set_progress(lo, n, phase)
        yield lo, min(n, lo + size)
