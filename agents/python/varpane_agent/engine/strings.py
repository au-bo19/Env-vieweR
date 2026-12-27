"""The sort of Arrow strings.

1. Skip the column's common prefix: a sample gives a candidate. A threaded word-compare pass checks it.
2. Make 8-byte big-endian keys with one gather. With a numpy view of the data buffer (dtype ">u8", strides (1,)),
   words[offsets] reads the 8 bytes at each string start.
3. Sample-sort the keys (sort.sample_argsort).
4. Refine the tie runs in the task of each bucket, 8 bytes in each round, as one unstable sort of (run, key
   rank, position) packed into 64 bits. The function skips the rounds where the 8 bytes of a run are all equal.
   A bucket with more than 256k tied rows gives them back, for a refinement in parallel batches.
5. After 32 bytes, complete the sort with a full comparison of the remaining bytes (the stable sort of Python on bytes).
6. Complete runs whose strings are different only in NULs at the end are ordered by length.

A descending sort inverts each key (and reverses the full comparison and the length order), so that ties stay in row
order. All steps work on the positions 0..m-1 of the rows to sort (all rows, or a subset, for example the present rows
or one tie run of an earlier key). `R` maps positions to row numbers.
"""
from __future__ import annotations

import os
import sys
from typing import Any, List, Optional, Tuple

from .columns import ArrowStr, np_mod, pa_mod, pc_mod
from .jobs import Job, spans
from .sort import CHUNK, _no_runs, dense_rank, sample_argsort, tie_runs

BIG_RUN = 1 << 20
BATCH = 1 << 15
FULL_FROM = 4          # the levels of 8 bytes before a full comparison (32 bytes)
BOUNCE_ROWS = 1 << 18
ALL_ONES = 0xFFFFFFFFFFFFFFFF
# The threads that refine tie runs. This step makes many short numpy calls, and each one releases the GIL and takes it
# again. On Linux, the other threads sleep and wake up for each call: on 4 million rows, 8 threads need 1.7 s, 1 or 2
# threads 0.5 s (measured on the kernel of WSL 2). On Windows, more threads are faster.
REFINE_THREADS = 2 if sys.platform == "linux" else None


class StrCol:
    """An Arrow string array as numpy offsets and data (no copies), limited to rows R."""

    def __init__(self, arr: Any, R: Any, desc: bool) -> None:
        np = np_mod()
        pa = pa_mod()
        validity, offs_buf, data_buf = arr.buffers()
        odt = np.int64 if pa.types.is_large_string(arr.type) else np.int32
        self.offs_all = np.frombuffer(offs_buf, odt)[arr.offset: arr.offset + len(arr) + 1]
        self.data = np.frombuffer(data_buf, np.uint8) if data_buf is not None else np.zeros(0, np.uint8)
        nd = len(self.data)
        self.words = (np.ndarray((nd - 7,), dtype=">u8", buffer=self.data, strides=(1,)) if nd >= 8 else np.zeros(0, ">u8"))
        self.R = R
        self.m = len(arr) if R is None else len(R)
        self.desc = desc
        self.base = 0

    def rows(self, pos: Any) -> Any:
        return pos if self.R is None else self.R[pos]

    def lengths(self, pos: Any) -> Any:
        np = np_mod()
        r = self.rows(pos)
        return self.offs_all[1:][r].astype(np.int64) - self.offs_all[:-1][r]

    def key(self, pos: Any, level: int) -> Any:
        """The uint64 key of bytes [base + 8*level, +8) of each string, with zero padding, big-endian. Inverted
        for a descending sort."""
        np = np_mod()
        r = self.rows(pos)
        st = self.offs_all[:-1][r].astype(np.int64) + (self.base + 8 * level)
        ln = self.offs_all[1:][r].astype(np.int64) - st
        nd = len(self.data)
        safe = np.minimum(st, max(nd - 8, 0))
        w = self.words[safe].astype(np.uint64) if len(self.words) else np.zeros(len(st), np.uint64)
        near_end = st > nd - 8
        if near_end.any():
            for i in np.flatnonzero(near_end):
                v = 0
                for b in range(8):
                    p = st[i] + b
                    v = (v << 8) | (int(self.data[p]) if p < nd and b < ln[i] else 0)
                w[i] = v
        keep = np.clip(ln, 0, 8)
        shift = (64 - 8 * keep).astype(np.uint64)
        mask = np.where(keep == 0, np.uint64(0), np.uint64(ALL_ONES) << np.minimum(shift, 63))
        mask[keep == 8] = np.uint64(ALL_ONES)
        w &= mask
        if self.desc:
            np.invert(w, out=w)
        return w

    def longer_than(self, pos: Any, nbytes: int) -> Any:
        return self.lengths(pos) > nbytes + self.base

    def bytes_of(self, pos: int, off: int) -> bytes:
        r = int(self.rows(pos))
        return self.data[int(self.offs_all[r]) + off: int(self.offs_all[r + 1])].tobytes()


