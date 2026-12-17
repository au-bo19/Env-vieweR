"""pyarrow: Table, RecordBatch (tables), ChunkedArray and Array (one column).

For each page: `column(j).slice(start, count)`, combined into one Array (only the slice), then
written from its buffers (zero-copy views, one copy into the frame)."""

from __future__ import annotations

from typing import Any, Dict, Optional

from . import Adapter, DictVersions, Source
from ._common import arrow_column_info, column_summary, object_text, shape_summary, to_array, write_arrow


class ArrowSource(Source):
    def __init__(self, obj: Any, is_table: bool) -> None:
        self.is_table = is_table
        self.versions = DictVersions()
        # Nullable when the data contains nulls: Arrow keeps null counts for each chunk (O(chunks)).
        if is_table:
            self.columns = [arrow_column_info(f.name, f.type, obj.column(j).null_count > 0) for j, f in enumerate(obj.schema)]
            self.nrows = obj.num_rows
        else:
            self.columns = [arrow_column_info("value", obj.type, obj.null_count > 0)]
            self.nrows = len(obj)

    def _col(self, obj: Any, col: int) -> Any:
        return obj.column(col) if self.is_table else obj

    def fingerprint(self, obj: Any) -> tuple:
        if self.is_table:
            return (obj.num_rows, tuple(str(f.type) for f in obj.schema))
        return (len(obj), str(obj.type))

    def write_column(self, obj: Any, w: Any, col: int, start: int, count: int, dicts_known: Dict[str, Any]) -> None:
        write_arrow(w, col, to_array(self._col(obj, col).slice(start, count)), dicts_known, self.versions)

    def write_rows(self, obj: Any, w: Any, col: int, rows: Any, dicts_known: Dict[str, Any]) -> None:
        write_arrow(w, col, to_array(self._col(obj, col).take(rows)), dicts_known, self.versions)

    def engine_column(self, obj: Any, col: int) -> Any:
        from ..engine import columns as ec
        info = self.columns[col]
        if not info.get("sortable"):
            raise ec.unsortable(info)
        return ec.from_arrow(info, self._col(obj, col))

    def cell_text(self, obj: Any, row: int, col: int) -> Optional[str]:
        v = to_array(self._col(obj, col).slice(row, 1))[0].as_py()
        if v is None:
            return None
        return v if type(v) is str else object_text(v)


class TableAdapter(Adapter):
    module = "pyarrow"
    names = ("pyarrow.lib.Table", "pyarrow.lib.RecordBatch")

    def info(self, t: Any) -> Dict[str, Any]:
        tn = type(t).__name__
        return {"kind": "table", "type_name": tn, "summary": shape_summary(t.num_rows, t.num_columns, f"pyarrow {tn}"),
                "shape": [t.num_rows, t.num_columns], "size_bytes": int(t.nbytes), "has_children": t.num_columns > 0,
                "viewable": True}

    def children(self, t: Any, offset: int, limit: int):
        n = t.num_columns
        names = t.schema.names
        return [(names[j], {"entry": j}, t.column(j)) for j in range(offset, min(n, offset + limit))], n

    def child(self, t: Any, elem: Dict[str, Any]) -> Any:
        j = elem.get("entry")
        if type(j) is int and 0 <= j < t.num_columns:
            return t.column(j)
        raise LookupError(elem)

    def open(self, t: Any) -> ArrowSource:
        return ArrowSource(t, True)


class ArrayAdapter(Adapter):
    module = "pyarrow"
    names = ("pyarrow.lib.ChunkedArray", "pyarrow.lib.Array")

    def info(self, a: Any) -> Dict[str, Any]:
        n = len(a)
        try:
            first = to_array(a.slice(0, 3)).to_pylist()
        except BaseException:
            first = []
        return {"kind": "array", "type_name": f"{type(a).__name__}[{a.type}]", "summary": column_summary(str(a.type), n, first),
                "shape": [n], "size_bytes": int(a.nbytes), "has_children": False, "viewable": True}

    def open(self, a: Any) -> ArrowSource:
        return ArrowSource(a, False)


ADAPTERS = [TableAdapter(), ArrayAdapter()]
