"""One-line summaries and previews (safety rule 5).

The module makes full text only for known types, and through the methods of the builtin base
(`float.__repr__(obj)`), so that it never calls the `__repr__` of a subclass. It shows containers to
config.SUMMARY_DEPTH levels and config.SUMMARY_ITEMS items, with cycle detection. All other
objects show their type name. A `__repr__` of the user runs only in `user_repr`, on request, with a
time limit that a trace function on the thread of the agent applies.
"""

from __future__ import annotations

import sys
import time
from itertools import islice
from typing import Any, Callable, List, Optional

from . import config
from .classify import CONTAINER_BASES, TypeInfo, safe_len, short_name, type_info

ELLIPSIS = "…"


class _Budget(Exception):
    """Internal: the text is long enough."""


def fmt_int(n: int) -> str:
    return f"{n:,}"


def int_text(obj: Any, ti: TypeInfo) -> str:
    try:
        bits = int.bit_length(obj)
    except BaseException:
        return ti.type_name
    if bits > config.INT_REPR_MAX_BITS:
        return f"<int with {bits:,} bits>"
    return int.__repr__(obj)


class _Writer:
    def __init__(self, limit: int, items: int, depth: int) -> None:
        self.parts: List[str] = []
        self.n = 0
        self.limit = limit
        self.items = items
        self.depth = depth
        self.cut = False

    def put(self, s: str) -> None:
        room = self.limit - self.n
        if len(s) > room:
            self.parts.append(s[:max(room, 0)])
            self.n = self.limit
            self.cut = True
            raise _Budget
        self.parts.append(s)
        self.n += len(s)

    def text(self) -> str:
        s = "".join(self.parts)
        return s + ELLIPSIS if self.cut else s


def _value(w: _Writer, obj: Any, depth: int, seen: set) -> None:
    ti = type_info(type(obj))
    b = ti.base
    if b == "none":
        w.put("None")
    elif b == "bool":
        w.put("True" if obj else "False")
    elif b == "int":
        w.put(int_text(obj, ti))
    elif b == "float":
        w.put(float.__repr__(obj))
    elif b == "complex":
        w.put(complex.__repr__(obj))
    elif b == "str":
        room = max(w.limit - w.n, 0) + 2
        s = str.__getitem__(obj, slice(0, room))
        w.put(str.__repr__(s))
        if str.__len__(obj) > room:
            w.cut = True
            raise _Budget
    elif b in ("bytes", "bytearray"):
        room = max(w.limit - w.n, 0) + 3
        s = bytes(ti.base_type.__getitem__(obj, slice(0, room)))  # type: ignore[union-attr]
        w.put(bytes.__repr__(s) if b == "bytes" else f"bytearray({bytes.__repr__(s)})")
        if ti.base_type.__len__(obj) > room:  # type: ignore[union-attr]
            w.cut = True
            raise _Budget
    elif b in CONTAINER_BASES:
        _container(w, obj, ti, depth, seen)
    elif b in ("datetime", "date", "time", "timedelta", "decimal", "fraction", "uuid", "path", "range", "slice"):
        w.put(ti.base_type.__str__(obj) if b != "range" and b != "slice" else ti.base_type.__repr__(obj))  # type: ignore[union-attr]
    elif b == "npscalar":
        w.put(_numpy_scalar(obj))
    elif ti.adapter is not None:
        try:
            w.put(ti.adapter.info(obj)["summary"])
        except _Budget:
            raise
        except BaseException:
            w.put(ti.type_name)
    elif b == "function":
        w.put(function_text(obj))
    elif b == "class":
        w.put(f"class {short_name(obj)}")
    elif b == "module":
        w.put(f"module {module_name(obj)}")
    elif ti.lazy:
        w.put(f"{ti.type_name} (not evaluated)")
    else:
        w.put(f"<{ti.type_name}>")


