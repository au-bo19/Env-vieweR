"""pandas 2.x and 3.x: DataFrame and Series.

The adapter reads column data for each page from the column's ExtensionArray, which it slices first:
- numpy dtypes                  -> the ndarray view, sliced.
- datetime64 and timedelta64    -> int64 (asi8) in the unit of the dtype, tz from DatetimeTZDtype.
- nullable (Int64, Float64, boolean) -> the values with 0 for NA, and isna() as validity.
- categorical                   -> int32 codes and the categories (dict32), as utf8 above 10,000.
- ArrowDtype and str[pyarrow]   -> the Arrow array of the slice (zero-copy buffers).
- str[python] and object        -> one Python object for each cell, one page at most.
- other extension types         -> text for each cell.
An index that is not the default becomes leading `role: "index"` columns, one for each MultiIndex level. A default
RangeIndex is omitted. Nothing here makes a full column in memory (the adapter computes a RangeIndex).
"""

from __future__ import annotations

import sys
from typing import Any, Callable, Dict, List, Optional, Tuple

from .. import config
from . import Adapter, DictVersions, Source, column_info
from ._common import (SizeCache, arrow_column_info, column_summary, fmt, np_mod, numpy_column_info,
                      object_text, pa_mod, shape_summary, take_arrow, to_array, tz_name, value_text,
                      write_arrow, write_numpy, write_objects)

_sizes = SizeCache()


def pd_mod() -> Any:
    return sys.modules.get("pandas")


# ---- one column: (kind, ExtensionArray) ---------------------------------------------------------

def unwrap(dtype: Any) -> Any:
    """Series.array.dtype wraps numpy dtypes (NumpyEADtype. PandasDtype in pandas 1.x and early 2.x)."""
    if type(dtype).__name__ in ("NumpyEADtype", "PandasDtype"):
        return dtype.numpy_dtype
    return dtype


def _kind(dtype: Any) -> str:
    pd = pd_mod()
    np = np_mod()
    dtype = unwrap(dtype)
    if isinstance(dtype, np.dtype):
        return "numpy"
    if isinstance(dtype, pd.CategoricalDtype):
        return "categorical"
    if isinstance(dtype, pd.DatetimeTZDtype):
        return "datetimetz"
    name = type(dtype).__name__
    if name == "ArrowDtype":
        return "arrow"
    if name == "StringDtype":
        return "arrow" if str(getattr(dtype, "storage", "python")).startswith("pyarrow") else "pystr"
    if hasattr(dtype, "numpy_dtype") and type(dtype).__module__.startswith("pandas") and name.endswith(("IntegerDtype", "FloatingDtype", "Int8Dtype", "Int16Dtype", "Int32Dtype", "Int64Dtype", "UInt8Dtype", "UInt16Dtype", "UInt32Dtype", "UInt64Dtype", "Float32Dtype", "Float64Dtype", "BooleanDtype")):
        return "masked"
    return "other"


def _first_values_are_str(ea: Any) -> bool:
    """A fast test for object columns of strings: the first 1,000 values. (A column that passes can be sorted and
    filtered. A later value that is not a str gives UNSUPPORTED.) str subclasses count, because the engine reads them
    only through str.__str__ (engine/viewjobs.to_arrow). The test uses issubclass on the type, not isinstance, which
    would read the __class__ of a hostile object."""
    try:
        for x in ea[:1000]:
            if x is None or (type(x) is float and x != x):
                continue
            if not issubclass(type(x), str):
                return False
        return True
    except BaseException:
        return False


def column_meta(name: Any, ea: Any, role: Optional[str] = None) -> Dict[str, Any]:
    """ColumnInfo for an ExtensionArray (or ndarray) with dtype `ea.dtype`."""
    dtype = unwrap(ea.dtype)
    k = _kind(dtype)
    extra = {"role": role} if role else {}
    tn = str(dtype)
    if k == "numpy":
        if dtype.kind == "O":
            return column_info(name, "string" if _first_values_are_str(ea) else "object", tn, True, **extra)
        ci = numpy_column_info(name, dtype, **extra)
        ci["type_name"] = tn
        ci["nullable"] = dtype.kind in "fMmO" or isinstance(ea, _LevelEA)
        return ci
    if k == "datetimetz":
        return column_info(name, "datetime", tn, True, unit=getattr(dtype, "unit", "ns"), tz=tz_name(dtype.tz), **extra)
    if k == "categorical":
        return column_info(name, "categorical", tn, True, ordered=bool(dtype.ordered), **extra)
    if k == "masked":
        ci = numpy_column_info(name, dtype.numpy_dtype, **extra)
        ci["type_name"] = tn
        ci["nullable"] = True
        return ci
    if k == "arrow":
        pa = pa_mod()
        typ = getattr(dtype, "pyarrow_dtype", None) or (pa.large_string() if pa is not None else None)
        if typ is None:
            return column_info(name, "string", tn, True, **extra)
        ci = arrow_column_info(name, typ, True, **extra)
        ci["type_name"] = tn
        return ci
    if k == "pystr":
        return column_info(name, "string", tn, True, **extra)
    return column_info(name, "object", tn, True, **extra)


