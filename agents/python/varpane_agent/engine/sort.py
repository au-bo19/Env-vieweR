"""Sorts.

The order, the same in all agents:
- ascending by value. `desc` reverses only the values. Ties keep their row order in both directions.
- NaN comes after all numbers, then missing values (`nulls_last`). `nulls_last: false` puts missing values
  first, then NaN.
- -0.0 is equal to 0.0. Strings sort by UTF-8 bytes (code points). false comes before true. Categoricals sort by code.
- more than one key: lexicographic. The next key refines the tie runs of a key.

Numbers: a parallel sample sort over the live numpy buffer. Splitters come from a sample. One threaded pass stores the
bucket of each row (1 byte below 127 splitters, else 2). A scatter pass writes the row numbers into an int32 result,
bucket by bucket. Then the engine sorts each range bucket separately (unstable. Only the buckets with ties become
stable: a dense rank packed with the position, then a second unstable sort). The engine stores the bucket of each row,
so the result is a permutation even if values change in the meantime. A descending sort sorts transformed keys (-x for
floats, ~x for integers and booleans), so that ties stay in row order.
"""
from __future__ import annotations

from typing import Any, Callable, List, Optional, Sequence, Tuple

from ..errors import ProtoError
from .columns import ArrowStr, CatCol, ECol, NumCol, ObjStr, PolarsStr, PyCol, np_mod, unsortable
from .jobs import Job, spans

CHUNK = 1 << 16          # rows for each work item (measured: larger chunks multiplied the temporary arrays)
SMALL = 1 << 12          # below this, one numpy call
BIG_RUN = 1 << 16        # the parallel sort refines tie runs above this size


class Spec:
    """One sort key: the engine column, the direction, and the position of missing values."""
    __slots__ = ("col", "desc", "nulls_last")

    def __init__(self, col: ECol, desc: bool, nulls_last: bool) -> None:
        self.col = col
        self.desc = desc
        self.nulls_last = nulls_last


# ---- keys --------------------------------------------------------------------------------------------

def key_fn(col: NumCol, desc: bool) -> Callable[[Any], Any]:
    """The key values for rows idx (a slice or an index array) of a numeric column. A descending sort
    transforms them, so that an ascending sort gives the descending order (ties keep their row order)."""
    np = np_mod()
    v = col.values
    k = v.dtype.kind
    if not desc:
        if k == "b":
            return lambda idx: v[idx].view(np.uint8)
        return lambda idx: v[idx]
    if k == "f":
        return lambda idx: np.negative(v[idx])
    if k == "b":
        return lambda idx: np.logical_not(v[idx]).view(np.uint8)
    return lambda idx: np.invert(v[idx])


def split_classes(job: Job, col: NumCol, rows: Any = None) -> Tuple[Any, Any, Any]:
    """(value rows, NaN rows, missing rows), each int32 in row order (or in the order of `rows`). Value rows
    is None when all rows are values and `rows` is None (no copy)."""
    np = np_mod()
    n = col.n if rows is None else len(rows)
    flt = col.values.dtype.kind == "f"
    if not col.has_missing_info and not flt:
        return (None if rows is None else rows), np.zeros(0, np.int32), np.zeros(0, np.int32)

    def one(span: Tuple[int, int]) -> Tuple[Any, Any, Any]:
        a, b = span
        idx = slice(a, b) if rows is None else rows[a:b]
        miss = col.missing(idx)
        nan = np.isnan(col.values[idx]) if flt else None
        if nan is not None and miss is not None:
            nan &= ~miss
        bad = miss if nan is None else (nan if miss is None else (miss | nan))
        base = np.arange(a, b, dtype=np.int32) if rows is None else np.asarray(rows[a:b], dtype=np.int32)
        if bad is None or not bad.any():
            return base, None, None
        return base[~bad], (base[nan] if nan is not None and nan.any() else None), (base[miss] if miss is not None and miss.any() else None)

    parts = job.map(one, spans(n, CHUNK * 4))
    if rows is None and all(p[1] is None and p[2] is None for p in parts):
        return None, np.zeros(0, np.int32), np.zeros(0, np.int32)
    cat = lambda xs: np.concatenate(xs) if xs else np.zeros(0, np.int32)  # noqa: E731
    vals = cat([p[0] for p in parts])
    nans = cat([p[1] for p in parts if p[1] is not None])
    miss = cat([p[2] for p in parts if p[2] is not None])
    return vals, nans, miss


