"""set_sort, set_filter and column_profile as jobs on a view.

The worker thread validates the request, reads the engine columns while the session is idle, checks the
memory budget, and starts a job. The request stays in progress until the job replies to it.

- One job for each view: a new set_sort or set_filter cancels the running job, which replies with CANCELLED.
- A sort shows its first screen (top-k) at a new version while the full sort runs. The pages for the rows
  after it wait for the job. The result carries the same version. If the job is cancelled or fails after its
  first screen, the view goes back to its old rows at a new version.
- A newer job reverts the first screen of the job that it replaces when it starts (begin_job). The old job can
  end much later (a polars sort does not stop), and then it changes nothing.
- View.new_version() gives each version at the moment when the rows change, so versions never go down.
- A filter examines only the current visible rows when the new set only makes the old set narrower, and no command
  of the user ran after the old filter: a command can change values in place, and then the old mask is not correct.
- For the same reason, a sort (also a clear of the sort) runs the filter and the search again on all rows when a
  command ran after them. It does this before its first screen, which then has the new number of visible rows. The
  memory check, the time estimate and its confirmation are for both. If the filter fails, the sort fails. Without
  a command, a sort uses the mask again.
- A MemoryError in a job becomes TOO_LARGE (the safety net for the limits that the budget cannot see).
- One assignment replaces the state of the view (ViewState), so that pages always read a consistent state.
"""
from __future__ import annotations

import gc
import json
import time
import weakref
from array import array
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from .. import config, log
from ..errors import ProtoError, bad_request, brief
from ..protocol import valid_text
from . import cost, jobs
from .columns import ArrowCol, ArrowStr, CatCol, ECol, NumCol, ObjStr, PolarsStr, PyCol, np_mod, pa_mod, unsortable
from .filters import (ARROW_SLICE, CHUNK, Plan, check_filters, check_pattern, compile_plan, evaluate, invalid_regex, narrows, py_predicate,
                      rows_of_mask, visible_rows)
from .jobs import Cancelled, Job, run_job, spans
from .pysort import order_values
from .sort import FIRST_SCREEN, Spec, order, top_k

CONVERT_SLICE = 1 << 16


class ViewState:
    """The content of a view: its sort and filter, and the visible rows (idx, else perm, else all rows)."""
    __slots__ = ("version", "keys", "perm", "filters", "search", "mask", "count", "idx", "nrows", "mask_gen")

    def __init__(self, version: int, nrows: int, keys: Optional[list] = None, perm: Any = None, filters: Optional[list] = None,
                 search: Optional[dict] = None, mask: Any = None, count: Optional[int] = None, idx: Any = None,
                 mask_gen: int = -1) -> None:
        self.version = version
        self.nrows = nrows
        self.keys = keys or []
        self.perm = perm
        self.filters = filters or []
        self.search = search
        self.mask = mask
        self.count = nrows if count is None else count
        self.idx = idx
        self.mask_gen = mask_gen  # the generation (the commands of the user) of the values that made the mask

    @property
    def rows(self) -> Any:
        """The visible row numbers in order, or None for all rows in table order."""
        return self.idx if self.idx is not None else self.perm

    @property
    def nvisible(self) -> int:
        return len(self.idx) if self.idx is not None else (self.count if self.mask is not None else self.nrows)

    def at(self, version: int) -> "ViewState":
        """The same content at a different version."""
        return ViewState(version, self.nrows, self.keys, self.perm, self.filters, self.search, self.mask, self.count, self.idx,
                         self.mask_gen)


class ViewJob(Job):
    """The sort or filter of a view: its first screen and the requests that wait for it (View.lock guards them)."""

    def __init__(self, kind: str, busy_check: Callable[[], bool], progress: Callable[[int, int, str], None]) -> None:
        super().__init__(kind, busy_check, progress)
        self.first: Any = None
        self.first_version = 0
        self.first_visible = 0  # the number of visible rows of the sort, for the pages of its first screen
        self.waiting: List[Tuple[Any, Callable[[], Any]]] = []


# ---- request parsing --------------------------------------------------------------------------------

