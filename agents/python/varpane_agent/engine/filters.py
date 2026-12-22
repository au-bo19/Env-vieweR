"""Filters and global search.

All filters combine with AND, and with the search. The behavior (the reference engine,
protocol/conformance/session/reference-engine.ts):
- range: inclusive bounds (numbers, or decimal strings for 64-bit values and "Infinity"). NaN never
  matches. include_missing adds missing values.
- in: a set of values. null matches missing values. Categoricals match by level text.
- contains / starts_with / equals / regex on strings and categorical levels. Not case-sensitive unless
  case_sensitive is true. Missing values never match. Regular expressions use the dialect of the engine: RE2
  for Arrow, Rust regex for polars. Levels and other strings use RE2 or Rust regex when the session loaded
  pyarrow or polars, else Python `re` with limits. An incorrect pattern is BAD_REQUEST.
- is_missing / not_missing (NaN is not missing). is_true / is_false.
- search: a row passes when a searchable column matches: strings and levels by substring. Numbers
  only when the full query is a number (integers must be equal, floats are rounded at the precision of the
  query). Dates and datetimes only for an ISO date (that day, in the zone of the column).

The result is a bit mask (1 bit for each row, LSB first) and the count of the rows that pass.
"""
from __future__ import annotations

import datetime
import math
import re
import sys
import time
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from ..errors import ProtoError, bad_request, brief
from ..protocol import valid_text
from .columns import ArrowStr, CatCol, ECol, NumCol, ObjStr, PolarsStr, PyCol, np_mod, pa_mod, pc_mod, pl_mod
from .jobs import Job, spans

CHUNK = 1 << 16
ARROW_SLICE = 1 << 21    # pyarrow.compute calls on slices of 2M rows in threads (measured: 33 ms, against 211 ms)

RANGE_TYPES = {"int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64", "float32", "float64",
               "date", "datetime", "duration", "time"}
INT_TYPES = {"int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64"}
FLOAT_TYPES = {"float32", "float64"}
TEXT_OPS = ("contains", "starts_with", "equals", "regex")
NUMBER_RE = re.compile(r"^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$")
DATE_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
PER_SECOND = {"s": 1, "ms": 1000, "us": 1000000, "ns": 1000000000}

MAX_DIGITS = 4000        # int() refuses more than 4300 digits

Pred = Callable[[Any], Any]  # rows (slice or index array) -> bool array


# ---- parsing -------------------------------------------------------------------------------------

def parse_number(x: Any) -> Optional[Any]:
    """A bound or a value for a numeric column: int (exact, any size), float, or None."""
    if type(x) is bool:
        return None
    if isinstance(x, int):
        return x
    if isinstance(x, float):
        return None if x != x else x
    if not isinstance(x, str):
        return None
    s = x.strip()
    if s in ("Infinity", "+Infinity"):
        return math.inf
    if s == "-Infinity":
        return -math.inf
    if re.fullmatch(r"[+-]?\d+", s):
        return int(s) if len(s) <= MAX_DIGITS else float(s)
    if NUMBER_RE.match(s):
        return float(s)
    return None


def _to_float(x: Any) -> float:
    """The value of parse_number for a float column. An integer past the range of a float is infinite."""
    try:
        return float(x)
    except OverflowError:
        return math.inf if x > 0 else -math.inf


def _float_bound(dtype: Any, x: float, up: bool) -> Any:
    """The smallest value of a float dtype that is not below x (up), or the largest that is not above x. numpy
    rounds a Python number to the nearest float32 before it compares, so that `<= 0.1` would keep float32(0.1)."""
    np = np_mod()
    with np.errstate(over="ignore", under="ignore"):
        b = dtype.type(x)
        if up and float(b) < x:
            b = np.nextafter(b, dtype.type(math.inf))
        elif not up and float(b) > x:
            b = np.nextafter(b, dtype.type(-math.inf))
    return b


class NumberQuery:
    __slots__ = ("q", "int", "half")

    def __init__(self, q: float, i: Optional[int], half: float) -> None:
        self.q, self.int, self.half = q, i, half


def parse_number_query(text: str) -> Optional[NumberQuery]:
    """`3.14` matches floats in [3.135, 3.145). Integers only when the query is an integer."""
    s = text.strip()
    if not NUMBER_RE.match(s):
        return None
    q = float(s)
    if math.isinf(q):
        return None
    m = re.search(r"[eE]([+-]?\d+)$", s)
    exp = float(m.group(1)) if m else 0  # not int: the exponent can have any number of digits
    mant = s[:m.start()] if m else s
    dot = mant.find(".")
    frac = 0 if dot < 0 else len(mant) - dot - 1
    d = max(0, frac - exp)
    if dot < 0 and not m:
        i: Optional[int] = int(s if len(s) <= MAX_DIGITS else q)
    elif q.is_integer() and abs(q) < 2.0 ** 63:
        i = int(q)
    else:
        i = None
    return NumberQuery(q, i, 0.5 / 10 ** int(d) if d <= 308 else 0.0)  # 10 ** 309 is not a float


def parse_date_query(text: str) -> Optional[int]:
    m = DATE_RE.match(text.strip())
    if not m:
        return None
    try:
        d = datetime.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        return None
    return (d - datetime.date(1970, 1, 1)).days


