"""Column writers that the adapters share: numpy arrays, Arrow arrays, and Python objects.

Each function here gets data that is already sliced to the rows of the page. No function converts a full
column. The functions read libraries from sys.modules and import nothing (safety rule 11).
"""

from __future__ import annotations

import math
import struct
import sys
from bisect import bisect_right
from typing import Any, Dict, List, Optional, Tuple

from .. import config
from ..summary import summarize

INT64_MIN = -(2 ** 63)

# numpy dtype kind + itemsize -> (logical type, encoding)
_NUM = {
    ("i", 1): ("int8", "i8"), ("i", 2): ("int16", "i16"), ("i", 4): ("int32", "i32"), ("i", 8): ("int64", "i64"),
    ("u", 1): ("uint8", "u8"), ("u", 2): ("uint16", "u16"), ("u", 4): ("uint32", "u32"), ("u", 8): ("uint64", "u64"),
    ("f", 2): ("float32", "f32"), ("f", 4): ("float32", "f32"), ("f", 8): ("float64", "f64"),
}
_UNITS = ("s", "ms", "us", "ns")
# The numpy time units in attoseconds. A year and a month of a timedelta64 have the average length that numpy uses.
_ATTO = {"as": 1, "fs": 10 ** 3, "ps": 10 ** 6, "ns": 10 ** 9, "us": 10 ** 12, "ms": 10 ** 15, "s": 10 ** 18,
         "m": 60 * 10 ** 18, "h": 3600 * 10 ** 18, "D": 86400 * 10 ** 18, "W": 7 * 86400 * 10 ** 18,
         "M": 2629746 * 10 ** 18, "Y": 31556952 * 10 ** 18}


def np_mod() -> Any:
    return sys.modules.get("numpy")


def pa_mod() -> Any:
    return sys.modules.get("pyarrow")


def fmt(n: int) -> str:
    return f"{n:,}"


def tz_name(tz: Any) -> Optional[str]:
    """An IANA zone name (or a fixed offset as Etc/GMT±h) for a tzinfo, or None."""
    if tz is None:
        return None
    for attr in ("key", "zone"):  # zoneinfo, pytz
        v = getattr(tz, attr, None)
        if isinstance(v, str):
            return v
    try:
        import datetime
        if tz is datetime.timezone.utc:
            return "UTC"
        off = tz.utcoffset(None)
        if off is not None:
            secs = int(off.total_seconds())
            if secs == 0:
                return "UTC"
            if secs % 3600 == 0:
                h = secs // 3600
                return f"Etc/GMT{'-' if h > 0 else '+'}{abs(h)}"  # the POSIX sign convention
    except BaseException:
        pass
    s = str(tz)
    return s if "/" in s or s == "UTC" else None


# ---- numpy-backed values -----------------------------------------------------------------------

def numpy_column_info(name: Any, dtype: Any, **extra: Any) -> Dict[str, Any]:
    from . import column_info
    k = dtype.kind
    if (k, dtype.itemsize) in _NUM and k in "iuf":
        return column_info(name, _NUM[(k, dtype.itemsize)][0], str(dtype), k == "f" and False, **extra)
    if k == "b":
        return column_info(name, "bool", "bool", False, **extra)
    if k in "Mm":
        lt, unit = np_time(dtype)
        return column_info(name, lt, str(dtype), True, unit=unit, **extra)
    if k in "US":
        return column_info(name, "string", str(dtype), False, **extra)
    return column_info(name, "object", str(dtype), True, **extra)


def np_time(dtype: Any) -> Tuple[str, Optional[str]]:
    """(logical type, protocol unit) for a datetime64 or timedelta64 dtype. Datetimes in days, weeks, months and
    years are dates. Other units above a second become s, and units below ns become ns."""
    unit = np_mod().datetime_data(dtype)[0]
    if dtype.kind == "M" and unit in ("D", "W", "M", "Y"):
        return "date", None
    if unit not in _UNITS:
        unit = "ns" if unit in ("ps", "fs", "as", "generic") else "s"
    return ("datetime" if dtype.kind == "M" else "duration"), unit


