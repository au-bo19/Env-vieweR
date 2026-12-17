"""The request handlers. No I/O here: agent.py calls `handle` on its worker thread (and tests call it
directly). Each handler returns (result, payload parts), raises ProtoError, or returns DEFERRED and replies
later through `self.ctx` (deferred.ReqCtx): sorts, filters, profiles and size estimates run as jobs on their
own threads (engine/), and pages after the first screen of a sort wait.
"""

from __future__ import annotations

from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

from . import config
from .classify import type_info
from .deferred import DEFERRED, ReqCtx
from .engine import viewjobs
from .errors import ProtoError, bad_request, brief, unsupported
from .listing import Listing, var_info
from .paths import children, resolve
from .summary import is_known, summarize, user_repr
from .views import Views

Namespace = Callable[[], Dict[str, Any]]


class Service:
    def __init__(self, namespace: Namespace, hidden: Optional[Callable[[str, Any], bool]] = None) -> None:
        self.namespace = namespace
        self.hidden = hidden or (lambda name, obj: False)
        self.listing = Listing()
        self.views = Views()
        self.generation = 0
        # The reply channel of the current request (agent.py sets it), the frame check for jobs,
        # and the cancel functions of the requests in progress.
        self.ctx = ReqCtx()
        self.busy_check: Callable[[], bool] = lambda: False
        self.inflight: Dict[int, Callable[[], None]] = {}

    def reset(self) -> None:
        """A new connection: no baseline for differences, no views."""
        self.listing.reset()
        self.views.clear()

    def items(self) -> Iterable[Tuple[str, Any]]:
        ns = self.namespace()
        for name, obj in list(dict.items(ns)):  # one atomic copy while the GIL is held
            if type(name) is not str or name.startswith("_") or self.hidden(name, obj):
                continue
            yield name, obj

    def resolve(self, path: Any) -> Any:
        return resolve(self.namespace(), path)

    def stale_views(self) -> List[Tuple[str, str]]:
        return self.views.check_all(self.resolve, self.generation)

    # ---- dispatch ----------------------------------------------------------------------------

    def handle(self, method: str, p: Dict[str, Any]) -> Tuple[Dict[str, Any], Optional[List[Any]]]:
        if type(p) is not dict:
            raise bad_request("params must be an object")
        h = getattr(self, "m_" + method, None) if type(method) is str and method.isidentifier() else None
        if h is None:
            raise unsupported(f"Unknown method {brief(method, quote=False)}.")
        return h(p)

    def m_list_variables(self, p: Dict[str, Any]) -> Tuple[Dict[str, Any], None]:
        since = p.get("since_generation")
        if since is not None and (type(since) is not int or since < 0):
            raise bad_request("since_generation must be a non-negative integer")
        return self.listing.list(self.items(), self.generation, since), None

    def m_get_children(self, p: Dict[str, Any]) -> Tuple[Dict[str, Any], None]:
        off, lim = p.get("offset"), p.get("limit")
        if type(off) is not int or off < 0:
            raise bad_request("offset must be a non-negative integer")
        if type(lim) is not int or not 0 <= lim <= config.MAX_CHILDREN:
            raise bad_request(f"limit must be an integer from 0 to {config.MAX_CHILDREN}")
        path = p.get("path")
        obj = self.resolve(path)
        kids, total = children(obj, off, lim)
        items = [var_info(name, list(path) + [elem], val) for name, elem, val in kids]
        return {"items": items, "total": total}, None

    def m_get_value_preview(self, p: Dict[str, Any]) -> Tuple[Dict[str, Any], None]:
        mc = p.get("max_chars")
        if type(mc) is not int or mc < 1:
            raise bad_request("max_chars must be a positive integer")
        mc = min(mc, config.PREVIEW_MAX_CHARS)
        obj = self.resolve(p.get("path"))
        ti = type_info(type(obj))
        text: Optional[str]
        if ti.base == "str":
            s = str.__getitem__(obj, slice(0, mc + 1))
            text = s
        elif is_known(ti) or ti.lazy:
            text = summarize(obj, limit=mc + 1, items=100, depth=3)
        else:
            text = user_repr(obj, mc)
            if text is None:
                text = f"<{ti.type_name}>"
        truncated = len(text) > mc
        return {"text": text[:mc], "truncated": truncated}, None

    def m_open_view(self, p: Dict[str, Any]) -> Tuple[Dict[str, Any], None]:
        path = p.get("path")
        obj = self.resolve(path)
        ti = type_info(type(obj))
        a = ti.adapter
        if a is None or not a.info(obj).get("viewable"):
            raise unsupported(f"A {ti.type_name} cannot be shown as a table.")
        return self.views.open(list(path), obj, a), None

    def m_get_page(self, p: Dict[str, Any]) -> Any:
        v = self.views.get(p)
        if v.checked_gen != self.generation:
            self.views.check(v, self.resolve, self.generation, notify=False)
        return self.views.get_page(v, p, self.ctx)

    def m_get_cell(self, p: Dict[str, Any]) -> Any:
        r = self.views.get_cell(self.views.get(p), p, self.ctx)
        return r if r is DEFERRED else (r, None)

    def m_close_view(self, p: Dict[str, Any]) -> Tuple[Dict[str, Any], None]:
        self.views.close(p)
        return {}, None

    def m_cancel(self, p: Dict[str, Any]) -> Tuple[Dict[str, Any], None]:
        i = p.get("id")
        if type(i) is not int or i < 1 or i >= 2 ** 53:
            raise bad_request("id must be a positive integer")
        self.cancel(i)
        return {}, None

    # ---- sort, filter, profiles --------------------------------------------------------------

    def cancel(self, rid: int) -> bool:
        """Cancels a job or a waiting request (from any thread). True when something was cancelled."""
        f = self.inflight.get(rid)
        if f is not None:
            f()
            return True
        for v in list(self.views.views.values()):
            job = v.job
            if job is None:
                continue
            for entry in list(job.waiting):
                if entry[0].rid == rid:
                    try:
                        job.waiting.remove(entry)
                    except ValueError:
                        return False
                    entry[0].reply(error=ProtoError("CANCELLED", "Cancelled."))
                    return True
        return False

    def _track(self, job: Any) -> None:
        rid = self.ctx.rid
        self.inflight[rid] = job.cancel
        job.on_finish(lambda: self.inflight.pop(rid, None))

    def _view_obj(self, p: Dict[str, Any]) -> Tuple[Any, Any]:
        v = self.views.get(p)
        if v.checked_gen != self.generation:
            self.views.check(v, self.resolve, self.generation, notify=False)
        return v, self.views.live(v)

    def m_set_sort(self, p: Dict[str, Any]) -> Any:
        v, obj = self._view_obj(p)
        keys = viewjobs.parse_keys(v.source.columns, p.get("keys"))
        # The job that the call started, not v.job: a job that ends immediately (TOO_SLOW) already cleared v.job.
        self._track(viewjobs.start_sort(v, obj, keys, p.get("keys"), self.ctx, self.busy_check))
        return DEFERRED

    def m_set_filter(self, p: Dict[str, Any]) -> Any:
        v, obj = self._view_obj(p)
        filters, search = p.get("filters"), p.get("search")
        from .engine.filters import check_filters
        check_filters(v.source.columns, filters, search, viewjobs.check_regex(v, obj))
        self._track(viewjobs.start_filter(v, obj, filters, search, self.ctx, self.busy_check))
        return DEFERRED

    def m_column_profile(self, p: Dict[str, Any]) -> Any:
        v, obj = self._view_obj(p)
        c, kind = p.get("col"), p.get("kind")
        if type(c) is not int or not 0 <= c < len(v.source.columns):
            raise bad_request("col out of range")
        if kind not in ("range", "levels"):
            raise bad_request('kind must be "range" or "levels"')
        hit = v.profiles.get((c, kind))
        if hit is not None:
            return hit, None
        viewjobs.start_profile(v, obj, c, kind, self.ctx, self.busy_check, self._track)
        return DEFERRED

    def m_estimate_size(self, p: Dict[str, Any]) -> Any:
        obj = self.resolve(p.get("path"))
        from .engine.sizeof import start_estimate
        start_estimate(obj, self.ctx, self.busy_check, self._track)
        return DEFERRED
