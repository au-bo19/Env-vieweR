"""The agent: the connection, the new connection with backoff, the reader and worker threads, and events.

Threads (all are daemons. Each body catches BaseException, so nothing reaches threading.excepthook):
- varpane-io: connects, does the handshake, reads frames. Replies to `cancel` immediately, and with `BUSY`
  when user code runs (the frame check). Puts all other requests in a queue.
- varpane-worker: runs the requests one at a time and sends events. Reads user objects only after the
  frame check shows that the session is idle, and checks again before the reply: if the user typed a
  command in the meantime, the worker discards the result and replies with BUSY.
- Jobs (engine/jobs.py): sorts, filters, profiles and size estimates run on their own threads. The
  request stays in progress (the handler returned DEFERRED), and the job replies to it. The worker makes the
  pages that waited for a job ("later") when the session is idle again.
The hooks on the main thread only put a tuple in a SimpleQueue.
"""

from __future__ import annotations

import os
import queue
import sys
import threading
import time
from typing import Any, Callable, Dict, Optional

from . import __version__, config, log
from .deferred import DEFERRED, ReqCtx
from .engine.lazy_duckdb import give_back_connections
from .errors import ProtoError, bad_request, busy, cancelled
from .hooks import user_code_running
from .protocol import (MAX_FRAME_LEN, PROTOCOL_VERSION, Connection, ConnectionClosed, FramingError,
                       make_hello)
from .service import Service


