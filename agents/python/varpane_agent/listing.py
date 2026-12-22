"""VarInfo for values, and list_variables with differences (safety rule 3: O(1) work for each variable)."""

from __future__ import annotations

import sys
from typing import Any, Dict, Iterable, List, Optional, Tuple

from . import config
from .classify import (CONTAINER_BASES, FUNCTION_BASES, SCALAR_BASES, STRING_BASES, TypeInfo,
                       instance_dict, safe_len, slot_names, type_info)
from .engine.lazy import previewable
from .summary import summarize

_EXACT_SIZEOF = {int, float, complex, bool, str, bytes, bytearray, list, tuple, dict, set, frozenset, type(None)}


def kind_of(ti: TypeInfo) -> str:
    b = ti.base
    if ti.lazy:
        return "lazy"
    if b in SCALAR_BASES:
        return "scalar"
    if b in STRING_BASES:
        return "string"
    if b in CONTAINER_BASES or b == "range":
        return "collection"
    if b in FUNCTION_BASES:
        return "function"
    if b == "module":
        return "module"
    return "other"


def var_info(name: str, path: List[Dict[str, Any]], obj: Any) -> Dict[str, Any]:
    """The VarInfo of one value. Never raises: a failure gives a minimal entry."""
    try:
        ti = type_info(type(obj))
    except BaseException:
        return {"name": name, "path": path, "type_name": "?", "kind": "other", "summary": "?", "has_children": False, "viewable": False}
    v: Dict[str, Any] = {"name": name, "path": path, "type_name": ti.type_name}
    try:
        if ti.adapter is not None:
            a = ti.adapter.info(obj)
            v["kind"] = a["kind"]
            v["summary"] = a["summary"][:config.SUMMARY_MAX_CHARS]
            if a.get("shape") is not None:
                v["shape"] = list(a["shape"])
            if a.get("size_bytes") is not None:
                v["size_bytes"] = int(a["size_bytes"])
                if a.get("size_is_lower_bound"):
                    v["size_is_lower_bound"] = True
            if a.get("type_name"):
                v["type_name"] = a["type_name"]
            v["has_children"] = bool(a.get("has_children"))
            v["viewable"] = bool(a.get("viewable"))
            return v
        v["kind"] = kind_of(ti)
        v["summary"] = summarize(obj)
        n = safe_len(obj, ti)
        if n is not None and ti.base in CONTAINER_BASES:
            v["shape"] = [n]
        if type(obj) in _EXACT_SIZEOF:
            v["size_bytes"] = sys.getsizeof(obj)
            if ti.base in CONTAINER_BASES:
                v["size_is_lower_bound"] = True
        v["has_children"] = has_children(obj, ti, n)
        v["viewable"] = False
        if ti.lazy and previewable(ti):
            v["previewable"] = True
    except BaseException:
        v.setdefault("kind", "other")
        v["summary"] = f"<{ti.type_name}>"
        v.setdefault("has_children", False)
        v.setdefault("viewable", False)
    return v


def has_children(obj: Any, ti: TypeInfo, n: Optional[int] = None) -> bool:
    if ti.base in CONTAINER_BASES:
        return bool(n if n is not None else safe_len(obj, ti))
    if ti.base == "object":
        d = instance_dict(obj)
        return bool(d) or bool(slot_names(obj))
    return False


def _key(v: Dict[str, Any]) -> Tuple[Any, ...]:
    return (v["type_name"], v["kind"], v["summary"], tuple(v.get("shape") or ()), v.get("size_bytes"),
            v.get("size_is_lower_bound", False), v["has_children"], v["viewable"],
            v.get("previewable", False))


class Listing:
    """The baseline of the last list that the agent sent, for differences. Reset at each new connection."""

    def __init__(self) -> None:
        self.last: Optional[Tuple[int, Dict[str, Tuple[Any, ...]]]] = None

    def reset(self) -> None:
        self.last = None

    def list(self, items: Iterable[Tuple[str, Any]], generation: int, since: Optional[int], busy: bool = False) -> Dict[str, Any]:
        infos: Dict[str, Dict[str, Any]] = {}
        keys: Dict[str, Tuple[Any, ...]] = {}
        for name, obj in items:
            v = var_info(name, [{"name": name}], obj)
            infos[name] = v
            keys[name] = _key(v)
        if self.last is not None and since is not None and since == self.last[0]:
            prev = self.last[1]
            changed = [infos[k] for k, kk in keys.items() if prev.get(k) != kk]
            removed = [k for k in prev if k not in keys]
            result = {"generation": generation, "busy": busy, "full": False, "vars": changed, "removed": removed}
        else:
            result = {"generation": generation, "busy": busy, "full": True, "vars": list(infos.values()), "removed": []}
        self.last = (generation, keys)
        return result
