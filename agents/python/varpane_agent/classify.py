"""The kind of a value, found only from `type(obj).__mro__` (safety rules 3 and 4).

This module never uses isinstance(), because it can call a user's `__class__` property. It also never uses hasattr() or
getattr() on instances, len(), repr() or str() on unknown types, or properties. The lengths of builtin containers go
through the slot of the base class (`list.__len__(obj)`), so the module never calls a subclass that overrides `__len__`.
"""

from __future__ import annotations

import collections
import sys
import types
import weakref
from typing import Any, Dict, Optional, Tuple

# Bases, identified by identity, most specific first in each MRO.
_BUILTIN_BASES: Dict[type, str] = {
    bool: "bool", int: "int", float: "float", complex: "complex", type(None): "none",
    str: "str", bytes: "bytes", bytearray: "bytearray",
    list: "list", tuple: "tuple", dict: "dict", set: "set", frozenset: "frozenset",
    collections.deque: "deque", range: "range", slice: "slice",
    types.FunctionType: "function", types.BuiltinFunctionType: "builtin", types.MethodType: "method",
    types.BuiltinMethodType: "builtin", types.ModuleType: "module",
    types.GeneratorType: "lazy", types.CoroutineType: "lazy", types.AsyncGeneratorType: "lazy",
    type(iter(())): "lazy", map: "lazy", filter: "lazy", zip: "lazy", enumerate: "lazy", reversed: "lazy",
    type: "class",
}

# Value types of the standard library, by qualified name (the session may not have imported their modules).
_NAMED_BASES: Dict[str, str] = {
    "datetime.datetime": "datetime", "datetime.date": "date", "datetime.time": "time",
    "datetime.timedelta": "timedelta", "decimal.Decimal": "decimal", "fractions.Fraction": "fraction",
    "uuid.UUID": "uuid", "functools.partial": "partial",
    "pathlib.PurePath": "path", "pathlib._local.PurePath": "path",  # _local: Python 3.13
    "numpy.generic": "npscalar",
}

# Deferred calculations that the agent must never evaluate or iterate (rule 4).
LAZY_NAMES = {
    "polars.lazyframe.frame.LazyFrame", "polars.LazyFrame",
    "duckdb.DuckDBPyRelation", "duckdb.duckdb.DuckDBPyRelation", "_duckdb.DuckDBPyRelation",
    "duckdb._relation.DuckDBPyRelation", "duckdb._relation.GroupedRelation",  # DuckDB 2
    "dask.dataframe.core.DataFrame", "dask.dataframe.core.Series", "dask.array.core.Array",
    "dask.delayed.Delayed", "dask_expr._collection.FrameBase", "dask.dataframe.dask_expr._collection.FrameBase",
    "pyspark.sql.dataframe.DataFrame", "pyspark.sql.classic.dataframe.DataFrame",
    "ibis.expr.types.relations.Table", "ibis.expr.types.core.Expr",
    "sqlalchemy.orm.query.Query",
    "itertools.count", "itertools.cycle", "itertools.repeat", "itertools.chain", "itertools.islice",
}

FUNCTION_BASES = {"function", "builtin", "method", "class", "partial"}
SCALAR_BASES = {"bool", "int", "float", "complex", "none", "datetime", "date", "time", "timedelta",
                "decimal", "fraction", "uuid", "path", "npscalar", "slice"}
STRING_BASES = {"str", "bytes", "bytearray"}
CONTAINER_BASES = {"list", "tuple", "dict", "set", "frozenset", "deque"}


class TypeInfo:
    __slots__ = ("base", "base_type", "adapter", "type_name", "lazy", "__weakref__")

    def __init__(self, base: str, base_type: Optional[type], adapter: Any, type_name: str, lazy: bool) -> None:
        self.base = base            # "int", "dict", "object", "adapter", ...
        self.base_type = base_type  # the class in the MRO that matches (for slot calls)
        self.adapter = adapter      # adapters.Adapter or None
        self.type_name = type_name
        self.lazy = lazy


_cache: "weakref.WeakKeyDictionary[type, TypeInfo]" = weakref.WeakKeyDictionary()
_cache_strong: Dict[int, Tuple[type, TypeInfo]] = {}  # types that cannot be weakly referenced


