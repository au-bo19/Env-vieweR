"""The session conformance fixture "standard-v1" for the Python agent (protocol/README.md).

`mix()` and `cell()` make exactly the same values as agents/mock/table.ts (32-bit integer arithmetic), so
the virtual tables here hold the same cells as the tables of the mock. A test-only adapter serves `big`
(30,000,000 x 30) and `small`. Its Source calculates each page on request and writes it with the real
PageWriter of the agent. A real 30M x 30 frame needs approximately 5.5 GB (refer to
`npm run conformance:py:real`, which makes real pandas and polars frames instead).

`sf` (10,000 x 12, sfTable() in agents/mock/table.ts) contains the cases that sorts and filters get wrong.
Its virtual Source also gives the engine of the agent its columns (engine_column: numpy arrays when numpy is
loaded, Python lists otherwise) and gets the rows for sorted pages (write_rows).

Use in a REPL:  import fixture; fixture.install(globals())
"""

from __future__ import annotations

import datetime
from typing import Any, Dict, List, Optional

M32 = 0xFFFFFFFF


def imul(a: int, b: int) -> int:
    return ((a & M32) * (b & M32)) & M32


def mix(a: int, b: int) -> int:
    """A 32-bit integer hash of (a, b). The same as mix() in agents/mock/table.ts."""
    h = imul(a ^ 0x9E3779B9, 0x85EBCA6B) ^ imul((b + 0x632BE5AB) & M32, 0xC2B2AE35)
    h ^= h >> 16
    h = imul(h, 0x7FEB352D)
    h ^= h >> 15
    h = imul(h, 0x846CA68B)
    h ^= h >> 16
    return h & M32


SYL = ["ka", "lo", "mi", "ne", "ru", "ta", "vo", "si", "an", "el", "or", "um", "zen", "qua", "by", "dé", "ü", "漢"]
CATEGORIES = ["red", "green", "blue", "cyan", "magenta", "yellow", "black", "white", "orange", "purple"]
WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliett",
         "kilo", "lima", "mike", "november", "oscar", "papa", "quebec", "romeo", "sierra", "tango"]
CATEGORY_DICT_VERSION = 1
TZ = "America/New_York"
CYCLE = ["f64", "str_hi", "i64", "dt_tz", "cat", "bool", "i64_null", "date", "str_lo", "i32"]

# ---- sf ----
CATEGORIES_SF = ["low", "medium", "high", "critical"]
WORDS_LO_SF = ["pear", "apple", "fig", "kiwi", "Apple", "banana"]
WORDS_SF = ["é", "É", "éclair", "Éclair", "eclair", "Eclair", "漢字", "漢", "😀", "ｚ", "z", "a", "a b", "ab", "abc",
            "abcdefgh", "abcdefghi", "abcdefgh2", "ÉCLAIR", "ÉCLAIRS"]
I64_MAX = 2 ** 63 - 1
I64_MIN = -(2 ** 63)
SF_ROWS = 10_000
SF_KINDS = ["id", "f64n", "i64x", "i32n", "str_sf", "str_lo2", "cat2", "bool", "date", "dt_tz", "g10", "obj"]
SF_NAMES = ["id", "f", "big", "i32n", "s", "lo", "cat", "b", "d", "ts", "g", "o"]
SF_SEED = 100

INFO: Dict[str, Dict[str, Any]] = {
    "id": {"logical_type": "int64", "type_name": "Int64", "nullable": False},
    "f64": {"logical_type": "float64", "type_name": "Float64", "nullable": False},
    "str_hi": {"logical_type": "string", "type_name": "String", "nullable": True},
    "i64": {"logical_type": "int64", "type_name": "Int64", "nullable": False},
    "dt_tz": {"logical_type": "datetime", "type_name": f"DateTime[ns, {TZ}]", "unit": "ns", "tz": TZ, "nullable": False},
    "cat": {"logical_type": "categorical", "type_name": "Categorical", "ordered": False, "nullable": True},
    "bool": {"logical_type": "bool", "type_name": "Bool", "nullable": False},
    "i64_null": {"logical_type": "int64", "type_name": "Int64?", "nullable": True},
    "date": {"logical_type": "date", "type_name": "Date", "nullable": False},
    "str_lo": {"logical_type": "string", "type_name": "String", "nullable": True},
    "i32": {"logical_type": "int32", "type_name": "Int32", "nullable": False},
    "f64n": {"logical_type": "float64", "type_name": "Float64?", "nullable": True},
    "i64x": {"logical_type": "int64", "type_name": "Int64", "nullable": False},
    "i32n": {"logical_type": "int32", "type_name": "Int32?", "nullable": True},
    "str_sf": {"logical_type": "string", "type_name": "String", "nullable": True},
    "str_lo2": {"logical_type": "string", "type_name": "String", "nullable": True},
    "cat2": {"logical_type": "categorical", "type_name": "Categorical", "ordered": False, "nullable": True},
    "g10": {"logical_type": "int64", "type_name": "Int64", "nullable": False},
    "obj": {"logical_type": "object", "type_name": "Any", "nullable": False},
}


