/**
 * The sort, filter and profile engine of the mock agent. It is fast enough to develop and measure the grid on
 * 30M rows. It has the same behavior as the reference engine (protocol/conformance/session/reference-engine.ts):
 * filters, search and profiles evaluate its predicates row by row. The sort is a stable LSD radix sort on keys
 * that keep the order. The next key refines their tie runs, or the reference comparator does this for strings
 * that are longer than their 8-byte prefix.
 *
 * The work runs in chunks: `JobCtx.tick` yields to the event loop approximately every 20 ms. Thus the agent
 * continues to serve pages, sends progress events, and applies a cancel between chunks.
 */
import type { SortKey } from '../../protocol/types.ts';
import { compareRows, MAX_LEVELS, cmpCodePoints, isFloatCol, valueClass, V_MISSING, V_NAN, type RefTable } from '../../protocol/conformance/session/reference-engine.ts';
import type { LevelsProfile, RangeProfile } from '../../protocol/types.ts';
import { cell, hiPrefix, mix, WORDS_LO_SF, type MockTableSpec } from './table.ts';

export class Cancelled extends Error {
  constructor() {
    super('Cancelled.');
    this.name = 'Cancelled';
  }
}

/** The data that a running job uses: progress, cancel, pause. */
export interface JobCtx {
  readonly cancelled: boolean;
  /** Records the progress. Yields to the event loop when the time slice is used. Throws Cancelled. */
  tick(done: number, total: number, phase: string): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Sort keys
// ---------------------------------------------------------------------------------------------

/**
 * The sort keys of a column, made one time for each column: an unsigned key for each row that keeps the order
 * (32 bits in `lo`, or 64 with `hi`), the value class (value, NaN, missing) when not all rows are values, and
 * for strings a flag for the rows that are longer than the 8-byte prefix (their ties need a full comparison).
 */
export interface KeyCol {
  lo: Uint32Array;
  hi: Uint32Array | null;
  cls: Uint8Array | null;
  long: Uint8Array | null;
  /** Strings: bytes [offset, offset + 8) of row r into out[0..1], and its byte length into out[2]. */
  strAt: ((r: number, offset: number, out: Uint32Array) => void) | null;
  bytes: number;
}

const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer);
const enc = new TextEncoder();
const LO_RANK = new Map([...WORDS_LO_SF].sort(cmpCodePoints).map((w, i) => [w, i]));
const WORDS_LO = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliett',
  'kilo', 'lima', 'mike', 'november', 'oscar', 'papa', 'quebec', 'romeo', 'sierra', 'tango'];