def is_time_view(dtype: Any, unit: str) -> bool:
    """True when the int64 values of a datetime64 or timedelta64 dtype are already counts of `unit`."""
    np = np_mod()
    return dtype.isnative and np.datetime_data(dtype) in ((unit, 1), ("generic", 1))


def time_ints(values: Any, unit: str) -> Any:
    """A datetime64 or timedelta64 array as int64 counts of `unit` ("D" for dates), rounded down as in numpy. NaT
    stays INT64_MIN. A value outside the int64 range becomes the nearest limit: astype() of numpy 1.x wraps, and
    numpy 2.x raises OverflowError for the full array."""
    np = np_mod()
    dt = values.dtype
    if is_time_view(dt, unit):
        return values.view(np.int64)
    src, count = np.datetime_data(dt)
    x = values.view(dt.str[0] + "i8").astype(np.int64, copy=False)
    nat = x == INT64_MIN
    if dt.kind == "M" and src in ("Y", "M"):  # calendar units
        lim = 10 ** 16 * (12 if src == "M" else 1) // count
        x = np.clip(x, -lim, lim).view(f"M8[{count}{src}]").astype("M8[D]").view(np.int64)
        src, count = "D", 1
    num, den = _ATTO.get(src, 10 ** 9) * count, _ATTO[unit]
    g = math.gcd(num, den)
    num, den = num // g, den // g
    lim = (2 ** 63 - 1) * den // num
    if lim < 2 ** 63 - 1:
        x = np.clip(x, -lim, lim)
    x = x * num if den == 1 else x // den * num + x % den * num // den
    if nat.any():
        x[nat] = INT64_MIN
    return x


def write_numpy(w: Any, col: int, values: Any, present: Any = None, unit: Optional[str] = None) -> None:
    """A numpy array slice of exactly w.n rows. `present` (bool array) marks the rows that are not missing."""
    np = np_mod()
    dt = values.dtype
    k = dt.kind
    if k in "iu" or (k == "f" and dt.itemsize >= 4):
        w.numeric(col, _NUM[(k, dt.itemsize)][1], values, present)
    elif k == "f":
        w.numeric(col, "f32", values.astype(np.float32), present)
    elif k == "b":
        w.bool(col, values, present)
    elif k in "Mm":
        target = unit or np_time(dt)[1] or "D"
        i8 = time_ints(values, target)
        nat = i8 == INT64_MIN
        if nat.any():
            present = ~nat if present is None else (present & ~nat)
        if target == "D":
            w.numeric(col, "i32", np.clip(i8, -(2 ** 31), 2 ** 31 - 1), present)
        else:
            w.numeric(col, "i64", i8, present)
    elif k in "US":
        w.utf8(col, [None if present is not None and not present[i] else str(values[i]) for i in range(w.n)])
    else:
        write_objects(w, col, values, present)


def is_missing(x: Any) -> bool:
    if x is None:
        return True
    t = type(x)
    if t is float:
        return x != x
    n = t.__name__
    if n in ("NAType", "NaTType"):
        return True
    if n in ("float64", "float32") and x != x:
        return True
    return False


def object_text(x: Any) -> str:
    """The cell text for one Python object: strings without change, library scalars through str(), other objects safely."""
    t = type(x)
    if t is str:
        return x
    if t is bytes:
        return summarize(x, limit=config.MAX_CELL_BYTES)
    mod = getattr(t, "__module__", "") or ""
    if mod.split(".")[0] in ("pandas", "numpy", "pyarrow", "polars", "datetime", "decimal"):
        try:
            return str(x)
        except BaseException:
            return f"<{t.__name__}>"
    return summarize(x, limit=config.MAX_CELL_BYTES)