def levels_of(kind: str) -> List[str]:
    return CATEGORIES_SF if kind == "cat2" else CATEGORIES


def hi_string(r: int, c: int) -> str:
    x = mix(r, c)
    n = 1 + (x % 6)
    parts = []
    for k in range(n):
        parts.append(SYL[x % len(SYL)])
        x = mix(x, k + 1)
    s = "".join(parts)
    return s * 60 if mix(r, c + 1000) % 97 == 0 else s


def cell(kind: str, r: int, c: int) -> Any:
    """One cell: int, float, bool, str, or None for missing. Categoricals give their code."""
    h = mix(r, c)
    if kind == "id":
        return r
    if kind == "f64":
        return float("nan") if h % 37 == 0 else (h / 4294967296 - 0.5) * (10 ** (h % 9))
    if kind == "str_hi":
        return None if mix(r, c + 2000) % 33 == 0 else hi_string(r, c)
    if kind == "i64":
        return h * 2147483647 - 4611686018427387904
    if kind == "dt_tz":
        return 1_500_000_000_000_000_000 + h * 100_000_000
    if kind == "cat":
        return None if mix(r, c + 3000) % 20 == 0 else h % len(CATEGORIES)
    if kind == "bool":
        return (h & 1) == 1
    if kind == "i64_null":
        return None if mix(r, c + 4000) % 20 == 0 else (h % 2000001) - 1000000
    if kind == "date":
        return 10957 + (h % 9000)
    if kind == "str_lo":
        return None if mix(r, c + 5000) % 20 == 0 else WORDS[h % len(WORDS)]
    if kind == "i32":
        return h - 0x100000000 if h >= 0x80000000 else h
    # ---- sf ----
    if kind == "f64n":
        k = h % 20
        if k == 0:
            return None
        return (float("nan"), 0.0, -0.0, float("inf"), float("-inf"), 3.14159, 0.1)[k - 1] if k <= 7 else (((h >> 8) % 200) - 100) / 4
    if kind == "i64x":
        k = h % 4
        x = h >> 8
        if k == 0:
            return I64_MAX - x % 5
        if k == 1:
            return I64_MIN + x % 5
        if k == 2:
            return 9007199254740992 + x % 7
        return x % 1000 - 500
    if kind == "i32n":
        return None if h % 10 == 0 else ((h >> 4) % 201) - 100
    if kind == "str_sf":
        if h % 25 == 0:
            return None
        if h % 25 == 1:
            return ""
        x = h >> 5
        m = x % 4
        if m == 0:
            return f"https://example.com/items/{x % 37}"
        if m == 1:
            return WORDS_SF[x % len(WORDS_SF)]
        if m == 2:
            return "prefix_shared_" + WORDS_SF[(x >> 3) % len(WORDS_SF)]
        return WORDS_SF[x % len(WORDS_SF)] + WORDS_SF[(x >> 5) % len(WORDS_SF)]
    if kind == "str_lo2":
        return None if h % 10 == 0 else WORDS_LO_SF[(h >> 4) % len(WORDS_LO_SF)]
    if kind == "cat2":
        return None if h % 12 == 0 else (h >> 4) % len(CATEGORIES_SF)
    if kind == "g10":
        return (h >> 4) % 10
    if kind == "obj":
        return r if r % 2 == 0 else str(r)  # mixed values: the column cannot be sorted or filtered
    raise ValueError(kind)