def write_ea(w: Any, col: int, ea: Any, a: int, n: int, dicts_known: Dict[str, Any], versions: DictVersions, unit: Optional[str]) -> None:
    """The rows [a, a + n) of one ExtensionArray (or ndarray)."""
    np = np_mod()
    piece = ea[a:a + n]
    dtype = unwrap(piece.dtype)  # a numeric level of a MultiIndex gives a masked array
    k = _kind(dtype)
    if k == "numpy":
        vals = piece if isinstance(piece, np.ndarray) else piece.to_numpy()
        write_numpy(w, col, np.ascontiguousarray(vals), None, unit)
    elif k == "datetimetz":
        i8 = np.asarray(piece.asi8)
        nat = i8 == np.iinfo(np.int64).min
        w.numeric(col, "i64", i8, ~nat if nat.any() else None)
    elif k == "masked":
        miss = np.asarray(piece.isna())
        nd = dtype.numpy_dtype
        vals = piece.to_numpy(dtype=nd, na_value=False if nd.kind == "b" else 0)
        write_numpy(w, col, vals, ~miss if miss.any() else None)
    elif k == "categorical":
        codes = np.asarray(piece.codes, dtype=np.int32)
        cats = dtype.categories
        if len(cats) > config.MAX_DICT_LEVELS:
            levels = cats
            w.utf8(col, [None if c < 0 else object_text(levels[int(c)]) for c in codes])
            return
        key = (id(cats), len(cats), dtype.ordered)
        ver = versions.version(col, key)
        known = dicts_known.get(str(col)) == ver
        w.dict32(col, codes, ver, None if known else [object_text(x) for x in cats.tolist()])
    elif k == "arrow" and pa_mod() is not None:
        pa = pa_mod()
        arr = getattr(piece, "_pa_array", None)
        arr = to_array(arr) if arr is not None else pa.array(piece)
        write_arrow(w, col, arr, dicts_known, versions)
    else:
        vals = np.asarray(piece.to_numpy(dtype=object) if hasattr(piece, "to_numpy") else piece, dtype=object)
        write_objects(w, col, vals)


def take_ea(ea: Any, rows: Any) -> Any:
    """The rows of an ExtensionArray, an ndarray or an index column, in that order (one page)."""
    np = np_mod()
    if isinstance(ea, np.ndarray):
        return ea[rows]
    try:
        return ea.take(np.asarray(rows, dtype=np.intp))
    except NotImplementedError:  # pyarrow.ArrowNotImplementedError
        arr = getattr(ea, "_pa_array", None)
        if arr is None:
            raise
        return type(ea)(take_arrow(arr, rows))


def engine_column(info: Dict[str, Any], ea: Any) -> Any:
    """The engine data for one column (engine/columns.py), without a copy of the values."""
    from ..engine import columns as ec
    np = np_mod()
    if np is None:
        raise ec.unsortable(info)
    if isinstance(ea, _LevelEA) and ea.numeric:
        return ec.NumpyCol(info, ea.codes, ea.values, ea.values(ea.codes[:0]).dtype, is_valid=lambda c: c >= 0)
    if isinstance(ea, (_RangeEA, _LevelEA)):
        ea = ea.full()  # index columns: computed (a RangeIndex) or taken (a MultiIndex level)
    if not info.get("sortable"):
        raise ec.unsortable(info)
    dtype = unwrap(ea.dtype)
    k = _kind(dtype)
    if k == "numpy":
        arr = ea if isinstance(ea, np.ndarray) else ea.to_numpy(copy=False) if hasattr(ea, "to_numpy") else np.asarray(ea)
        if arr.dtype.kind == "O":
            return ec.ObjStr(info, arr)
        return ec.from_numpy(info, arr)
    if k == "datetimetz":
        return ec.NumCol(info, np.asarray(ea.asi8), None, ec.INT64_MIN)
    if k == "masked":
        data = getattr(ea, "_data", None)
        mask = getattr(ea, "_mask", None)
        if data is None or mask is None:
            data = ea.to_numpy(dtype=dtype.numpy_dtype, na_value=0)
            mask = np.asarray(ea.isna())
        return ec.NumCol(info, data, ~mask if mask.any() else None)
    if k == "categorical":
        return ec.CatCol(info, np.asarray(ea.codes), [object_text(x) for x in dtype.categories.tolist()])
    if k == "arrow" and pa_mod() is not None:
        arr = getattr(ea, "_pa_array", None)
        if arr is None:
            arr = pa_mod().array(ea)
        return ec.from_arrow(info, arr)
    if k == "pystr":
        nd = getattr(ea, "_ndarray", None)
        return ec.ObjStr(info, nd if nd is not None else np.asarray(ea, dtype=object))
    raise ec.unsortable(info)


