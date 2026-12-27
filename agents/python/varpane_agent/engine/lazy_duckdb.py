"""Previews of DuckDB relations (a provider of engine/lazy.py). DuckDB 2 only.

A relation reads through the user's connection: only that connection has its temporary tables, its registered Python
objects and its uncommitted changes. This has some risks, and the agent prevents each one:

- An unfinished result on the connection. DuckDB 2 refuses the preview, and the user's result stays complete. DuckDB 1
  runs the preview, but it silently cuts the user's unfinished result after 2,048 rows. A relation of DuckDB 1 gives no
  access to its connection, so the agent cannot check it. So DuckDB 1 has no previews, and the tab says why (NoPreview).
- An open transaction. A query that fails or stops aborts the transaction, with the user's changes. So the agent does
  not start a query in a transaction.
- A source that can be read only once (an Arrow stream). A preview would use it up. The agent refuses it.
- DuckDB 2 refuses the user's work on the connection while a query of the agent runs. So the agent stops its query
  before a user command runs (give_back_connections). The basic REPL of Python does not signal the start of a command,
  so there the agent notices the command a few milliseconds later.

Stop: `interrupt()` of the connection. It stops all queries in a few milliseconds, except in a Python function: the
query then stops at the end of its batch. An interrupt before the start of a query has no effect, so the agent sends it
again until the query stops.

Progress bar: in an interactive session, DuckDB prints a progress bar for a query of more than 2 seconds. The agent
turns it off during its own queries, so that nothing goes into the user's terminal.

The preview uses no data library: DuckDB gives Python values, and dates and times as integers (adapters/rows_.py).

Estimate: DuckDB counts the rows and adds up the lengths of the text in one query. The quick mode does this only for
plans with scans, filters and projections of local data, and only when the session has no Python functions in DuckDB.
The unit is that of polars and Arrow tables: the width of the values and the bytes of the text.
"""
from __future__ import annotations

import json
import sys
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

from .. import config
from ..adapters import column_info
from ..adapters.rows_ import Col, Rows
from ..classify import qualname, slot_value
from ..errors import busy, unsupported
from .jobs import Cancelled, Job

IN_USE = "The DuckDB connection is in use or has an unfinished result. Fetch all its rows, then try again."
IN_TRANSACTION = "The DuckDB connection has an open transaction. Commit it or roll it back, then try again."
READ_ONCE = "This relation can have a source that DuckDB can read only one time. A preview would use it up."
VERSION_1 = "Previews need DuckDB 2. In DuckDB 1, a preview can silently cut an unfinished result of your session."
GROUPED = "A grouped relation has no rows. Call agg() on it, and open the result."
UNKNOWN_VERSION = "Env vieweR has no preview for this version of DuckDB."


class NoPreview:
    """A provider for objects without a preview. It does not touch the object."""

    def __init__(self, message: str) -> None:
        self.message = message

    def preview(self, job: Job, obj: Any, namespace: Dict[str, Any]) -> Any:
        raise unsupported(self.message)


# ---- queries on the user's connection -------------------------------------------------------------

class _Run:
    """A query of the agent on a user connection."""
    __slots__ = ("con", "done", "stopped", "given_back", "ending")

    def __init__(self, con: Any) -> None:
        self.con = con
        self.done = threading.Event()
        self.stopped = False
        self.given_back = False  # a user command starts
        self.ending = False  # the queries are complete: only the progress bar setting is left

    def step(self) -> None:
        """Before each query: an interrupt between two queries has no effect."""
        if self.stopped:
            raise Cancelled("Cancelled.")

    def interrupt(self) -> None:
        self.stopped = True
        try:
            if not self.done.is_set() and not self.ending:
                self.con.interrupt()
        except BaseException:
            pass

    def hide_bar(self) -> bool:
        """Turns off the progress bar of the connection. True when it was on."""
        q = "SELECT current_setting('enable_progress_bar') AND NOT current_setting('lock_configuration')"
        if not self.con.sql(q).fetchall()[0][0]:
            return False
        self.con.sql("SET enable_progress_bar = false")
        return True

    def show_bar(self) -> None:
        self.ending = True
        for _ in range(20):  # an interrupt that was sent just before can still stop this statement
            try:
                self.con.sql("SET enable_progress_bar = true")
                return
            except BaseException:
                time.sleep(0.001)


