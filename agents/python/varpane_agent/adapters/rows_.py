"""Rows: a small table of Python lists that the agent makes itself, for a preview whose library gives no table.

A preview then needs no data library: the agent must not import one (safety rule 11), and a session with DuckDB
can have no pandas, polars or pyarrow. The table is small (config.PREVIEW_ROWS), so it uses the engine in pure Python.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from . import Adapter, Source
from ._common import shape_summary, value_text

_ENCODINGS = {"int8": "i8", "int16": "i16", "int32": "i32", "int64": "i64", "uint8": "u8", "uint16": "u16",
              "uint32": "u32", "uint64": "u64", "float32": "f32", "float64": "f64", "date": "i32", "datetime": "i64",
              "duration": "i64", "time": "i64"}


class Col:
    """One column. `values`: numbers and booleans, dates and times as integers in the unit of `info`, the codes of a
    categorical column (with `levels`), or text. None is missing. `texts`: the full text of each cell, for values
    whose text is not their str()."""
    __slots__ = ("info", "values", "texts", "levels")

    def __init__(self, info: Dict[str, Any], values: List[Any], texts: Optional[List[Any]] = None,
                 levels: Optional[List[str]] = None) -> None:
        self.info = info
        self.values = values
        self.texts = texts
        self.levels = levels


class Rows:
    def __init__(self, cols: List[Col], nrows: int, row_bytes: float) -> None:
        self.cols = cols
        self.nrows = nrows
        self.row_bytes = row_bytes  # the average size of a row


class RowsSource(Source):
    def __init__(self, t: Rows) -> None:
        self.nrows = t.nrows
        self.columns = [c.info for c in t.cols]

    def fingerprint(self, t: Rows) -> tuple:
        return (t.nrows, len(t.cols))

    def write_column(self, t: Rows, w: Any, col: int, start: int, count: int, dicts_known: Dict[str, Any]) -> None:
        self.write_rows(t, w, col, range(start, start + count), dicts_known)

    def write_rows(self, t: Rows, w: Any, col: int, rows: Any, dicts_known: Dict[str, Any]) -> None:
        c = t.cols[col]
        lt = c.info["logical_type"]
        vals = [c.values[int(r)] for r in rows]
        present = [v is not None for v in vals]
        if c.levels is not None:
            known = dicts_known.get(str(col)) == 1
            w.dict32(col, [-1 if v is None else v for v in vals], 1, None if known else c.levels)
        elif lt in _ENCODINGS:
            w.numeric(col, _ENCODINGS[lt], [0 if v is None else v for v in vals], present)
        elif lt == "bool":
            w.bool(col, [bool(v) for v in vals], present)
        else:
            w.utf8(col, vals)

    def engine_column(self, t: Rows, col: int) -> Any:
        from ..engine import columns as ec
        c = t.cols[col]
        if not c.info["sortable"]:
            raise ec.unsortable(c.info)
        return ec.PyCol(c.info, c.values, c.levels)

    def cell_text(self, t: Rows, row: int, col: int) -> Optional[str]:
        c = t.cols[col]
        v = c.values[row]
        if v is None:
            return None
        if c.levels is not None:
            return c.levels[v]
        return c.texts[row] if c.texts is not None else value_text(c.info, v)


class RowsAdapter(Adapter):
    names = (f"{Rows.__module__}.{Rows.__qualname__}",)

    def info(self, t: Rows) -> Dict[str, Any]:
        return {"kind": "table", "type_name": "Rows", "summary": shape_summary(t.nrows, len(t.cols), "Rows"),
                "shape": [t.nrows, len(t.cols)], "has_children": False, "viewable": True}

    def open(self, t: Rows) -> RowsSource:
        return RowsSource(t)


ADAPTERS = [RowsAdapter()]