def cell_of(ea: Any, row: int) -> Optional[str]:
    from ._common import is_missing
    x = ea[row]
    if is_missing(x):
        return None
    return x if type(x) is str else object_text(x)


# ---- tables -------------------------------------------------------------------------------------

def _is_default_index(idx: Any) -> bool:
    pd = pd_mod()
    return isinstance(idx, pd.RangeIndex) and idx.start == 0 and idx.step == 1 and idx.name is None


class _RangeEA:
    """A RangeIndex as a column, computed for each page (never materialized)."""

    def __init__(self, r: Any) -> None:
        self.start, self.step = r.start, r.step
        self.n = len(r)
        self.dtype = np_mod().dtype("int64")

    def __getitem__(self, s: Any) -> Any:
        np = np_mod()
        if isinstance(s, slice):
            return self.start + self.step * np.arange(s.start, s.stop, dtype=np.int64)
        return self.start + self.step * int(s)

    def take(self, rows: Any) -> Any:
        return self.start + self.step * np_mod().asarray(rows, dtype=np_mod().int64)

    def __len__(self) -> int:
        return self.n

    def full(self) -> Any:
        return self[0:self.n]


class _LevelEA:
    """One MultiIndex level as a column: the level values taken by codes, for each page. The code -1 is a missing
    value. Numbers and booleans become masked arrays (Int64), because take() would change them to floats with NaN
    or to objects."""

    def __init__(self, level: Any, codes: Any) -> None:
        self.level = level
        self.codes = np_mod().asarray(codes)
        self.dtype = level.dtype
        self.numeric = isinstance(self.dtype, np_mod().dtype) and self.dtype.kind in "iufb"

    def values(self, codes: Any) -> Any:
        """The numpy values of a numeric level (the value of a missing row has no meaning)."""
        np = np_mod()
        level = np.asarray(self.level) if len(self.level) else np.zeros(1, self.dtype)
        return level[np.maximum(codes, 0)]

    def _take(self, codes: Any) -> Any:
        if not self.numeric:
            return self.level.array.take(codes, allow_fill=True)
        a = pd_mod().arrays
        kind = self.dtype.kind
        cls = a.BooleanArray if kind == "b" else a.FloatingArray if kind == "f" else a.IntegerArray
        return cls(self.values(codes), codes < 0)

    def __getitem__(self, s: Any) -> Any:
        if isinstance(s, slice):
            return self._take(self.codes[s])
        c = int(self.codes[s])
        return None if c < 0 else self.level[c]

    def take(self, rows: Any) -> Any:
        return self._take(self.codes[rows])

    def __len__(self) -> int:
        return len(self.codes)

    def full(self) -> Any:
        return self._take(self.codes)


def index_columns(idx: Any) -> List[Tuple[str, Callable[[Any], Any]]]:
    """(name, getter(obj) -> EA) for the index levels to show. Empty for a default RangeIndex."""
    pd = pd_mod()
    if _is_default_index(idx):
        return []
    if isinstance(idx, pd.MultiIndex):
        out = []
        for i, nm in enumerate(idx.names):
            out.append((str(nm) if nm is not None else f"level_{i}", lambda o, i=i: _LevelEA(_index(o).levels[i], _index(o).codes[i])))
        return out
    nm = idx.name
    if isinstance(idx, pd.RangeIndex):
        return [(str(nm) if nm is not None else "index", lambda o: _RangeEA(_index(o)))]
    return [(str(nm) if nm is not None else "index", lambda o: _index(o).array)]