# ---- the sample sort ------------------------------------------------------------------------------

NO_RUNS = None


def _no_runs() -> Any:
    return np_mod().zeros((0, 2), np_mod().int64)


def _splitters(kf: Callable[[Any], Any], n: int, rows: Any, nspl: int) -> Any:
    np = np_mod()
    rng = np.random.default_rng(12345)
    pick = rng.integers(0, n, min(n, nspl * 32))
    s = kf(rows[pick]) if rows is not None else kf(pick)
    s = np.unique(s)
    if len(s) > nspl:
        s = s[np.linspace(0, len(s) - 1, nspl + 2).astype(np.int64)[1:-1]]
        s = np.unique(s)
    return s


def _bucket_ids(k: Any, spl: Any) -> Any:
    """2i for spl[i-1] < k < spl[i], 2i+1 for k == spl[i], 2m above the last splitter."""
    np = np_mod()
    m = len(spl)
    i = np.searchsorted(spl, k, side="left")
    b = (2 * i).astype(np.uint8 if m <= 126 else np.uint16)
    inb = i < m
    eq = np.zeros(len(k), bool)
    eq[inb] = spl[i[inb]] == k[inb]
    b += eq
    return b


def dense_rank(k: Any, o: Any = None, ks: Any = None) -> Any:
    np = np_mod()
    if o is None:
        o = np.argsort(k)
        ks = k[o]
    new = np.empty(len(k), bool)
    new[:1] = True
    np.not_equal(ks[1:], ks[:-1], out=new[1:])
    rank = np.empty(len(k), np.uint64)
    rank[o] = np.cumsum(new, dtype=np.uint64) - np.uint64(1)
    return rank


def stable_order(k: Any, o: Any = None, ks: Any = None) -> Any:
    """A stable argsort with two unstable sorts: a dense rank packed with the position (len(k) < 2**32)."""
    np = np_mod()
    rank = dense_rank(k, o, ks)
    packed = (rank << np.uint64(32)) | np.arange(len(k), dtype=np.uint64)
    return np.argsort(packed)


def tie_runs(tie: Any) -> Any:
    """[start, end) of each run of equal sorted keys. tie[i] means key[i] == key[i + 1]."""
    np = np_mod()
    if not tie.any():
        return _no_runs()
    starts = np.flatnonzero(np.concatenate(([tie[0]], tie[1:] & ~tie[:-1])))
    ends = np.flatnonzero(np.concatenate((tie[:-1] & ~tie[1:], [tie[-1]]))) + 2
    return np.stack((starts, ends), axis=1).astype(np.int64)