class VirtualTable:
    """A deterministic table whose cells are calculated on request."""

    def __init__(self, nrows: int, kinds: List[str], names: List[str], seed: int = 0) -> None:
        self.nrows = nrows
        self.kinds = kinds
        self.names = names
        self.seed = seed

    @classmethod
    def standard(cls, nrows: int, ncols: int, seed: int = 0) -> "VirtualTable":
        kinds = ["id"] + [CYCLE[(c - 1) % len(CYCLE)] for c in range(1, ncols)]
        names = ["id" if c == 0 else f"{k}_{c}" for c, k in enumerate(kinds)]
        return cls(nrows, kinds, names, seed)


class VirtualColumn:
    def __init__(self, table: VirtualTable, col: int) -> None:
        self.table = table
        self.col = col


def cell_text(t: VirtualTable, r: int, c: int) -> Optional[str]:
    kind = t.kinds[c]
    v = cell(kind, r, c + t.seed)
    if v is None:
        return None
    if kind in ("cat", "cat2"):
        return levels_of(kind)[v]
    if kind == "date":
        return (datetime.date(1970, 1, 1) + datetime.timedelta(days=v)).isoformat()
    if kind == "dt_tz":
        return f"{v} ns ({TZ})"
    if kind == "bool":
        return "TRUE" if v else "FALSE"
    return str(v)


def _fmt(n: int) -> str:
    return f"{n:,}"


