"""The binary page encoder: the layout of protocol/page.ts (PageBuilder), made in Python.

Each buffer starts at a payload offset that is a multiple of 8. Two backends make the same bytes:
- numpy, used when numpy is already loaded (the agent never imports it): the encoder takes the values from
  array slices with one conversion at most, never one Python object for each cell;
- the standard library (`array`, `bytearray`), for sessions without numpy (users of pyarrow or polars only).

The callers give data that is already sliced to exactly `row_count` rows.
"""

from __future__ import annotations

import sys
from array import array
from typing import Any, Dict, List, Optional, Sequence

from . import config
from .errors import ProtoError
from .protocol import encode_text as encode_str

ALIGN = 8
_PAD = bytes(ALIGN)

# encoding -> (numpy dtype, array typecode, itemsize)
NUMERIC = {
    "i8": ("<i1", "b", 1), "i16": ("<i2", "h", 2), "i32": ("<i4", "i", 4), "i64": ("<i8", "q", 8),
    "u8": ("<u1", "B", 1), "u16": ("<u2", "H", 2), "u32": ("<u4", "I", 4), "u64": ("<u8", "Q", 8),
    "f32": ("<f4", "f", 4), "f64": ("<f8", "d", 8),
}
_BIG_ENDIAN = sys.byteorder == "big"


def numpy() -> Any:
    """numpy if the session already imported it, else None (safety rule 11)."""
    return sys.modules.get("numpy")


def cut_utf8(b: bytes, limit: int) -> bytes:
    """Cuts UTF-8 bytes at `limit` and does not split a character."""
    if len(b) <= limit:
        return b
    end = limit
    while end > 0 and (b[end] & 0xC0) == 0x80:
        end -= 1
    return b[:end]


def encode_text(s: Any) -> bytes:
    if isinstance(s, (bytes, bytearray)):
        return bytes(s)
    return encode_str(s)


