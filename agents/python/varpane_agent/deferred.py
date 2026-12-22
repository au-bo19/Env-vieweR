"""Requests that get their reply later: a handler returns DEFERRED and replies through its ReqCtx.

ReqCtx (agent.py makes one for each request):
    rid                         the request ID
    reply(result=, error=, parts=)   sends the response (from any thread. The connection writes one frame at a time)
    progress(done, total, phase)     sends a progress event for this request
    later(fn)                   runs fn() on the worker thread when the session is idle, and replies with
                                its (result, parts) or its ProtoError: for pages that waited for a job
    undo                        set by a handler that changes state for the client (a new view, the baseline of
                                the list): agent.py calls it when the client does not get the result
"""
from __future__ import annotations

from typing import Any, Callable, Optional


class _Deferred:
    def __repr__(self) -> str:
        return "DEFERRED"


DEFERRED: Any = _Deferred()


class ReqCtx:
    """The reply channel of a request. The default channel (for tests that call Service.handle directly) collects the replies."""

    def __init__(self, rid: int = 0, reply: Optional[Callable[..., None]] = None,
                 progress: Optional[Callable[[int, int, str], None]] = None,
                 later: Optional[Callable[[Callable[[], Any]], None]] = None) -> None:
        self.rid = rid
        self._reply = reply
        self._progress = progress
        self._later = later
        self.undo: Optional[Callable[[], None]] = None
        self.replies: list = []
        self.events: list = []

    def reply(self, result: Any = None, error: Any = None, parts: Any = None) -> None:
        if self._reply is not None:
            self._reply(result=result, error=error, parts=parts)
        else:
            self.replies.append((result, error, parts))

    def progress(self, done: int, total: int, phase: str) -> None:
        if self._progress is not None:
            self._progress(done, total, phase)
        else:
            self.events.append((done, total, phase))

    def later(self, fn: Callable[[], Any]) -> None:
        if self._later is not None:
            self._later(fn)
            return
        from .errors import ProtoError
        try:
            result, parts = fn()
            self.reply(result=result, parts=parts)
        except ProtoError as e:
            self.reply(error=e)
