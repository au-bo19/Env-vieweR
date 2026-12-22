"""Engine columns: the data that sorts, filters and profiles read.

The Source of each adapter changes one of its columns into one of these with `engine_column(obj, col)`, on
the worker thread of the agent while the session is idle. They hold the live buffers of the column (no copy).
The job threads read them later. If a user command changes values in place in the meantime, the order of a
sort becomes inconsistent, but it never becomes incorrect: the sorts always make a permutation.

- NumCol     numbers, booleans, dates, datetimes, durations, times: a numpy array of values in the
             protocol unit of the column (datetimes as int64), with a validity mask and/or a sentinel
             (NaT, -1 codes) for missing values. NaN is a value (sorted after numbers).
- CatCol     categorical codes (a NumCol) and the levels in category order.
- ArrowCol   an Arrow column before a job reads it: references to its chunks. In the job it becomes a NumCol,
             a CatCol or an ArrowStr (ready()). Only sorts copy the chunks into one, after the memory check.
- NumpyCol   a numpy column with values that the job must convert: datetimes in units that the protocol does not
             have, and the numbers of a MultiIndex level. In the job it becomes a NumCol (ready()).
- ArrowStr   an Arrow string or large_string Array, or a ChunkedArray (filters and profiles only).
- ObjStr     a numpy object array of str and missing values (pandas object and python-storage strings).
             Converted to Arrow one time, with a budget check, and cached on the view until the column gets
             a different array.
- PolarsStr  a polars String or Categorical Series: sorted and filtered with the methods of polars.
- PyCol      a Python list (sessions without numpy, the virtual tables of the test fixtures): the engine in
             pure Python.
"""
from __future__ import annotations

import sys
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple

from ..errors import ProtoError

INT64_MIN = -(2 ** 63)
OFFSET32_MAX = 2 ** 31 - 1
PIECE_ROWS = 1 << 16     # smaller Arrow chunks are joined before a pyarrow.compute call
PIECE_BYTES = 1 << 26
LEVEL_BYTES = 80         # a level of a dictionary as a Python str
PY_VALUE_BYTES = 64      # a value and its place in a Python list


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

    def copy_bytes(self, whole: bool) -> int:
        """The bytes that ready(whole) allocates, at most. The memory check counts them."""
        return 0

    def read_bytes(self, rows: int) -> int:
        """The temporary bytes to read `rows` rows of the column after ready(False)."""
        return 0

    def ready(self, whole: bool, check: Callable[[], None] = lambda: None) -> "ECol":
        """The column to operate on (in a job). whole: contiguous buffers, for a sort. Filters and profiles
        read the chunks of an Arrow column as they are."""
        return self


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


class NumpyValues:
    """The values of a numpy column, converted for the rows that are read (as ArrowValues)."""

    def __init__(self, raw: Any, decode: Callable[[Any], Any], dtype: Any) -> None:
        self.raw = raw
        self.decode = decode
        self.dtype = np_mod().dtype(dtype)

    def __len__(self) -> int:
        return len(self.raw)

    def __getitem__(self, idx: Any) -> Any:
        return self.decode(self.raw[idx])

    def all(self, check: Callable[[], None]) -> Any:
        """All values as one numpy array (a copy)."""
        n = len(self.raw)
        out = np_mod().empty(n, self.dtype)
        for a in range(0, n, 1 << 20):
            check()
            out[a:a + (1 << 20)] = self[a:a + (1 << 20)]
        return out