_runs: Set[_Run] = set()


def give_back_connections() -> None:
    """On the main thread, before a user command: stops the agent's queries. Waits only if there is one."""
    if not _runs:
        return
    end = time.monotonic() + config.GIVE_BACK_S
    for run in list(_runs):
        run.given_back = True
        while not run.done.is_set() and time.monotonic() < end:
            run.interrupt()
            run.done.wait(0.01)


def _on_connection(job: Job, con: Any, fn: Callable[[_Run], Any], limit_s: Optional[float] = None) -> Any:
    """fn(run) on a helper thread. None after `limit_s`. Raises Cancelled after a cancel, and BUSY when the user runs
    code: the connection is for the user first."""
    box: List[Any] = []
    run = _Run(con)

    def body() -> None:
        bar = False
        try:
            bar = run.hide_bar()
            r = (fn(run), None)
        except BaseException as e:  # noqa: BLE001 - the job gets the error
            r = (None, e)
        if bar:
            run.show_bar()
        box.append(r)
        run.done.set()
        _runs.discard(run)

    _runs.add(run)
    if job.busy_check():  # a command started before give_back_connections() could find this query
        _runs.discard(run)
        raise busy()
    t0 = time.monotonic()
    threading.Thread(target=body, name="varpane-query", daemon=True).start()
    why = ""
    while not run.done.wait(0.01):
        if why:
            run.interrupt()
        elif job.cancelled:
            why = "cancel"
        elif run.given_back or job.busy_check():
            why = "busy"
        elif limit_s is not None and time.monotonic() - t0 > limit_s:
            why = "limit"
    r, e = box.pop()
    if job.cancelled:
        raise Cancelled(job.reason)
    if e is None:
        return r  # it can be complete before the interrupt
    if why == "busy" or run.given_back:
        raise busy()
    if why == "limit":
        return None
    if type(e).__name__ == "ResourceInUseException":
        raise busy() if job.busy_check() else unsupported(IN_USE)
    raise e


def _connection(rel: Any) -> Any:
    try:
        con = slot_value(rel, "_con")
    except AttributeError:
        raise unsupported(UNKNOWN_VERSION) from None
    if not hasattr(con, "interrupt"):
        raise unsupported(UNKNOWN_VERSION)
    return con


def _one(run: _Run, con: Any, sql: str) -> Any:
    run.step()
    return con.sql(sql).fetchall()[0][0]


def _no_transaction(run: _Run, con: Any) -> None:
    """Each statement has its own transaction, except in a transaction that the user started."""
    q = "SELECT txid_current()"
    if _one(run, con, q) == _one(run, con, q):
        raise unsupported(IN_TRANSACTION)


def _plan(run: _Run, rel: Any) -> List[Dict[str, Any]]:
    """The operators of the plan. EXPLAIN does not run the query."""
    run.step()
    out: List[Dict[str, Any]] = []
    todo = list(json.loads(rel.explain(format="json")))
    while todo:
        node = todo.pop()
        out.append(node)
        todo.extend(node.get("children") or ())
    return out


def _rows_of(node: Dict[str, Any]) -> int:
    try:
        return int((node.get("extra_info") or {}).get("Estimated Cardinality"))
    except (TypeError, ValueError):
        return 0


# ---- sources that can be read only once ------------------------------------------------------------

_READ_AGAIN = {"pyarrow.lib.Table", "pyarrow.lib.RecordBatch", "polars.dataframe.frame.DataFrame", "polars.DataFrame",
               "polars.lazyframe.frame.LazyFrame", "polars.LazyFrame", "pyarrow._dataset.InMemoryDataset",
               "pyarrow._dataset.FileSystemDataset", "pyarrow._dataset.UnionDataset"}


