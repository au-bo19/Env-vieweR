"""Open table views: get_page, get_cell, close_view, and the stale state (view_stale).

A view holds its table through a weak reference when the type permits it (pandas, polars, numpy
and pyarrow objects permit it). Thus Python frees a frame that the user deletes or gives a new value, also
while its tab is open. The Source of the adapter also holds no reference to the object.

The stale state (checked at idle events, and before the first page of each generation):
- the object was freed                       -> view_stale "removed", requests get STALE;
- the same object, a new shape or new column types -> view_stale "shape_changed", requests get STALE;
- the path now gives a different object      -> view_stale "data_changed". Pages continue to come from
                                                the old object while it is alive.
For a table in a container (d["train"], obj.df) the path tells more than the old object: "data_changed" when it
gives a different table, also if the old one was freed, and "removed" when it gives no table.
A derived value (a column of a table, paths.lookup) is a new object at each lookup: only its shape is compared.

A view also has a sort and a filter (engine/viewjobs.py). Its ViewState holds the visible rows
(idx, else perm, else all rows). Pages get those rows from each column (Source.write_rows) and carry
row_ids and nrows_visible. While a sort job shows its first screen, the pages of the first rows come
from it at the provisional version, and the pages after the first screen wait for the job.
"""

from __future__ import annotations

import threading
import weakref
from typing import Any, Callable, Dict, List, Optional, Tuple

from . import config, log
from .classify import type_info
from .deferred import DEFERRED
from .engine.cost import Confirmations
from .engine.lazy import previewable
from .engine.viewjobs import ViewState
from .errors import ProtoError, bad_request, brief
from .page import PageWriter, cut_utf8, encode_text
from .paths import holds


STALE_TEXT = {"removed": "The variable was removed.", "replaced": "The table was replaced; reopen it.",
              "shape_changed": "The table changed shape; reopen it."}


class View:
    __slots__ = ("id", "path", "derived", "ref", "source", "fp", "stale", "notified", "checked_gen",
                 "lock", "last_version", "state", "job", "conf", "profiles", "converted", "origin", "provider", "complete", "estimate")

    def __init__(self, vid: str, path: list, obj: Any, source: Any, derived: bool) -> None:
        self.id = vid
        self.path = path
        self.derived = derived
        # The view holds a variable or an entry of a container through a weak reference, so a delete frees it. A
        # derived value (a DataFrame column opened from the pane) is a temporary object that only the view
        # refers to. Thus the view holds it through a strong reference. It shares the data of its parent.
        self.ref: Callable[[], Any]
        if not derived:
            try:
                self.ref = weakref.ref(obj)
            except TypeError:
                self.ref = lambda o=obj: o
        else:
            self.ref = lambda o=obj: o
        self.source = source
        self.fp = source.shape_key(obj) if derived else source.fingerprint(obj)
        # Guards last_version, state, job, and the first screen and waiting requests of the job. The worker and
        # the job threads use it for short steps only.
        self.lock = threading.Lock()
        self.last_version = 1
        self.state = ViewState(1, source.nrows)
        self.job: Any = None                  # the running sort or filter (engine/viewjobs.py)
        self.conf = Confirmations()           # TOO_SLOW, then the same request confirms
        self.profiles: Dict[Any, Any] = {}    # column_profile results
        self.converted: Dict[int, Any] = {}   # object strings, converted to Arrow
        self.stale: Optional[str] = None      # "removed" | "replaced" | "shape_changed" while requests fail
        self.notified: Optional[str] = None   # the last reason sent in view_stale
        self.checked_gen = -1
        # Only for a preview of a lazy query: the lazy object (a weak reference), its provider (engine/lazy.py), whether
        # the preview has all rows of the query, and the running size estimate. `ref` then gives the small table.
        self.origin: Optional[Callable[[], Any]] = None
        self.provider: Any = None
        self.complete = False
        self.estimate: Any = None

    def new_version(self) -> int:
        """The next view_version (with the lock held). Versions are never used again and never go down."""
        self.last_version += 1
        return self.last_version


# Integers in headers stay below 2^53 (protocol/README.md). A row_start of 2^53 was sent back in the page
# header, which then broke the schema (found by the fuzz test).
MAX_COUNT = 2 ** 53 - 1


def _int(x: Any, what: str, lo: int = 0, hi: Optional[int] = MAX_COUNT) -> int:
    if type(x) is not int or x < lo or (hi is not None and x > hi):
        raise bad_request(what)
    return x