def sample_argsort(job: Job, kf: Callable[[Any], Any], n: int, rows: Any = None, want_runs: bool = False,
                   on_ties: Optional[Callable[[Any, Any], Any]] = None, phase: str = "sort",
                   bucket_threads: Optional[int] = None) -> Tuple[Any, Any]:
    """A stable ascending argsort by kf, as int32 row numbers (the rows of `rows`, in that order for ties.
    The default is 0..n-1). Returns (perm, runs), where runs are [start, end) slices of perm whose keys are
    equal (when want_runs is true). The task of each bucket calls on_ties(out, runs) instead."""
    np = np_mod()
    out = np.empty(n, np.int32)
    if n == 0:
        return out, _no_runs()
    if n <= SMALL:
        idx = rows if rows is not None else np.arange(n, dtype=np.int32)
        k = kf(idx)
        o = np.argsort(k, kind="stable")
        out[:] = np.asarray(idx)[o]
        if not (want_runs or on_ties):
            return out, _no_runs()
        ks = k[o]
        runs = tie_runs(ks[1:] == ks[:-1])
        if on_ties is not None and len(runs):
            return out, on_ties(out, runs)
        return out, runs
    nspl = int(min(30000, max(126, n >> 16)))
    spl = _splitters(kf, n, rows, nspl)
    m = len(spl)
    nb = 2 * m + 2
    work = spans(n, CHUNK)

    def ids(span: Tuple[int, int]) -> Tuple[Any, Any]:
        lo, hi = span
        k = kf(rows[lo:hi]) if rows is not None else kf(slice(lo, hi))
        b = _bucket_ids(k, spl)
        return b, np.bincount(b, minlength=nb)

    parts: List[Any] = job.map(ids, work, phase, n, lambda s: s[1] - s[0])
    counts = np.array([c for _, c in parts], dtype=np.int64)
    total = counts.sum(axis=0)
    bstart = np.concatenate(([0], np.cumsum(total)[:-1]))
    dest = bstart[None, :] + np.cumsum(counts, axis=0) - counts

    def scatter(ci: int) -> None:
        lo, hi = work[ci]
        b, _ = parts[ci]
        o = np.argsort(b, kind="stable")
        bs = b[o]
        src = (np.asarray(rows[lo:hi])[o] if rows is not None else (o + lo)).astype(np.int32, copy=False)
        cnt = counts[ci]
        first = np.concatenate(([0], np.cumsum(cnt)[:-1]))
        pos = dest[ci][bs] + (np.arange(len(bs)) - first[bs])
        out[pos] = src
        parts[ci] = None

    job.map(scatter, list(range(len(work))))

    def sort_bucket(bi: int) -> Any:
        s, e = int(bstart[bi]), int(bstart[bi] + total[bi])
        if e - s < 2:
            return _no_runs()
        if bi % 2 == 1:  # an equal-key bucket: already in tie order
            runs = np.array([[s, e]], np.int64)
        else:
            sub = out[s:e]
            k = kf(sub)
            o = np.argsort(k, kind="quicksort")
            ks = k[o]
            tie = ks[1:] == ks[:-1]
            if tie.any():
                o = stable_order(k, o, ks)
            out[s:e] = sub[o]
            if not (want_runs or on_ties) or not tie.any():
                return _no_runs()
            runs = tie_runs(tie) + s
        if on_ties is not None:
            return on_ties(out, runs)
        return runs if want_runs else _no_runs()

    r = [x for x in job.map(sort_bucket, list(range(nb)), phase, n, lambda bi: int(total[bi]), bucket_threads) if x is not None and len(x)]
    return out, (np.concatenate(r) if r else _no_runs())


# ---- one key ---------------------------------------------------------------------------------------

def _num_order(job: Job, sp: Spec, rows: Any, want_runs: bool) -> Tuple[Any, Any, Any, Any]:
    """(sorted value rows, their tie runs, NaN rows, missing rows) for a numeric key."""
    col = sp.col
    assert isinstance(col, NumCol)
    vals, nans, miss = split_classes(job, col, rows)
    kf = key_fn(col, sp.desc)
    if vals is None:
        perm, runs = sample_argsort(job, kf, col.n, None, want_runs)
    else:
        perm, runs = sample_argsort(job, kf, len(vals), vals, want_runs)
    return perm, runs, nans, miss


def _assemble(sp: Spec, perm: Any, runs: Any, nans: Any, miss: Any) -> Tuple[Any, List[Tuple[int, int]]]:
    """Joins the class groups in their order. Returns (rows, tie regions to refine)."""
    np = np_mod()
    groups = [perm, nans, miss] if sp.nulls_last else [miss, nans, perm]
    out = np.concatenate([g for g in groups if g is not None and len(g)]) if any(g is not None and len(g) for g in groups) else np.zeros(0, np.int32)
    regions: List[Tuple[int, int]] = []
    off = 0
    for g in groups:
        if g is None:
            continue
        if g is perm:
            if runs is not None and len(runs):
                regions.extend((int(a) + off, int(b) + off) for a, b in runs.tolist())
        elif len(g) > 1:
            regions.append((off, off + len(g)))
        off += len(g)
    return out, regions