def parse_keys(columns: List[Dict[str, Any]], keys: Any) -> List[Tuple[int, bool, bool]]:
    if type(keys) is not list:
        raise bad_request("keys must be an array")
    out: List[Tuple[int, bool, bool]] = []
    seen = set()
    for k in keys:
        if type(k) is not dict:
            raise bad_request("each sort key must be an object")
        c = k.get("col")
        if type(c) is not int or not 0 <= c < len(columns):
            raise bad_request(f"no column {brief(c)}")
        d, nl = k.get("desc"), k.get("nulls_last")
        if type(d) is not bool or type(nl) is not bool:
            raise bad_request("desc and nulls_last must be booleans")
        if c in seen:
            raise bad_request(f"column {brief(c)} is a sort key twice")
        seen.add(c)
        info = columns[c]
        if not info.get("sortable"):
            raise unsortable(info)
        out.append((c, d, nl))
    return out


def request_key(kind: str, a: Any, b: Any = None) -> str:
    return json.dumps([kind, a, b], sort_keys=True, default=str)


# ---- engine columns and conversions -----------------------------------------------------------------

def engine_columns(view: Any, obj: Any, cols: Sequence[int]) -> Dict[int, ECol]:
    """The engine columns for `cols` (read on the worker while the session is idle, without a copy of the
    values). The function uses again the converted object strings of the view, if the column has the same array."""
    out: Dict[int, ECol] = {}
    for c in cols:
        info = view.source.columns[c]
        f = getattr(view.source, "engine_column", None)
        if f is None:
            raise unsortable(info)
        origin = None
        if info.get("role") == "index":
            # An index cannot change in place. A level of a MultiIndex is a new array at each read.
            origin = origin_of(getattr(obj, "index", None))
            conv = _converted(view, c, origin)
            if conv is not None:
                out[c] = conv
                continue
        col = f(obj, c)
        if isinstance(col, ObjStr):
            col.origin = origin or origin_of(col.values)
            col = _converted(view, c, col.origin) or col
        out[c] = col
    return out


def origin_of(values: Any) -> Optional[tuple]:
    """Identifies the memory of a numpy array (or an index object): a weak reference to its owner, and the
    position in it. A weak reference does not keep a deleted column alive, and unlike an id it cannot match a
    later object. None when the object permits no weak reference."""
    pos = None
    np = np_mod()
    if np is not None and isinstance(values, np.ndarray):
        pos = (values.__array_interface__["data"][0], values.shape, values.strides)
        while isinstance(values.base, np.ndarray):
            values = values.base
    try:
        return weakref.ref(values), pos
    except TypeError:
        return None


def _converted(view: Any, c: int, origin: Optional[tuple]) -> Optional[ECol]:
    """The converted strings of column c, if they come from `origin`. Else the function removes them."""
    hit = view.converted.get(c)
    if hit is None:
        return None
    old, conv = hit
    if old is not None and origin is not None and old[0]() is not None and old[0]() is origin[0]() and old[1] == origin[1]:
        return conv
    view.converted.pop(c, None)
    return None