/** Makes the keys of column c, in chunks. */
export async function materialize(ctx: JobCtx, t: MockTableSpec, ref: RefTable, c: number): Promise<KeyCol> {
  const n = t.nrows;
  const kind = t.kinds[c]!;
  const hc = c + t.seed;
  const lo = new Uint32Array(n);
  let hi: Uint32Array | null = null;
  let cls: Uint8Array | null = null;
  let long: Uint8Array | null = null;
  const needCls = ref.columns[c]!.info.nullable || isFloatCol(ref.columns[c]!.info);
  if (needCls) cls = new Uint8Array(n);
  const wide = kind === 'f64' || kind === 'f64n' || kind === 'i64x' || kind === 'str_hi' || kind === 'str_sf';
  if (wide) hi = new Uint32Array(n);
  if (kind === 'str_hi' || kind === 'str_sf') long = new Uint8Array(n);
  const strAt = kind === 'str_hi' ? (r: number, offset: number, out: Uint32Array) => hiPrefix(r, hc, out, offset)
    : kind === 'str_sf' ? (r: number, offset: number, out: Uint32Array) => bytesAt(enc.encode(cell(kind, r, hc) as string), offset, out)
      : null;
  const scratch = new Uint32Array(3);
  const CHUNK = 1 << 16;
  for (let a = 0; a < n; a += CHUNK) {
    const b = Math.min(n, a + CHUNK);
    for (let r = a; r < b; r++) {
      const h = mix(r, hc);
      switch (kind) {
        case 'id': lo[r] = r; break;
        // i64 and dt_tz increase with h, so h gives their order.
        case 'i64': case 'dt_tz': lo[r] = h; break;
        case 'i32': lo[r] = (h ^ 0x80000000) >>> 0; break;
        case 'date': lo[r] = 10957 + (h % 9000); break;
        case 'bool': lo[r] = h & 1; break;
        case 'g10': lo[r] = (h >>> 4) % 10; break;
        case 'str_lo': {
          if (mix(r, hc + 5000) % 20 === 0) cls![r] = V_MISSING;
          else lo[r] = h % WORDS_LO.length; // WORDS_LO is in code point order
          break;
        }
        case 'str_hi': {
          if (mix(r, hc + 2000) % 33 === 0) { cls![r] = V_MISSING; break; }
          hiPrefix(r, hc, scratch);
          hi![r] = scratch[0]!;
          lo[r] = scratch[1]!;
          long![r] = scratch[2]! > 8 ? 1 : 0;
          break;
        }
        default: {
          // The general path: the cell itself.
          const v = cell(kind, r, hc);
          const k = valueClass(v);
          if (k !== 0) { cls![r] = k; break; }
          if (typeof v === 'number' && hi) {
            f64[0] = v === 0 ? 0 : v; // -0 as 0
            let h32 = u32[1]!, l32 = u32[0]!;
            if (h32 & 0x80000000) { h32 = ~h32; l32 = ~l32; } else h32 |= 0x80000000;
            hi[r] = h32 >>> 0;
            lo[r] = l32 >>> 0;
          } else if (typeof v === 'number') {
            lo[r] = (v ^ 0x80000000) >>> 0; // small integers and codes
          } else if (typeof v === 'bigint' && hi) {
            const x = BigInt.asUintN(64, v) ^ (1n << 63n);
            hi[r] = Number(x >> 32n);
            lo[r] = Number(x & 0xffffffffn);
          } else if (typeof v === 'bigint') {
            lo[r] = (Number(v) ^ 0x80000000) >>> 0; // small 64-bit integers (|v| < 2^31)
          } else if (typeof v === 'boolean') {
            lo[r] = v ? 1 : 0;
          } else if (typeof v === 'string') {
            if (kind === 'str_lo2') { lo[r] = LO_RANK.get(v)!; break; }
            bytesAt(enc.encode(v), 0, scratch);
            hi![r] = scratch[0]!;
            lo[r] = scratch[1]!;
            long![r] = scratch[2]! > 8 ? 1 : 0;
          }
        }
      }
    }
    await ctx.tick(b, n, 'snapshot');
  }
  return { lo, hi, cls, long, strAt, bytes: lo.byteLength + (hi?.byteLength ?? 0) + (cls?.byteLength ?? 0) + (long?.byteLength ?? 0) };
}

/** Bytes [offset, offset + 8) of `bs` as two big-endian words, with zero padding. The length goes in out[2]. */
function bytesAt(bs: Uint8Array, offset: number, out: Uint32Array): void {
  let h32 = 0, l32 = 0;
  for (let i = 0; i < 8 && offset + i < bs.length; i++) {
    if (i < 4) h32 |= bs[offset + i]! << (24 - 8 * i);
    else l32 |= bs[offset + i]! << (24 - 8 * (i - 4));
  }
  out[0] = h32 >>> 0;
  out[1] = l32 >>> 0;
  out[2] = bs.length;
}

/** The materialized keys, least recently used first, within a byte budget. */
export class KeyCache {
  private readonly map = new Map<string, KeyCol>();
  private total = 0;
  readonly budget: number;
  constructor(budget = 1.5e9) {
    this.budget = budget;
  }
  async get(ctx: JobCtx, t: MockTableSpec, ref: RefTable, c: number, tableKey: string): Promise<KeyCol> {
    const k = `${tableKey}|${c}`;
    const hit = this.map.get(k);
    if (hit) {
      this.map.delete(k);
      this.map.set(k, hit);
      return hit;
    }
    const kc = await materialize(ctx, t, ref, c);
    this.map.set(k, kc);
    this.total += kc.bytes;
    for (const [key, v] of this.map) {
      if (this.total <= this.budget || key === k) break;
      this.map.delete(key);
      this.total -= v.bytes;
    }
    return kc;
  }
}