def _can_read_again(rel: Any, plan: List[Dict[str, Any]], namespace: Dict[str, Any]) -> bool:
    """False when a source can be an Arrow stream. DuckDB does not know the number of rows of a stream, and the plan
    then shows 1 row. A LazyFrame, a dataset and a table with one row look the same in the plan. So the agent looks at
    the variables that the relation reads, and only known types are safe."""
    unknown = sum(1 for n in plan if "ARROW" in str(n.get("name")).upper() and _rows_of(n) <= 1)
    if not unknown:
        return True
    names: Set[str] = set()
    seen: Set[int] = set()
    todo = [rel]
    while todo:
        r = todo.pop()
        if id(r) in seen:
            continue
        seen.add(id(r))
        try:
            names.update(name for name, _ in slot_value(r, "_captured"))
            todo.extend(slot_value(r, "_inputs"))
            todo.extend(h for h in slot_value(r, "_handles") if type(h) is type(rel))
        except (AttributeError, TypeError, ValueError):
            return False
    safe = sum(1 for n in names if qualname(type(namespace.get(n))) in _READ_AGAIN)
    return safe == len(names) and unknown <= safe


# ---- the preview ---------------------------------------------------------------------------------------

_INTS = {"tinyint": ("int8", 1), "smallint": ("int16", 2), "integer": ("int32", 4), "bigint": ("int64", 8),
         "utinyint": ("uint8", 1), "usmallint": ("uint16", 2), "uinteger": ("uint32", 4), "ubigint": ("uint64", 8)}
_BIG_INTS = {"hugeint", "uhugeint", "bignum"}
_FLOATS = {"float": ("float32", 4), "double": ("float64", 8)}
_MICROS = {"timestamp": "datetime", "timestamp_s": "datetime", "timestamp_ms": "datetime",
           "timestamp with time zone": "datetime", "time": "time"}
_NANOS = {"timestamp_ns": "datetime", "time_ns": "time"}
_WIDTHS = {**{k: w for k, (_, w) in {**_INTS, **_FLOATS}.items()}, **{k: 8 for k in (*_MICROS, *_NANOS)},
           "boolean": 0.125, "date": 4, "hugeint": 16, "uhugeint": 16, "decimal": 16, "interval": 16,
           "time with time zone": 8, "null": 0}
_TEXT_CHARS = 1 << 20  # the text of a nested value in a preview


def _fixed_width(t: Any) -> Optional[float]:
    """The bytes of each value, or None when the values have different sizes."""
    if t.id == "enum":
        n = len(dict(t.children)["values"])
        return 1 if n <= 1 << 8 else 2 if n <= 1 << 16 else 4
    if t.id == "array":
        kids = dict(t.children)
        w = _fixed_width(kids["child"])
        return None if w is None else w * int(kids["size"])
    return _WIDTHS.get(t.id)


def _value_bytes(t: Any, v: Any) -> float:
    """The size of one value of the preview."""
    if v is None:
        return 0
    w = _fixed_width(t)
    if w is not None:
        return w
    if t.id in ("varchar", "blob"):
        return len(v) if type(v) is not str or v.isascii() else len(v.encode("utf-8", "replace"))
    kids = dict(t.children) if t.id in ("list", "array", "struct", "map") else {}
    if t.id in ("list", "array"):
        child = kids["child"]
        w = _fixed_width(child)
        return 8 + (len(v) * w if w is not None else sum(_value_bytes(child, x) for x in v))
    if t.id == "struct" and type(v) is dict:
        return sum(_value_bytes(k, v.get(n)) for n, k in kids.items())
    if t.id == "map" and type(v) is dict:
        return 8 + sum(_value_bytes(kids["key"], k) + _value_bytes(kids["value"], x) for k, x in v.items())
    return len(str(v))


def _type_name(t: Any) -> str:
    s = "NULL" if t.id == "null" else "ENUM" if t.id == "enum" else str(t)
    return s if len(s) <= 200 else s[:199] + "\u2026"


def _select(i: int, t: Any) -> List[str]:
    """The expressions that give column i. `#1` is the first column: names can appear twice. TRY gives NULL for a value
    that does not fit, for example an infinite date. The text then shows it."""
    c, tid = f"#{i + 1}", t.id
    if tid in _INTS or tid in _FLOATS or tid in ("boolean", "varchar", "blob", "null"):
        return [c]
    text = f"{c}::VARCHAR"
    if tid == "date":
        return [f"TRY(datediff('day', DATE '1970-01-01', {c}))", text]
    if tid in _MICROS:
        return [f"TRY(epoch_us({c}))", text]
    if tid in _NANOS:
        return [f"TRY(epoch_ns({c}))", text]
    if tid in ("enum", "decimal", "uuid") or tid in _BIG_INTS:
        return [text]
    return [f"left({text}, {_TEXT_CHARS})", c]  # nested types, and all types that the agent does not know


