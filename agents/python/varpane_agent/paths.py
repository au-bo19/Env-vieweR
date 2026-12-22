"""Accessor paths: how to find their values, and the list of children (safety rules 6 and 10).

A path is a list of {name} | {key} | {index} | {entry} | {attr}. The agent looks it up and never
evaluates it. The lookups use the methods of the builtin base (`dict.get`, which never calls
`__missing__`, and `list.__getitem__`), instance `__dict__` entries and `__slots__` members, so that no
property or override of the user runs.
"""

from __future__ import annotations

import time
from itertools import islice
from typing import Any, Dict, List, Optional, Tuple

from . import config
from .classify import CONTAINER_BASES, instance_dict, safe_len, slot_names, slot_value, type_info
from .errors import ProtoError, bad_request, brief, not_found
from .summary import summarize

_MISSING = object()
_JSON_INT = 2 ** 53


def _is_scalar_key(k: Any) -> bool:
    t = type(k)
    return t is str or t is bool or k is None or (t is int and -_JSON_INT < k < _JSON_INT)


def _nth(iterable: Any, n: int) -> Any:
    """The n-th item of an iterator, within config.ENTRY_SCAN_BUDGET_MS (then TOO_SLOW)."""
    start = time.perf_counter()
    it = iter(iterable)
    left = n
    while left > config.ENTRY_SCAN_CHUNK:
        for _ in islice(it, config.ENTRY_SCAN_CHUNK):
            pass
        left -= config.ENTRY_SCAN_CHUNK
        if (time.perf_counter() - start) * 1000 > config.ENTRY_SCAN_BUDGET_MS:
            raise ProtoError("TOO_SLOW", "That entry is too far into the collection to reach quickly.",
                             {"estimated_ms": int((time.perf_counter() - start) * 1000 * n / max(n - left, 1))})
    for x in islice(it, left, left + 1):
        return x
    raise LookupError(n)


def check_elem(e: Any) -> Tuple[str, Any]:
    if type(e) is not dict or len(e) != 1:
        raise bad_request("each path element must be an object with one key")
    (k, v), = e.items()
    if k == "name" or k == "attr":
        if type(v) is not str:
            raise bad_request(f"{k} must be a string")
    elif k == "index" or k == "entry":
        if type(v) is not int or v < 0:
            raise bad_request(f"{k} must be a non-negative integer")
    elif k == "key":
        if not _is_scalar_key(v) and type(v) is not float:
            raise bad_request("key must be a JSON scalar")
    else:
        raise bad_request(f"unknown path element {brief(k)}")
    return k, v


def step(obj: Any, e: Dict[str, Any]) -> Any:
    """One path element. Raises ProtoError NOT_FOUND."""
    k, v = check_elem(e)
    ti = type_info(type(obj))
    try:
        if ti.adapter is not None:
            return ti.adapter.child(obj, e)
        b = ti.base
        if k == "key" and b == "dict":
            r = dict.get(obj, v, _MISSING)
            if r is not _MISSING:
                return r
        elif k == "index" and b in ("list", "tuple", "deque"):
            n = safe_len(obj, ti) or 0
            if v < n:
                return ti.base_type.__getitem__(obj, v)  # type: ignore[union-attr]
        elif k == "entry" and b == "dict":
            return _nth(dict.items(obj), v)[1]
        elif k == "entry" and b in ("set", "frozenset"):
            return _nth(ti.base_type.__iter__(obj), v)  # type: ignore[union-attr]
        elif k == "attr" and b == "object":
            d = instance_dict(obj)
            if d is not None:
                r = dict.get(d, v, _MISSING)
                if r is not _MISSING:
                    return r
            if v in slot_names(obj):
                return slot_value(obj, v)
    except ProtoError:
        raise
    except BaseException:
        pass
    raise not_found()


def lookup(namespace: Dict[str, Any], path: Any) -> Tuple[Any, bool]:
    """(value, derived). Containers and instances hold their entries, so a path through them gives the same object
    at each lookup until user code replaces it. An adapter makes its children (the columns of a table) at each
    lookup: these values are derived."""
    if type(path) is not list or not path:
        raise bad_request("path must be a non-empty array")
    if len(path) > config.PATH_MAX_DEPTH:
        raise bad_request(f"path is longer than {config.PATH_MAX_DEPTH} elements")
    k, name = check_elem(path[0])
    if k != "name":
        raise bad_request("a path starts with {name}")
    obj = dict.get(namespace, name, _MISSING)
    if obj is _MISSING:
        raise not_found()
    derived = False
    for e in path[1:]:
        derived = derived or type_info(type(obj)).adapter is not None
        obj = step(obj, e)
    return obj, derived


def resolve(namespace: Dict[str, Any], path: Any) -> Any:
    return lookup(namespace, path)[0]


def holds(container: Any, obj: Any) -> bool:
    """True when a dict or a set holds this object, at any position."""
    ti = type_info(type(container))
    if ti.base == "dict":
        return any(x is obj for x in dict.values(container))
    return ti.base in ("set", "frozenset") and any(x is obj for x in ti.base_type.__iter__(container))  # type: ignore[union-attr]


def _key_name(k: Any) -> str:
    return summarize(k, limit=80, depth=1)


def children(obj: Any, offset: int, limit: int) -> Tuple[List[Tuple[str, Dict[str, Any], Any]], Optional[int]]:
    """(display name, path element, value) for the children [offset, offset + limit), and the total."""
    ti = type_info(type(obj))
    if ti.adapter is not None:
        return ti.adapter.children(obj, offset, limit)
    b = ti.base
    out: List[Tuple[str, Dict[str, Any], Any]] = []
    if b == "dict":
        n = dict.__len__(obj)
        it = dict.items(obj)
        if offset:
            it = islice(it, offset, None)  # type: ignore[assignment]
        for i, (key, val) in enumerate(islice(it, limit)):
            elem = {"key": key} if _is_scalar_key(key) else {"entry": offset + i}
            out.append((_key_name(key), elem, val))
        return out, n
    if b in ("list", "tuple", "deque"):
        n = safe_len(obj, ti) or 0
        for i in range(offset, min(n, offset + limit)):
            out.append((f"[{i}]", {"index": i}, ti.base_type.__getitem__(obj, i)))  # type: ignore[union-attr]
        return out, n
    if b in ("set", "frozenset"):
        n = safe_len(obj, ti) or 0
        for i, val in enumerate(islice(ti.base_type.__iter__(obj), offset, offset + limit)):  # type: ignore[union-attr]
            out.append((f"{{{offset + i}}}", {"entry": offset + i}, val))
        return out, n
    if b == "object":
        names: List[Tuple[str, Any]] = []
        d = instance_dict(obj)
        if d is not None:
            names.extend((k, v) for k, v in list(dict.items(d)) if type(k) is str)
        for s in slot_names(obj):
            try:
                names.append((s, slot_value(obj, s)))
            except AttributeError:
                pass
        for k, v in names[offset:offset + limit]:
            out.append((f".{k}", {"attr": k}, v))
        return out, len(names)
    return [], 0