// ---------------------------------------------------------------------------------------------
// Sorting
// ---------------------------------------------------------------------------------------------

interface SortSetup {
  ctx: JobCtx;
  ref: RefTable;
  keys: readonly SortKey[];
  cols: readonly KeyCol[];
  /** The rows sorted at this time, for the progress. */
  done: number;
  total: number;
}

const rankOf = (cls: number, nullsLast: boolean) => (nullsLast ? cls : 2 - cls);

/** A stable LSD radix sort of rows[] by (kh, kl), with 11-bit digits. Skips the digits that all rows share. */
async function radixSort(s: SortSetup, rows: Int32Array, kl: Uint32Array, kh: Uint32Array | null): Promise<void> {
  const n = rows.length;
  type I32 = Int32Array<ArrayBufferLike>;
  type U32 = Uint32Array<ArrayBufferLike>;
  let r0: I32 = rows, l0: U32 = kl, h0: U32 | null = kh;
  let r1: I32 = new Int32Array(n), l1: U32 = new Uint32Array(n), h1: U32 | null = kh ? new Uint32Array(n) : null;
  const count = new Int32Array(2048);
  const passes: [boolean, number, number][] = [[false, 0, 2047], [false, 11, 2047], [false, 22, 1023]];
  if (kh) passes.push([true, 0, 2047], [true, 11, 2047], [true, 22, 1023]);
  const big = n > 1 << 20;
  for (const [useHi, shift, mask] of passes) {
    const src = useHi ? h0! : l0;
    count.fill(0);
    for (let i = 0; i < n; i++) count[(src[i]! >>> shift) & mask]!++;
    if (count.some((x) => x === n)) continue; // all keys have this digit
    let sum = 0;
    for (let d = 0; d <= mask; d++) {
      const c = count[d]!;
      count[d] = sum;
      sum += c;
    }
    for (let i = 0; i < n; i++) {
      const p = count[(src[i]! >>> shift) & mask]!++;
      r1[p] = r0[i]!;
      l1[p] = l0[i]!;
      if (h0) h1![p] = h0[i]!;
    }
    [r0, r1] = [r1, r0];
    [l0, l1] = [l1, l0];
    if (h0) [h0, h1] = [h1, h0];
    if (big) await s.ctx.tick(s.done, s.total, 'sort');
  }
  if (r0 !== rows) {
    rows.set(r0);
    kl.set(l0);
    if (kh) kh.set(h0!);
  }
}

/** Sorts rows[] (a group whose rows tie on all keys before `ki`) by the keys ki…, in place, stably. */
async function sortGroup(s: SortSetup, rows: Int32Array, ki: number): Promise<void> {
  const n = rows.length;
  if (n <= 1 || ki >= s.keys.length) return;
  if (n <= 32) {
    const cmp = compareRows(s.ref, s.keys.slice(ki));
    const a = Array.from(rows).sort(cmp);
    rows.set(a);
    return;
  }
  const key = s.keys[ki]!;
  const kc = s.cols[ki]!;
  // Partition by value class (stable): values, NaN, missing. Or: missing, NaN, values.
  let vStart = 0, vEnd = n;
  const groups: [number, number][] = [];
  if (kc.cls) {
    const counts = [0, 0, 0];
    for (let i = 0; i < n; i++) counts[rankOf(kc.cls[rows[i]!]!, key.nulls_last)]!++;
    const start = [0, counts[0]!, counts[0]! + counts[1]!];
    const out = new Int32Array(n);
    const pos = [...start];
    for (let i = 0; i < n; i++) {
      const r = rows[i]!;
      out[pos[rankOf(kc.cls[r]!, key.nulls_last)]!++] = r;
    }
    rows.set(out);
    const valueRank = rankOf(0, key.nulls_last);
    vStart = start[valueRank]!;
    vEnd = vStart + counts[valueRank]!;
    for (const cls of [V_NAN, V_MISSING]) {
      const rk = rankOf(cls, key.nulls_last);
      if (counts[rk]! > 1) groups.push([start[rk]!, start[rk]! + counts[rk]!]);
    }
  }
  // The values: a radix sort by key, inverted for descending order.
  const vals = rows.subarray(vStart, vEnd);
  const m = vals.length;
  const kl = new Uint32Array(m);
  const kh = kc.hi ? new Uint32Array(m) : null;
  const inv = key.desc ? 0xffffffff : 0;
  for (let i = 0; i < m; i++) {
    const r = vals[i]!;
    kl[i] = (kc.lo[r]! ^ inv) >>> 0;
    if (kh) kh[i] = (kc.hi![r]! ^ inv) >>> 0;
  }
  await radixSort(s, vals, kl, kh);
  // Tie runs: refine by the full value (strings after 8 bytes), then by the next key.
  const last = ki + 1 >= s.keys.length;
  for (let i = 0; i < m;) {
    let j = i + 1;
    while (j < m && kl[j] === kl[i] && (!kh || kh[j] === kh[i])) j++;
    if (j - i > 1) {
      const run = vals.subarray(i, j);
      let needsFull = false;
      if (kc.long) for (let q = 0; q < run.length && !needsFull; q++) needsFull = kc.long[run[q]!] === 1;
      if (needsFull) {
        await refineStrings(s, run, ki, 8);
      } else if (!last) {
        await sortGroup(s, run, ki + 1);
      }
    }
    i = j;
  }
  if (!last) for (const [a, b] of groups) await sortGroup(s, rows.subarray(a, b), ki + 1);
  if (n > 1 << 16) {
    s.done = Math.min(s.total, s.done + n);
    await s.ctx.tick(s.done, s.total, 'sort');
  }
}