def _column(name: str, t: Any, cells: List[List[Any]], tz: Optional[str]) -> Col:
    tid, vals = t.id, cells[0]
    tn, nullable = _type_name(t), any(v is None for v in vals)

    def info(lt: str, **extra: Any) -> Dict[str, Any]:
        return column_info(name, lt, tn, nullable, **extra)

    if tid in _INTS or tid in _FLOATS:
        return Col(info((_INTS.get(tid) or _FLOATS[tid])[0]), vals)
    if tid == "boolean":
        return Col(info("bool"), vals)
    if tid in ("varchar", "uuid"):
        return Col(info("string"), vals)
    if tid == "date" or tid in _MICROS or tid in _NANOS:
        texts = cells[1]
        if any(v is None and x is not None for v, x in zip(vals, texts)):
            nullable = any(x is None for x in texts)
            return Col(info("object"), texts)
        if tid == "date":
            return Col(info("date"), vals, texts)
        return Col(info(_MICROS.get(tid) or _NANOS[tid], unit="us" if tid in _MICROS else "ns",
                        tz=tz if tid == "timestamp with time zone" else None), vals, texts)
    if tid == "enum":
        levels = [str(x) for x in dict(t.children)["values"]]
        if len(levels) > config.MAX_DICT_LEVELS:
            return Col(info("string"), vals)
        code = {x: k for k, x in enumerate(levels)}
        return Col(info("categorical", ordered=True), [None if v is None else code[v] for v in vals], None, levels)
    if tid in _BIG_INTS:
        ints = [None if v is None else int(v) for v in vals]
        # A sum of integers is a HUGEINT in DuckDB. The viewer can sort it when the values fit.
        if all(v is None or -(2 ** 63) <= v < 2 ** 63 for v in ints):
            return Col(info("int64"), ints)
    if tid in _BIG_INTS or tid == "decimal":
        return Col(info("decimal"), vals)
    if tid == "blob":
        return Col(info("object"), [None if v is None else _bytes_text(v) for v in vals])
    return Col(info("object"), vals)


def _bytes_text(v: Any) -> str:
    from ..adapters._common import object_text
    return object_text(bytes(v))


def _table(names: List[str], types: List[Any], rows: List[Tuple[Any, ...]], widths: List[int], tz: Optional[str]) -> Rows:
    cells = [list(c) for c in zip(*rows)] or [[] for _ in range(sum(widths))]
    cols: List[Col] = []
    total, at = 0.0, 0
    for name, t, n in zip(names, types, widths):
        part = cells[at:at + n]
        at += n
        cols.append(_column(name, t, part, tz))
        w = _fixed_width(t)
        total += len(rows) * w if w is not None else sum(
            len(v) if t.id == "uuid" and v is not None else _value_bytes(t, v) for v in part[-1])
        if any(v is None for v in part[0]):
            total += len(rows) / 8
    return Rows(cols, len(rows), total / len(rows) if rows else 0.0)


def preview(job: Job, rel: Any, namespace: Dict[str, Any]) -> Rows:
    con = _connection(rel)

    def body(run: _Run) -> Rows:
        _no_transaction(run, con)
        run.step()
        names, types = rel.columns, rel.types
        head = rel.limit(config.PREVIEW_ROWS)
        if not _can_read_again(rel, _plan(run, head), namespace):
            raise unsupported(READ_ONCE)
        tz = _one(run, con, "SELECT current_setting('TimeZone')") if any(t.id == "timestamp with time zone" for t in types) else None
        selects = [_select(i, t) for i, t in enumerate(types)]
        run.step()
        rows = head.project(", ".join(e for s in selects for e in s)).fetchall()
        return _table(names, types, rows, [len(s) for s in selects], tz)

    return _on_connection(job, con, body)


def size(table: Rows) -> int:
    return int(table.nrows * table.row_bytes)


def collect_call() -> str:
    """The method that gives the user all rows as a table, for a library that the session has."""
    for module, call in (("pandas", "df()"), ("polars", "pl()"), ("pyarrow", "to_arrow_table()")):
        if module in sys.modules:
            return call
    return "df()"


# ---- the estimate --------------------------------------------------------------------------------------