def qualname(c: type) -> str:
    """'module.QualName' of a class, read from the type object itself."""
    try:
        mod = type.__dict__["__module__"].__get__(c)
    except BaseException:
        mod = ""
    try:
        q = type.__dict__["__qualname__"].__get__(c)
    except BaseException:
        q = "?"
    return f"{mod}.{q}" if isinstance(mod, str) and mod else q


def short_name(c: type) -> str:
    try:
        return type.__dict__["__name__"].__get__(c)
    except BaseException:
        return "?"


def clear_cache() -> None:
    _cache.clear()
    _cache_strong.clear()


def type_info(tp: type) -> TypeInfo:
    try:
        ti = _cache.get(tp)
    except TypeError:
        hit = _cache_strong.get(id(tp))
        ti = hit[1] if hit and hit[0] is tp else None
    if ti is not None:
        return ti
    ti = _classify(tp)
    try:
        _cache[tp] = ti
    except TypeError:
        _cache_strong[id(tp)] = (tp, ti)
    return ti


def _classify(tp: type) -> TypeInfo:
    from . import adapters  # the registry. It never imports a data library

    name = short_name(tp)
    try:
        mro = type.__dict__["__mro__"].__get__(tp)
    except BaseException:
        mro = (tp, object)
    for c in mro:
        if c is object:
            break
        base = _BUILTIN_BASES.get(c)
        if base is not None:
            return TypeInfo(base, c, None, name, base == "lazy")
        qn = qualname(c)
        if qn in LAZY_NAMES:
            return TypeInfo("lazy", c, None, name, True)
        a = adapters.match(qn)
        if a is not None:
            return TypeInfo("adapter", c, a, name, False)
        nb = _NAMED_BASES.get(qn)
        if nb is not None:
            return TypeInfo(nb, c, None, name, False)
    # Inspection consumes iterators (all types that define __next__): treat them as lazy.
    for c in mro:
        if c is object:
            break
        try:
            if "__next__" in type.__dict__["__dict__"].__get__(c):
                return TypeInfo("lazy", c, None, name, True)
        except BaseException:
            pass
    return TypeInfo("object", None, None, name, False)


def safe_len(obj: Any, ti: TypeInfo) -> Optional[int]:
    """len() through the slot of the builtin base. None for all other types."""
    if ti.base in CONTAINER_BASES or ti.base in STRING_BASES:
        try:
            return ti.base_type.__len__(obj)  # type: ignore[union-attr]
        except BaseException:
            return None
    return None


def instance_dict(obj: Any) -> Optional[dict]:
    """The instance __dict__, only through the descriptor of CPython (never a user property)."""
    tp = type(obj)
    try:
        mro = type.__dict__["__mro__"].__get__(tp)
    except BaseException:
        return None
    for c in mro:
        try:
            d = type.__dict__["__dict__"].__get__(c).get("__dict__")
        except BaseException:
            return None
        if d is not None:
            if type(d) is types.GetSetDescriptorType:
                try:
                    v = d.__get__(obj, tp)
                except BaseException:
                    return None
                return v if type(v) is dict else None
            return None
    return None


def slot_names(obj: Any) -> list:
    """The names of the __slots__ members (member descriptors) along the MRO."""
    out = []
    try:
        mro = type.__dict__["__mro__"].__get__(type(obj))
    except BaseException:
        return out
    for c in mro:
        try:
            for k, v in type.__dict__["__dict__"].__get__(c).items():
                if type(v) is types.MemberDescriptorType and k not in ("__weakref__",) and k not in out:
                    out.append(k)
        except BaseException:
            pass
    return out


def slot_value(obj: Any, name: str) -> Any:
    """The value of a __slots__ member through its member descriptor. Raises AttributeError if it is not set."""
    for c in type.__dict__["__mro__"].__get__(type(obj)):
        d = type.__dict__["__dict__"].__get__(c).get(name)
        if type(d) is types.MemberDescriptorType:
            return d.__get__(obj, type(obj))
    raise AttributeError(name)


def module_loaded(name: str) -> bool:
    return name in sys.modules