class NumpyCol(ECol):
    """A numpy column that the job converts, after the memory check. `decode` gives the values for a part of `raw`,
    and `is_valid` gives its validity (else `valid` and `sentinel`, as in NumCol)."""
    kind = "numpy"

    def __init__(self, info: Dict[str, Any], raw: Any, decode: Callable[[Any], Any], dtype: Any, valid: Any = None,
                 sentinel: Optional[int] = None, is_valid: Optional[Callable[[Any], Any]] = None) -> None:
        self.info = info
        self.raw = raw
        self.decode = decode
        self.dtype = np_mod().dtype(dtype)
        self.valid = valid
        self.sentinel = sentinel
        self.is_valid = is_valid
        self.n = len(raw)

    def copy_bytes(self, whole: bool) -> int:
        return self.n * (self.dtype.itemsize + (1 if self.is_valid else 0)) if whole else 0

    def read_bytes(self, rows: int) -> int:
        return rows * 5 * self.dtype.itemsize  # the result and the temporary arrays of the conversion

    def ready(self, whole: bool, check: Callable[[], None] = lambda: None) -> ECol:
        values: Any = NumpyValues(self.raw, self.decode, self.dtype)
        valid = self.valid if self.is_valid is None else NumpyValues(self.raw, self.is_valid, "?")
        if whole:
            values = values.all(check)
            if self.is_valid is not None:
                valid = valid.all(check)
                if valid.all():
                    valid = None
        return NumCol(self.info, values, valid, self.sentinel)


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

    def read(self, idx: Any, f: Callable[[Any], Any]) -> Any:
        """The numpy result of f(Array) for the rows idx (a slice, or ascending row numbers)."""
        parts = [f(x) for x in pieces(self.arr, idx)]
        return parts[0] if len(parts) == 1 else np_mod().concatenate(parts)


class ObjStr(ECol):
    kind = "ostr"

    def __init__(self, info: Dict[str, Any], values: Any) -> None:
        self.info = info
        self.values = values  # numpy object array (or any sequence)
        self.n = len(values)
        self.origin: Any = None  # the array that owns the values (viewjobs.origin_of)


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

def arrow_fixed(arr: Any, dtype: str) -> Any:
    """A zero-copy numpy view of the values of a fixed-width Arrow array."""
    np = np_mod()
    size = np.dtype(dtype).itemsize
    buf = arr.buffers()[1]
    if buf is None:
        return np.zeros(len(arr), dtype=dtype)
    return np.frombuffer(buf, dtype=dtype, count=len(arr), offset=arr.offset * size)


def _parts(arr: Any, idx: Any) -> Iterator[Any]:
    """The rows idx (a slice, or ascending row numbers) of an Array or ChunkedArray: one Array for each chunk."""
    pa = pa_mod()
    if isinstance(idx, slice):
        x = arr.slice(idx.start, idx.stop - idx.start)
        yield from (x.chunks if isinstance(x, pa.ChunkedArray) else [x])
    elif not isinstance(arr, pa.ChunkedArray):
        yield arr.take(pa.array(idx))
    else:
        # chunk by chunk: ChunkedArray.take of some pyarrow versions copies all the chunks first
        np = np_mod()
        chunks = arr.chunks
        ends = np.cumsum([len(c) for c in chunks])
        a = 0
        for c, end, b in zip(chunks, ends.tolist(), np.searchsorted(idx, ends).tolist()):
            if b > a:
                yield c.take(pa.array(idx[a:b] - (end - len(c))))
            a = b


def pieces(arr: Any, idx: Any) -> Iterator[Any]:
    """_parts, with the small parts joined into copies of approximately PIECE_ROWS rows. A slice of a large
    chunk is no copy. Always gives one Array or more. A generator: the caller needs one copy at a time."""
    pa = pa_mod()
    small: List[Any] = []
    rows = size = 0
    empty = True
    for x in _parts(arr, idx):
        if not len(x):
            continue
        empty = False
        large = len(x) >= PIECE_ROWS or x.nbytes >= PIECE_BYTES
        if small and (large or rows >= PIECE_ROWS or size >= PIECE_BYTES):
            yield small[0] if len(small) == 1 else pa.concat_arrays(small)
            small, rows, size = [], 0, 0
        if large:
            yield x
        else:
            small.append(x)
            rows += len(x)
            size += x.nbytes
    if small:
        yield small[0] if len(small) == 1 else pa.concat_arrays(small)
    if empty:
        yield pa.array([], type=arr.type)


def one_string_chunk(arr: Any) -> Any:
    """A string Array from an Array or a ChunkedArray (more than one chunk: a copy). Arrow cannot join `string`
    chunks (32-bit offsets) above 2 GB, so these become large_string."""
    pa = pa_mod()
    if not isinstance(arr, pa.ChunkedArray):
        return arr
    if pa.types.is_string(arr.type) and arr.nbytes > OFFSET32_MAX:
        arr = arr.cast(pa.large_string())
    return pa.concat_arrays(arr.chunks)


