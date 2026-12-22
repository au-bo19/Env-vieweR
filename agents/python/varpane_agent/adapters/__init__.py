"""Table and array adapters: one interface, one module for each library.

An adapter matches a type when the qualified name of one of its classes is in `names` AND its library
is already in sys.modules. No adapter module imports its library (safety rule 11). Each module reads the
library from sys.modules when it is called.

Adapter (no state, one for each library):
    info(obj)                       -> dict(kind, summary, shape, size_bytes, size_is_lower_bound,
                                             has_children, viewable). O(1) or O(ncols)
    children(obj, offset, limit)    -> (items, total). Items are (display name, path elem, value)
    child(obj, elem)                -> the value at one path element (raises LookupError)
    open(obj)                       -> Source. Reads only the schema

Source (one for each open view. It holds no reference to the object, so that views can hold the object through a weak reference):
    nrows, columns                  (ColumnInfo dicts)
    fingerprint(obj)                -> tuple, O(ncols)
    write_column(obj, w, col, start, count, dicts_known)
    write_rows(obj, w, col, rows, dicts_known)      the rows of a sorted or filtered view
    cell_text(obj, row, col)        -> str (None for missing)
    engine_column(obj, col)         -> engine.columns.ECol (the data that sorts and filters read)
"""

from __future__ import annotations

import sys
from typing import Any, Dict, List, Optional, Tuple


class Adapter:
    module = ""
    names: Tuple[str, ...] = ()

    def info(self, obj: Any) -> Dict[str, Any]:
        raise NotImplementedError

    def children(self, obj: Any, offset: int, limit: int) -> Tuple[List[Tuple[str, Dict[str, Any], Any]], Optional[int]]:
        return [], 0

    def child(self, obj: Any, elem: Dict[str, Any]) -> Any:
        raise LookupError(elem)

    def open(self, obj: Any) -> "Source":
        raise NotImplementedError


class Source:
    nrows = 0
    columns: List[Dict[str, Any]] = []

    def fingerprint(self, obj: Any) -> tuple:
        raise NotImplementedError

    def shape_key(self, obj: Any) -> tuple:
        """The same as fingerprint, without object identities: for values that are new at each lookup."""
        return self.fingerprint(obj)

    def write_column(self, obj: Any, w: Any, col: int, start: int, count: int, dicts_known: Dict[str, Any]) -> None:
        raise NotImplementedError

    def write_rows(self, obj: Any, w: Any, col: int, rows: Any, dicts_known: Dict[str, Any]) -> None:
        """The rows `rows` (original row numbers, w.n of them) of one column, in that order."""
        raise NotImplementedError

    def engine_column(self, obj: Any, col: int) -> Any:
        from ..engine.columns import unsortable
        raise unsortable(self.columns[col])

    def cell_text(self, obj: Any, row: int, col: int) -> Optional[str]:
        raise NotImplementedError


class DictVersions:
    """The dict_version of each column: increases when the levels object of the column changes."""

    def __init__(self) -> None:
        self._v: Dict[int, Tuple[Any, int]] = {}

    def version(self, col: int, key: Any) -> int:
        cur = self._v.get(col)
        if cur is None:
            self._v[col] = (key, 1)
            return 1
        if cur[0] != key:
            self._v[col] = (key, cur[1] + 1)
            return cur[1] + 1
        return cur[1]


# The logical types that the engine sorts and filters. Decimals and objects (formatted text) are not in this set.
ENGINE_TYPES = {"int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64", "float32", "float64",
                "bool", "string", "categorical", "date", "datetime", "duration", "time"}


def column_info(name: Any, logical_type: str, type_name: str, nullable: bool, **extra: Any) -> Dict[str, Any]:
    ok = logical_type in ENGINE_TYPES
    c: Dict[str, Any] = {"name": str(name), "logical_type": logical_type, "type_name": type_name,
                         "nullable": bool(nullable), "sortable": ok, "filterable": ok}
    for k, v in extra.items():
        if v is not None:
            c[k] = v
    return c


_by_name: Dict[str, Adapter] = {}
_loaded = False


def register(adapter: Adapter) -> None:
    """Adds an adapter (the built-in adapters, and test fixtures)."""
    for n in adapter.names:
        _by_name[n] = adapter
    from .. import classify
    classify.clear_cache()


def _load_builtin() -> None:
    global _loaded
    _loaded = True
    from . import numpy_, pandas_, polars_, pyarrow_, rows_
    for mod in (numpy_, pandas_, polars_, pyarrow_, rows_):
        for a in mod.ADAPTERS:
            for n in a.names:
                _by_name.setdefault(n, a)


def match(qualified_name: str) -> Optional[Adapter]:
    if not _loaded:
        _load_builtin()
    a = _by_name.get(qualified_name)
    if a is None or (a.module and a.module not in sys.modules):
        return None
    return a
