"""polars 1.x and 2.x: DataFrame and Series (LazyFrame is lazy: classify.LAZY_NAMES. The agent never touches it).

For each page, each column is `df.to_series(j).slice(start, count)`, a zero-copy view:
- numbers, booleans: to_numpy() (zero-copy without nulls), nulls through is_null();
- Date, Datetime, Duration, Time: to_physical() int32 / int64 in the unit of the dtype;
- String: the Arrow buffers through to_arrow() when pyarrow is loaded, else one str for each cell;
- Enum: the physical codes and dtype.categories (dict32, fixed levels);
- Categorical: text for each page. polars 1.x keeps categories in a global pool, and polars 2.x
  removed `get_categories`. Thus the codes cannot map to a stable dictionary;
- Decimal, List, Struct, Binary, Object: text for each cell.
"""

from __future__ import annotations

import sys
from typing import Any, Dict, List, Optional

from .. import config
from . import Adapter, DictVersions, Source, column_info
from ._common import (SizeCache, column_summary, np_mod, object_text, pa_mod, shape_summary, write_arrow,
                      write_objects)

_sizes = SizeCache()

_INT = {"Int8": ("int8", "i8"), "Int16": ("int16", "i16"), "Int32": ("int32", "i32"), "Int64": ("int64", "i64"),
        "UInt8": ("uint8", "u8"), "UInt16": ("uint16", "u16"), "UInt32": ("uint32", "u32"), "UInt64": ("uint64", "u64"),
        "Float32": ("float32", "f32"), "Float64": ("float64", "f64"), "Int128": None, "UInt128": None}


def pl_mod() -> Any:
    return sys.modules.get("polars")


def _dtype_name(dt: Any) -> str:
    return type(dt).__name__ if not isinstance(dt, type) else dt.__name__


def _meta(name: str, dt: Any) -> Dict[str, Any]:
    tn = str(dt)
    k = _dtype_name(dt)
    if k in _INT and _INT[k]:
        return column_info(name, _INT[k][0], tn, True)
    if k == "Boolean":
        return column_info(name, "bool", tn, True)
    if k in ("String", "Utf8"):
        return column_info(name, "string", tn, True)
    if k in ("Categorical", "Enum"):
        return column_info(name, "categorical", tn, True, ordered=k == "Enum")
    if k == "Date":
        return column_info(name, "date", tn, True)
    if k == "Datetime":
        return column_info(name, "datetime", tn, True, unit=dt.time_unit or "us", tz=dt.time_zone or None)
    if k == "Duration":
        return column_info(name, "duration", tn, True, unit=dt.time_unit or "us")
    if k == "Time":
        return column_info(name, "time", tn, True, unit="ns")
    if k == "Decimal":
        return column_info(name, "decimal", tn, True)
    return column_info(name, "object", tn, True)


def _present(s: Any) -> Any:
    if s.null_count() == 0:
        return None
    return s.is_not_null().to_numpy()


def write_series(w: Any, col: int, s: Any, dicts_known: Dict[str, Any], versions: DictVersions) -> None:
    """A polars Series that is already sliced to w.n rows."""
    pl = pl_mod()
    np = np_mod()
    dt = s.dtype
    k = _dtype_name(dt)
    if np is None:
        _write_pylist(w, col, s, k)
        return
    if k in _INT and _INT[k]:
        present = _present(s)
        vals = s.to_numpy() if present is None else s.fill_null(0).to_numpy()
        w.numeric(col, _INT[k][1], vals, present)
    elif k == "Boolean":
        present = _present(s)
        w.bool(col, s.fill_null(False).to_numpy(), present)
    elif k in ("Date", "Datetime", "Duration", "Time"):
        present = _present(s)
        phys = s.to_physical()
        vals = phys.to_numpy() if present is None else phys.fill_null(0).to_numpy()
        w.numeric(col, "i32" if k == "Date" else "i64", vals, present)
    elif k in ("String", "Utf8"):
        if pa_mod() is not None:
            write_arrow(w, col, _to_arrow(s), dicts_known, versions)
        else:
            w.utf8(col, s.to_list())
    elif k == "Enum":
        cats = dt.categories
        if len(cats) > config.MAX_DICT_LEVELS:
            w.utf8(col, s.cast(pl.String).to_list())
            return
        present = _present(s)
        codes = s.to_physical()
        codes = (codes.to_numpy() if present is None else codes.fill_null(0).to_numpy()).astype(np.int32)
        if present is not None:
            codes = np.where(present, codes, -1)
        ver = versions.version(col, ("enum", tuple(cats.to_list()) if len(cats) <= 64 else (len(cats), id(dt))))
        known = dicts_known.get(str(col)) == ver
        w.dict32(col, codes, ver, None if known else cats.to_list(), present)
    elif k == "Categorical":
        w.utf8(col, s.cast(pl.String).to_list())
    else:
        write_objects(w, col, s.to_list())


def _to_arrow(s: Any) -> Any:
    from ._common import to_array
    return to_array(s.to_arrow())