_STREAMING = {"UNGROUPED_AGGREGATE", "PROJECTION", "FILTER", "UNION", "SEQ_SCAN", "COLUMN_DATA_SCAN", "PARQUET_SCAN",
              "READ_CSV", "READ_CSV_AUTO", "PANDAS_SCAN", "PYTHON_ARROW_SCAN", "RANGE", "DUMMY_SCAN", "EMPTY_RESULT"}
# These extensions come with DuckDB and read no remote data.
_LOCAL_EXTENSIONS = "'core_functions', 'icu', 'json', 'parquet', 'autocomplete', 'jemalloc', 'shell'"
# The user's Python functions are in the system catalog, next to the functions of DuckDB, and a plan may show only the
# alias of their result. But the catalog numbers its entries in the order of their creation.
_USER_FUNCTIONS = """SELECT count(*) FROM duckdb_functions() WHERE database_name = 'system' AND extension_name IS NULL
AND function_type IN ('scalar', 'aggregate') AND function_oid > coalesce(
(SELECT min(function_oid) FROM duckdb_functions() WHERE extension_name IS NOT NULL), 0)"""
_REMOTE = f"SELECT count(*) FROM duckdb_extensions() WHERE loaded AND extension_name NOT IN ({_LOCAL_EXTENSIONS})"


def _quick(run: _Run, con: Any, plan: List[Dict[str, Any]]) -> bool:
    """True for a query that streams local data with a small memory use, and that runs no Python function."""
    for n in plan:
        if n.get("name") not in _STREAMING or (n["name"] == "PYTHON_ARROW_SCAN" and _rows_of(n) <= 1):
            return False
    if con.list_filesystems():
        return False
    return _one(run, con, _USER_FUNCTIONS) == 0 and _one(run, con, _REMOTE) == 0


def _lengths(types: List[Any]) -> Tuple[float, str, bool]:
    """(the constant bytes of each row, the SQL for the sum of the variable bytes, or "", exact)"""
    fixed, parts, exact = 0.0, [], True
    for i, t in enumerate(types):
        c, w = f"#{i + 1}", _fixed_width(t)
        if w is not None:
            fixed += w
        elif t.id == "varchar":
            parts.append(f"sum(strlen({c}))")
        elif t.id == "blob":
            parts.append(f"sum(octet_length({c}))")
        elif t.id == "uuid":
            fixed += 36
        elif t.id == "list" and _fixed_width(dict(t.children)["child"]) is not None:
            fixed += 8
            parts.append(f"sum(len({c})) * {_fixed_width(dict(t.children)['child'])}")
        else:
            exact = False
    return fixed, " + ".join(f"coalesce({p}, 0)" for p in parts), exact


def estimate(job: Job, rel: Any, table: Rows, full: bool) -> Dict[str, Any]:
    con = _connection(rel)
    known: Dict[str, int] = {}  # even after the time limit

    def body(run: _Run) -> None:
        _no_transaction(run, con)
        run.step()
        fixed, lengths, exact = _lengths(rel.types)
        count = rel.aggregate("count(*)")
        plan = _plan(run, count)
        if len(plan) == 1 and plan[0].get("name") == "COLUMN_DATA_SCAN":  # the row count of a table or of files
            run.step()
            known["nrows"] = int(count.fetchall()[0][0])
            if not lengths:
                if exact:
                    known["bytes"] = int(known["nrows"] * _with_nulls(table, fixed))
                return
        q = rel.aggregate(f"count(*), {lengths}") if lengths else count
        if not full and not _quick(run, con, _plan(run, q)):
            return
        run.step()
        row = q.fetchall()[0]
        known["nrows"] = int(row[0])
        if exact:
            known["bytes"] = int(known["nrows"] * _with_nulls(table, fixed) + (float(row[1]) if lengths else 0))

    _on_connection(job, con, body, None if full else config.DUCKDB_LIMIT_S)
    if "nrows" not in known:
        return {"complete": False}
    return {"complete": True, "nrows": known["nrows"], "bytes": known.get("bytes", int(known["nrows"] * table.row_bytes))}


def _with_nulls(table: Rows, fixed: float) -> float:
    """The constant bytes of a row, with one bit for each column that has missing values in the preview."""
    return fixed + sum(1 for c in table.cols if c.info["nullable"]) / 8