def local_midnight(day: int, tz: Optional[str]) -> Optional[int]:
    """The UTC seconds of the local midnight at the start of day `day` in IANA zone tz (UTC when absent). Uses
    zoneinfo of the standard library, else the zone code of pandas or polars when the session loaded them. None
    when no zone database is available."""
    local = day * 86400
    if not tz or tz == "UTC":
        return local
    naive = datetime.datetime(1970, 1, 1) + datetime.timedelta(seconds=local)
    try:
        import zoneinfo  # the standard library, 3.9 and newer
        z = zoneinfo.ZoneInfo(tz)
        return int(naive.replace(tzinfo=z).timestamp())
    except BaseException:
        pass
    pd = sys.modules.get("pandas")
    if pd is not None:
        try:
            return int(pd.Timestamp(naive).tz_localize(tz, nonexistent="shift_forward", ambiguous=True).value // 10 ** 9)
        except BaseException:
            pass
    pl = pl_mod()
    if pl is not None:
        try:
            s = pl.Series([naive]).dt.replace_time_zone(tz, non_existent="null", ambiguous="earliest")
            v = s.dt.epoch("s")[0]
            if v is not None:
                return int(v)
        except BaseException:
            pass
    return None


# ---- validation ----------------------------------------------------------------------------------

def check_filters(infos: List[Dict[str, Any]], filters: Any, search: Any, regex_check: Callable[[int, str, bool], None]) -> None:
    """Validates the params against the columns. Raises BAD_REQUEST or UNSUPPORTED (as the reference does)."""
    if type(filters) is not list:
        raise bad_request("filters must be an array")
    if search is not None and (type(search) is not dict or type(search.get("text")) is not str):
        raise bad_request("search.text must be a string")
    for f in filters:
        if type(f) is not dict:
            raise bad_request("each filter must be an object")
        c = f.get("col")
        if type(c) is not int or not 0 <= c < len(infos):
            raise bad_request(f"no column {brief(c)}")
        info = infos[c]
        lt = info.get("logical_type")
        if not info.get("filterable"):
            raise ProtoError("UNSUPPORTED", f"This column can't be filtered: {info.get('name')} holds mixed values.")
        op = f.get("op")
        wrong = bad_request(f"a {brief(op, quote=False)} filter does not apply to {info.get('name')} ({lt})")
        if op == "range":
            if lt not in RANGE_TYPES:
                raise wrong
            for b in ("min", "max"):
                v = f.get(b)
                if v is not None and parse_number(v) is None:
                    raise bad_request("range bounds must be numbers or decimal strings")
        elif op == "in":
            if type(f.get("values")) is not list:
                raise bad_request("values must be an array")
            if lt not in RANGE_TYPES and lt not in ("string", "categorical", "bool"):
                raise wrong
        elif op in TEXT_OPS:
            if lt not in ("string", "categorical"):
                raise wrong
            if type(f.get("text")) is not str:
                raise bad_request("text must be a string")
            if op == "regex":
                regex_check(c, f["text"], f.get("case_sensitive") is True)
        elif op in ("is_missing", "not_missing"):
            pass
        elif op in ("is_true", "is_false"):
            if lt != "bool":
                raise wrong
        else:
            raise bad_request(f"unknown filter op {brief(op)}")


def invalid_regex(msg: str) -> ProtoError:
    msg = str(msg).strip().splitlines()[0] if str(msg).strip() else "invalid pattern"
    return ProtoError("BAD_REQUEST", f"Invalid regular expression: {msg}")


# ---- regular expressions on levels and Python strings ----------------------------------------------
#
# Python `re` holds the GIL during one match and backtracks, thus one match could stop the session of the user for
# hours. RE2 and Rust regex have linear time and release the GIL: they do the work when the session loaded pyarrow
# or polars. Without them, _Cost calculates a limit for the steps of `re` from the parsed pattern and the length of
# the text. No call of `re` starts that can need more than RE_STEPS steps.

RE_STEPS = 4_000_000     # the steps of one call (measured: refer to test_engine.RegexLimits)
RE_MIN_CHARS = 32        # a pattern that is too slow for a text of this length is refused
RE_VALUE_S = 0.5         # the time for one long text, when the caller has no check for a cancel
RE_NODES = 20_000        # the size of a pattern for the analysis
MATCH_BLOCK = 1 << 12    # the strings in one call of a linear engine

# A set of characters as bits: 0 to 127 for ASCII, 4 classes for all other characters, and the end of the text.
_DIGIT, _WORD, _SPACE, _OTHER, _END = (1 << i for i in range(128, 133))
_WIDE = _DIGIT | _WORD | _SPACE | _OTHER
_ASCII = (1 << 128) - 1
_CHARS = _ASCII | _WIDE
_ANY = _CHARS | _END
_CHAR_OPS = ("LITERAL", "NOT_LITERAL", "ANY", "IN")


def _bits(chars: Any) -> int:
    return sum(1 << ord(c) for c in chars)


_FOLD_WIDE = _bits("sSkKiI")  # these letters match some characters outside ASCII without case
_CLASSES = {  # name: (ASCII with the ASCII flag, ASCII without it, the other characters)
    "DIGIT": (_bits("0123456789"), _bits("0123456789"), _DIGIT),
    "SPACE": (_bits(" \t\n\r\f\v"), _bits(c for c in map(chr, range(128)) if c.isspace()), _SPACE),
    "WORD": (_bits(c for c in map(chr, range(128)) if c.isalnum() or c == "_"),) * 2 + (_DIGIT | _WORD,),
}


def _char_bits(lo: int, hi: int, ic: bool) -> int:
    """The characters that the range lo to hi can match (without case when ic is true)."""
    m = ((1 << min(hi, 127) + 1) - 1) & ~((1 << lo) - 1) if lo < 128 else 0
    if ic:
        for c in range(65, 91):
            if m >> c & 1 or m >> (c + 32) & 1:
                m |= 1 << c | 1 << (c + 32)
        if m & _FOLD_WIDE:
            m |= _WORD
    if hi > 127:
        c = chr(hi)
        m |= _WIDE if ic or lo != hi else _DIGIT if c.isdecimal() else _WORD if c.isalnum() else _SPACE if c.isspace() else _OTHER
        if ic:
            m |= _FOLD_WIDE
    return m


def _op_bits(op: str, av: Any, flags: int) -> int:
    """The characters that one of _CHAR_OPS can match, or more, but never less."""
    ic = bool(flags & re.IGNORECASE)
    if op == "ANY":
        return _CHARS if flags & re.DOTALL else _CHARS & ~_bits("\n")
    if op == "LITERAL":
        return _char_bits(av, av, ic)
    if op == "NOT_LITERAL":
        return _CHARS & ~(_char_bits(av, av, ic) & _ASCII)
    negate, most, least = False, 0, 0  # least: the characters that surely match, for a negated set
    for o, v in av:
        name = o.name
        if name == "NEGATE":
            negate = True
        elif name == "CATEGORY":
            kind = v.name.replace("CATEGORY_", "")
            a, u, wide = _CLASSES[kind.replace("NOT_", "")]
            m = a if flags & re.ASCII else u | wide
            m = _CHARS & ~m if kind.startswith("NOT_") else m
            most, least = most | m, least | m
        else:
            m = _char_bits(*((v, v) if name == "LITERAL" else v), ic)  # LITERAL or RANGE
            most, least = most | m, least | (m & _ASCII)
    return _CHARS & ~least if negate else most


class _TooComplex(Exception):
    pass


Steps = Callable[[float], Tuple[float, float]]  # length of the text -> (ways, steps)


class _Cost:
    """A limit for the work of a backtracking match that starts at one position.

    Each part of the pattern gets a function of the length of the text. It gives the number of ways to pass the
    part (how often the engine can try the rest of the pattern) and the steps for all of them. `follow` holds the
    characters that can come after the part. If a repeat and its `follow` have no common character, there is only
    one way: `[a-z]+@` cannot stop earlier. If they have, there is one way for each length: `.*x`. A repeat of a
    group that has more than one way multiplies them for each round: `(a+)+` is exponential."""

    def __init__(self) -> None:
        self.nodes = 0
        self.special = 0  # the parts that can do work without a move in the text

    def first(self, items: Any, flags: int, follow: int) -> int:
        """The characters with which `items`, then `follow`, can start."""
        m = 0
        for op, av in items:
            a, empty = self._first(op.name, av, flags)
            m |= a
            if not empty:
                return m
        return m | follow

    def _first(self, op: str, av: Any, flags: int) -> Tuple[int, bool]:
        """(the first characters of one part, whether the part can be empty)."""
        self.nodes += 1
        if self.nodes > RE_NODES:
            raise _TooComplex
        if op in _CHAR_OPS:
            return _op_bits(op, av, flags), False
        if op == "AT":
            name = av.name
            return (_END | _bits("\n"), False) if name == "AT_END" else (_END, False) if name == "AT_END_STRING" else (0, True)
        if op == "SUBPATTERN":
            _, add, remove, p = av
            return self.first(p, (flags | add) & ~remove, 0), p.getwidth()[0] == 0
        if op == "BRANCH":
            m = 0
            for p in av[1]:
                m |= self.first(p, flags, 0)
            return m, any(p.getwidth()[0] == 0 for p in av[1])
        if op in ("MAX_REPEAT", "MIN_REPEAT", "POSSESSIVE_REPEAT"):
            return self.first(av[2], flags, 0), av[0] == 0 or av[2].getwidth()[0] == 0
        return _ANY, True  # lookaround, back reference, atomic group: no assumption

    def seq(self, items: Any, flags: int, follow: int) -> Steps:
        parts: List[Steps] = []
        for op, av in reversed(list(items)):
            f = self._part(op.name, av, flags, follow)
            if f is not None:
                parts.append(f)
            follow = self.first([(op, av)], flags, follow)
        parts.reverse()
        size = 1 + len(items)

        def g(n: float) -> Tuple[float, float]:
            ways, steps = 1.0, float(size)
            for f in parts:
                w, s = f(n)
                steps += ways * (s + size)
                ways *= w
            return ways, steps
        return g

    def _part(self, op: str, av: Any, flags: int, follow: int) -> Optional[Steps]:
        """None for a part with one way and one step."""
        if op in _CHAR_OPS or op == "AT":
            return None
        if op == "SUBPATTERN":
            _, add, remove, p = av
            return self.seq(p, (flags | add) & ~remove, follow)
        if op == "BRANCH":
            fs = [self.seq(p, flags, follow) for p in av[1]]
            seen, apart = 0, True
            for p in av[1]:
                m = self.first(p, flags, follow)
                apart = apart and not m & seen
                seen |= m
            return lambda n: self._branch([f(n) for f in fs], apart)
        if op in ("MAX_REPEAT", "MIN_REPEAT"):
            return self._repeat(av, flags, follow)
        self.special += 1
        if op == "GROUPREF":
            return lambda n: (1.0, n + 1)
        if op in ("ASSERT", "ASSERT_NOT", "ATOMIC_GROUP"):  # only the first way counts
            f = self.seq(av if op == "ATOMIC_GROUP" else av[1], flags, 0)
            return lambda n: (1.0, f(n)[1])
        if op == "POSSESSIVE_REPEAT":
            most, body = av[1], self.seq(av[2], flags, 0)
            return lambda n: (1.0, (min(most, n) + 1) * body(n)[1])
        if op == "GROUPREF_EXISTS":
            fs = [self.seq(p, flags, follow) for p in av[1:] if p is not None]
            return lambda n: self._branch([f(n) for f in fs] + [(1.0, 1.0)], False)
        raise _TooComplex  # a part that this code does not know

    @staticmethod
    def _branch(xs: List[Tuple[float, float]], apart: bool) -> Tuple[float, float]:
        ways = [w for w, _ in xs]
        return max(ways) if apart else sum(ways), sum(s for _, s in xs) + 1

    def _repeat(self, av: Any, flags: int, follow: int) -> Steps:
        least, most, p = int(av[0]), int(av[1]), av[2]  # MAXREPEAT is larger than each text
        width = p.getwidth()[0]
        start = self.first(p, flags, 0)
        one_way = width > 0 and not start & follow
        if len(p) == 1 and p[0][0].name in _CHAR_OPS:
            def g(n: float) -> Tuple[float, float]:
                k = min(most, n)
                return 1.0 if one_way else max(1.0, k - least + 1), k + 1
            return g
        special = self.special
        again = self.seq(p, flags, start if width else start | follow)  # a round that is not the last one
        last = self.seq(p, flags, follow)
        moves = self.special == special
        size = 1 + len(p)

        def h(n: float) -> Tuple[float, float]:
            k = max(1, min(most, n // max(1, width)))
            aw, steps = again(n) if most > 1 else (1.0, 0.0)
            w, s = last(n)
            steps += s
            if aw > 1:
                rounds = aw ** (k - 1) * 2 if (k - 1) * math.log(aw) < 100 else math.inf  # at least the sum of aw ** i
                return rounds * w + 1, rounds * steps
            if moves:  # the rounds read different parts of the text: together one pass
                return w if one_way else w + k, steps + k * size
            return k * w + 1, k * steps
        return h


def _longest(steps: Callable[[int], float]) -> int:
    """The length of the longest text that needs RE_STEPS steps at most (-1: none)."""
    if steps(0) > RE_STEPS:
        return -1
    lo, hi = 0, 1 << 31
    while hi - lo > 1:
        mid = (lo + hi) // 2
        if steps(mid) <= RE_STEPS:
            lo = mid
        else:
            hi = mid
    return lo


def _re_limits(rx: Any) -> Tuple[int, int, bool]:
    """(the longest text for one search, the longest text for a match at one position, whether the pattern can
    match only at the start of the text)."""
    try:
        from re import _parser as parser  # type: ignore[attr-defined]  # Python 3.11 and newer
    except ImportError:
        import sre_parse as parser  # type: ignore[no-redef]
    p = parser.parse(rx.pattern, rx.flags)
    f = _Cost().seq(p, rx.flags, 0)
    at = p[0][1].name if len(p) and p[0][0].name == "AT" else ""
    fixed = at == "AT_BEGINNING_STRING" or (at == "AT_BEGINNING" and not rx.flags & re.MULTILINE)
    single = _longest(lambda n: f(n)[1])
    return single if fixed else _longest(lambda n: (n + 1) * f(n)[1]), single, fixed


def _re_match(text: str, cs: bool, check: Optional[Callable[[], None]] = None) -> Callable[[str], bool]:
    """A search with Python `re` that never holds the GIL for a long time. A longer text is tried position by
    position, with check() between them (it raises after a cancel)."""
    try:
        rx = re.compile(text, 0 if cs else re.IGNORECASE)
    except (re.error, OverflowError, RecursionError) as e:
        raise invalid_regex(e) from None
    try:
        whole, single, fixed = _re_limits(rx)
    except Exception:  # _TooComplex, RecursionError, or a parser that this code does not know
        whole = single = -1
        fixed = False
    if single < RE_MIN_CHARS:
        raise invalid_regex("this pattern can take too long and block the session. Use fewer or simpler repeats.")
    find = rx.match if fixed else rx.search

    def long(s: str) -> bool:
        n = len(s)
        if n > single:
            raise invalid_regex(f"this pattern can take too long on a text of {n:,} characters. Use fewer or simpler repeats.")
        end = time.monotonic() + RE_VALUE_S
        for i in range(n + 1):
            if rx.match(s, i) is not None:
                return True
            if i % 64 == 0:
                if check is not None:
                    check()
                elif time.monotonic() > end:
                    raise invalid_regex(f"this pattern takes too long on a text of {n:,} characters. Use fewer or simpler repeats.")
        return False
    return lambda s: find(s) is not None if len(s) <= whole else long(s)


def _linear_match(text: str, cs: bool) -> Optional[Callable[[List[Optional[str]]], List[bool]]]:
    """A regular expression on a list of strings (None never matches) with RE2 or Rust regex. None when the session
    loaded neither pyarrow nor polars."""
    pa, pl = pa_mod(), pl_mod()
    text = valid_text(text)
    if pa is not None:
        pc = pc_mod()

        def f(xs: List[Optional[str]]) -> List[bool]:
            return pc.match_substring_regex(pa.array(xs, pa.large_string()), text, ignore_case=not cs).fill_null(False).to_pylist()
    elif pl is not None:
        def f(xs: List[Optional[str]]) -> List[bool]:
            return pl.Series(xs, dtype=pl.Utf8).str.contains(("" if cs else "(?i)") + text).fill_null(False).to_list()
    else:
        return None
    try:
        f(["x"])
    except Exception as e:  # noqa: BLE001 - pyarrow.lib.ArrowInvalid, polars ComputeError
        raise invalid_regex(str(e).replace("Invalid regular expression: ", "")) from None

    def g(xs: List[Optional[str]]) -> List[bool]:
        try:
            return f(xs)
        except UnicodeError:  # half of a surrogate pair: these engines read UTF-8 only
            return f([None if x is None else valid_text(x) for x in xs])
    return g


def check_pattern(text: str, cs: bool) -> None:
    """Raises BAD_REQUEST when the engine for levels and Python strings refuses the pattern."""
    if _linear_match(text, cs) is None:
        _re_match(text, cs)


# ---- predicates per column ----------------------------------------------------------------------

def _text_match_py(op: str, text: str, cs: bool) -> Callable[[str], bool]:
    if op == "regex":
        return _re_match(text, cs)
    if cs:
        if op == "contains":
            return lambda s: text in s
        if op == "starts_with":
            return lambda s: s.startswith(text)
        return lambda s: s == text
    t = text.casefold()
    if op == "contains":
        return lambda s: t in s.casefold()
    if op == "starts_with":
        return lambda s: s.casefold().startswith(t)
    return lambda s: s.casefold() == t


def _level_lut(col: CatCol, match: Callable[[str], bool], missing: bool = False) -> Any:
    np = np_mod()
    lut = np.zeros(len(col.levels) + 1, bool)
    for i, s in enumerate(col.levels):
        lut[i] = match(s)
    lut[-1] = missing  # code -1
    return lut


def _regex_lut_pred(col: CatCol, text: str, cs: bool) -> Pred:
    """A regular expression on the levels. evaluate() makes the lut with the job, so that a cancel stops it."""
    lut = np_mod().zeros(len(col.levels) + 1, bool)  # the last slot: code -1
    linear = _linear_match(text, cs)
    if linear is None:
        _re_match(text, cs)  # an incorrect pattern fails here

    def prepare(job: Job) -> None:
        m = _re_match(text, cs, job.check) if linear is None else None
        for a, b in spans(len(col.levels), 16 if m else MATCH_BLOCK):
            job.check()
            lut[a:b] = [m(s) for s in col.levels[a:b]] if m else linear(col.levels[a:b])  # type: ignore[misc]
    p = _lut_pred(col, lut)
    p.prepare = prepare  # type: ignore[attr-defined]
    return p


def _lut_pred(col: CatCol, lut: Any) -> Pred:
    """lut[code], where code -1 (missing) reads the last slot (measured: 25 ms, against 233 ms for np.isin)."""
    def p(idx: Any) -> Any:
        return lut[col.values[idx]]
    return p


def _arrow_text(op: str, text: str, cs: bool) -> Callable[[Any], Any]:
    """A pyarrow.compute call for one Arrow slice -> bool numpy array (null -> False)."""
    pc = pc_mod()
    if op == "contains":
        f = lambda x: pc.match_substring(x, text, ignore_case=not cs)  # noqa: E731
    elif op == "starts_with":
        f = lambda x: pc.starts_with(x, text, ignore_case=not cs)  # noqa: E731
    elif op == "equals":
        if cs:
            f = lambda x: pc.equal(x, text)  # noqa: E731
        else:
            pat = "^" + re.escape(text) + "$"
            f = lambda x: pc.match_substring_regex(x, pat, ignore_case=True)  # noqa: E731
    else:
        f = lambda x: pc.match_substring_regex(x, text, ignore_case=not cs)  # noqa: E731
    return lambda x: f(x).fill_null(False).to_numpy(zero_copy_only=False)


def _polars_text(op: str, text: str, cs: bool) -> Callable[[Any], Any]:
    pl = pl_mod()
    flags = "" if cs else "(?i)"
    if op == "contains":
        f = (lambda s: s.str.contains(text, literal=True)) if cs else (lambda s: s.str.contains(flags + re.escape(text)))
    elif op == "starts_with":
        f = (lambda s: s.str.starts_with(text)) if cs else (lambda s: s.str.contains(flags + "^" + re.escape(text)))
    elif op == "equals":
        f = (lambda s: s == text) if cs else (lambda s: s.str.contains(flags + "^" + re.escape(text) + "$"))
    else:
        f = lambda s: s.str.contains(flags + text)  # noqa: E731

    def g(s: Any) -> Any:
        if not isinstance(s.dtype, pl.String) and str(s.dtype) not in ("String", "Utf8"):
            s = s.cast(pl.String)
        return f(s).fill_null(False).to_numpy()
    return g


class Plan:
    """The compiled filters and search: the engine evaluates `preds` for each chunk of rows and combines them with
    AND. `anyof` (the search) is combined with OR, then with AND."""

    def __init__(self) -> None:
        self.preds: List[Pred] = []
        self.anyof: Optional[List[Pred]] = None
        self.uses_arrow = False

    @property
    def empty(self) -> bool:
        return not self.preds and self.anyof is None


def _missing_pred(col: ECol, want_missing: bool) -> Pred:
    np = np_mod()
    if isinstance(col, NumCol):
        def p(idx: Any) -> Any:
            m = col.missing(idx)
            n = len(col.values[idx]) if not isinstance(idx, slice) else idx.stop - idx.start
            if m is None:
                m = np.zeros(n, bool)
            return m if want_missing else ~m
        return p
    if isinstance(col, ArrowStr):
        def p(idx: Any) -> Any:
            v = col.read(idx, lambda x: x.is_valid().to_numpy(zero_copy_only=False))
            return ~v if want_missing else v
        return p
    if isinstance(col, PolarsStr):
        def p(idx: Any) -> Any:
            s = col.s.slice(idx.start, idx.stop - idx.start) if isinstance(idx, slice) else col.s.gather(idx)
            return (s.is_null() if want_missing else s.is_not_null()).to_numpy()
        return p
    if isinstance(col, ObjStr):
        from ..adapters._common import is_missing
        vals = col.values

        def p(idx: Any) -> Any:
            xs = vals[idx]
            return np.fromiter((is_missing(x) == want_missing for x in xs), bool, len(xs))
        return p
    raise ProtoError("UNSUPPORTED", "This column can't be filtered.")


def compile_plan(cols: Dict[int, ECol], filters: List[Dict[str, Any]], search: Optional[Dict[str, Any]],
                 search_cols: Dict[int, ECol]) -> Plan:
    """Compiles a validated filter set for numpy columns. `cols` holds the filtered columns (strings
    already as ArrowStr, PolarsStr or ObjStr). `search_cols` holds all searchable columns."""
    np = np_mod()
    plan = Plan()
    for f in filters:
        col = cols[f["col"]]
        op = f["op"]
        info = col.info
        lt = info.get("logical_type")
        if op in ("is_missing", "not_missing"):
            plan.preds.append(_missing_pred(col, op == "is_missing"))
        elif op in ("is_true", "is_false"):
            want = op == "is_true"
            assert isinstance(col, NumCol)

            def p(idx: Any, col: NumCol = col, want: bool = want) -> Any:
                v = col.values[idx].astype(bool, copy=False)
                r = v if want else ~v
                m = col.missing(idx)
                return r & ~m if m is not None else r
            plan.preds.append(p)
        elif op == "range":
            plan.preds.append(_range_pred(col, f))
        elif op == "in":
            plan.preds.append(_in_pred(col, f))
        else:
            plan.preds.append(_text_pred(col, op, f["text"], f.get("case_sensitive") is True))
        if isinstance(col, (ArrowStr,)):
            plan.uses_arrow = True
    if search and search.get("text"):
        plan.anyof = _search_preds(search_cols, search["text"], search.get("case_sensitive") is True)
    return plan


def _range_pred(col: ECol, f: Dict[str, Any]) -> Pred:
    np = np_mod()
    assert isinstance(col, NumCol)
    lo = parse_number(f.get("min")) if f.get("min") is not None else None
    hi = parse_number(f.get("max")) if f.get("max") is not None else None
    v = col.values
    kind = v.dtype.kind
    if kind in "iu":
        info = np.iinfo(v.dtype)
        # Integer columns: round float bounds inward, and limit them to the dtype (no overflow in comparisons).
        empty = (lo is not None and lo > info.max) or (hi is not None and hi < info.min)
        lo = None if empty or lo is None or lo <= info.min else math.ceil(lo)
        hi = None if empty or hi is None or hi >= info.max else math.floor(hi)
    else:
        empty = False
        lo = None if lo is None else _float_bound(v.dtype, _to_float(lo), True)
        hi = None if hi is None else _float_bound(v.dtype, _to_float(hi), False)
    with_missing = f.get("include_missing") is True

    def p(idx: Any) -> Any:
        x = v[idx]
        if empty:
            r = np.zeros(len(x), bool)
        else:
            r = x == x if kind == "f" else np.ones(len(x), bool)  # NaN never matches, also without bounds
            if lo is not None:
                r &= x >= lo
            if hi is not None:
                r &= x <= hi
        m = col.missing(idx)
        if m is not None:
            r = (r | m) if with_missing else (r & ~m)
        return r
    return p


def _in_pred(col: ECol, f: Dict[str, Any]) -> Pred:
    np = np_mod()
    values = f["values"]
    with_missing = any(x is None for x in values)
    if isinstance(col, CatCol):
        want = set(x for x in values if isinstance(x, str))
        return _lut_pred(col, _level_lut(col, lambda s: s in want, with_missing))
    if isinstance(col, NumCol):
        v = col.values
        if v.dtype.kind == "b":
            wt, wf = True in [x for x in values if type(x) is bool], False in [x for x in values if type(x) is bool]

            def pb(idx: Any) -> Any:
                x = v[idx].astype(bool, copy=False)
                r = (x & wt) | (~x & wf)
                m = col.missing(idx)
                return (r | m) if (m is not None and with_missing) else (r & ~m if m is not None else r)
            return pb
        nums = [parse_number(x) for x in values if x is not None]
        nums = [x for x in nums if x is not None]
        if v.dtype.kind in "iu":
            info = np.iinfo(v.dtype)
            wanted = np.array(sorted({int(x) for x in nums if (isinstance(x, int) or (isinstance(x, float) and x.is_integer())) and info.min <= x <= info.max}), dtype=v.dtype)
        else:
            wanted = np.array([_to_float(x) for x in nums], dtype=np.float64)

        def p(idx: Any) -> Any:
            x = v[idx]
            r = np.isin(x, wanted) if len(wanted) else np.zeros(len(x), bool)
            m = col.missing(idx)
            if m is not None:
                r = (r | m) if with_missing else (r & ~m)
            return r
        return p
    strs = [x for x in values if isinstance(x, str)]
    if isinstance(col, ArrowStr):
        pa, pc = pa_mod(), pc_mod()
        vs = pa.array(strs, type=col.arr.type)

        def pa_(x: Any) -> Any:
            r = pc.is_in(x, value_set=vs, skip_nulls=True).fill_null(False).to_numpy(zero_copy_only=False)
            if with_missing and x.null_count:
                r |= ~x.is_valid().to_numpy(zero_copy_only=False)
            return r
        return _arrow_pred(col, pa_)
    if isinstance(col, PolarsStr):
        pl = pl_mod()

        def pp(s: Any) -> Any:
            if str(s.dtype) not in ("String", "Utf8"):
                s = s.cast(pl.String)
            r = s.is_in(strs).fill_null(False).to_numpy()
            if with_missing:
                r |= s.is_null().to_numpy()
            return r
        return _polars_pred(col, pp)
    raise ProtoError("UNSUPPORTED", "This column can't be filtered.")


def _text_pred(col: ECol, op: str, text: str, cs: bool) -> Pred:
    if isinstance(col, CatCol):
        return _regex_lut_pred(col, text, cs) if op == "regex" else _lut_pred(col, _level_lut(col, _text_match_py(op, text, cs)))
    if isinstance(col, ArrowStr):
        return _arrow_pred(col, _arrow_text(op, text, cs))
    if isinstance(col, PolarsStr):
        return _polars_pred(col, _polars_text(op, text, cs))
    if isinstance(col, ObjStr):
        np = np_mod()
        m = _text_match_py(op, text, cs)
        vals = col.values

        def p(idx: Any) -> Any:
            xs = vals[idx]
            return np.fromiter((type(x) is str and m(x) for x in xs), bool, len(xs))
        p.slow = True  # type: ignore[attr-defined]  # Python row by row: small chunks, so that a cancel stays fast
        return p
    raise ProtoError("UNSUPPORTED", "This column can't be filtered.")


def _arrow_pred(col: ArrowStr, f: Callable[[Any], Any]) -> Pred:
    def p(idx: Any) -> Any:
        return col.read(idx, f)
    p.arrow = True  # type: ignore[attr-defined]
    return p


def _polars_pred(col: PolarsStr, f: Callable[[Any], Any]) -> Pred:
    def p(idx: Any) -> Any:
        s = col.s.slice(idx.start, idx.stop - idx.start) if isinstance(idx, slice) else col.s.gather(idx)
        return f(s)
    p.whole = True  # type: ignore[attr-defined]
    return p


def _search_preds(cols: Dict[int, ECol], text: str, cs: bool) -> List[Pred]:
    np = np_mod()
    out: List[Pred] = []
    num = parse_number_query(text)
    day = parse_date_query(text)
    for c, col in sorted(cols.items()):
        lt = col.info.get("logical_type")
        if lt in ("string", "categorical"):
            out.append(_text_pred(col, "contains", text, cs))
        elif num is not None and lt in INT_TYPES and isinstance(col, NumCol):
            if num.int is None:
                continue
            v = col.values
            ii = np.iinfo(v.dtype)
            if not ii.min <= num.int <= ii.max:
                continue
            want = num.int
            out.append(lambda idx, v=v, want=want, col=col: _and_present(col, idx, v[idx] == want))
        elif num is not None and lt in FLOAT_TYPES and isinstance(col, NumCol):
            # `< hi` is the same as below the first value of the dtype that is not below hi
            lo, hi = (_float_bound(col.values.dtype, x, True) for x in (num.q - num.half, num.q + num.half))
            out.append(lambda idx, v=col.values, lo=lo, hi=hi, col=col: _and_present(col, idx, (v[idx] >= lo) & (v[idx] < hi)))
        elif day is not None and lt == "date" and isinstance(col, NumCol):
            out.append(lambda idx, v=col.values, day=day, col=col: _and_present(col, idx, v[idx] == day))
        elif day is not None and lt == "datetime" and isinstance(col, NumCol):
            per = PER_SECOND.get(col.info.get("unit") or "ns", 10 ** 9)
            a, b = local_midnight(day, col.info.get("tz")), local_midnight(day + 1, col.info.get("tz"))
            if a is None or b is None:
                continue
            out.append(lambda idx, v=col.values, s=a * per, e=b * per, col=col: _and_present(col, idx, (v[idx] >= s) & (v[idx] < e)))
    return out


def _and_present(col: NumCol, idx: Any, r: Any) -> Any:
    m = col.missing(idx)
    return r & ~m if m is not None else r


# ---- evaluation ----------------------------------------------------------------------------------

def evaluate(job: Job, plan: Plan, n: int, rows: Any = None, phase: str = "filter") -> Tuple[Any, int]:
    """(bit mask over all n rows, count of the rows that pass). With `rows` (a narrower filter), the engine
    evaluates only those rows (ascending row numbers). The other rows do not pass."""
    np = np_mod()
    mask = np.zeros((n + 7) >> 3, np.uint8)
    m = n if rows is None else len(rows)
    allp = plan.preds + (plan.anyof or [])
    for p in allp:
        if hasattr(p, "prepare"):
            p.prepare(job)
    whole = any(getattr(p, "whole", False) for p in allp)
    arrowish = any(getattr(p, "arrow", False) for p in allp)
    slow = any(getattr(p, "slow", False) for p in allp)
    # polars runs on its own threads: one call for each filter over all rows. Arrow on slices of 2M rows.
    # Python row by row in small chunks.
    size = 64 if slow else m if whole else (ARROW_SLICE if arrowish else CHUNK * 4)
    size = max(8, (size + 7) & ~7)

    def one(span: Tuple[int, int]) -> int:
        a, b = span
        idx = slice(a, b) if rows is None else rows[a:b]
        r: Any = None
        for p in plan.preds:
            x = p(idx)
            r = x if r is None else (r & x)
            if not r.any():
                break
        if plan.anyof is not None and (r is None or r.any()):
            s = None
            for p in plan.anyof:
                x = p(idx)
                s = x if s is None else (s | x)
            if s is None:
                s = np.zeros(b - a, bool)
            r = s if r is None else (r & s)
        if r is None:
            r = np.ones(b - a, bool)
        if rows is None:
            mask[a >> 3:(b + 7) >> 3] = np.packbits(r, bitorder="little")
        else:
            hit = np.asarray(idx)[r]
            np.bitwise_or.at(mask, hit >> 3, (np.uint8(1) << (hit & 7).astype(np.uint8)))
        return int(r.sum())

    if rows is not None:
        # A narrower filter writes bits of random bytes: the ascending rows and the byte-aligned spans make sure
        # that only one task at a time writes to each byte range
        spans_ = _aligned_spans(rows, size)
    else:
        spans_ = spans(m, size)
    counts = job.map(one, spans_, phase, m, lambda s: s[1] - s[0])
    return mask, int(sum(counts))


def _aligned_spans(rows: Any, size: int) -> List[Tuple[int, int]]:
    """The spans of `rows` (ascending), cut where the byte of the mask changes, so that no two tasks share a byte."""
    np = np_mod()
    out = []
    m = len(rows)
    a = 0
    while a < m:
        b = min(m, a + size)
        while b < m and (int(rows[b]) >> 3) == (int(rows[b - 1]) >> 3):
            b += 1
        out.append((a, b))
        a = b
    return out


def mask_bits(mask: Any, rows: Any) -> Any:
    """The bit of the mask for each row number in `rows`."""
    np = np_mod()
    r = np.asarray(rows)
    return ((mask[r >> 3] >> (r & 7).astype(np.uint8)) & 1).astype(bool)


def visible_rows(job: Job, mask: Any, count: int, perm: Any, n: int) -> Any:
    """The rows that pass, in sort order (perm) or in row order: int32 (int64 above 2^31 rows)."""
    np = np_mod()
    dt = np.int32 if n < 2 ** 31 else np.int64
    out = np.empty(count, dt)
    if perm is None:
        def part(span: Tuple[int, int]) -> Any:
            a, b = span
            bits = np.unpackbits(mask[a >> 3:(b + 7) >> 3], bitorder="little")[: b - a].astype(bool)
            return (np.flatnonzero(bits) + a).astype(dt)
        parts = job.map(part, spans(n, CHUNK * 8))
    else:
        def part(span: Tuple[int, int]) -> Any:
            a, b = span
            p = perm[a:b]
            return p[mask_bits(mask, p)].astype(dt, copy=False)
        parts = job.map(part, spans(len(perm), CHUNK * 8))
    o = 0
    for p in parts:
        out[o:o + len(p)] = p
        o += len(p)
    return out


def rows_of_mask(job: Job, mask: Any, count: int, n: int) -> Any:
    """The rows that pass, ascending."""
    return visible_rows(job, mask, count, None, n)


# ---- narrower filters -------------------------------------------------------------------------------

def narrows(old_f: List[Dict[str, Any]], old_s: Optional[Dict[str, Any]], new_f: List[Dict[str, Any]], new_s: Optional[Dict[str, Any]]) -> bool:
    """True when the new filter set can only remove rows that the old set kept. Then the engine evaluates it
    only over the current visible rows. A longer search text finds fewer strings, but not fewer numbers or
    dates, which match by value ("31" finds the number 31, "3" does not)."""
    if not old_f and not (old_s and old_s.get("text")):
        return False
    ot = (old_s or {}).get("text") or ""
    nt = (new_s or {}).get("text") or ""
    if ot:
        if (old_s or {}).get("case_sensitive") is True and (new_s or {}).get("case_sensitive") is not True:
            return False  # the matches without case are a superset of the matches with case
        if ot not in nt:
            return False
        values = _value_query(nt)
        if values != (None, None) and values != _value_query(ot):
            return False
    for f in old_f:
        if not any(_tighter(g, f) for g in new_f):
            return False
    return True


def _value_query(text: str) -> Tuple[Any, Any]:
    """What a search text finds in the columns that match by value (numbers and dates), from the parsers of the
    search. (None, None) when it finds only text."""
    num = parse_number_query(text)
    return None if num is None else (num.q, num.int, num.half), parse_date_query(text)


def _tighter(g: Dict[str, Any], f: Dict[str, Any]) -> bool:
    if g.get("col") != f.get("col"):
        return False
    if repr(g) == repr(f):  # not ==: in Python, 0 == False, but they are different values for a filter
        return True
    op = f.get("op")
    if g.get("op") != op:
        return False
    if op == "range":
        if f.get("include_missing") is not True and g.get("include_missing") is True:
            return False
        flo, fhi = parse_number(f["min"]) if f.get("min") is not None else None, parse_number(f["max"]) if f.get("max") is not None else None
        glo, ghi = parse_number(g["min"]) if g.get("min") is not None else None, parse_number(g["max"]) if g.get("max") is not None else None
        if flo is not None and (glo is None or glo < flo):
            return False
        if fhi is not None and (ghi is None or ghi > fhi):
            return False
        return True
    if op in ("contains", "starts_with"):
        if (f.get("case_sensitive") is True) != (g.get("case_sensitive") is True):
            return False
        a, b = f.get("text", ""), g.get("text", "")
        return (a in b) if op == "contains" else b.startswith(a)
    if op == "in":
        try:
            return set(map(repr, g.get("values", []))) <= set(map(repr, f.get("values", [])))
        except BaseException:
            return False
    return False


# ---- without numpy ---------------------------------------------------------------------------------

def _regex_pred_py(col: PyCol, text: str, cs: bool, check: Optional[Callable[[], None]]) -> Callable[[int], bool]:
    """A regular expression on a PyCol. The matches are made when a row needs them: a block of strings with a linear
    engine, or one string or level with `re`."""
    vals = col.values
    levels = col.levels or [] if col.info.get("logical_type") == "categorical" else None
    texts = vals if levels is None else levels
    linear = _linear_match(text, cs)
    if linear is None:
        m = _re_match(text, cs, check)
        if levels is None:
            return lambda r: vals[r] is not None and m(vals[r])
        size, match = 1, lambda xs: [m(x) for x in xs]
    else:
        size, match = MATCH_BLOCK, linear
    done: Dict[int, List[bool]] = {}

    def p(r: int) -> bool:
        i = r if levels is None else vals[r]
        if i is None:
            return False
        b = i // size
        hit = done.get(b)
        if hit is None:
            if levels is None:
                done.clear()  # the rows come in order: one block is sufficient
            hit = done[b] = match(texts[b * size:(b + 1) * size])
        return hit[i % size]
    return p


def py_predicate(cols: Dict[int, PyCol], filters: List[Dict[str, Any]], search: Optional[Dict[str, Any]], search_cols: Dict[int, PyCol],
                 check: Optional[Callable[[], None]] = None) -> Callable[[int], bool]:
    """The same behavior for PyCol columns, one row at a time. A long match calls check(), which can raise."""
    preds: List[Callable[[int], bool]] = []
    for f in filters:
        col = cols[f["col"]]
        vals = col.values
        op = f["op"]
        lt = col.info.get("logical_type")
        if op == "is_missing":
            preds.append(lambda r, vals=vals: vals[r] is None)
        elif op == "not_missing":
            preds.append(lambda r, vals=vals: vals[r] is not None)
        elif op in ("is_true", "is_false"):
            want = op == "is_true"
            preds.append(lambda r, vals=vals, want=want: vals[r] is not None and bool(vals[r]) == want)
        elif op == "regex":
            preds.append(_regex_pred_py(col, f["text"], f.get("case_sensitive") is True, check))
        elif op == "range":
            lo = parse_number(f.get("min")) if f.get("min") is not None else None
            hi = parse_number(f.get("max")) if f.get("max") is not None else None
            if lt in FLOAT_TYPES:
                lo, hi = (None if x is None else _to_float(x) for x in (lo, hi))
            wm = f.get("include_missing") is True

            def pr(r: int, vals: Any = vals, lo: Any = lo, hi: Any = hi, wm: bool = wm) -> bool:
                v = vals[r]
                if v is None:
                    return wm
                if v != v:
                    return False
                return (lo is None or v >= lo) and (hi is None or v <= hi)
            preds.append(pr)
        elif op == "in":
            values = f["values"]
            wm = any(x is None for x in values)
            if lt == "categorical":
                lv = col.levels or []
                want = set(x for x in values if isinstance(x, str))
                ok = [s in want for s in lv]
                preds.append(lambda r, vals=vals, ok=ok, wm=wm: wm if vals[r] is None else ok[vals[r]])
            elif lt == "string":
                want = set(x for x in values if isinstance(x, str))
                preds.append(lambda r, vals=vals, want=want, wm=wm: wm if vals[r] is None else vals[r] in want)
            elif lt == "bool":
                want = set(x for x in values if type(x) is bool)
                preds.append(lambda r, vals=vals, want=want, wm=wm: wm if vals[r] is None else bool(vals[r]) in want)
            else:
                nums = [parse_number(x) for x in values if x is not None]
                want = set(_to_float(x) if lt in FLOAT_TYPES else x for x in nums if x is not None)
                preds.append(lambda r, vals=vals, want=want, wm=wm: wm if vals[r] is None else (vals[r] in want))
        else:
            m = _text_match_py(op, f["text"], f.get("case_sensitive") is True)
            if lt == "categorical":
                ok = [m(s) for s in (col.levels or [])]
                preds.append(lambda r, vals=vals, ok=ok: vals[r] is not None and ok[vals[r]])
            else:
                preds.append(lambda r, vals=vals, m=m: vals[r] is not None and m(vals[r]))
    if search and search.get("text"):
        text = search["text"]
        cs = search.get("case_sensitive") is True
        num = parse_number_query(text)
        day = parse_date_query(text)
        alts: List[Callable[[int], bool]] = []
        for c, col in sorted(search_cols.items()):
            vals = col.values
            lt = col.info.get("logical_type")
            if lt == "string":
                m = _text_match_py("contains", text, cs)
                alts.append(lambda r, vals=vals, m=m: vals[r] is not None and m(vals[r]))
            elif lt == "categorical":
                m = _text_match_py("contains", text, cs)
                ok = [m(s) for s in (col.levels or [])]
                alts.append(lambda r, vals=vals, ok=ok: vals[r] is not None and ok[vals[r]])
            elif num is not None and lt in INT_TYPES:
                if num.int is not None:
                    alts.append(lambda r, vals=vals, w=num.int: vals[r] is not None and vals[r] == w)
            elif num is not None and lt in FLOAT_TYPES:
                lo, hi = num.q - num.half, num.q + num.half
                alts.append(lambda r, vals=vals, lo=lo, hi=hi: vals[r] is not None and lo <= vals[r] < hi)
            elif day is not None and lt == "date":
                alts.append(lambda r, vals=vals, d=day: vals[r] == d)
            elif day is not None and lt == "datetime":
                per = PER_SECOND.get(col.info.get("unit") or "ns", 10 ** 9)
                a, b = local_midnight(day, col.info.get("tz")), local_midnight(day + 1, col.info.get("tz"))
                if a is not None and b is not None:
                    alts.append(lambda r, vals=vals, s=a * per, e=b * per: vals[r] is not None and s <= vals[r] < e)
        preds.append(lambda r: any(a(r) for a in alts))
    return lambda r: all(p(r) for p in preds)