def string_bytes_estimate(col: ObjStr) -> int:
    """The bytes of the Arrow copy of an object string column: from a sample of its lengths."""
    n = col.n
    if n == 0:
        return 0
    step = max(1, n // 1000)
    tot = cnt = 0
    for i in range(0, n, step):
        x = col.values[i]
        if type(x) is str:
            tot += len(x) * 2  # UTF-8 uses up to approximately 3 bytes for each character. Most text uses approximately 1
        cnt += 1
    return int(tot / max(cnt, 1) * n) + 9 * n


def to_arrow(job: Job, view: Any, c: int, col: ObjStr) -> ECol:
    """Object strings to an Arrow large_string array, in slices of 64k rows (with a pause at busy events),
    cached on the view. Values must be str (subclasses through str.__str__, never their own methods) or
    missing. All other values are UNSUPPORTED. Without pyarrow: a Python list of str (PyCol)."""
    hit = _converted(view, c, col.origin)
    if hit is not None:
        return hit
    from ..adapters._common import is_missing
    pa = pa_mod()
    vals = col.values
    n = col.n
    chunks = []
    pylist: List[Any] = []
    for a, b in spans(n, CONVERT_SLICE):
        job.check()
        job.set_progress(a, n, "snapshot")
        piece = []
        for x in vals[a:b]:
            if type(x) is str:
                piece.append(x)
            elif issubclass(type(x), str):  # not isinstance: it reads __class__, which user code can define
                piece.append(str.__str__(x))
            elif is_missing(x):
                piece.append(None)
            else:
                raise unsortable(col.info)
        if pa is not None:
            try:
                chunk = pa.array(piece, type=pa.large_string())
            except UnicodeEncodeError:  # a lone surrogate: the text as the pages show it
                chunk = pa.array([None if x is None else valid_text(x) for x in piece], type=pa.large_string())
            chunks.append(chunk)
        else:
            pylist.extend(piece)
    if pa is not None:
        arr = pa.chunked_array(chunks, type=pa.large_string()).combine_chunks() if chunks else pa.array([], type=pa.large_string())
        conv: ECol = ArrowStr(col.info, arr)
    else:
        conv = PyCol(col.info, pylist)
    view.converted[c] = (col.origin, conv)
    return conv


def _py_values(col: ECol) -> List[Any]:
    """A column as a Python list (the pure-Python sort for object strings without pyarrow)."""
    if isinstance(col, PyCol):
        return col.values
    if isinstance(col, NumCol):
        vals = col.values.tolist()
        miss = col.missing(slice(0, col.n))
        if miss is not None:
            for i in miss.nonzero()[0].tolist():
                vals[i] = None
        return vals
    if isinstance(col, ArrowStr):
        return col.arr.to_pylist()
    if isinstance(col, PolarsStr):
        return col.s.cast(__import__("sys").modules["polars"].String).to_list()
    raise unsortable(col.info)


# ---- estimates ------------------------------------------------------------------------------------

def sort_kind(col: ECol) -> str:
    if isinstance(col, PolarsStr):
        return "sort_polars"
    if isinstance(col, (ArrowStr, ObjStr)) or (isinstance(col, ArrowCol) and col.is_str):
        return "sort_str" if pa_mod() is not None else "sort_py"
    if isinstance(col, PyCol):
        return "sort_py"
    return "sort_num"


def sort_bytes(cols: Sequence[ECol], n: int) -> int:
    first = cols[0]
    k = sort_kind(first)
    per = cost.PEAK["sort_str"] if k in ("sort_str", "sort_py") else cost.PEAK["sort_polars"] if k == "sort_polars" else cost.PEAK["sort_num"]
    need = int(per * n)
    for col in cols:
        need += col.copy_bytes(True)
        if isinstance(col, ObjStr) and pa_mod() is not None:
            need += 2 * string_bytes_estimate(col)
    return need


def filter_bytes(cols: Sequence[ECol], n: int, shared: Sequence[ECol] = ()) -> int:
    """shared: the columns of a sort in the same job. sort_bytes() counts their copies."""
    need = int(cost.PEAK["filter"] * n + cost.KEPT["filter_visible"] * n)
    size = CHUNK * 4
    for col in cols:
        if col not in shared:
            need += col.copy_bytes(False)
            if isinstance(col, ObjStr) and pa_mod() is not None:
                need += 2 * string_bytes_estimate(col)
        if isinstance(col, PolarsStr):
            size = n
        elif isinstance(col, (ArrowStr, ObjStr)) or (isinstance(col, ArrowCol) and col.is_str):
            size = max(size, ARROW_SLICE)
    # Each thread reads one column at a time, for the rows of one task (filters.evaluate).
    rows = min(n, jobs.THREADS * size)
    return need + max((col.read_bytes(rows) for col in cols), default=0)


# ---- jobs -------------------------------------------------------------------------------------------

def _visible_fn(mask: Any) -> Optional[Callable[[int, int], Any]]:
    if mask is None:
        return None
    np = np_mod()
    return lambda a, b: np.unpackbits(mask[a >> 3:(b + 7) >> 3], bitorder="little")[: b - a].astype(bool)


def _revert(view: Any, job: ViewJob) -> None:
    """Removes the first screen of a job: the old rows come back at a new version (with View.lock held)."""
    if job.first is not None:
        job.first = None
        view.state = view.state.at(view.new_version())


def begin_job(view: Any, job: ViewJob) -> ViewState:
    """Makes `job` the job of the view, in place of the running one. Returns the state that the job starts from:
    after this, only `job` can change it."""
    with view.lock:
        old = view.job
        if old is not None:
            old.cancel("Replaced by a newer request.")
            _revert(view, old)
        view.job = job
        return view.state


def _show_first(view: Any, job: ViewJob, rows: Any, visible: int) -> None:
    with view.lock:
        if job.cancelled:  # a newer job can be the job of the view now
            raise Cancelled(job.reason)
        job.first_version = view.new_version()
        job.first_visible = visible
        job.first = rows


def _finish(view: Any, job: ViewJob, ctx: Any, result: Any, err: Optional[BaseException], est_bytes: int, verb: str) -> None:
    """Commits or reverts, replies to the request, and releases the requests that wait for the job."""
    with view.lock:
        if job.cancelled and err is None:
            err = Cancelled(job.reason)
        if err is None:
            result = view.state = result.at(job.first_version if job.first is not None else view.new_version())
            job.first = None
        else:
            _revert(view, job)
        if view.job is job:
            view.job = None
        waiting, job.waiting = job.waiting, []
    if isinstance(err, MemoryError):
        gc.collect()
        err = cost.out_of_memory(max(est_bytes, 1), verb)
        log.warn(f"{job.kind} on {view.id}: MemoryError, answered TOO_LARGE")
    for wctx, fn in waiting:
        wctx.later(fn)
    if err is None:
        ctx.reply(result={"view_version": result.version, "nrows_visible": result.nvisible, "nrows_total": result.nrows})
    elif isinstance(err, Cancelled):
        ctx.reply(error=ProtoError("CANCELLED", "Cancelled."))
    elif isinstance(err, ProtoError):
        ctx.reply(error=err)
    else:
        log.exception_of(err, f"{job.kind} on {view.id} failed")
        ctx.reply(error=ProtoError("INTERNAL", f"The agent failed: {type(err).__name__}."))


def start_sort(view: Any, obj: Any, keys: List[Tuple[int, bool, bool]], raw_keys: Any, ctx: Any, busy_check: Callable[[], bool],
               register: Callable[[Job], None]) -> None:
    n = view.state.nrows
    key = request_key("sort", raw_keys)
    confirmed = view.conf.confirmed(key)
    gen = view.checked_gen
    verb = "Sorting" if keys else "Filtering"  # a clear does work only when the filter runs again

    def prepare(st: ViewState) -> Tuple[Dict[int, ECol], Optional[Tuple[List[int], List[int]]], int]:
        """(the engine columns, the columns of the filter and the search if they must run again, the memory estimate)"""
        again = filter_columns(view, st.filters, st.search) if st.mask is not None and st.mask_gen != gen else None
        sort_cols = [k[0] for k in keys]
        if again is None:
            cols = engine_columns(view, obj, sort_cols) if keys else {}
        else:
            need = sorted({*sort_cols, *again[0], *again[1]})
            for c in need:  # the command can change strings in the same array, and then the converted ones are old
                if view.source.columns[c].get("role") != "index":
                    view.converted.pop(c, None)
            cols = engine_columns(view, obj, need)
        by = [cols[c] for c in sort_cols]
        est = sort_bytes(by, n) + int(cost.KEPT["sort"] * n) if keys else 0
        if again is not None:
            est += filter_bytes([cols[c] for c in sorted({*again[0], *again[1]})], n, by)
        if keys or again is not None:  # else a clear only frees memory: never refused
            cost.check_memory(est, verb)
        return cols, again, est

    seen = view.state
    cols, again, est = prepare(seen)
    job = ViewJob("sort", busy_check, ctx.progress)
    st = begin_job(view, job)
    register(job)
    error: Optional[BaseException] = None
    if st.mask is not seen.mask:  # a filter completed in the meantime
        try:
            cols, again, est = prepare(st)
        except BaseException as e:  # noqa: BLE001 - this is the job of the view now, so the job must reply
            error = e

    def allow(ms: float) -> None:
        if not confirmed and ms > config.TOO_SLOW_MS:
            view.conf.refuse(key)
            raise cost.too_slow(ms, verb)

    def body(job: ViewJob) -> ViewState:  # its version is 0: _finish gives the real one
        if error is not None:
            raise error
        t0 = time.monotonic()
        mask, count, mask_gen = st.mask, st.count, st.mask_gen
        ms = filter_s = 0.0
        ready: Dict[int, ECol] = {}
        conv_cache: Dict[int, ECol] = {}

        def convert(col: ECol) -> ECol:
            if isinstance(col, ObjStr):
                for c, x in cols.items():
                    if x is col:
                        if c not in conv_cache:
                            conv_cache[c] = to_arrow(job, view, c, col)
                        return conv_cache[c]
            return col

        if keys:
            specs = [Spec(convert(cols[c]).ready(True, job.check), d, nl) for c, d, nl in keys]
            ready = {k[0]: s.col for k, s in zip(keys, specs)}
            kind = sort_kind(specs[0].col)
            python = np_mod() is None or any(isinstance(s.col, PyCol) for s in specs)
            if not confirmed:
                if not python and cost.needs_calibration(kind, n):
                    np = np_mod()
                    t1 = time.monotonic()
                    order(job, specs, np.arange(cost.CALIBRATE_ROWS, dtype=np.int32), convert)
                    cost.calibrated(kind, cost.CALIBRATE_ROWS, time.monotonic() - t1)
                ms = cost.estimate_ms(kind, n)
        if again is None:
            allow(ms)
        else:
            t1, paused = time.monotonic(), job.paused_s
            mask, count = _run_filter(job, view, n, st.filters, st.search, again, cols, ready, lambda x: allow(ms + x))
            mask_gen = gen
            filter_s = time.monotonic() - t1 - (job.paused_s - paused)
        if not keys:
            return ViewState(0, n, [], None, st.filters, st.search, mask, count, _visible_idx(job, mask, count, None, n), mask_gen)
        if python:
            perm = _py_sort(job, specs, n)
        else:
            fs = None
            if n > 4 * FIRST_SCREEN:
                fs = top_k(job, specs, _visible_fn(mask), FIRST_SCREEN, convert)
            if fs is not None:
                _show_first(view, job, fs, count)
                ctx.progress(len(fs), count, "first_screen")
            perm = order(job, specs, None, convert)
        idx = _visible_idx(job, mask, count, perm, n)
        cost.observe(kind, n, time.monotonic() - t0 - job.paused_s - filter_s)
        return ViewState(0, n, [{"col": c, "desc": d, "nulls_last": nl} for c, d, nl in keys], perm,
                         st.filters, st.search, mask, count, idx, mask_gen)

    run_job(job, body, lambda r, e: _finish(view, job, ctx, r, e, est, verb))


def _py_sort(job: Job, specs: Sequence[Spec], n: int) -> Any:
    keys = [_py_values(s.col) for s in specs]
    o = order_values(keys, [(s.desc, s.nulls_last) for s in specs], job)
    np = np_mod()
    return np.asarray(o, dtype=np.int32) if np is not None else array("i", o)


def _utf8_query(filters: List[Dict[str, Any]], search: Optional[Dict[str, Any]], fcols: Dict[int, ECol],
                scols: Dict[int, ECol]) -> Tuple[List[Dict[str, Any]], Optional[Dict[str, Any]]]:
    """The filters and the search with valid text for the columns of pyarrow and polars, which refuse a lone
    surrogate. Their strings have U+FFFD in its place, as the pages show them."""
    def fix(x: Any) -> Any:
        return valid_text(x) if type(x) is str else x

    def is_utf8(col: ECol) -> bool:
        return not isinstance(col, (CatCol, PyCol))

    out = []
    for f in filters:
        if is_utf8(fcols[f["col"]]):
            if "text" in f:
                f = {**f, "text": fix(f["text"])}
            if type(f.get("values")) is list:
                f = {**f, "values": [fix(x) for x in f["values"]]}
        out.append(f)
    if search and any(is_utf8(col) for col in scols.values()):
        search = {**search, "text": fix(search["text"])}
    return out, search


def filter_columns(view: Any, filters: List[Dict[str, Any]], search: Optional[Dict[str, Any]]) -> Tuple[List[int], List[int]]:
    """The columns that the filters read, and the columns that the search reads."""
    scols = [c for c, i in enumerate(view.source.columns) if search and i.get("filterable")
             and i.get("logical_type") in ("string", "categorical", "int8", "int16", "int32", "int64", "uint8", "uint16",
                                           "uint32", "uint64", "float32", "float64", "date", "datetime")]
    return sorted({f["col"] for f in filters}), scols


def _run_filter(job: Job, view: Any, n: int, filters: List[Dict[str, Any]], search: Optional[Dict[str, Any]],
                by: Tuple[List[int], List[int]], cols: Dict[int, ECol], ready: Dict[int, ECol], allow: Callable[[float], None],
                old: Optional[ViewState] = None) -> Tuple[Any, int]:
    """(mask, count) of the filters and the search, for a filter job and for a sort. by: filter_columns().
    ready: the columns of `cols` that are ready already. allow(ms) raises when the estimated time is too long.
    old: a state that has all the rows that can pass, else the function examines all rows."""
    t0, paused = time.monotonic(), job.paused_s
    fcols, scols = by
    phase = "search" if search and not filters else "filter"
    ecols = {}
    for c in sorted({*fcols, *scols}):
        col = ready[c] if c in ready else cols[c]
        ecols[c] = to_arrow(job, view, c, col) if isinstance(col, ObjStr) else col
    python = np_mod() is None or any(isinstance(col, PyCol) for col in ecols.values())
    ecols = {c: col.ready(python, job.check) for c, col in ecols.items()}
    if python:
        pcs = {c: (x if isinstance(x, PyCol) else PyCol(x.info, _py_values(x), getattr(x, "levels", None))) for c, x in ecols.items()}
        pred = py_predicate({c: pcs[c] for c in fcols}, filters, search, {c: pcs[c] for c in scols}, job.check)
        allow(cost.estimate_ms("filter_py", n))
        flags = bytearray(n)
        for r in range(n):
            if r % 16 == 0:  # often: a regular expression can take a long time for each row (Python re backtracks)
                job.check()
                if r % 65536 == 0:
                    job.set_progress(r, n, phase)
            if pred(r):
                flags[r] = 1
        np = np_mod()
        # With numpy, the mask is always packed bits (sorts use it again).
        mask = flags if np is None else np.packbits(np.frombuffer(bytes(flags), dtype=np.uint8).astype(bool), bitorder="little")
        return mask, sum(flags)
    allow(0.0)
    fc, sc = {c: ecols[c] for c in fcols}, {c: ecols[c] for c in scols}
    plan = compile_plan(fc, *_utf8_query(filters, search, fc, sc), sc)
    rows = rows_of_mask(job, old.mask, old.count, n) if old is not None else None
    mask, count = evaluate(job, plan, n, rows, phase)
    cost.observe("filter_num", n if rows is None else len(rows), time.monotonic() - t0 - (job.paused_s - paused))
    return mask, count


def _visible_idx(job: Job, mask: Any, count: int, perm: Any, n: int) -> Any:
    """The visible rows in sort order (perm) or in table order. None without a filter."""
    if mask is None:
        return None
    if np_mod() is not None:
        return visible_rows(job, mask, count, perm, n)
    return array("i", [r for r in (range(n) if perm is None else perm) if mask[r]])


def start_filter(view: Any, obj: Any, filters: List[Dict[str, Any]], search: Optional[Dict[str, Any]], ctx: Any,
                 busy_check: Callable[[], bool], register: Callable[[Job], None]) -> None:
    n = view.state.nrows
    if search is not None and not search.get("text"):
        search = None
    by = filter_columns(view, filters, search)
    cols = engine_columns(view, obj, sorted({*by[0], *by[1]}))
    est = filter_bytes(list(cols.values()), n) if filters or search else 0
    if est:  # a clear only frees memory: never refused
        cost.check_memory(est, "Filtering")
    key = request_key("filter", filters, search)
    confirmed = view.conf.confirmed(key)
    gen = view.checked_gen
    job = ViewJob("filter", busy_check, ctx.progress)
    st = begin_job(view, job)
    register(job)

    def allow(ms: float) -> None:
        if not confirmed and ms > config.TOO_SLOW_MS:
            view.conf.refuse(key)
            raise cost.too_slow(ms, "Filtering")

    def body(job: ViewJob) -> ViewState:  # its version is 0: _finish gives the real one
        if not filters and not search:
            return ViewState(0, n, st.keys, st.perm, [], None, None, None, None)
        old = st if st.mask is not None and st.mask_gen == gen and narrows(st.filters, st.search, filters, search) else None
        mask, count = _run_filter(job, view, n, filters, search, by, cols, {}, allow, old)
        return ViewState(0, n, st.keys, st.perm, filters, search, mask, count, _visible_idx(job, mask, count, st.perm, n), gen)

    run_job(job, body, lambda r, e: _finish(view, job, ctx, r, e, est, "Filtering"))


def check_regex(view: Any, obj: Any) -> Callable[[int, str, bool], None]:
    """Validates a regular expression in the dialect of the engine that will run it."""
    def check(c: int, text: str, cs: bool) -> None:
        col = engine_columns(view, obj, [c])[c]
        if isinstance(col, CatCol) or isinstance(col, PyCol) or (isinstance(col, ObjStr) and pa_mod() is None):
            check_pattern(text, cs)
        elif isinstance(col, (ArrowStr, ObjStr)):
            pa = pa_mod()
            from .columns import pc_mod
            try:
                pc_mod().match_substring_regex(pa.array(["x"]), valid_text(text), ignore_case=not cs)
            except Exception as e:  # noqa: BLE001 - pyarrow.lib.ArrowInvalid
                raise invalid_regex(str(e).replace("Invalid regular expression: ", "")) from None
        elif isinstance(col, PolarsStr):
            pl = __import__("sys").modules["polars"]
            try:
                pl.Series(["x"]).str.contains(("" if cs else "(?i)") + valid_text(text))
            except Exception as e:  # noqa: BLE001 - polars ComputeError
                raise invalid_regex(str(e)) from None
    return check


def start_profile(view: Any, obj: Any, c: int, kind: str, ctx: Any, busy_check: Callable[[], bool], register: Callable[[Job], None]) -> None:
    from .profile import check, profile
    col = engine_columns(view, obj, [c])[c]
    check(col, kind)
    # A command of the user can change values in place, and no fingerprint shows it. Thus a profile is used
    # again only before the next command.
    key = (c, kind, view.checked_gen)
    hit = view.profiles.get(key)
    if hit is not None:
        ctx.reply(result=hit)
        return
    est = int(cost.PEAK["profile"] * col.n) + col.copy_bytes(False)
    if col.copy_bytes(False):
        cost.check_memory(est, "The profile")
    job = Job("profile", busy_check, ctx.progress)
    register(job)

    def body(job: Job) -> Dict[str, Any]:
        if np_mod() is None and not isinstance(col, PyCol):
            raise ProtoError("UNSUPPORTED", "This column can't be profiled without numpy.")
        return profile(job, col.ready(False, job.check), kind)

    def done(r: Any, e: Optional[BaseException]) -> None:
        if e is None and not job.cancelled:
            for old in [k for k in list(view.profiles) if k[2] != key[2]]:
                view.profiles.pop(old, None)
            view.profiles[key] = r
            ctx.reply(result=r)
        elif isinstance(e, ProtoError):
            ctx.reply(error=e)
        elif e is None or isinstance(e, Cancelled):
            ctx.reply(error=ProtoError("CANCELLED", "Cancelled."))
        elif isinstance(e, MemoryError):
            ctx.reply(error=cost.out_of_memory(est + 1, "The profile"))
        else:
            log.exception_of(e, "column_profile failed")
            ctx.reply(error=ProtoError("INTERNAL", f"The agent failed: {type(e).__name__}."))

    run_job(job, body, done)