/** The rounds of string refinement before the remaining part of a tie run is compared in full. */
const MAX_REFINE_OFFSET = 32;

/**
 * Refines a run of strings that tie on their first `offset` bytes: a radix sort by the next 8 bytes, then
 * the runs that still tie continue. After 32 bytes, a full comparison of cached strings.
 */
async function refineStrings(s: SortSetup, rows: Int32Array, ki: number, offset: number): Promise<void> {
  const m = rows.length;
  if (m <= 1) return;
  const kc = s.cols[ki]!;
  const key = s.keys[ki]!;
  const rest = s.keys.slice(ki + 1);
  if (offset >= MAX_REFINE_OFFSET || m <= 16) {
    const col = s.ref.columns[key.col]!;
    const str = new Map<number, string>();
    for (const r of rows) str.set(r, col.value(r) as string);
    const then = compareRows(s.ref, rest);
    const a = Array.from(rows).sort((x, y) => {
      const c = cmpCodePoints(str.get(x)!, str.get(y)!);
      return c !== 0 ? (key.desc ? -c : c) : then(x, y);
    });
    rows.set(a);
    return;
  }
  const kl = new Uint32Array(m), kh = new Uint32Array(m), more = new Uint8Array(m);
  const out = new Uint32Array(3);
  const inv = key.desc ? 0xffffffff : 0;
  for (let i = 0; i < m; i++) {
    kc.strAt!(rows[i]!, offset, out);
    kh[i] = (out[0]! ^ inv) >>> 0;
    kl[i] = (out[1]! ^ inv) >>> 0;
    more[i] = out[2]! > offset + 8 ? 1 : 0;
  }
  // Sort (key, more) together: carry `more` through the permutation. Read it again after the sort.
  const before = new Map<number, number>();
  for (let i = 0; i < m; i++) before.set(rows[i]!, more[i]!);
  await radixSort(s, rows, kl, kh);
  for (let i = 0; i < m;) {
    let j = i + 1;
    while (j < m && kl[j] === kl[i] && kh[j] === kh[i]) j++;
    if (j - i > 1) {
      const run = rows.subarray(i, j);
      let goOn = false;
      for (let q = 0; q < run.length && !goOn; q++) goOn = before.get(run[q]!) === 1;
      if (goOn) await refineStrings(s, run, ki, offset + 8);
      else if (rest.length > 0) await sortGroup(s, run, ki + 1);
    }
    i = j;
  }
}