class Agent:
    def __init__(self, service: Service, kind: str, label: str, frontend: Callable[[], str],
                 ipc: str, token: str, on_busy_seen: Optional[Callable[[], None]] = None,
                 busy_check: Callable[[], bool] = user_code_running, link_id: Optional[str] = None) -> None:
        self.service = service
        self.kind = kind
        self.label = label
        self.frontend = frontend
        self.ipc = ipc
        self.token = token
        # The link of the Jupyter bridge (the URI of the notebook), sent back in hello. An argument, never an
        # environment variable: that would go into all processes that the user starts from the kernel.
        self.link_id = link_id
        self.on_stop: Optional[Callable[[], None]] = None
        self.on_busy_seen = on_busy_seen
        self.busy_check = busy_check
        self.q: "queue.SimpleQueue[tuple]" = queue.SimpleQueue()
        self.conn: Optional[Connection] = None
        self.stopped = threading.Event()
        self.welcomed = threading.Event()
        self.session_id: Optional[str] = None
        self.cancelled: set = set()
        self.running_id: Optional[int] = None
        self.connects = 0
        self.stats: Dict[str, int] = {"requests": 0, "busy": 0, "overruns": 0, "errors": 0}
        service.busy_check = busy_check
        service.is_cancelled = lambda rid: rid in self.cancelled

    # ---- lifecycle ---------------------------------------------------------------------------

    def start(self) -> None:
        threading.Thread(target=self._io_main, name="varpane-io", daemon=True).start()
        threading.Thread(target=self._worker_main, name="varpane-worker", daemon=True).start()
        try:
            import atexit
            atexit.register(self._at_exit)
        except BaseException:
            pass
        if hasattr(os, "register_at_fork"):
            try:
                os.register_at_fork(after_in_child=self._forked)
            except BaseException:
                pass

    def stop(self, reason: str = "stopped") -> None:
        self.stopped.set()
        f, self.on_stop = self.on_stop, None
        if f is not None:
            try:
                f()  # removes the hooks of the session
            except BaseException:
                pass
        c = self.conn
        if c is not None:
            try:
                c.send({"type": "event", "method": "bye", "params": {"reason": reason}})
            except BaseException:
                pass
            c.close()
        self.q.put(("stop",))

    def _forked(self) -> None:
        # In a forked child process: never touch the socket of the parent. There are no threads here.
        self.stopped.set()
        self.conn = None

    def _at_exit(self) -> None:
        t = threading.Thread(target=self.stop, args=("exit",), daemon=True)
        t.start()
        t.join(config.BYE_TIMEOUT_MS / 1000)

    # ---- hooks (main thread) -----------------------------------------------------------------

    def on_idle(self) -> None:
        self.q.put(("idle",))

    def on_busy(self) -> None:
        self.q.put(("busy",))
        give_back_connections()

    # ---- io thread ---------------------------------------------------------------------------

    def _io_main(self) -> None:
        attempt = 0
        while not self.stopped.is_set():
            try:
                outcome = self._connect_once()
            except BaseException:
                log.exception("connection attempt failed unexpectedly")
                outcome = "failed"
            if outcome == "rejected" or self.stopped.is_set():
                return
            if outcome == "served":
                attempt = 0
            delays = config.RECONNECT_DELAYS_S
            delay = delays[-1] if outcome == "no_welcome" else delays[min(attempt, len(delays) - 1)]
            attempt += 1
            self.stopped.wait(delay)

    def _connect_once(self) -> str:
        try:
            conn = Connection(self.ipc)
        except BaseException as e:
            log.debug(f"connect to {self.ipc} failed: {e!r}")
            return "failed"
        timer = threading.Timer(config.HANDSHAKE_TIMEOUT_S, conn.close)
        timer.daemon = True
        try:
            hello = make_hello(self.token, self.kind, self.label, frontend=self.frontend(), agent_version=__version__)
            if self.link_id:
                hello["link_id"] = self.link_id
            timer.start()
            conn.send(hello)
            reply = conn.recv().header
        except (ConnectionClosed, FramingError, OSError) as e:
            conn.close()
            log.info(f"handshake failed ({e!r}); a wrong token or an extension that went away")
            return "no_welcome"
        finally:
            timer.cancel()
        if reply.get("type") == "reject":
            conn.close()
            log.warn(f"the extension rejected this agent: {reply.get('message')}")
            return "rejected"
        if reply.get("type") != "welcome":
            conn.close()
            return "no_welcome"
        conn.decoder.max_frame_len = MAX_FRAME_LEN
        self.session_id = reply.get("session_id")
        self.connects += 1
        log.info(f"connected as {self.session_id} (protocol {reply.get('protocol')}, connection {self.connects})")
        # Cleared here, before the thread reads a frame: a cancel can arrive before the worker sees "connected".
        self.cancelled = set()
        self.q.put(("connected", conn))
        self.conn = conn
        self.welcomed.set()
        try:
            while not self.stopped.is_set():
                frame = conn.recv()
                self._dispatch(conn, frame.header)
        except ConnectionClosed:
            log.info("the extension closed the connection")
        except FramingError as e:
            log.warn(f"framing error, closing: {e}")
        except BaseException:
            log.exception("reader failed")
        finally:
            self.conn = None
            self.welcomed.clear()
            conn.close()
            self.q.put(("disconnected", conn))
        return "served"

    def _dispatch(self, conn: Connection, h: Dict[str, Any]) -> None:
        if h.get("type") != "request":
            log.debug(f"ignored a {h.get('type')!r} frame")
            return
        rid = h.get("id")
        if type(rid) is not int or rid < 1 or rid >= 2 ** 53:  # the response sends it back: below 2^53
            log.warn(f"request without a valid id: {h.get('method')!r}")
            return
        method = h.get("method")
        if method == "cancel":
            p = h.get("params")
            target = p.get("id") if type(p) is dict else None
            if type(target) is not int or target < 1 or target >= 2 ** 53:
                self._reply(conn, rid, error=bad_request("id must be a positive integer"))
                return
            self.cancelled.add(target)
            try:
                self.service.cancel(target)  # a job, or a request that waits for a job
            except BaseException:
                log.exception("cancel failed")
            self._reply(conn, rid, result={})
            return
        if self.busy_check():
            self.stats["busy"] += 1
            if self.on_busy_seen:
                self.on_busy_seen()
            self._reply(conn, rid, error=busy())
            return
        self.q.put(("req", conn, h))

    # ---- worker thread -----------------------------------------------------------------------

    def _worker_main(self) -> None:
        while True:
            try:
                item = self.q.get()
                kind = item[0]
                if kind == "stop":
                    return
                if kind == "req":
                    self._run(item[1], item[2])
                elif kind == "later":
                    self._later(item[1], item[2], item[3])
                elif kind == "idle":
                    self._idle()
                elif kind == "busy":
                    self._event("busy", {"exec_count": self.service.generation + 1})
                elif kind in ("connected", "disconnected"):
                    self.service.reset()
            except BaseException:
                log.exception("worker step failed")

    def _idle(self) -> None:
        s = self.service
        s.generation += 1
        self._event("idle", {"generation": s.generation, "exec_count": s.generation})
        if s.views.views and not self.busy_check():
            for vid, reason in s.stale_views():
                self._event("view_stale", {"view_id": vid, "reason": reason})

    def _run(self, conn: Connection, h: Dict[str, Any]) -> None:
        rid = h["id"]
        method = h.get("method")
        if conn is not self.conn:
            return  # from a connection that closed
        if rid in self.cancelled:
            self.cancelled.discard(rid)
            self._reply(conn, rid, error=cancelled())
            return
        if self.busy_check():
            if self.on_busy_seen:
                self.on_busy_seen()
            self._reply(conn, rid, error=busy())
            return
        self.stats["requests"] += 1
        t0 = time.perf_counter()
        self.running_id = rid
        ctx = self.service.ctx = self._ctx(conn, rid)
        try:
            params = h.get("params", {})
            out = self.service.handle(method, params if params is not None else {})  # type: ignore[arg-type]
            if out is DEFERRED:  # a job (or a waiting page) replies to it
                if rid in self.cancelled:
                    self.service.cancel(rid)  # the cancel came before the page waited (for a job: Service._track)
                return
            result, parts = out
        except ProtoError as e:
            # Without its traceback: if `err` kept the traceback (this frame, the frames of the handler and
            # their locals, which include the table of the user), the traceback would form a cycle with it and
            # keep the table alive until the cycle collector ran. The symptom was "data_changed" instead of
            # "removed" after a TOO_LARGE sort and a new value for the frame.
            result, parts, err = None, None, e.with_traceback(None)
        except BaseException as e:
            self.stats["errors"] += 1
            log.exception(f"{method} failed")
            result, parts, err = None, None, ProtoError("INTERNAL", f"The agent failed: {type(e).__name__}.")
        else:
            err = None
        finally:
            self.running_id = None
        ms = (time.perf_counter() - t0) * 1000
        if ms > config.REQUEST_BUDGET_MS:
            self.stats["overruns"] += 1
            log.warn(f"{method} took {ms:.1f} ms (budget {config.REQUEST_BUDGET_MS} ms)")
        if self.busy_check():
            # User code started while the worker read its objects: the result can be inconsistent.
            err = busy()
        elif rid in self.cancelled:
            err = cancelled()
        self.cancelled.discard(rid)
        if err is None and self._reply(conn, rid, result=result, parts=parts):
            return
        if ctx.undo is not None:
            ctx.undo()  # the client does not know the new state, so it could never close the view, for example
        if err is not None:
            self._reply(conn, rid, error=err)

    def _ctx(self, conn: Connection, rid: int) -> ReqCtx:
        """The reply channel of one request, usable from all threads (jobs)."""

        def reply(result: Any = None, error: Optional[ProtoError] = None, parts: Any = None) -> None:
            if conn is self.conn:  # else the ID can belong to a request of the new connection
                self.cancelled.discard(rid)
                self._reply(conn, rid, result=result, error=error, parts=parts)

        def progress(done: int, total: int, phase: str) -> None:
            if conn is self.conn:
                self._event("progress", {"id": rid, "done": int(done), "total": int(total), "phase": phase})

        def later(fn: Callable[[], Any]) -> None:
            self.q.put(("later", conn, rid, fn))

        return ReqCtx(rid, reply, progress, later)

    def _later(self, conn: Connection, rid: int, fn: Callable[[], Any]) -> None:
        """A request that waited for a job: the worker makes it now, when the session is idle."""
        if conn is not self.conn:
            return
        if rid in self.cancelled:
            self.cancelled.discard(rid)
            self._reply(conn, rid, error=cancelled())
            return
        if self.busy_check():
            self._retry_later(conn, rid, fn)  # wait for the idle event and do not block the worker
            return
        self.service.ctx = self._ctx(conn, rid)
        try:
            out = fn()
            result, parts = out if type(out) is tuple else (out, None)
            if self.busy_check():
                self._retry_later(conn, rid, fn)
                return
            self._reply(conn, rid, result=result, parts=parts)
        except ProtoError as e:
            self._reply(conn, rid, error=e)
        except BaseException as e:
            log.exception("a deferred request failed")
            self._reply(conn, rid, error=ProtoError("INTERNAL", f"The agent failed: {type(e).__name__}."))

    def _retry_later(self, conn: Connection, rid: int, fn: Callable[[], Any]) -> None:
        t = threading.Timer(0.02, lambda: self.q.put(("later", conn, rid, fn)))
        t.daemon = True
        t.start()

    # ---- sending -----------------------------------------------------------------------------

    def _reply(self, conn: Connection, rid: int, result: Any = None, error: Optional[ProtoError] = None, parts: Any = None) -> bool:
        """Sends the response. False when it did not go out as given."""
        if error is not None:
            frame = {"type": "response", "id": rid, "error": error.to_json()}
        else:
            frame = {"type": "response", "id": rid, "result": result}
        try:
            conn.send(frame, parts)
            return True
        except ConnectionClosed:
            pass
        except BaseException:
            log.exception("sending a response failed")
            if error is None:
                try:
                    conn.send({"type": "response", "id": rid, "error": {"code": "INTERNAL", "message": "The agent could not encode the reply."}})
                except BaseException:
                    pass
        return False

    def _event(self, method: str, params: Dict[str, Any]) -> None:
        c = self.conn
        if c is None:
            log.debug(f"{method} event dropped: not connected")
            return
        try:
            c.send({"type": "event", "method": method, "params": params})
        except BaseException as e:
            log.debug(f"{method} event not sent: {e!r}")


def describe() -> str:
    return f"varpane_agent {__version__} on Python {sys.version.split()[0]} (protocol {PROTOCOL_VERSION})"
