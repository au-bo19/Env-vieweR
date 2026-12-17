"""Engine columns: the data that sorts, filters and profiles read.

The Source of each adapter changes one of its columns into one of these with `engine_column(obj, col)`, on
the worker thread of the agent while the session is idle. They hold the live buffers of the column (no copy).
The job threads read them later. If a user command changes values in place in the meantime, the order of a
sort becomes inconsistent, but it never becomes incorrect: the sorts always make a permutation.

- NumCol     numbers, booleans, dates, datetimes, durations, times: a numpy array of values in the
             protocol unit of the column (datetimes as int64), with a validity mask and/or a sentinel
             (NaT, -1 codes) for missing values. NaN is a value (sorted after numbers).
- CatCol     categorical codes (a NumCol) and the levels in category order.
- ArrowStr   an Arrow string or large_string array (one chunk).
- ObjStr     a numpy object array of str and missing values (pandas object and python-storage strings).
             Converted to Arrow one time, with a budget check, and cached on the view.
- PolarsStr  a polars String or Categorical Series: sorted and filtered with the methods of polars.
- PyCol      a Python list (sessions without numpy, the virtual tables of the test fixtures): the engine in
             pure Python.
"""
from __future__ import annotations

import sys
from typing import Any, Dict, List, Optional

from ..errors import ProtoError

INT64_MIN = -(2 ** 63)


def np_mod() -> Any:
    return sys.modules.get("numpy")


def pa_mod() -> Any:
    return sys.modules.get("pyarrow")


def pl_mod() -> Any:
    return sys.modules.get("polars")


def pc_mod() -> Any:
    """pyarrow.compute, when pyarrow is loaded (a submodule of a library that the user already loaded. pandas
    with Arrow strings imports it). None without pyarrow (safety rule 11)."""
    pc = sys.modules.get("pyarrow.compute")
    if pc is None and "pyarrow" in sys.modules:
        import importlib
        pc = importlib.import_module("pyarrow.compute")
    return pc


class ECol:
    kind = "?"
    n = 0
    info: Dict[str, Any] = {}

    @property
    def lt(self) -> str:
        return self.info.get("logical_type", "object")

    @property
    def is_float(self) -> bool:
        return self.lt in ("float32", "float64")

    def nbytes(self) -> int:
        return 0


class NumCol(ECol):
    kind = "num"

    def __init__(self, info: Dict[str, Any], values: Any, valid: Any = None, sentinel: Optional[int] = None) -> None:
        self.info = info
        self.values = values
        self.valid = valid          # bool array (True = present) or None
        self.sentinel = sentinel    # a value that means missing (NaT, code -1), or None
        self.n = len(values)

    @property
    def has_missing_info(self) -> bool:
        return self.valid is not None or self.sentinel is not None

    def missing(self, idx: Any) -> Any:
        """The missing flags for rows idx (a slice or an index array), or None when no value can be missing."""
        np = np_mod()
        m = None
        if self.valid is not None:
            m = ~self.valid[idx]
        if self.sentinel is not None:
            s = self.values[idx] == self.sentinel
            m = s if m is None else (m | s)
        if m is not None and not isinstance(m, np.ndarray):
            m = np.asarray(m)
        return m

    def nbytes(self) -> int:
        return int(getattr(self.values, "nbytes", 0))


class CatCol(NumCol):
    kind = "cat"

    def __init__(self, info: Dict[str, Any], codes: Any, levels: List[str], valid: Any = None) -> None:
        super().__init__(info, codes, valid, -1)
        self.levels = levels


class ArrowStr(ECol):
    kind = "astr"

    def __init__(self, info: Dict[str, Any], arr: Any) -> None:
        self.info = info
        self.arr = arr
        self.n = len(arr)

    def nbytes(self) -> int:
        return int(self.arr.nbytes)


class ObjStr(ECol):
    kind = "ostr"

    def __init__(self, info: Dict[str, Any], values: Any) -> None:
        self.info = info
        self.values = values  # numpy object array (or any sequence)
        self.n = len(values)


class PolarsStr(ECol):
    kind = "pstr"

    def __init__(self, info: Dict[str, Any], series: Any) -> None:
        self.info = info
        self.s = series
        self.n = len(series)


class PyCol(ECol):
    kind = "py"

    def __init__(self, info: Dict[str, Any], values: List[Any], levels: Optional[List[str]] = None) -> None:
        self.info = info
        self.values = values   # int, float, bool, str, or None. Categoricals: codes (None is missing)
        self.levels = levels
        self.n = len(values)


def unsortable(info: Dict[str, Any], doing: str = "sorted") -> ProtoError:
    return ProtoError("UNSUPPORTED", f"This column can't be {doing}: {info.get('name', '?')} holds mixed values.")