class ArrowValues:
    """The numpy values of a fixed-width Arrow column (or its validity), decoded for the rows that are read: a
    filter or a profile makes no copy of the column. NumCol.values and NumCol.valid can be one of these."""

    def __init__(self, arr: Any, decode: Callable[[Any], Any], dtype: Any) -> None:
        self.arr = arr
        self.decode = decode
        self.dtype = np_mod().dtype(dtype)

    def __len__(self) -> int:
        return len(self.arr)

    def __getitem__(self, idx: Any) -> Any:
        """The values of a slice or of ascending row numbers."""
        parts = [self.decode(x) for x in pieces(self.arr, idx)]
        return parts[0] if len(parts) == 1 else np_mod().concatenate(parts)

    def all(self, check: Callable[[], None]) -> Any:
        """All values as one numpy array (a copy)."""
        n = len(self.arr)
        out = np_mod().empty(n, self.dtype)
        for a in range(0, n, 1 << 20):
            check()
            b = min(n, a + (1 << 20))
            out[a:b] = self[a:b]
        return out


def _is_valid(arr: Any) -> Any:
    return arr.is_valid().to_numpy(zero_copy_only=False)


def _decoder(typ: Any) -> Optional[Tuple[Callable[[Any], Any], str, bool]]:
    """(Arrow Array -> numpy array, the dtype of the result, True when it is a view and not a copy) for a
    fixed-width type. None for all other types."""
    np = np_mod()
    pa = pa_mod()
    t = pa.types

    def view(dtype: str) -> Tuple[Callable[[Any], Any], str, bool]:
        return (lambda a: arrow_fixed(a, dtype)), dtype, True

    if t.is_boolean(typ):
        return (lambda a: a.fill_null(False).to_numpy(zero_copy_only=False)), "?", False
    if t.is_integer(typ):
        return view(f"<{'u' if t.is_unsigned_integer(typ) else 'i'}{typ.bit_width // 8}")
    if t.is_floating(typ):
        if typ.bit_width == 16:
            return (lambda a: a.cast(pa.float32()).to_numpy(zero_copy_only=False)), "<f4", False
        return view(f"<f{typ.bit_width // 8}")
    if t.is_timestamp(typ) or t.is_duration(typ) or t.is_time64(typ):
        return view("<i8")
    if t.is_time32(typ):
        return (lambda a: arrow_fixed(a, "<i4").astype(np.int64)), "<i8", False
    if t.is_date32(typ):
        return view("<i4")
    if t.is_date64(typ):
        return (lambda a: (arrow_fixed(a, "<i8") // 86400000).astype(np.int32)), "<i4", False
    return None


def _codes(idx: Any) -> Any:
    """Dictionary indices as int32 codes, -1 for missing values."""
    np = np_mod()
    codes = arrow_fixed(idx, f"<{'u' if pa_mod().types.is_unsigned_integer(idx.type) else 'i'}{idx.type.bit_width // 8}").astype(np.int32)
    return np.where(_is_valid(idx), codes, -1) if idx.null_count else codes


class ArrowCol(ECol):
    """An Arrow column that no code has read yet. The worker makes it while the session is idle, and it only
    holds references to the chunks, which cannot change. The job calls ready() after the memory check."""
    kind = "arrow"

    def __init__(self, info: Dict[str, Any], arr: Any) -> None:
        pa = pa_mod()
        if isinstance(arr, pa.ChunkedArray) and arr.num_chunks < 2:
            arr = arr.chunk(0) if arr.num_chunks else pa.array([], type=arr.type)
        self.info = info
        self.arr = arr
        self.n = len(arr)
        self.chunked = isinstance(arr, pa.ChunkedArray)
        t, typ = pa.types, arr.type
        self.is_view = bool(getattr(t, "is_string_view", None) and t.is_string_view(typ))
        self.is_str = self.is_view or t.is_string(typ) or t.is_large_string(typ)
        self.is_dict = t.is_dictionary(typ)
        self.dec = None if self.is_str else (_codes, "<i4", False) if self.is_dict else _decoder(typ)
        if not self.is_str and self.dec is None:
            raise unsortable(info)

    def copy_bytes(self, whole: bool) -> int:
        n, arr = self.n, self.arr
        if self.is_str:
            need = 0
            if self.is_view:
                need += int(arr.nbytes)
            if whole and self.chunked:
                need += int(arr.nbytes)
                if arr.nbytes > OFFSET32_MAX and not self.is_view:
                    need += 16 * n  # the 64-bit offsets, for the chunks and for the copy
            return need
        need = 0
        if self.is_dict:
            chunks = arr.chunks if self.chunked else [arr]
            need += max(int(c.dictionary.nbytes) + LEVEL_BYTES * len(c.dictionary) for c in chunks)
            if self.chunked:
                need += n * arr.type.index_type.bit_width // 8  # new indices, when the chunks have different levels
        if whole:
            _, dtype, view = self.dec
            if self.chunked or not view:
                need += n * np_mod().dtype(dtype).itemsize
            if arr.null_count:
                need += n
        return need

    def read_bytes(self, rows: int) -> int:
        if self.is_str:
            return 0
        _, dtype, view = self.dec
        size = np_mod().dtype(dtype).itemsize if self.chunked or not view else 0
        if self.chunked and self.n < PIECE_ROWS * self.arr.num_chunks:
            size *= 2  # the joined small chunks, and the result
        return rows * (size + (1 if self.arr.null_count else 0))

    def ready(self, whole: bool, check: Callable[[], None] = lambda: None) -> ECol:
        pa = pa_mod()
        arr, info = self.arr, self.info
        check()
        if self.is_str:
            if self.is_view:
                arr = arr.cast(pa.large_string())
            return ArrowStr(info, one_string_chunk(arr) if whole else arr)
        levels = None
        if self.is_dict:
            from ..adapters._common import object_text
            if self.chunked:
                arr = arr.unify_dictionaries()
                first = arr.chunk(0).dictionary
                arr = pa.chunked_array([c.indices for c in arr.chunks])
            else:
                first, arr = arr.dictionary, arr.indices
            levels = [object_text(v) if v is not None else "" for v in first.to_pylist()]
        decode, dtype, view = self.dec
        if view and not self.chunked:
            values = decode(arr)
        else:
            values = ArrowValues(arr, decode, dtype)
            if whole:
                values = values.all(check)
        if levels is not None:
            return CatCol(info, values, levels)  # a missing value has the code -1
        valid = None
        if arr.null_count:
            valid = ArrowValues(arr, _is_valid, "?")
            if whole:
                valid = valid.all(check)
        return NumCol(info, values, valid)


class ArrowPy(PyCol):
    """An Arrow column in a session without numpy: the job makes the Python list."""

    def __init__(self, info: Dict[str, Any], arr: Any) -> None:
        self.info = info
        self.arr = arr
        self.levels = None
        self.n = len(arr)
        self._values: Optional[List[Any]] = None

    @property
    def values(self) -> List[Any]:  # type: ignore[override]
        if self._values is None:
            self._values = self.arr.to_pylist()
        return self._values

    def copy_bytes(self, whole: bool) -> int:
        return int(self.arr.nbytes) + PY_VALUE_BYTES * self.n


def from_arrow(info: Dict[str, Any], arr: Any) -> ECol:
    """An engine column for an Arrow Array or ChunkedArray (no copy, and no pass over the values)."""
    return ArrowPy(info, arr) if np_mod() is None else ArrowCol(info, arr)


def from_numpy(info: Dict[str, Any], values: Any, valid: Any = None) -> ECol:
    """An engine column for a numpy array (datetime64 and timedelta64 as int64 in the unit of the column, dates as
    days)."""
    np = np_mod()
    k = values.dtype.kind
    if k in "iufb":
        return NumCol(info, values, valid)
    if k in "Mm":
        from ..adapters._common import is_time_view, time_ints
        unit = "D" if info.get("logical_type") == "date" else info.get("unit") or "ns"
        if is_time_view(values.dtype, unit):
            return NumCol(info, values.view(np.int64), valid, INT64_MIN)
        return NumpyCol(info, values, lambda x: time_ints(x, unit), np.int64, valid, INT64_MIN)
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