def common_prefix(job: Job, col: StrCol, sample: int = 4096) -> int:
    """The bytes that all strings share, from a sample, checked over all rows in parallel (a minimum value)."""
    np = np_mod()
    m = col.m
    if m == 0:
        return 0
    rng = np.random.default_rng(99)
    pick = np.unique(np.concatenate(([0, m - 1], rng.integers(0, m, min(m, sample)))))
    strs = [col.bytes_of(int(p), 0) for p in pick]
    lcp = len(os.path.commonprefix(strs))
    if lcp < 8:
        return 0
    ref = strs[0][:lcp]
    nd = len(col.data)

    def verify(span: Tuple[int, int]) -> int:
        a, b = span
        pos = np.arange(a, b)
        st = col.offs_all[:-1][col.rows(pos)].astype(np.int64)
        ln = col.lengths(pos)
        upto = min(lcp, int(ln.min())) if len(ln) else lcp
        for w in range(0, upto, 8):
            keep = min(8, upto - w)
            p = st + w
            if len(p) and int(p.max()) > nd - 8:
                return w
            refw = int.from_bytes(ref[w:w + keep].ljust(8, b"\0"), "big")
            got = col.words[p].astype(np.uint64)
            if keep < 8:
                sh = np.uint64(8 * (8 - keep))
                ok = (got >> sh) == np.uint64(refw >> int(sh))
            else:
                ok = got == np.uint64(refw)
            if not ok.all():
                return w
        return upto

    return min(job.map(verify, spans(m, CHUNK * 4)))


def _keys(job: Job, col: StrCol, level: int, pos: Any = None) -> Any:
    np = np_mod()
    m = col.m if pos is None else len(pos)
    out = np.empty(m, np.uint64)

    def one(span: Tuple[int, int]) -> None:
        a, b = span
        out[a:b] = col.key(np.arange(a, b) if pos is None else pos[a:b], level)

    job.map(one, spans(m, CHUNK))
    return out


def _any_longer(job: Job, col: StrCol, pos: Any, nbytes: int) -> bool:
    return any(job.map(lambda sp: bool(col.longer_than(pos[sp[0]:sp[1]], nbytes).any()), spans(len(pos), CHUNK * 4)))


def _order_finished_by_length(perm: Any, idx: Any, pp: Any, gid: Any, alive: Any, col: StrCol) -> None:
    """Runs where all strings ended are equal up to the zero padding ("a" and "a\\0"): shorter first
    (longer first for a descending sort), stable."""
    np = np_mod()
    dead = ~alive[gid]
    if not dead.any():
        return
    ln = col.lengths(pp[dead])
    g = gid[dead]
    lo = np.full(int(gid.max()) + 1, np.iinfo(np.int64).max)
    hi = np.full(int(gid.max()) + 1, -1)
    np.minimum.at(lo, g, ln)
    np.maximum.at(hi, g, ln)
    mixed = (lo != hi)[g]
    if not mixed.any():
        return
    di, dr, dg, dl = idx[dead][mixed], pp[dead][mixed], g[mixed], ln[mixed]
    o = np.lexsort((np.arange(len(di)), -dl if col.desc else dl, dg))
    perm[di] = dr[o]