/** The full sort: all rows of the table, by the keys. */
export async function sortAll(ctx: JobCtx, ref: RefTable, keys: readonly SortKey[], cols: readonly KeyCol[]): Promise<Int32Array> {
  const n = ref.nrows;
  const perm = new Int32Array(n);
  for (let r = 0; r < n; r++) perm[r] = r;
  await sortGroup({ ctx, ref, keys, cols, done: 0, total: n }, perm, 0);
  return perm;
}

/** Sorts a set of rows (ascending row numbers) by the keys. The first screen uses it for its candidates. */
export async function sortSubset(ctx: JobCtx, ref: RefTable, keys: readonly SortKey[], cols: readonly KeyCol[], rows: Int32Array): Promise<Int32Array> {
  await sortGroup({ ctx, ref, keys, cols, done: 0, total: rows.length }, rows, 0);
  return rows;
}

/** The number of rows of the first screen. */
export const FIRST_SCREEN = 512;
/** Top-k stops when more candidates than this tie at the k-th key (a first key with few distinct values). */
const MAX_CANDIDATES = 1 << 16;

/**
 * The first k visible rows of the new order, or null when the first key has too many ties for a fast
 * top-k (the full sort then shows the first screen). `visible` is the mask of the filter (1 bit for each row) or null.
 */
export async function topK(ctx: JobCtx, ref: RefTable, keys: readonly SortKey[], cols: readonly KeyCol[], visible: Uint8Array | null, k = FIRST_SCREEN): Promise<Int32Array | null> {
  const n = ref.nrows;
  const key = keys[0]!;
  const kc = cols[0]!;
  const inv = key.desc ? 0xffffffff : 0;
  // (rank, hi, lo) as three numbers. Compare them lexicographically.
  const rank = (r: number) => (kc.cls ? rankOf(kc.cls[r]!, key.nulls_last) : rankOf(0, key.nulls_last));
  const khi = (r: number) => (kc.hi && (!kc.cls || kc.cls[r] === 0) ? (kc.hi[r]! ^ inv) >>> 0 : 0);
  const klo = (r: number) => (!kc.cls || kc.cls[r] === 0 ? (kc.lo[r]! ^ inv) >>> 0 : 0);
  let tR = Infinity, tH = 0, tL = 0;
  const le = (r: number) => {
    const a = rank(r);
    if (a !== tR) return a < tR;
    const h = khi(r);
    if (h !== tH) return h < tH;
    return klo(r) <= tL;
  };
  const cmp = (a: number, b: number) => rank(a) - rank(b) || khi(a) - khi(b) || klo(a) - klo(b) || a - b;
  let buf: number[] = [];
  let limit = 4 * k + 4096;
  const CHUNK = 1 << 18;
  for (let a = 0; a < n; a += CHUNK) {
    const b = Math.min(n, a + CHUNK);
    for (let r = a; r < b; r++) {
      if (visible && (visible[r >> 3]! & (1 << (r & 7))) === 0) continue;
      if (tR !== Infinity && !le(r)) continue;
      buf.push(r);
      if (buf.length >= limit) {
        buf.sort(cmp);
        const t = buf[k - 1]!;
        tR = rank(t); tH = khi(t); tL = klo(t);
        // Keep all rows that tie with the k-th key: the next keys can put them first.
        let cut = k;
        while (cut < buf.length && le(buf[cut]!)) cut++;
        buf = buf.slice(0, cut);
        if (buf.length > MAX_CANDIDATES) return null;
        limit = Math.max(4 * k + 4096, 2 * buf.length);
      }
    }
    await ctx.tick(b, n, 'sort'); // the engine announces the first_screen phase one time, when it is ready
  }
  if (tR !== Infinity) buf = buf.filter(le);
  buf.sort((x, y) => x - y);
  const cand = Int32Array.from(buf);
  await sortSubset(ctx, ref, keys, cols, cand);
  return cand.subarray(0, Math.min(k, cand.length));
}

// ---------------------------------------------------------------------------------------------
// Filters and profiles
// ---------------------------------------------------------------------------------------------