def order(job: Job, specs: Sequence[Spec], rows: Any = None, convert: Optional[Callable[[ECol], ECol]] = None) -> Any:
    """The rows (all rows by default) in the order of the keys, as int32."""
    np = np_mod()
    sp = specs[0]
    rest = specs[1:]
    col = sp.col
    if convert is not None:
        col = convert(col)
        sp = Spec(col, sp.desc, sp.nulls_last)
    want = len(rest) > 0
    if isinstance(col, NumCol):
        perm, runs, nans, miss = _num_order(job, sp, rows, want)
        out, regions = _assemble(sp, perm, runs, nans, miss)
    elif isinstance(col, ArrowStr):
        from .strings import string_order
        perm, runs, miss = string_order(job, col, sp.desc, rows, want)
        out, regions = _assemble(sp, perm, runs, None, miss)
    elif isinstance(col, PolarsStr):
        out, regions = _polars_order(sp, rows, want)
    elif isinstance(col, ObjStr):
        raise ProtoError("INTERNAL", "object strings must be converted first")
    else:
        raise unsortable(col.info)
    if rest and regions:
        refine(job, out, regions, rest, convert)
    return out


def refine(job: Job, out: Any, regions: List[Tuple[int, int]], rest: Sequence[Spec], convert: Any) -> None:
    """Sorts each tie region of `out` by the next keys, in place. Large regions use the parallel sort.
    Small regions get one pass each, in parallel batches."""
    big = [(a, b) for a, b in regions if b - a > BIG_RUN]
    small = [(a, b) for a, b in regions if b - a <= BIG_RUN]
    for a, b in big:
        out[a:b] = order(job, rest, out[a:b].copy(), convert)
    if not small:
        return
    # batches of about CHUNK rows
    batches: List[List[Tuple[int, int]]] = [[]]
    size = 0
    for r in small:
        batches[-1].append(r)
        size += r[1] - r[0]
        if size >= CHUNK:
            batches.append([])
            size = 0

    def one(batch: List[Tuple[int, int]]) -> None:
        for a, b in batch:
            out[a:b] = _order_small(rest, out[a:b], convert)

    job.map(one, [b for b in batches if b])


def _order_small(specs: Sequence[Spec], rows: Any, convert: Any) -> Any:
    """A small set of rows (one tie run), sorted by the keys on the calling thread."""
    from .pysort import order_values
    np = np_mod()
    sp = specs[0]
    col = convert(sp.col) if convert is not None else sp.col
    if isinstance(col, NumCol) and len(specs) == 1 and not col.has_missing_info and col.values.dtype.kind != "f":
        k = key_fn(col, sp.desc)(rows)
        return rows[np.argsort(k, kind="stable")]
    vals = [_value(col, int(r)) for r in rows.tolist()]
    keys = [vals]
    cols = [(col, sp.desc, sp.nulls_last)]
    for s in specs[1:]:
        c = convert(s.col) if convert is not None else s.col
        keys.append([_value(c, int(r)) for r in rows.tolist()])
        cols.append((c, s.desc, s.nulls_last))
    o = order_values(keys, [(d, nl) for _, d, nl in cols])
    return rows[np.asarray(o, dtype=np.int64)]


def _value(col: ECol, r: int) -> Any:
    """One cell as a Python value that can be compared (None for missing, float NaN for NaN)."""
    if isinstance(col, NumCol):
        if col.valid is not None and not col.valid[r]:
            return None
        v = col.values[r]
        if col.sentinel is not None and v == col.sentinel:
            return None
        return v.item() if hasattr(v, "item") else v
    if isinstance(col, ArrowStr):
        x = col.arr[r].as_py()
        return x
    if isinstance(col, PolarsStr):
        return col.s[r]
    if isinstance(col, PyCol):
        return col.values[r]
    raise unsortable(col.info)