def float_text(x: Any, single: bool) -> str:
    """The full value of a float, the same text as a copy in the grid (fmtFloatFull and fmtFloat32Full of
    webview/grid/core/format.ts): the shortest text that gives the same float64 back. `single`: the same float32."""
    x = float(x)
    if x != x:
        return "NaN"
    if math.isinf(x):
        return "Inf" if x > 0 else "-Inf"
    if x == 0:
        return "-0" if math.copysign(1.0, x) < 0 else "0"
    a = abs(x)
    if single and not (a < 1e15 and a.is_integer()):
        m, e = f"{a:.120e}".split("e")  # all the digits of a float32
        digits = m.replace(".", "")
        for p in range(1 if a < 2.0 ** -126 else 6, 10):
            d = float(f"{int(digits[:p]) + (digits[p] >= '5')}e{int(e) - p + 1}")
            if p == 9 or struct.unpack("f", struct.pack("f", d))[0] == a:
                a = d
                break
    sign = "-" if x < 0 else ""
    r = repr(a)
    if "e" in r:
        m, e = r.split("e")
        exp, digits = int(e), m.replace(".", "")
    else:
        whole, frac = r.split(".")
        if a < 1e15:
            return sign + (whole if frac == "0" else r)
        exp, digits = len(whole) - 1, (whole + frac).rstrip("0")
    if 1e-5 <= a < 1e15:  # repr() has an exponent below 1e-4
        return f"{sign}0.{'0' * (-exp - 1)}{digits}"
    return f"{sign}{digits[0]}{'.' + digits[1:] if len(digits) > 1 else ''}e{exp:+d}"


def value_text(info: Dict[str, Any], x: Any) -> Optional[str]:
    """The text of get_cell for the value x of the column `info` (None for missing). NaN of a float column is a value."""
    lt = info.get("logical_type")
    if lt in ("float32", "float64") and x is not None and type(x).__name__ != "NAType":
        return float_text(x, lt == "float32")
    return None if is_missing(x) else object_text(x)


def write_objects(w: Any, col: int, values: Any, present: Any = None) -> None:
    """Objects for each cell: missing values (None, NaN, NA, NaT) become missing. Other values become text."""
    cells: List[Optional[str]] = []
    for i in range(w.n):
        x = values[i]
        if (present is not None and not present[i]) or is_missing(x):
            cells.append(None)
        else:
            cells.append(object_text(x))
    w.utf8(col, cells)


# ---- Arrow arrays --------------------------------------------------------------------------------

def arrow_column_info(name: Any, typ: Any, nullable: bool = True, **extra: Any) -> Dict[str, Any]:
    from . import column_info
    pa = pa_mod()
    t = pa.types
    tn = str(typ)
    if t.is_dictionary(typ):
        return column_info(name, "categorical", tn, nullable, ordered=bool(typ.ordered), **extra)
    if t.is_boolean(typ):
        return column_info(name, "bool", tn, nullable, **extra)
    if t.is_integer(typ):
        return column_info(name, f"{'u' if t.is_unsigned_integer(typ) else ''}int{typ.bit_width}", tn, nullable, **extra)
    if t.is_floating(typ):
        return column_info(name, "float64" if typ.bit_width == 64 else "float32", tn, nullable, **extra)
    if t.is_string(typ) or t.is_large_string(typ) or _is_string_view(typ):
        return column_info(name, "string", tn, nullable, **extra)
    if t.is_timestamp(typ):
        return column_info(name, "datetime", tn, nullable, unit=typ.unit, tz=_arrow_tz(typ.tz), **extra)
    if t.is_date(typ):
        return column_info(name, "date", tn, nullable, **extra)
    if t.is_duration(typ):
        return column_info(name, "duration", tn, nullable, unit=typ.unit, **extra)
    if t.is_time(typ):
        return column_info(name, "time", tn, nullable, unit=typ.unit, **extra)
    if t.is_decimal(typ):
        return column_info(name, "decimal", tn, nullable, **extra)
    return column_info(name, "object", tn, nullable, **extra)


def _is_string_view(typ: Any) -> bool:
    f = getattr(pa_mod().types, "is_string_view", None)
    return bool(f and f(typ))