def _adapters():
    from varpane_agent.adapters import Adapter, Source, column_info
    from varpane_agent.classify import qualname

    def table_of(obj: Any) -> VirtualTable:
        return obj.table if isinstance(obj, VirtualColumn) else obj

    class VSource(Source):
        # Holds no reference to the table: the agent gives it (views hold tables through a weak reference).
        def __init__(self, t: VirtualTable, cols: List[int]) -> None:
            self.cols = cols  # view column -> table column
            self.nrows = t.nrows
            self.columns = [column_info(t.names[c], **{**INFO[t.kinds[c]]}) for c in cols]

        def fingerprint(self, obj: Any) -> tuple:
            t = table_of(obj)
            return (t.nrows, tuple(t.kinds))

        def write_column(self, obj: Any, w: Any, col: int, start: int, count: int, dicts_known: Dict[str, Any]) -> None:
            self.write_rows(obj, w, col, range(start, start + count), dicts_known)

        def engine_column(self, obj: Any, col: int) -> Any:
            from varpane_agent.engine import columns as ec
            t = table_of(obj)
            tc = self.cols[col]
            kind = t.kinds[tc]
            hc = tc + t.seed
            info = self.columns[col]
            if not info.get("sortable"):
                raise ec.unsortable(info)
            vals = [cell(kind, r, hc) for r in range(t.nrows)]
            levels = levels_of(kind) if kind in ("cat", "cat2") else None
            np = ec.np_mod()
            if np is None:
                return ec.PyCol(info, vals, levels)
            if kind in ("str_hi", "str_lo", "str_sf", "str_lo2"):
                return ec.ObjStr(info, np.array(vals, dtype=object))
            if levels is not None:
                return ec.CatCol(info, np.array([-1 if v is None else v for v in vals], dtype=np.int8), levels)
            valid = np.array([v is not None for v in vals], dtype=bool) if any(v is None for v in vals) else None
            if kind in ("f64", "f64n"):
                return ec.NumCol(info, np.array([0.0 if v is None else v for v in vals], dtype=np.float64), valid)
            if kind == "bool":
                return ec.NumCol(info, np.array(vals, dtype=bool), valid)
            if kind in ("date", "i32", "i32n"):
                return ec.NumCol(info, np.array([0 if v is None else v for v in vals], dtype=np.int32), valid)
            return ec.NumCol(info, np.array([0 if v is None else v for v in vals], dtype=np.int64), valid)

        def write_rows(self, obj: Any, w: Any, col: int, rows: Any, dicts_known: Dict[str, Any]) -> None:
            t = table_of(obj)
            tc = self.cols[col]
            kind = t.kinds[tc]
            hc = tc + t.seed
            vals = [cell(kind, int(r), hc) for r in rows]
            np = w.np  # with numpy loaded, give arrays, so that the test uses the numpy backend

            def arr(x: Any, dt: str) -> Any:
                return np.array(x, dtype=dt) if np is not None else x

            present = arr([v is not None for v in vals], "bool") if any(v is None for v in vals) else None
            if kind in ("id", "i64", "dt_tz", "i64x", "g10"):
                w.numeric(col, "i64", arr(vals, "int64"))
            elif kind == "i64_null":
                w.numeric(col, "i64", arr([0 if v is None else v for v in vals], "int64"), present)
            elif kind in ("f64", "f64n"):
                w.numeric(col, "f64", arr([0.0 if v is None else v for v in vals], "float64"), present)
            elif kind in ("date", "i32", "i32n"):
                w.numeric(col, "i32", arr([0 if v is None else v for v in vals], "int32"), present)
            elif kind == "bool":
                w.bool(col, arr(vals, "bool"))
            elif kind in ("str_hi", "str_lo", "str_sf", "str_lo2"):
                w.utf8(col, vals)
            elif kind == "obj":
                w.utf8(col, [f"'{v}'" if type(v) is str else str(v) for v in vals])
            elif kind in ("cat", "cat2"):
                known = dicts_known.get(str(col)) == CATEGORY_DICT_VERSION
                w.dict32(col, arr([-1 if v is None else v for v in vals], "int32"), CATEGORY_DICT_VERSION, None if known else levels_of(kind))

        def cell_text(self, obj: Any, row: int, col: int) -> Optional[str]:
            return cell_text(table_of(obj), row, self.cols[col])

    class TableAdapter(Adapter):
        names = (qualname(VirtualTable),)

        def info(self, t: VirtualTable) -> Dict[str, Any]:
            n = len(t.kinds)
            return {"kind": "table", "summary": f"{_fmt(t.nrows)} × {n} DataFrame", "shape": [t.nrows, n],
                    "size_bytes": t.nrows * n * 8, "size_is_lower_bound": True, "has_children": True,
                    "viewable": True, "type_name": "DataFrame"}

        def children(self, t: VirtualTable, offset: int, limit: int):
            n = len(t.kinds)
            return [(t.names[j], {"entry": j}, VirtualColumn(t, j)) for j in range(offset, min(n, offset + limit))], n

        def child(self, t: VirtualTable, elem: Dict[str, Any]) -> Any:
            j = elem.get("entry")
            if type(j) is int and 0 <= j < len(t.kinds):
                return VirtualColumn(t, j)
            raise LookupError(elem)

        def open(self, t: VirtualTable) -> VSource:
            return VSource(t, list(range(len(t.kinds))))

    class ColumnAdapter(Adapter):
        names = (qualname(VirtualColumn),)

        def info(self, c: VirtualColumn) -> Dict[str, Any]:
            t = c.table
            ti = INFO[t.kinds[c.col]]["type_name"]
            first = ", ".join(str(cell_text(t, r, c.col)) for r in range(min(3, t.nrows)))
            return {"kind": "array", "summary": f"{ti}[{_fmt(t.nrows)}] {first}, …"[:200], "shape": [t.nrows],
                    "has_children": False, "viewable": True, "type_name": ti}

        def open(self, c: VirtualColumn) -> VSource:
            return VSource(c.table, [c.col])

    return TableAdapter(), ColumnAdapter()


def register() -> None:
    from varpane_agent import adapters
    for a in _adapters():
        adapters.register(a)


def build() -> Dict[str, Any]:
    """The standard-v1 variables."""
    big = VirtualTable.standard(30_000_000, 30)
    small = VirtualTable(1000, ["id", "f64", "str_lo"], ["id", "value", "word"], 7)
    sf = VirtualTable(SF_ROWS, list(SF_KINDS), list(SF_NAMES), SF_SEED)

    def f(x, y=2):
        return x + y

    return {
        "big": big,
        "small": small,
        "sf": sf,
        "cfg": {"alpha": 1, 2: "two", True: None, ("a", 1): [1, 2, 3]},
        "s": "hello, VarPane",
        "x": 3.14159,
        "lz": (i for i in range(10)),
        "f": f,
    }


def install(ns: Dict[str, Any]) -> None:
    register()
    ns.update(build())