class Views:
    def __init__(self) -> None:
        self.views: Dict[str, View] = {}
        self._next = 1

    @property
    def version(self) -> int:
        return self.state.version

    def clear(self) -> None:
        for v in self.views.values():
            for job in (v.job, v.estimate):
                if job is not None:
                    job.cancel("The connection closed.")
        self.views.clear()

    def open(self, path: list, obj: Any, adapter: Any, derived: bool) -> Dict[str, Any]:
        return self._result(self._add(path, obj, adapter, derived))

    def open_preview(self, path: list, lazy: Any, table: Any, provider: Any) -> Dict[str, Any]:
        """A view of the first rows of a lazy query. Only the view holds the small table."""
        v = self._add(path, table, type_info(type(table)).adapter, False)
        v.ref = lambda: table
        v.provider = provider
        try:
            v.origin = weakref.ref(lazy)
        except TypeError:
            v.origin = lambda: lazy
        v.complete = v.source.nrows < config.PREVIEW_ROWS
        return {**self._result(v), "preview": {"complete": v.complete, "collect_call": provider.collect_call()}}

    def _add(self, path: list, obj: Any, adapter: Any, derived: bool) -> View:
        source = adapter.open(obj)
        vid = f"v{self._next}"
        self._next += 1
        v = View(vid, path, obj, source, derived)
        self.views[vid] = v
        return v

    def _result(self, v: View) -> Dict[str, Any]:
        source = v.source
        return {"view_id": v.id, "view_version": v.state.version, "nrows": source.nrows, "ncols": len(source.columns), "columns": source.columns}

    def get(self, p: Dict[str, Any]) -> View:
        vid = p.get("view_id")
        if type(vid) is not str:
            raise bad_request("view_id must be a string")
        v = self.views.get(vid)
        if v is None:
            raise ProtoError("NOT_FOUND", f"No view {brief(vid, quote=False)}.")
        return v

    def close(self, p: Dict[str, Any]) -> None:
        v = self.get(p)
        for job in (v.job, v.estimate):
            if job is not None:
                job.cancel("The view was closed.")
        del self.views[v.id]

    # ---- staleness ---------------------------------------------------------------------------

    def check(self, v: View, resolve: Callable[[list], Any], generation: int, notify: bool = True) -> Optional[str]:
        """Checks one view again. Returns a new reason to send in view_stale, or None. Requests check
        with notify=False: they send no event, so the reason stays new for the check at the idle event, which
        sends it. (A request that found the table freed used it before, and no view_stale came.)"""
        v.checked_gen = generation
        obj = v.ref()
        reason: Optional[str] = None
        if v.origin is not None:
            reason = self._check_origin(v, resolve)
        elif v.derived:
            # Derived values are new objects at each lookup: compare the object that the path gives now.
            try:
                cur = resolve(v.path)
                fp = v.source.shape_key(cur)
            except BaseException:
                cur, fp = None, None
            if cur is None:
                reason = "removed"
            elif fp != v.fp:
                v.stale = reason = "shape_changed"
        elif len(v.path) > 1:
            reason = self._check_entry(v, obj, resolve)
        elif obj is None:
            v.stale = reason = "removed"
        else:
            try:
                fp = v.source.fingerprint(obj)
            except BaseException:
                fp = None
            if fp != v.fp:
                v.stale = reason = "shape_changed"
            else:
                try:
                    cur = resolve(v.path)
                except BaseException:
                    cur = None
                if cur is not obj:
                    reason = "data_changed"
        if reason is not None and reason != v.notified:
            if notify:
                v.notified = reason
            return reason
        return None

    def _check_origin(self, v: View, resolve: Callable[[list], Any]) -> Optional[str]:
        """The reason for a preview: its path gives a different object now. The rows stay available: the view holds them."""
        origin = v.origin()
        try:
            cur = resolve(v.path)
        except ProtoError as e:
            if e.code != "NOT_FOUND":
                return None
            cur = None
        except BaseException:
            cur = None
        if cur is not None and cur is origin:
            return None
        if origin is not None and len(v.path) > 1 and "entry" in v.path[-1]:
            try:
                if holds(resolve(v.path[:-1]), origin):  # only its position changed
                    return None
            except BaseException:
                pass
        return "data_changed" if cur is not None and previewable(type_info(type(cur))) else "removed"

    def _check_entry(self, v: View, obj: Any, resolve: Callable[[list], Any]) -> Optional[str]:
        """The reason for a table in a container."""
        if obj is not None and self._changed(v, obj):
            v.stale = "shape_changed"
            return "shape_changed"
        try:
            cur = resolve(v.path)
        except ProtoError as e:
            if e.code != "NOT_FOUND" and obj is not None:
                return None  # TOO_SLOW: the lookup did not get to the entry, which tells nothing about the table
            cur = None
        except BaseException:
            cur = None
        if cur is obj and obj is not None:
            return None
        table = type_info(type(cur)).adapter is not None
        if obj is None:
            v.stale = "replaced" if table else "removed"
        elif "entry" in v.path[-1]:
            # The path has the position of the entry. A delete before it moves the table, but does not change it.
            try:
                if holds(resolve(v.path[:-1]), obj):
                    return None
            except BaseException:
                pass
        return "data_changed" if table else "removed"

    def check_all(self, resolve: Callable[[list], Any], generation: int) -> List[Tuple[str, str]]:
        out = []
        for v in list(self.views.values()):
            try:
                r = self.check(v, resolve, generation)
            except BaseException:
                log.exception(f"staleness check of {v.id} failed")
                r = None
            if r:
                out.append((v.id, r))
        return out

    def _changed(self, v: View, obj: Any) -> bool:
        try:
            fp = v.source.shape_key(obj) if v.derived else v.source.fingerprint(obj)
        except BaseException:
            return True
        return fp != v.fp

    def live(self, v: View) -> Any:
        if v.stale is not None:
            raise ProtoError("STALE", STALE_TEXT[v.stale])
        obj = v.ref()
        if obj is None:
            v.stale = "removed"
            raise ProtoError("STALE", STALE_TEXT["removed"])
        return obj

    # ---- requests ----------------------------------------------------------------------------

    def _rows(self, v: View, need: Any, ctx: Any, answer: Any) -> Any:
        """(row mapping, version, nvisible) for a request. DEFERRED when it must wait for a sort job
        after its first screen (`need(first)` tells if the first screen covers the request)."""
        with v.lock:
            job = v.job
            st = v.state
            if job is not None and job.first is not None:
                first = job.first
                if need(first) or len(first) >= job.first_visible:  # not st: the sort can run the filter again
                    return first, job.first_version, job.first_visible
                if ctx is not None:
                    job.waiting.append((ctx, answer))
                    return DEFERRED
            return st.rows, st.version, st.nvisible

    def get_page(self, v: View, p: Dict[str, Any], ctx: Any = None) -> Any:
        start = _int(p.get("row_start"), "row_start must be a non-negative integer")
        count = _int(p.get("row_count"), f"row_count must be an integer from 0 to {config.PAGE_MAX_ROWS}", 0, config.PAGE_MAX_ROWS)
        cols = p.get("columns")
        ncols = len(v.source.columns)
        if type(cols) is not list or not all(type(c) is int and 0 <= c < ncols for c in cols):
            raise bad_request("columns must be valid column indices")
        dk = p.get("dicts_known")
        if dk is None:
            dk = {}
        elif type(dk) is not dict:
            raise bad_request("dicts_known must be an object")
        r = self._rows(v, lambda first: start + count <= len(first), ctx, lambda: self.get_page(v, p, None))
        if r is DEFERRED:
            return DEFERRED
        rows, version, nvisible = r
        obj = self.live(v)
        avail = nvisible if rows is None else min(nvisible, len(rows))
        n = max(0, min(count, avail - start))
        w = PageWriter(n)
        ids = rows[start:start + n] if rows is not None and n > 0 else None
        if n:
            try:
                for c in cols:
                    if ids is None:
                        v.source.write_column(obj, w, c, start, n, dk)
                    else:
                        v.source.write_rows(obj, w, c, ids, dk)
            except ProtoError:
                raise
            except BaseException:
                # A different thread, or user code between GIL switches, can change the table while
                # the agent reads it: then the reply is STALE, not a crash.
                if self._changed(v, obj):
                    v.stale = "shape_changed"
                    raise ProtoError("STALE", "The table changed while it was being read; reopen it.") from None
                raise
        else:
            for c in cols:
                w.columns.append({"col": c, "encoding": "u8", "values": {"offset": 0, "length": 0}})
        header = {"view_id": v.id, "view_version": version, "row_start": start, "row_count": n,
                  "nrows_visible": nvisible, "columns": w.columns}
        if rows is not None:
            header["row_ids"] = w.row_ids(ids if ids is not None else [])
        return header, w.parts

    def get_cell(self, v: View, p: Dict[str, Any], ctx: Any = None) -> Any:
        row = _int(p.get("row"), "row must be a non-negative integer")
        col = _int(p.get("col"), "col out of range", 0, len(v.source.columns) - 1)
        mb = _int(p.get("max_bytes"), "max_bytes must be a positive integer", 1)
        r = self._rows(v, lambda first: row < len(first), ctx, lambda: (self.get_cell(v, p, None), None))
        if r is DEFERRED:
            return DEFERRED
        rows, _, nvisible = r
        if row >= nvisible:
            raise bad_request("row out of range")
        obj = self.live(v)
        text = v.source.cell_text(obj, int(rows[row]) if rows is not None else row, col)
        if text is None:
            text = "NA"
        b = encode_text(text)
        limit = min(mb, config.GET_CELL_MAX_BYTES)
        if len(b) <= limit:
            return {"text": text, "truncated": False}
        return {"text": cut_utf8(b, limit).decode("utf-8", "replace"), "truncated": True}