# ---- helpers for the adapters ----------------------------------------------------------------------

def arrow_valid(arr: Any) -> Any:
    """A bool numpy array of the validity of an Arrow array, or None when no value is missing."""
    if arr.null_count == 0:
        return None
    return arr.is_valid().to_numpy(zero_copy_only=False)


def arrow_fixed(arr: Any, dtype: str) -> Any:
    """A zero-copy numpy view of the values of a fixed-width Arrow array."""
    np = np_mod()
    size = np.dtype(dtype).itemsize
    buf = arr.buffers()[1]
    if buf is None:
        return np.zeros(len(arr), dtype=dtype)
    return np.frombuffer(buf, dtype=dtype, count=len(arr), offset=arr.offset * size)


def one_chunk(x: Any) -> Any:
    """A pyarrow Array from an Array or a ChunkedArray (more than one chunk are combined: a copy)."""
    pa = pa_mod()
    if isinstance(x, pa.ChunkedArray):
        if x.num_chunks == 1:
            return x.chunk(0)
        if x.num_chunks == 0:
            return pa.array([], type=x.type)
        if pa.types.is_dictionary(x.type):
            x = x.unify_dictionaries()
        return x.combine_chunks()
    return x


def from_arrow(info: Dict[str, Any], arr: Any) -> ECol:
    """An engine column for an Arrow Array or ChunkedArray."""
    np = np_mod()
    pa = pa_mod()
    t = pa.types
    typ = arr.type
    if np is None:
        return PyCol(info, one_chunk(arr).to_pylist())
    if t.is_string(typ) or t.is_large_string(typ):
        return ArrowStr(info, one_chunk(arr))
    if getattr(t, "is_string_view", None) and t.is_string_view(typ):
        return ArrowStr(info, one_chunk(arr).cast(pa.large_string()))
    a = one_chunk(arr)
    valid = arrow_valid(a)
    if t.is_dictionary(typ):
        idx = a.indices
        codes = arrow_fixed(idx, f"<{'u' if t.is_unsigned_integer(idx.type) else 'i'}{idx.type.bit_width // 8}").astype(np.int32)
        if valid is not None:
            codes = np.where(valid, codes, -1)
        from ..adapters._common import object_text
        levels = [object_text(v) if v is not None else "" for v in a.dictionary.to_pylist()]
        return CatCol(info, codes, levels)
    if t.is_boolean(typ):
        return NumCol(info, a.fill_null(False).to_numpy(zero_copy_only=False), valid)
    if t.is_integer(typ):
        return NumCol(info, arrow_fixed(a, f"<{'u' if t.is_unsigned_integer(typ) else 'i'}{typ.bit_width // 8}"), valid)
    if t.is_floating(typ):
        if typ.bit_width == 16:
            return NumCol(info, a.cast(pa.float32()).to_numpy(zero_copy_only=False), valid)
        return NumCol(info, arrow_fixed(a, f"<f{typ.bit_width // 8}"), valid)
    if t.is_timestamp(typ) or t.is_duration(typ) or t.is_time64(typ):
        return NumCol(info, arrow_fixed(a, "<i8"), valid)
    if t.is_time32(typ):
        return NumCol(info, arrow_fixed(a, "<i4").astype(np.int64), valid)
    if t.is_date32(typ):
        return NumCol(info, arrow_fixed(a, "<i4"), valid)
    if t.is_date64(typ):
        return NumCol(info, (arrow_fixed(a, "<i8") // 86400000).astype(np.int32), valid)
    raise unsortable(info)


def from_numpy(info: Dict[str, Any], values: Any, valid: Any = None) -> ECol:
    """An engine column for a numpy array (datetime64 and timedelta64 as int64 in the unit of the column)."""
    np = np_mod()
    k = values.dtype.kind
    if k in "iufb":
        return NumCol(info, values, valid)
    if k in "Mm":
        unit = info.get("unit") or "ns"
        src = np.datetime_data(values.dtype)[0]
        if info.get("logical_type") == "date" and k == "M":
            v = values.astype("M8[D]").view(np.int64)
            return NumCol(info, v, valid, INT64_MIN)
        if src != unit:
            values = values.astype(f"{k}8[{unit}]")
        return NumCol(info, values.view(np.int64), valid, INT64_MIN)
    if k in "OUS":
        return ObjStr(info, values)
    raise unsortable(info)


def check_strings(values: Any, info: Dict[str, Any], start: int = 0, stop: Optional[int] = None) -> None:
    """Object strings must contain only str and missing values: the engine never compares other values (their
    __lt__ would be user code). Raises UNSUPPORTED."""
    from ..adapters._common import is_missing
    for x in values[start:stop]:
        if not issubclass(type(x), str) and not is_missing(x):
            raise unsortable(info)