/** Evaluates a row predicate over all rows into a bit mask, in chunks. Returns [mask, count]. */
export async function evalMask(ctx: JobCtx, n: number, pred: (r: number) => boolean, phase: string): Promise<[Uint8Array, number]> {
  const mask = new Uint8Array((n + 7) >> 3);
  let count = 0;
  // Small chunks: a slow predicate (a backtracking regular expression on long strings) still sees Cancel within
  // approximately one second. tick() yields only every 15 ms, so fast predicates pay almost nothing.
  const CHUNK = 1 << 12;
  for (let a = 0; a < n; a += CHUNK) {
    const b = Math.min(n, a + CHUNK);
    for (let r = a; r < b; r++) {
      if (pred(r)) {
        mask[r >> 3]! |= 1 << (r & 7);
        count++;
      }
    }
    await ctx.tick(b, n, phase);
  }
  return [mask, count];
}

/** The visible rows: `order` (a permutation, or all rows when null), limited to the mask. */
export function applyMask(n: number, order: Int32Array | null, mask: Uint8Array, count: number): Int32Array {
  const out = new Int32Array(count);
  let j = 0;
  if (order) {
    for (let i = 0; i < order.length; i++) {
      const r = order[i]!;
      if ((mask[r >> 3]! & (1 << (r & 7))) !== 0) out[j++] = r;
    }
  } else {
    for (let r = 0; r < n; r++) if ((mask[r >> 3]! & (1 << (r & 7))) !== 0) out[j++] = r;
  }
  return out;
}

/** A column profile, as the reference engine defines it, calculated in chunks. */
export async function profile(ctx: JobCtx, ref: RefTable, c: number, kind: 'range' | 'levels'): Promise<RangeProfile | LevelsProfile> {
  const col = ref.columns[c]!;
  const info = col.info;
  const n = ref.nrows;
  const CHUNK = 1 << 16;
  if (kind === 'range') {
    let min: number | bigint | null = null, max: number | bigint | null = null, missing = 0, nan = 0;
    for (let a = 0; a < n; a += CHUNK) {
      const b = Math.min(n, a + CHUNK);
      for (let r = a; r < b; r++) {
        const v = col.value(r);
        if (v === null) { missing++; continue; }
        if (typeof v === 'number' && v !== v) { nan++; continue; }
        const x = v as number | bigint;
        if (min === null || x < min) min = x;
        if (max === null || x > max) max = x;
      }
      await ctx.tick(b, n, 'profile');
    }
    const bound = (v: number | bigint | null) => v === null ? null : typeof v === 'bigint' ? String(v) : !Number.isFinite(v) ? (v > 0 ? 'Infinity' : '-Infinity') : v === 0 ? 0 : v;
    const out: RangeProfile = { kind: 'range', min: bound(min), max: bound(max), missing };
    if (isFloatCol(info)) out.nan = nan;
    return out;
  }
  let missing = 0;
  if (info.logical_type === 'categorical' || info.logical_type === 'bool') {
    const levels: (string | boolean)[] = info.logical_type === 'bool' ? [false, true] : [...(col.levels ?? [])];
    const counts = new Array<number>(levels.length).fill(0);
    for (let a = 0; a < n; a += CHUNK) {
      const b = Math.min(n, a + CHUNK);
      for (let r = a; r < b; r++) {
        const v = col.value(r);
        if (v === null) missing++;
        else counts[typeof v === 'boolean' ? (v ? 1 : 0) : (v as number)]!++;
      }
      await ctx.tick(b, n, 'profile');
    }
    return { kind: 'levels', levels: levels.map((value, i) => ({ value, count: counts[i]! })), complete: true, missing };
  }
  const counts = new Map<string, number>();
  for (let a = 0; a < n; a += CHUNK) {
    const b = Math.min(n, a + CHUNK);
    for (let r = a; r < b; r++) {
      const v = col.value(r);
      if (v === null) { missing++; continue; }
      const s = v as string;
      const m = counts.get(s);
      if (m !== undefined) counts.set(s, m + 1);
      else if (counts.size >= MAX_LEVELS) return { kind: 'levels', levels: [...counts.keys()].map((value) => ({ value })), complete: false, missing };
      else counts.set(s, 1);
    }
    await ctx.tick(b, n, 'profile');
  }
  return { kind: 'levels', levels: [...counts.entries()].sort((x, y) => cmpCodePoints(x[0], y[0])).map(([value, count]) => ({ value, count })), complete: true, missing };
}