class PageWriter:
    """Collects the payload of one page and its PageColumn headers."""

    def __init__(self, row_count: int, use_numpy: Optional[bool] = None) -> None:
        self.n = row_count
        self.np = numpy() if use_numpy is None or use_numpy else None
        if use_numpy and self.np is None:
            raise RuntimeError("numpy is not loaded")
        self.parts: List[Any] = []
        self.size = 0
        self.columns: List[Dict[str, Any]] = []
        self.budget = config.PAGE_MAX_BYTES

    # ---- buffers -----------------------------------------------------------------------------

    def _add(self, data: Any) -> Dict[str, int]:
        mv = memoryview(data)
        if not mv.contiguous:
            mv = memoryview(mv.tobytes())
        length = mv.nbytes
        ref = {"offset": self.size, "length": length}
        if length:
            self.parts.append(mv.cast("B") if mv.format != "B" or mv.ndim != 1 else mv)
        pad = (-length) % ALIGN
        if pad:
            self.parts.append(_PAD[:pad])
        self.size += length + pad
        if self.size > self.budget:
            raise ProtoError("TOO_LARGE", "The page is too large; ask for fewer rows or columns.",
                             {"needed_bytes": self.size, "available_bytes": self.budget})
        return ref

    def _bits(self, flags: Any, omit_if_all: bool) -> Optional[Dict[str, int]]:
        """A bitmap, LSB first. Omitted when all flags are equal to `omit_if_all`."""
        n = self.n
        np = self.np
        if np is not None and isinstance(flags, np.ndarray):
            f = flags.astype(bool, copy=False)
            if omit_if_all and f.all():
                return None
            if not omit_if_all and not f.any():
                return None
            return self._add(np.packbits(f, bitorder="little"))
        fl = list(flags)
        if omit_if_all and all(fl):
            return None
        if not omit_if_all and not any(fl):
            return None
        out = bytearray((n + 7) >> 3)
        for i, v in enumerate(fl):
            if v:
                out[i >> 3] |= 1 << (i & 7)
        return self._add(out)

    def validity(self, present: Any) -> Optional[Dict[str, int]]:
        """present[i] true = the value is present. None when no value is missing."""
        if present is None:
            return None
        return self._bits(present, True)

    # ---- columns -----------------------------------------------------------------------------

    def numeric(self, col: int, encoding: str, values: Any, present: Any = None) -> None:
        dt, tc, size = NUMERIC[encoding]
        np = self.np
        if np is not None and not isinstance(values, (list, tuple, array)):
            a = np.ascontiguousarray(values, dtype=dt)
            if a.shape != (self.n,):
                raise ValueError(f"column {col}: {a.shape} values for {self.n} rows")
            ref = self._add(a)
        else:
            a = array(tc, values)
            if a.itemsize != size:  # 'i' and 'I' are 4 bytes on all supported platforms
                raise ValueError(f"array typecode {tc} has itemsize {a.itemsize}")
            if len(a) != self.n:
                raise ValueError(f"column {col}: {len(a)} values for {self.n} rows")
            if _BIG_ENDIAN:
                a.byteswap()
            ref = self._add(a)
        pc: Dict[str, Any] = {"col": col, "encoding": encoding, "values": ref}
        v = self.validity(present)
        if v:
            pc["validity"] = v
        self.columns.append(pc)

    def bool(self, col: int, values: Any, present: Any = None) -> None:
        np = self.np
        if np is not None and not isinstance(values, (list, tuple)):
            a = np.ascontiguousarray(values, dtype=bool).view(np.uint8)
            ref = self._add(a)
        else:
            ref = self._add(bytes(1 if v else 0 for v in values))
        pc: Dict[str, Any] = {"col": col, "encoding": "bool", "values": ref}
        v = self.validity(present)
        if v:
            pc["validity"] = v
        self.columns.append(pc)

    def utf8(self, col: int, cells: Sequence[Any]) -> None:
        """Strings (or bytes) for each cell. None = missing. Cut at 512 bytes, with a flag."""
        n = self.n
        limit = config.MAX_CELL_BYTES
        offs = array("i", bytes(4 * (n + 1)))
        chunks: List[bytes] = []
        present = [True] * n
        cut = [False] * n
        o = 0
        missing = False
        for i in range(n):
            s = cells[i]
            offs[i] = o
            if s is None:
                present[i] = False
                missing = True
                continue
            b = encode_text(s)
            if len(b) > limit:
                b = cut_utf8(b, limit)
                cut[i] = True
            chunks.append(b)
            o += len(b)
        offs[n] = o
        if _BIG_ENDIAN:
            offs.byteswap()
        pc: Dict[str, Any] = {"col": col, "encoding": "utf8", "values": self._add(offs), "data": self._add(b"".join(chunks))}
        if missing:
            v = self.validity(present)
            if v:
                pc["validity"] = v
        t = self._bits(cut, False)
        if t:
            pc["truncated"] = t
        self.columns.append(pc)

    def utf8_arrow(self, col: int, offsets: Any, data: Any, present: Any = None) -> None:
        """Strings from Arrow buffers: `offsets` (n + 1, int32 or int64, absolute into `data`)."""
        np = self.np
        if np is None:
            raise RuntimeError("utf8_arrow needs numpy")
        n = self.n
        limit = config.MAX_CELL_BYTES
        offs = np.asarray(offsets, dtype=np.int64)
        start, end = int(offs[0]), int(offs[n])
        raw_lens = np.diff(offs)
        # A missing slot can still contain bytes (Arrow permits it): give it no length and no flag.
        lens = raw_lens if present is None else np.where(present, raw_lens, 0)
        buf = memoryview(data).cast("B")
        long = np.flatnonzero(lens > limit)
        if long.size == 0 and (present is None or not (raw_lens != lens).any()):
            rebased = (offs - start).astype("<i4")
            out_data: Any = buf[start:end]
            cut = None
        else:
            new_lens = lens.copy()
            for i in long.tolist():
                a = int(offs[i])
                new_lens[i] = len(cut_utf8(bytes(buf[a:a + limit + 1]), limit))
            rebased = np.zeros(n + 1, dtype="<i4")
            np.cumsum(new_lens, out=rebased[1:])
            pieces = []
            for i in range(n):
                a = int(offs[i])
                pieces.append(buf[a:a + int(new_lens[i])])
            out_data = b"".join(pieces)
            cut = np.zeros(n, dtype=bool)
            cut[long] = True
            if not cut.any():
                cut = None
        pc: Dict[str, Any] = {"col": col, "encoding": "utf8", "values": self._add(rebased), "data": self._add(out_data)}
        v = self.validity(present)
        if v:
            pc["validity"] = v
        if cut is not None:
            t = self._bits(cut, False)
            if t:
                pc["truncated"] = t
        self.columns.append(pc)

    def dict32(self, col: int, codes: Any, version: int, levels: Optional[Sequence[Any]], present: Any = None) -> None:
        """int32 codes (-1 = missing) and, when `levels` is given, the dictionary."""
        np = self.np
        if np is not None and not isinstance(codes, (list, tuple, array)):
            c = np.ascontiguousarray(codes, dtype="<i4")
            if present is None:
                present = c >= 0
            ref = self._add(c)
        else:
            c = array("i", codes)
            if present is None:
                present = [x >= 0 for x in c]
            if _BIG_ENDIAN:
                c.byteswap()
            ref = self._add(c)
        pc: Dict[str, Any] = {"col": col, "encoding": "dict32", "values": ref, "dict_version": version}
        v = self.validity(present)
        if v:
            pc["validity"] = v
        if levels is not None:
            pc["dict"] = self._dict(levels, version)
        self.columns.append(pc)

    def _dict(self, levels: Sequence[Any], version: int) -> Dict[str, Any]:
        bs = [encode_text(s) for s in levels]
        offs = array("i", [0]) * (len(bs) + 1)
        o = 0
        for i, b in enumerate(bs):
            offs[i] = o
            o += len(b)
        offs[len(bs)] = o
        if _BIG_ENDIAN:
            offs.byteswap()
        return {"version": version, "count": len(bs), "offsets": self._add(offs), "data": self._add(b"".join(bs))}

    def row_ids(self, ids: Sequence[int]) -> Dict[str, Any]:
        np = self.np
        if np is not None and isinstance(ids, np.ndarray):
            big = len(ids) > 0 and int(ids.max()) > 0x7FFFFFFF
            return {"encoding": "i64" if big else "i32", "values": self._add(np.ascontiguousarray(ids, dtype="<i8" if big else "<i4"))}
        big = any(x > 0x7FFFFFFF for x in ids)
        a = array("q" if big else "i", ids)
        if _BIG_ENDIAN:
            a.byteswap()
        return {"encoding": "i64" if big else "i32", "values": self._add(a)}