def _refine_batch(perm: Any, rs: Any, col: StrCol, level: int) -> Any:
    """A batch of small tie runs, sorted by the next 8 bytes in one packed sort. Returns the runs that still tie."""
    np = np_mod()
    lens = rs[:, 1] - rs[:, 0]
    first = np.concatenate(([0], np.cumsum(lens)[:-1]))
    idx = np.arange(int(lens.sum())) - np.repeat(first, lens) + np.repeat(rs[:, 0], lens)
    pp = perm[idx]
    gid = np.repeat(np.arange(len(rs)), lens)
    alive = np.zeros(len(rs), bool)
    alive[gid[col.longer_than(pp, 8 * level)]] = True
    _order_finished_by_length(perm, idx, pp, gid, alive, col)
    if not alive.any():
        return _no_runs()
    if not alive.all():
        keep = alive[gid]
        rs, lens, idx, pp = rs[alive], lens[alive], idx[keep], pp[keep]
        gid = np.repeat(np.arange(len(rs)), lens)
    k = col.key(pp, level)
    starts = np.concatenate(([0], np.cumsum(lens)[:-1]))
    const = np.minimum.reduceat(k, starts) == np.maximum.reduceat(k, starts)
    carry = rs[const]
    if const.all():
        return carry
    if const.any():
        keep = ~const[gid]
        idx, pp, k, gid = idx[keep], pp[keep], k[keep], gid[keep]
    pos = np.arange(len(k), dtype=np.uint64)
    packed = (gid.astype(np.uint64) << np.uint64(42)) | (dense_rank(k) << np.uint64(21)) | pos
    o = np.argsort(packed)
    del packed, pos
    perm[idx] = pp[o]
    ks, gs = k[o], gid[o]
    tie = (ks[1:] == ks[:-1]) & (gs[1:] == gs[:-1])
    t = tie_runs(tie)
    nxt = np.stack((idx[t[:, 0]], idx[t[:, 0]] + (t[:, 1] - t[:, 0])), axis=1) if len(t) else _no_runs()
    return np.concatenate((carry, nxt)) if len(carry) else nxt


def _full_compare(perm: Any, runs: Any, col: StrCol, level: int) -> None:
    """Sorts each run by its bytes from base + 8 * level on, then by length (the byte order is the UTF-8 order). The
    sort of Python is stable, also with reverse=True. The length matters when strings that tie on all words with zero
    padding end before this offset. They differ only in NUL bytes at the end ("a" and "a\0"), so the shorter string is a
    prefix of the longer one."""
    off = col.base + 8 * level
    for s, e in runs.tolist():
        pp = perm[s:e].tolist()
        lens = col.lengths(np_mod().asarray(pp)).tolist()
        keys = [(col.bytes_of(p, off), ln) for p, ln in zip(pp, lens)]
        o = sorted(range(len(pp)), key=keys.__getitem__, reverse=col.desc)
        perm[s:e] = [pp[i] for i in o]


def _argsort(job: Job, col: StrCol) -> Any:
    """A stable argsort of the positions 0..m-1 of `col` (positions, int32)."""
    np = np_mod()
    col.base = common_prefix(job, col)
    batch = BATCH

    def refine_local(perm: Any, runs: Any, level: int, bounce: bool = False) -> Any:
        if bounce and int((runs[:, 1] - runs[:, 0]).sum()) > BOUNCE_ROWS:
            return np.concatenate((runs, np.full((len(runs), 1), level, np.int64)), axis=1)
        big: List[List[int]] = []
        while len(runs):
            if level >= FULL_FROM:
                lens = runs[:, 1] - runs[:, 0]
                if (lens > BIG_RUN).any():
                    big.extend([s, e, level] for s, e in runs[lens > BIG_RUN].tolist())
                    runs = runs[lens <= BIG_RUN]
                _full_compare(perm, runs, col, level)
                break
            lens = runs[:, 1] - runs[:, 0]
            large = lens > BIG_RUN
            if large.any():
                big.extend([s, e, level] for s, e in runs[large].tolist())
                runs, lens = runs[~large], lens[~large]
            nxt = []
            cut = np.searchsorted(np.cumsum(lens), np.arange(batch, int(lens.sum()) + batch, batch))
            for g in np.split(runs, np.unique(cut[cut < len(runs)])):
                if len(g):
                    nxt.append(_refine_batch(perm, g, col, level))
            nxt = [x for x in nxt if len(x)]
            runs = np.concatenate(nxt) if nxt else _no_runs()
            level += 1
        return np.array(big, np.int64).reshape(-1, 3)

    def refine_groups(perm: Any, runs: Any, level: int) -> Any:
        lens = runs[:, 1] - runs[:, 0]
        cut = np.searchsorted(np.cumsum(lens), np.arange(batch, int(lens.sum()) + batch, batch))
        groups = [g for g in np.split(runs, np.unique(cut[cut < len(runs)])) if len(g)]
        out = [b for b in job.map(lambda g: refine_local(perm, g, level), groups, "refine", threads=REFINE_THREADS) if len(b)]
        return np.concatenate(out) if out else np.zeros((0, 3), np.int64)

    key = _keys(job, col, 0)
    perm, left = sample_argsort(job, lambda idx: key[idx], col.m, None, False,
                                lambda out, runs: refine_local(out, runs, 1, bounce=True), bucket_threads=REFINE_THREADS)
    del key
    while len(left):
        job.check()
        lens = left[:, 1] - left[:, 0]
        small = left[lens <= BIG_RUN]
        nxt = [refine_groups(perm, small[small[:, 2] == lv][:, :2], int(lv)) for lv in np.unique(small[:, 2])]
        for s, e, level in left[lens > BIG_RUN].tolist():
            seg = perm[s:e].copy()
            if not _any_longer(job, col, seg, 8 * level):
                _order_finished_by_length(perm, np.arange(s, e), seg, np.zeros(e - s, np.int64), np.zeros(1, bool), col)
                continue
            k = _keys(job, col, level, seg)
            if k.min() == k.max():
                nxt.append(np.array([[s, e, level + 1]], np.int64))
                continue
            sub, sruns = sample_argsort(job, lambda idx, k=k: k[idx], e - s, None, True)
            del k
            perm[s:e] = seg[sub]
            if len(sruns):
                nxt.append(refine_groups(perm, sruns + s, level + 1))
        nxt = [x for x in nxt if len(x)]
        left = np.concatenate(nxt) if nxt else np.zeros((0, 3), np.int64)
    return perm