def _index(obj: Any) -> Any:
    return obj.index


class PandasSource(Source):
    def __init__(self, obj: Any, is_frame: bool) -> None:
        self.is_frame = is_frame
        self.versions = DictVersions()
        self.getters: List[Callable[[Any], Any]] = []
        self.columns = []
        for name, get in index_columns(obj.index):
            self.getters.append(get)
            self.columns.append(column_meta(name, get(obj), "index"))
        if is_frame:
            for j, name in enumerate(obj.columns):
                get = (lambda o, j=j: o.iloc[:, j].array)
                self.getters.append(get)
                self.columns.append(column_meta(name, get(obj)))
        else:
            self.getters.append(lambda o: o.array)
            self.columns.append(column_meta(obj.name if obj.name is not None else "value", obj.array))
        self.nrows = len(obj.index)

    def shape_key(self, obj: Any) -> tuple:
        dtypes = tuple(str(d) for d in obj.dtypes) if self.is_frame else (str(obj.dtype),)
        return (len(obj.index), len(self.columns), dtypes)

    def fingerprint(self, obj: Any) -> tuple:
        mgr = getattr(obj, "_mgr", None)
        return self.shape_key(obj) + (id(mgr) if mgr is not None else None, id(obj.index))

    def write_column(self, obj: Any, w: Any, col: int, start: int, count: int, dicts_known: Dict[str, Any]) -> None:
        write_ea(w, col, self.getters[col](obj), start, count, dicts_known, self.versions, self.columns[col].get("unit"))

    def write_rows(self, obj: Any, w: Any, col: int, rows: Any, dicts_known: Dict[str, Any]) -> None:
        piece = take_ea(self.getters[col](obj), rows)
        write_ea(w, col, piece, 0, len(rows), dicts_known, self.versions, self.columns[col].get("unit"))

    def engine_column(self, obj: Any, col: int) -> Any:
        return engine_column(self.columns[col], self.getters[col](obj))

    def cell_text(self, obj: Any, row: int, col: int) -> Optional[str]:
        return value_text(self.columns[col], self.getters[col](obj)[row])


def _frame_size(df: Any) -> Tuple[int, bool]:
    try:
        total = int(df.memory_usage(index=True, deep=False).sum())
    except BaseException:
        return (0, True)
    lower = any(getattr(d, "kind", "") == "O" or _kind(d) == "pystr" for d in df.dtypes)
    return (total, lower)


class DataFrameAdapter(Adapter):
    module = "pandas"
    names = ("pandas.DataFrame", "pandas.core.frame.DataFrame")

    def info(self, df: Any) -> Dict[str, Any]:
        nrows, ncols = len(df.index), len(df.columns)
        size, lower = _sizes.get(df, (nrows, ncols, id(getattr(df, "_mgr", None))), lambda: _frame_size(df))
        return {"kind": "table", "type_name": "DataFrame", "summary": shape_summary(nrows, ncols, "DataFrame"),
                "shape": [nrows, ncols], "size_bytes": size, "size_is_lower_bound": lower,
                "has_children": ncols > 0, "viewable": True}

    def children(self, df: Any, offset: int, limit: int):
        cols = df.columns
        n = len(cols)
        return [(str(cols[j]), {"entry": j}, df.iloc[:, j]) for j in range(offset, min(n, offset + limit))], n

    def child(self, df: Any, elem: Dict[str, Any]) -> Any:
        j = elem.get("entry")
        if type(j) is int and 0 <= j < len(df.columns):
            return df.iloc[:, j]
        raise LookupError(elem)

    def open(self, df: Any) -> PandasSource:
        return PandasSource(df, True)


class SeriesAdapter(Adapter):
    module = "pandas"
    names = ("pandas.Series", "pandas.core.series.Series")

    def info(self, s: Any) -> Dict[str, Any]:
        n = len(s)
        try:
            first = [cell_of(s.array, i) for i in range(min(3, n))]
        except BaseException:
            first = []
        try:
            size = int(s.memory_usage(index=False, deep=False))
        except BaseException:
            size = 0
        return {"kind": "array", "type_name": f"Series[{s.dtype}]", "summary": column_summary(str(s.dtype), n, first),
                "shape": [n], "size_bytes": size, "size_is_lower_bound": s.dtype == object,
                "has_children": False, "viewable": True}

    def open(self, s: Any) -> PandasSource:
        return PandasSource(s, False)


ADAPTERS = [DataFrameAdapter(), SeriesAdapter()]