def _arrow_tz(tz: Any) -> Optional[str]:
    if not tz:
        return None
    if tz in ("UTC", "utc", "+00:00", "Z"):
        return "UTC"
    if tz[:1] in "+-" and len(tz) == 6 and tz[4:] == "00" and tz[1:3].isdigit():
        h = int(tz[1:3])
        return "UTC" if h == 0 else f"Etc/GMT{'-' if tz[0] == '+' else '+'}{h}"
    return tz


def to_array(x: Any) -> Any:
    """A pyarrow Array from an Array or a (sliced) ChunkedArray."""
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


def take_arrow(arr: Any, rows: Any) -> Any:
    """The rows `rows` of an Array or a ChunkedArray (one page), in that order."""
    pa = pa_mod()
    try:
        return arr.take(rows)
    except pa.ArrowNotImplementedError:
        pass
    # pyarrow has no take for string_view, binary_view and run_end_encoded: join slices of one row.
    chunks = arr.chunks if isinstance(arr, pa.ChunkedArray) else [arr]
    starts = [0]
    for c in chunks:
        starts.append(starts[-1] + len(c))
    parts = []
    for r in rows:
        r = int(r)
        k = bisect_right(starts, r) - 1
        parts.append(chunks[k].slice(r - starts[k], 1))
    return pa.concat_arrays(parts) if parts else arr.slice(0, 0)


def _arrow_present(arr: Any) -> Any:
    if arr.null_count == 0:
        return None
    return arr.is_valid().to_numpy(zero_copy_only=False)


def _fixed(arr: Any, np_dtype: str) -> Any:
    """A zero-copy numpy view of the values of a fixed-width Arrow array (null slots hold random values)."""
    np = np_mod()
    size = np.dtype(np_dtype).itemsize
    buf = arr.buffers()[1]
    if buf is None:
        return np.zeros(len(arr), dtype=np_dtype)
    return np.frombuffer(buf, dtype=np_dtype, count=len(arr), offset=arr.offset * size)


def arrow_dict_key(arr: Any) -> Any:
    """Identifies the content of a dictionary while its buffers are alive."""
    d = arr.dictionary
    try:
        addr = tuple(b.address if b is not None else 0 for b in d.buffers())
    except BaseException:
        addr = id(d)
    return (len(d), addr)


