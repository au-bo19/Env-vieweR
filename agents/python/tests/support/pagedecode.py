"""Decodes a page (header and payload) into Python values for each column, for tests. The same as decodePage and
cellToJson in protocol/page.ts, but the values stay Python types."""

from __future__ import annotations

import struct
from array import array
from typing import Any, Dict, List, Optional, Tuple

_TC = {"i8": "b", "i16": "h", "i32": "i", "i64": "q", "u8": "B", "u16": "H", "u32": "I", "u64": "Q", "f32": "f", "f64": "d"}


def _buf(payload: bytes, ref: Dict[str, int]) -> bytes:
    assert ref["offset"] % 8 == 0, ref
    return payload[ref["offset"]:ref["offset"] + ref["length"]]


def _bits(payload: bytes, ref: Optional[Dict[str, int]], n: int, default: bool) -> List[bool]:
    if ref is None:
        return [default] * n
    b = _buf(payload, ref)
    return [bool(b[i >> 3] & (1 << (i & 7))) for i in range(n)]


def decode(header: Dict[str, Any], payload: bytes, dicts: Optional[Dict[int, Tuple[int, List[str]]]] = None) -> Dict[int, Dict[str, Any]]:
    """{col: {"values": [...], "truncated": [...], "encoding": ...}}. None for missing."""
    dicts = {} if dicts is None else dicts
    n = header["row_count"]
    out: Dict[int, Dict[str, Any]] = {}
    for c in header["columns"]:
        enc = c["encoding"]
        present = _bits(payload, c.get("validity"), n, True)
        trunc = _bits(payload, c.get("truncated"), n, False)
        if enc == "utf8":
            offs = array("i")
            offs.frombytes(_buf(payload, c["values"])[:4 * (n + 1)])
            data = _buf(payload, c["data"])
            vals: List[Any] = [data[offs[i]:offs[i + 1]].decode("utf-8") for i in range(n)]
        elif enc == "bool":
            raw = _buf(payload, c["values"])
            vals = [raw[i] != 0 for i in range(n)]
        elif enc == "dict32":
            codes = array("i")
            codes.frombytes(_buf(payload, c["values"])[:4 * n])
            if "dict" in c:
                d = c["dict"]
                offs = array("i")
                offs.frombytes(_buf(payload, d["offsets"])[:4 * (d["count"] + 1)])
                data = _buf(payload, d["data"])
                dicts[c["col"]] = (d["version"], [data[offs[i]:offs[i + 1]].decode() for i in range(d["count"])])
            ver, levels = dicts[c["col"]]
            assert ver == c["dict_version"], (ver, c["dict_version"])
            vals = [levels[x] if x >= 0 else None for x in codes]
        else:
            a = array(_TC[enc])
            a.frombytes(_buf(payload, c["values"])[:a.itemsize * n])
            vals = list(a)
        vals = [v if present[i] else None for i, v in enumerate(vals)]
        out[c["col"]] = {"values": vals, "truncated": trunc, "encoding": enc}
    return out


def payload_of(parts: List[Any]) -> bytes:
    return b"".join(bytes(p) for p in parts)