def _container(w: _Writer, obj: Any, ti: TypeInfo, depth: int, seen: set) -> None:
    b = ti.base
    n = safe_len(obj, ti) or 0
    if id(obj) in seen:
        w.put("[...]" if b == "list" else "{...}" if b in ("dict", "set") else "(...)")
        return
    open_, close = {"list": ("[", "]"), "tuple": ("(", ")"), "dict": ("{", "}"), "set": ("{", "}"),
                    "frozenset": ("frozenset({", "})"), "deque": ("deque([", "])")}[b]
    if b == "set" and n == 0:
        w.put("set()")
        return
    if depth >= w.depth:
        w.put(f"{open_}{ELLIPSIS} {fmt_int(n)} items{close}" if n else f"{open_}{close}")
        return
    seen.add(id(obj))
    try:
        w.put(open_)
        if b == "dict":
            it: Any = islice(dict.items(obj), w.items)
        elif b in ("list", "tuple"):
            it = (ti.base_type.__getitem__(obj, i) for i in range(min(n, w.items)))  # type: ignore[union-attr]
        else:
            it = islice(ti.base_type.__iter__(obj), w.items)  # type: ignore[union-attr]
        k = 0
        for item in it:
            if k:
                w.put(", ")
            if b == "dict":
                _value(w, item[0], depth + 1, seen)
                w.put(": ")
                _value(w, item[1], depth + 1, seen)
            else:
                _value(w, item, depth + 1, seen)
            k += 1
        if n > k:
            w.put(f", {ELLIPSIS}" if k else ELLIPSIS)
        elif b == "tuple" and n == 1:
            w.put(",")
        w.put(close)
    finally:
        seen.discard(id(obj))


def _numpy_scalar(obj: Any) -> str:
    np = sys.modules.get("numpy")
    if np is None:
        return "?"
    try:
        return str(obj.item()) if not isinstance(obj, (np.datetime64, np.timedelta64)) else str(obj)
    except BaseException:
        return "?"


def function_text(obj: Any) -> str:
    """`f(x, y=…)` from the code object, without inspect."""
    import types
    try:
        if type(obj) is types.MethodType:
            obj = obj.__func__
        if type(obj) is not types.FunctionType:
            return f"{getattr(obj, '__name__', '?')}(…)" if type(obj) in (types.BuiltinFunctionType,) else type(obj).__name__
        code = obj.__code__
        names = list(code.co_varnames[:code.co_argcount + code.co_kwonlyargcount])
        ndef = len(obj.__defaults__ or ())
        pos = code.co_argcount
        args = []
        for i, a in enumerate(names):
            if i == pos and code.co_kwonlyargcount:
                args.append("*")
            has_default = (i < pos and i >= pos - ndef) or (i >= pos and obj.__kwdefaults__ and a in obj.__kwdefaults__)
            args.append(f"{a}=…" if has_default else a)
        if code.co_flags & 0x04:
            args.insert(pos, "*" + code.co_varnames[code.co_argcount + code.co_kwonlyargcount])
        return f"{obj.__name__}({', '.join(args)})"
    except BaseException:
        return "function"


def module_name(obj: Any) -> str:
    import types
    try:
        d = types.ModuleType.__dict__["__dict__"].__get__(obj)
        n = d.get("__name__")
        return n if type(n) is str else "?"
    except BaseException:
        return "?"


def summarize(obj: Any, limit: int = 0, items: int = 0, depth: int = 0) -> str:
    """A one-line summary of `limit` characters at most (and an ellipsis when cut)."""
    w = _Writer(limit or config.SUMMARY_MAX_CHARS, items or config.SUMMARY_ITEMS, depth or config.SUMMARY_DEPTH)
    try:
        _value(w, obj, 0, set())
    except _Budget:
        pass
    except BaseException:
        return f"<{type_info(type(obj)).type_name}>"
    s = w.text()
    return s if len(s) <= w.limit else s[:w.limit - 1] + ELLIPSIS


def is_known(ti: TypeInfo) -> bool:
    """The types whose full text summarize() makes without user code."""
    return ti.base != "object"


# ---- user __repr__ with a time limit ----------------------------------------------------------------

class ReprTimeout(BaseException):
    pass


def call_with_deadline(fn: Callable[[], Any], ms: float) -> Any:
    """Runs fn() on this thread. The Python code that it runs stops after `ms` (C code cannot stop)."""
    deadline = time.perf_counter() + ms / 1000

    def tracer(frame: Any, event: str, arg: Any) -> Any:
        if time.perf_counter() > deadline:
            raise ReprTimeout()
        return tracer

    old = sys.gettrace()
    sys.settrace(tracer)
    try:
        return fn()
    finally:
        sys.settrace(old)


def user_repr(obj: Any, max_chars: int) -> Optional[str]:
    """repr(obj) within config.REPR_TIMEOUT_MS. None when it is late, fails, is not a str, or is very large."""
    try:
        start = time.perf_counter()
        r = call_with_deadline(lambda: repr(obj), config.REPR_TIMEOUT_MS)
        if type(r) is not str:
            return None
        if (time.perf_counter() - start) * 1000 > config.REPR_TIMEOUT_MS * 2:
            return None  # a slow C-level repr completed late: discard it
        if len(r) > config.PREVIEW_MAX_CHARS * 4:
            return None  # too large: discard it
        return r
    except BaseException:
        return None