def write_arrow(w: Any, col: int, arr: Any, dicts_known: Dict[str, Any], versions: Any) -> None:
    """One sliced Arrow Array of w.n rows."""
    pa = pa_mod()
    np = np_mod()
    t = pa.types
    typ = arr.type
    n = w.n
    if np is None:
        _write_arrow_pylist(w, col, arr, typ)
        return
    present = _arrow_present(arr)
    if t.is_dictionary(typ):
        idx = arr.indices
        d = arr.dictionary
        if len(d) > config.MAX_DICT_LEVELS:
            w.utf8(col, [None if v is None else object_text(v) for v in arr.to_pylist()])
            return
        codes = _fixed(idx, f"<{'u' if t.is_unsigned_integer(idx.type) else 'i'}{idx.type.bit_width // 8}").astype(np.int32)
        if present is not None:
            codes = np.where(present, codes, -1)
        ver = versions.version(col, arrow_dict_key(arr))
        known = dicts_known.get(str(col)) == ver
        levels = None if known else [object_text(v) if v is not None else "" for v in d.to_pylist()]
        w.dict32(col, codes, ver, levels, present)
    elif t.is_boolean(typ):
        bits = arr.buffers()[1]
        if bits is None:
            raw = np.zeros(n, bool)
        else:
            # Unpack only the bytes of this slice (the buffer is the full column).
            first, last = arr.offset // 8, (arr.offset + n + 7) // 8
            chunk = np.frombuffer(bits, dtype=np.uint8, count=last - first, offset=first)
            raw = np.unpackbits(chunk, bitorder="little")[arr.offset % 8:arr.offset % 8 + n]
        w.bool(col, raw.astype(bool), present)
    elif t.is_integer(typ):
        enc = f"{'u' if t.is_unsigned_integer(typ) else 'i'}{typ.bit_width}"
        w.numeric(col, enc, _fixed(arr, f"<{enc[0]}{typ.bit_width // 8}"), present)
    elif t.is_floating(typ):
        if typ.bit_width == 16:
            w.numeric(col, "f32", arr.cast(pa.float32()).to_numpy(zero_copy_only=False), present)
        else:
            w.numeric(col, f"f{typ.bit_width}", _fixed(arr, f"<f{typ.bit_width // 8}"), present)
    elif t.is_string(typ) or t.is_large_string(typ) or _is_string_view(typ):
        if _is_string_view(typ):
            arr = arr.cast(pa.large_string())
            typ = arr.type
        bufs = arr.buffers()
        ow = 8 if t.is_large_string(typ) else 4
        offs = np.frombuffer(bufs[1], dtype=f"<i{ow}", count=n + 1, offset=arr.offset * ow) if n else np.zeros(1, np.int64)
        w.utf8_arrow(col, offs, bufs[2] if bufs[2] is not None else b"", present)
    elif t.is_timestamp(typ) or t.is_duration(typ) or t.is_time64(typ):
        w.numeric(col, "i64", _fixed(arr, "<i8"), present)
    elif t.is_time32(typ):
        w.numeric(col, "i64", _fixed(arr, "<i4").astype(np.int64), present)
    elif t.is_date32(typ):
        w.numeric(col, "i32", _fixed(arr, "<i4"), present)
    elif t.is_date64(typ):
        w.numeric(col, "i32", (_fixed(arr, "<i8") // 86400000).astype(np.int32), present)
    elif t.is_null(typ):
        w.utf8(col, [None] * n)
    else:
        w.utf8(col, [None if v is None else object_text(v) for v in arr.to_pylist()])


def _write_arrow_pylist(w: Any, col: int, arr: Any, typ: Any) -> None:
    """pyarrow without numpy: Python values for each cell (one page at most)."""
    pa = pa_mod()
    t = pa.types
    vals = arr.to_pylist()
    present = [v is not None for v in vals]
    if t.is_boolean(typ):
        w.bool(col, [bool(v) for v in vals], present)
    elif t.is_integer(typ):
        enc = f"{'u' if t.is_unsigned_integer(typ) else 'i'}{typ.bit_width}"
        w.numeric(col, enc, [v or 0 for v in vals], present)
    elif t.is_floating(typ):
        w.numeric(col, "f64" if typ.bit_width == 64 else "f32", [0.0 if v is None else v for v in vals], present)
    elif t.is_timestamp(typ) or t.is_duration(typ) or t.is_time(typ) or t.is_date(typ):
        phys = arr.cast(pa.int64() if not t.is_date32(typ) else pa.int32()).to_pylist()
        if t.is_date64(typ):
            phys = [None if v is None else v // 86400000 for v in phys]
        w.numeric(col, "i32" if t.is_date(typ) else "i64", [v or 0 for v in phys], present)
    else:
        w.utf8(col, [None if v is None else object_text(v) for v in vals])


def summary_values(values: List[Any]) -> str:
    return ", ".join("NA" if is_missing(v) else object_text(v)[:40] for v in values)


def shape_summary(nrows: int, ncols: int, type_name: str) -> str:
    return f"{fmt(nrows)} × {fmt(ncols)} {type_name}"


def column_summary(type_name: str, n: int, first: List[Any]) -> str:
    s = f"{type_name}[{fmt(n)}]"
    if first:
        s += " " + summary_values(first) + (", …" if n > len(first) else "")
    return s[:config.SUMMARY_MAX_CHARS]


class SizeCache:
    """The size in bytes of each object, calculated one time for each (identity, shape key). Removed when the object dies."""

    def __init__(self) -> None:
        self._d: Dict[int, Tuple[Any, Tuple[int, bool]]] = {}

    def get(self, obj: Any, key: Any, compute: Any) -> Tuple[int, bool]:
        hit = self._d.get(id(obj))
        if hit is not None and hit[0] == key:
            return hit[1]
        val = compute()
        oid = id(obj)
        self._d[oid] = (key, val)
        try:
            import weakref
            weakref.finalize(obj, self._d.pop, oid, None)
        except TypeError:
            pass
        return val
