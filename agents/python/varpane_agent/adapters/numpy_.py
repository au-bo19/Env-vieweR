"""numpy ndarray: 1-D (one column), 2-D (columns 0..m-1), structured 1-D (one column for each field).
The pane lists N-D arrays (3 or more dimensions), but they are not viewable. Masked arrays use their mask as validity."""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple

from . import Adapter, Source
from ._common import column_summary, fmt, np_mod, numpy_column_info, object_text, value_text, write_numpy


def _shape_text(shape: Tuple[int, ...]) -> str:
    return " × ".join(fmt(int(x)) for x in shape)


def _mask(arr: Any, rows: Any) -> Any:
    """The present flags for a masked array slice, or None."""
    np = np_mod()
    m = getattr(np, "ma", None)
    if m is not None and isinstance(arr, m.MaskedArray):
        mk = np.ma.getmaskarray(rows)
        if mk.any():
            return ~mk
    return None


class NdarraySource(Source):
    def __init__(self, arr: Any) -> None:
        dt = arr.dtype
        self.fields: Optional[List[str]] = list(dt.names) if dt.names and arr.ndim == 1 else None
        self.nrows = int(arr.shape[0]) if arr.ndim else 1
        if self.fields:
            self.columns = [numpy_column_info(f, dt.fields[f][0]) for f in self.fields]
        elif arr.ndim == 1:
            self.columns = [numpy_column_info("value", dt)]
        else:
            self.columns = [numpy_column_info(str(j), dt) for j in range(int(arr.shape[1]))]

    def fingerprint(self, arr: Any) -> tuple:
        return (tuple(arr.shape), str(arr.dtype))

    def _rows(self, arr: Any, col: int, a: int, n: int) -> Any:
        if self.fields:
            return arr[self.fields[col]][a:a + n]
        if arr.ndim == 1:
            return arr[a:a + n]
        return arr[a:a + n, col]

    def write_column(self, arr: Any, w: Any, col: int, start: int, count: int, dicts_known: Dict[str, Any]) -> None:
        self._write(arr, w, col, self._rows(arr, col, start, count))

    def write_rows(self, arr: Any, w: Any, col: int, rows: Any, dicts_known: Dict[str, Any]) -> None:
        self._write(arr, w, col, self._column(arr, col)[rows])

    def _write(self, arr: Any, w: Any, col: int, rows: Any) -> None:
        present = _mask(arr, rows)
        np = np_mod()
        data = np.ma.getdata(rows) if present is not None else rows
        unit = self.columns[col].get("unit")
        write_numpy(w, col, np.ascontiguousarray(data), present, unit)

    def _column(self, arr: Any, col: int) -> Any:
        if self.fields:
            return arr[self.fields[col]]
        if arr.ndim == 1:
            return arr
        return arr[:, col]

    def engine_column(self, arr: Any, col: int) -> Any:
        from ..engine import columns as ec
        info = self.columns[col]
        if not info.get("sortable"):
            raise ec.unsortable(info)
        np = np_mod()
        x = self._column(arr, col)
        valid = None
        if isinstance(x, np.ma.MaskedArray):
            m = np.ma.getmaskarray(x)
            x = np.ma.getdata(x)
            valid = ~m if m.any() else None
        return ec.from_numpy(info, x, valid)

    def cell_text(self, arr: Any, row: int, col: int) -> Optional[str]:
        rows = self._rows(arr, col, row, 1)
        present = _mask(arr, rows)
        if present is not None and not present[0]:
            return None
        x = rows[0]
        kind = rows.dtype.kind
        if kind in "Mm" and np_mod().isnat(x):
            return None
        return value_text(self.columns[col], x.item() if hasattr(x, "item") and kind not in "OMm" else x)


class NdarrayAdapter(Adapter):
    module = "numpy"
    names = ("numpy.ndarray",)

    def info(self, arr: Any) -> Dict[str, Any]:
        dt = arr.dtype
        shape = tuple(int(x) for x in arr.shape)
        tn = f"ndarray[{dt}]" if not dt.names else "ndarray[record]"
        first: List[Any] = []
        if arr.ndim == 1 and shape[0] and not dt.names:
            try:
                first = [x for x in arr[:3].tolist()] if dt.kind not in "OMm" else [arr[i] for i in range(min(3, shape[0]))]
            except BaseException:
                first = []
        if arr.ndim == 0:
            summary = object_text(arr.item()) if dt.kind not in "O" else f"<{tn}>"
        elif arr.ndim == 1 and not dt.names:
            summary = column_summary(str(dt), shape[0], first)
        else:
            summary = f"{dt}[{_shape_text(shape)}]" if not dt.names else f"record[{_shape_text(shape)}] ({', '.join(dt.names[:8])})"
        return {
            "kind": "scalar" if arr.ndim == 0 else "array",
            "type_name": tn,
            "summary": summary,
            "shape": list(shape),
            "size_bytes": int(arr.nbytes),
            "size_is_lower_bound": dt.kind == "O" or bool(dt.hasobject),
            "has_children": False,
            "viewable": arr.ndim in (1, 2) and not (arr.ndim == 2 and dt.names),
        }

    def open(self, arr: Any) -> NdarraySource:
        return NdarraySource(arr)


ADAPTERS = [NdarrayAdapter()]