def _polars_order(sp: Spec, rows: Any, want: bool) -> Tuple[Any, List[Tuple[int, int]]]:
    """polars strings (and Categorical, by its strings): the stable arg_sort of polars."""
    np = np_mod()
    pl = __import__("sys").modules.get("polars")
    s = sp.col.s  # type: ignore[attr-defined]
    if rows is not None:
        s = s.gather(rows)
    if s.dtype.__class__.__name__ in ("Categorical",) or str(s.dtype).startswith("Categorical"):
        s = s.cast(pl.String)
    o = s.arg_sort(descending=sp.desc, nulls_last=sp.nulls_last).to_numpy().astype(np.int64)
    out = (np.asarray(rows)[o] if rows is not None else o).astype(np.int32)
    regions: List[Tuple[int, int]] = []
    if want:
        ss = s.gather(o)
        nulls = int(ss.null_count())
        # tie runs: neighbours that are equal (nulls are one run)
        eq = (ss.slice(1) == ss.slice(0, len(ss) - 1)).fill_null(False).to_numpy() if len(ss) > 1 else np.zeros(0, bool)
        runs = tie_runs(eq) if len(eq) else _no_runs()
        regions = [(int(a), int(b)) for a, b in runs.tolist()]
        if nulls > 1:
            a = len(ss) - nulls if sp.nulls_last else 0
            regions.append((a, a + nulls))
    return out, regions


# ---- top-k: the first screen -----------------------------------------------------------------------

FIRST_SCREEN = 512
MAX_CANDIDATES = 1 << 16


def top_k(job: Job, specs: Sequence[Spec], visible: Optional[Callable[[int, int], Any]] = None, k: int = FIRST_SCREEN,
          convert: Optional[Callable[[ECol], ECol]] = None) -> Optional[Any]:
    """The first k rows of the final order (of the visible rows, when `visible(a, b)` gives the flags of a
    filter for rows [a, b)), or
    None when the first key has too many ties for a fast top-k (the full sort then shows the first screen).
    Candidates: an argpartition for each chunk across threads, then all rows that tie with the k-th key."""
    np = np_mod()
    sp = specs[0]
    col = sp.col
    if convert is not None and isinstance(col, ObjStr):
        col = convert(col)  # the sort needs the Arrow copy in all cases (cached on the view)
    if isinstance(col, ArrowStr) and col.n > 4 * k:
        return _top_k_strings(job, Spec(col, sp.desc, sp.nulls_last), list(specs[1:]), visible, k, convert)
    if isinstance(col, PolarsStr) and col.n > 4 * k:
        return _top_k_polars(job, sp, list(specs[1:]), visible, k, convert)
    if not isinstance(col, NumCol) or col.n <= 4 * k:
        return None
    kf = key_fn(col, sp.desc)
    flt = col.values.dtype.kind == "f"
    n = col.n

    def classes(idx: Any) -> Tuple[Any, Any]:
        """(is a value, is NaN) for rows idx. Missing = neither."""
        miss = col.missing(idx)
        nan = np.isnan(col.values[idx]) if flt else None
        if nan is not None and miss is not None:
            nan &= ~miss
        isval = np.ones(len(col.values[idx]), bool) if (miss is None and nan is None) else ~((miss if miss is not None else False) | (nan if nan is not None else False))
        return isval, nan

    # The leading group: values (nulls_last) or missing values (nulls first).
    if not sp.nulls_last and col.has_missing_info:
        return None  # missing values first: not frequent. The full sort shows it

    def rows_of(a: int, b: int) -> Any:
        idx = np.arange(a, b)
        if visible is not None:
            idx = idx[visible(a, b)]
        isval, _ = classes(idx)
        return idx[isval]

    # Equal keys are equal values (NaN and missing values are not candidates). So ties at the k-th key need no later
    # comparison, and a sort with one key can take them in row order.
    head = _head(job, n, rows_of, kf, k, len(specs) == 1)
    return _finish_head(job, head, [Spec(col, sp.desc, True)] + list(specs[1:]), k, convert)