def string_order(job: Job, col: ArrowStr, desc: bool, rows: Any, want_runs: bool) -> Tuple[Any, Any, Any]:
    """(the sorted present rows, the tie runs of equal strings when want_runs is true, the missing rows in order)."""
    np = np_mod()
    arr = col.arr
    n = col.n
    if rows is None and arr.null_count == 0:
        R = None
        miss = np.zeros(0, np.int32)
    elif rows is None:
        # The present rows and the missing rows, made as int32 slice by slice, with the flags removed before the sort.
        # When arange(n) and the flags stayed next to the keys, they added 5 B/row to the peak (22 B/row on the 30M
        # str_hi column, with 3% missing, against the limit of 20).
        ok = arr.is_valid().to_numpy(zero_copy_only=False)
        R, miss = _rows_where(ok, True), _rows_where(ok, False)
        del ok
    else:
        allrows = np.arange(n, dtype=np.int32) if rows is None else np.asarray(rows, dtype=np.int32)
        if arr.null_count:
            ok = arr.is_valid().to_numpy(zero_copy_only=False) if rows is None else valid_at(arr, allrows)
            R, miss = allrows[ok], allrows[~ok]
        else:
            R, miss = allrows, np.zeros(0, np.int32)
    sc = StrCol(arr, R, desc)
    perm = _argsort(job, sc)
    out = (perm if R is None else R[perm]).astype(np.int32, copy=False)  # no copy when it is already int32
    del perm
    runs = _equal_runs(job, arr, out) if want_runs else _no_runs()
    return out, runs, miss


def _rows_where(flags: Any, want: bool) -> Any:
    """The row numbers where flags == want, as int32, filled one slice of 1M rows at a time (np.flatnonzero
    of the full column would make an int64 array: 8 B/row)."""
    np = np_mod()
    n = len(flags)
    hits = int(np.count_nonzero(flags))
    out = np.empty(hits if want else n - hits, np.int32)
    o = 0
    for a, b in spans(n, 1 << 20):
        f = np.flatnonzero(flags[a:b] if want else ~flags[a:b])
        out[o:o + len(f)] = f + a
        o += len(f)
    return out


def valid_at(arr: Any, rows: Any) -> Any:
    """The validity of `rows` of an Arrow array from its bitmap (no pass over the full array: the few
    thousand candidates of a top-k on a column of 30M rows)."""
    np = np_mod()
    buf = arr.buffers()[0]
    if buf is None:
        return np.ones(len(rows), bool)
    bits = np.frombuffer(buf, np.uint8)
    pos = np.asarray(rows, dtype=np.int64) + arr.offset
    return ((bits[pos >> 3] >> (pos & 7).astype(np.uint8)) & 1).astype(bool)


def _equal_runs(job: Job, arr: Any, rows: Any) -> Any:
    """The tie runs of a sorted list of rows: neighbours with the same strings."""
    np = np_mod()
    pc = pc_mod()
    m = len(rows)
    if m < 2:
        return _no_runs()

    def one(span: Tuple[int, int]) -> Any:
        a, b = span
        b = min(b, m - 1)
        if b <= a:
            return np.zeros(0, bool)
        x = arr.take(rows[a:b])
        y = arr.take(rows[a + 1:b + 1])
        return pc.equal(x, y).to_numpy(zero_copy_only=False)

    eq = np.concatenate(job.map(one, spans(m - 1, CHUNK)))
    return tie_runs(eq)