def _write_pylist(w: Any, col: int, s: Any, k: str) -> None:
    """polars without numpy: Python values for each cell (one page at most)."""
    pl = pl_mod()
    if k in ("Date", "Datetime", "Duration", "Time"):
        vals = s.to_physical().to_list()
    elif k in ("Categorical", "Enum"):
        vals = s.cast(pl.String).to_list()
    else:
        vals = s.to_list()
    present = [v is not None for v in vals]
    if k in _INT and _INT[k]:
        w.numeric(col, _INT[k][1], [0 if v is None else v for v in vals], present)
    elif k == "Boolean":
        w.bool(col, [bool(v) for v in vals], present)
    elif k in ("Date", "Datetime", "Duration", "Time"):
        w.numeric(col, "i32" if k == "Date" else "i64", [0 if v is None else v for v in vals], present)
    else:
        w.utf8(col, [None if v is None else (v if type(v) is str else object_text(v)) for v in vals])


def engine_column(info: Dict[str, Any], s: Any) -> Any:
    """The engine data for a polars Series. Numbers and times through numpy (zero-copy without nulls) or their
    Arrow buffers. Strings and Categorical stay polars Series (the arg_sort and string methods of polars).
    Enum as codes and its categories."""
    from ..engine import columns as ec
    np = np_mod()
    pl = pl_mod()
    if np is None or not info.get("sortable"):
        raise ec.unsortable(info)
    k = _dtype_name(s.dtype)
    if k in ("String", "Utf8", "Categorical"):
        return ec.PolarsStr(info, s)
    if k == "Enum":
        cats = s.dtype.categories.to_list()
        codes = s.to_physical()
        if s.null_count():
            codes = codes.fill_null(-1).cast(pl.Int32)
        return ec.CatCol(info, codes.to_numpy().astype(np.int32, copy=False), cats)
    phys = s.to_physical() if k in ("Date", "Datetime", "Duration", "Time") else s
    if phys.null_count() == 0:
        return ec.NumCol(info, phys.to_numpy())
    if pa_mod() is not None:
        return ec.from_arrow(info, phys.to_arrow())
    valid = phys.is_not_null().to_numpy()
    return ec.NumCol(info, phys.fill_null(0).to_numpy(), valid)


def _cell(s: Any) -> Optional[str]:
    v = s.to_list()[0]
    if v is None:
        return None
    return v if type(v) is str else object_text(v)


class PolarsSource(Source):
    def __init__(self, obj: Any, is_frame: bool) -> None:
        self.is_frame = is_frame
        self.versions = DictVersions()
        if is_frame:
            self.columns = [_meta(str(n), dt) for n, dt in obj.schema.items()]
            self.nrows = obj.height
            series = [obj.to_series(j) for j in range(obj.width)]
        else:
            self.columns = [_meta(obj.name or "value", obj.dtype)]
            self.nrows = len(obj)
            series = [obj]
        for c, s in zip(self.columns, series):
            c["nullable"] = s.null_count() > 0  # polars keeps null counts for each chunk: O(chunks)

    def _series(self, obj: Any, col: int) -> Any:
        return obj.to_series(col) if self.is_frame else obj

    def fingerprint(self, obj: Any) -> tuple:
        if self.is_frame:
            return (obj.height, tuple(str(d) for d in obj.dtypes))
        return (len(obj), str(obj.dtype))

    def write_column(self, obj: Any, w: Any, col: int, start: int, count: int, dicts_known: Dict[str, Any]) -> None:
        write_series(w, col, self._series(obj, col).slice(start, count), dicts_known, self.versions)

    def write_rows(self, obj: Any, w: Any, col: int, rows: Any, dicts_known: Dict[str, Any]) -> None:
        write_series(w, col, self._series(obj, col).gather(rows), dicts_known, self.versions)

    def engine_column(self, obj: Any, col: int) -> Any:
        return engine_column(self.columns[col], self._series(obj, col))

    def cell_text(self, obj: Any, row: int, col: int) -> Optional[str]:
        return _cell(self._series(obj, col).slice(row, 1))


class PolarsFrameAdapter(Adapter):
    module = "polars"
    names = ("polars.dataframe.frame.DataFrame", "polars.DataFrame")

    def info(self, df: Any) -> Dict[str, Any]:
        h, wd = df.height, df.width
        size, lower = _sizes.get(df, (h, wd), lambda: (int(df.estimated_size()), any(_dtype_name(d) == "Object" for d in df.dtypes)))
        return {"kind": "table", "type_name": "DataFrame", "summary": shape_summary(h, wd, "polars DataFrame"),
                "shape": [h, wd], "size_bytes": size, "size_is_lower_bound": lower,
                "has_children": wd > 0, "viewable": True}

    def children(self, df: Any, offset: int, limit: int):
        n = df.width
        return [(df.columns[j], {"entry": j}, df.to_series(j)) for j in range(offset, min(n, offset + limit))], n

    def child(self, df: Any, elem: Dict[str, Any]) -> Any:
        j = elem.get("entry")
        if type(j) is int and 0 <= j < df.width:
            return df.to_series(j)
        raise LookupError(elem)

    def open(self, df: Any) -> PolarsSource:
        return PolarsSource(df, True)


class PolarsSeriesAdapter(Adapter):
    module = "polars"
    names = ("polars.series.series.Series", "polars.Series")

    def info(self, s: Any) -> Dict[str, Any]:
        n = len(s)
        try:
            first: List[Any] = s.head(3).to_list()
        except BaseException:
            first = []
        return {"kind": "array", "type_name": f"Series[{s.dtype}]", "summary": column_summary(str(s.dtype), n, first),
                "shape": [n], "size_bytes": int(s.estimated_size()), "has_children": False, "viewable": True}

    def open(self, s: Any) -> PolarsSource:
        return PolarsSource(s, False)


ADAPTERS = [PolarsFrameAdapter(), PolarsSeriesAdapter()]