def _head(job: Job, n: int, rows_of: Callable[[int, int], Any], key_of: Callable[[Any], Any], k: int, single: bool,
          lens_of: Optional[Callable[[Any], Any]] = None, same_len_upto: int = 0) -> Optional[tuple]:
    """The rows that can be in the first k of an order whose first key is `key_of`. The keys never contradict the order.
    rows_of(a, b) gives the candidate rows of [a, b), in row order. The result is one of these:
    - ("rows", r): all rows whose key is at most the k-th smallest key t, MAX_CANDIDATES at most. The
      caller sorts them fully.
    - ("head", lt, eq): with one key, when more rows tie at t and the tied values are the same. These are the rows below
      t (fewer than k) and the first k rows equal to t, in row order. For strings (lens_of), the same means that all
      tied strings have the same length, at most `same_len_upto` bytes (the bytes that the key covers).
    - None in other cases, or with fewer than k candidates.
    One pass keeps the k smallest keys of each chunk. t is never above the k-th key of a chunk, so a second read is
    needed only for the chunks whose k-th key is equal to t."""
    np = np_mod()
    sp = spans(n, CHUNK)

    def split(i: int, idx: Any, kv: Any, t: Any) -> tuple:
        """(chunk, rows below t, the first k rows equal to t, the count equal to t, (min, max) tied length)."""
        eqm = kv == t
        eq = idx[eqm]
        ln = (None, None)
        if lens_of is not None and len(eq):
            ls = lens_of(eq)
            ln = (int(ls.min()), int(ls.max()))
        return i, idx[kv < t], eq[:k], len(eq), ln

    def one(i: int) -> tuple:
        """The k smallest keys of the chunk and their rows, and its k-th key (None: all rows are here). Also its rows
        equal to its smallest key, as split() gives them, because with many ties, t is often that key."""
        idx = rows_of(*sp[i])
        kv = key_of(idx)
        if len(idx) <= k:
            return idx, kv, None, None
        p = np.argpartition(kv, k - 1)[:k]
        sel = kv[p]
        mn = sel.min()
        return idx[p], sel, sel.max(), (mn, split(i, idx, kv, mn))

    parts = job.map(one, list(range(len(sp))), "sort", n, lambda i: sp[i][1] - sp[i][0])
    allk = np.concatenate([p[1] for p in parts]) if parts else np.zeros(0)
    if len(allk) < k:
        return None
    t = np.partition(allk, k - 1)[k - 1]

    def reread(i: int) -> tuple:
        idx = rows_of(*sp[i])
        return split(i, idx, key_of(idx), t)

    known, again = [], []
    for i, (idx, kv, kc, at_min) in enumerate(parts):
        if kc is None or kc > t:
            known.append(split(i, idx, kv, t))  # all rows of the chunk at or below t are in its k smallest
        elif at_min is not None and at_min[0] == t:
            known.append(at_min[1])  # t is the smallest key of the chunk: nothing below it, and the ties are counted
        else:
            again.append(i)
    known += job.map(reread, again)
    known.sort(key=lambda x: x[0])
    lt = np.concatenate([x[1] for x in known]) if known else np.zeros(0, np.int64)
    neq = sum(x[3] for x in known)
    if len(lt) + neq <= MAX_CANDIDATES:
        eqs = []
        for i, _, eq, m, _ in known:
            if m > len(eq):  # cut at k above: read the chunk again for all ties
                idx = rows_of(*sp[i])
                eq = idx[key_of(idx) == t]
            eqs.append(eq)
        return "rows", np.sort(np.concatenate([lt] + eqs)).astype(np.int32)
    if not single:
        return None
    if lens_of is not None:
        lo = min((x[4][0] for x in known if x[3]), default=0)
        hi = max((x[4][1] for x in known if x[3]), default=0)
        if lo != hi or hi > same_len_upto:
            return None
    eq = np.concatenate([x[2] for x in known])[: k - len(lt)]
    return "head", np.sort(lt).astype(np.int32), eq.astype(np.int32)


def _finish_head(job: Job, head: Optional[tuple], vspec: List[Spec], k: int, convert: Any) -> Optional[Any]:
    if head is None:
        return None
    if head[0] == "rows":
        return order(job, vspec, head[1], convert)[:k]
    np = np_mod()
    _, lt, eq = head
    first = order(job, vspec, lt, convert) if len(lt) else lt
    return np.concatenate((first, eq)).astype(np.int32)[:k]


def _top_k_strings(job: Job, sp: Spec, rest: List[Spec], visible: Optional[Callable[[int, int], Any]], k: int,
                   convert: Optional[Callable[[ECol], ECol]]) -> Optional[Any]:
    """top_k for Arrow strings: the 8-byte keys after the column's common prefix (strings.StrCol. A key order never
    contradicts the string order), through _head. Tied strings are the same when they all have one length within the
    bytes of the key. None when the keys have too many ties in other ways (long shared heads after the common prefix) or
    when missing values come first."""
    from .strings import StrCol, common_prefix
    np = np_mod()
    col = sp.col
    arr = col.arr  # type: ignore[attr-defined]
    n = col.n
    if arr.null_count and not sp.nulls_last:
        return None
    valid = arr.is_valid().to_numpy(zero_copy_only=False) if arr.null_count else None
    sc = StrCol(arr, None, sp.desc)
    sc.base = common_prefix(job, sc)

    def rows_of(a: int, b: int) -> Any:
        idx = np.arange(a, b)
        keep = visible(a, b) if visible is not None else None
        if valid is not None:
            keep = valid[a:b] if keep is None else (keep & valid[a:b])
        return idx if keep is None else idx[keep]

    head = _head(job, n, rows_of, lambda idx: sc.key(idx, 0), k, not rest, sc.lengths, sc.base + 8)
    return _finish_head(job, head, [Spec(col, sp.desc, True)] + rest, k, convert)


def _top_k_polars(job: Job, sp: Spec, rest: List[Spec], visible: Optional[Callable[[int, int], Any]], k: int,
                  convert: Optional[Callable[[ECol], ECol]]) -> Optional[Any]:
    """top_k for polars strings, with the comparisons of polars (byte order, as its arg_sort). It takes a limit t from a
    sorted sample of the visible rows, then all visible rows <= t (>= t for descending) in one vectorized pass. When at
    least k rows and at most MAX_CANDIDATES pass, they contain the first k rows of the final order (with the ties at t),
    so it sorts only those. Categorical (sorted by its strings, which would need a cast of the full column) and sorts
    with missing values first return None."""
    import sys
    np = np_mod()
    pl = sys.modules.get("polars")
    s = sp.col.s  # type: ignore[attr-defined]
    if pl is None or not str(s.dtype).startswith(("String", "Utf8")):
        return None
    n = len(s)
    if s.null_count() and not sp.nulls_last:
        return None
    vis = None
    if visible is not None:
        vis = np.concatenate([visible(a, b) for a, b in spans(n, CHUNK * 16)])
    rng = np.random.default_rng(7)
    pick = np.unique(rng.integers(0, n, min(n, 1 << 16)))
    if vis is not None:
        pick = pick[vis[pick]]
    sample = s.gather(pick).drop_nulls().sort(descending=sp.desc)
    m = len(sample)
    if m == 0:
        return None
    # About 8 screens of rows below the limit, so that ties and sample errors rarely need a second try.
    r = min(m - 1, max(0, int(8 * k * m / max(1, int(vis.sum()) if vis is not None else n))))
    for _ in range(6):
        job.check()
        t = sample[r]
        flags = (s >= t if sp.desc else s <= t).fill_null(False).to_numpy()
        if vis is not None:
            flags &= vis
        cnt = int(np.count_nonzero(flags))
        if cnt > MAX_CANDIDATES:
            # Many ties at t (a column with few distinct values): the rows strictly before t, and with one
            # key the first rows equal to t in row order (equal strings keep their row order).
            ltf = (s > t if sp.desc else s < t).fill_null(False).to_numpy()
            if vis is not None:
                ltf &= vis
            nlt = int(np.count_nonzero(ltf))
            if k <= nlt <= MAX_CANDIDATES:
                return order(job, [Spec(sp.col, sp.desc, True)] + rest, np.flatnonzero(ltf).astype(np.int32), convert)[:k]
            if nlt > MAX_CANDIDATES:
                if r == 0:
                    return None
                r //= 2
                continue
            if rest:
                return None
            eqf = (s == t).fill_null(False).to_numpy()
            if vis is not None:
                eqf &= vis
            lt_rows = np.flatnonzero(ltf).astype(np.int32)
            first = order(job, [Spec(sp.col, sp.desc, True)], lt_rows, convert) if nlt else lt_rows
            return np.concatenate((first, np.flatnonzero(eqf)[: k - nlt].astype(np.int32)))
        if cnt >= k:
            rows = np.flatnonzero(flags).astype(np.int32)
            return order(job, [Spec(sp.col, sp.desc, True)] + rest, rows, convert)[:k]
        if r == m - 1:
            return None
        r = min(m - 1, 2 * r + 1)
    return None
