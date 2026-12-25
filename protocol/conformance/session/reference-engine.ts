/**
 * The reference engine for sorts, filters, search and column profiles. It defines the behavior that all agents must
 * have. gen-cases.ts uses it to compute the expected answers of the conformance cases, and the mock agent uses it to
 * evaluate its filters and search. The code is clear, not fast: a comparator sort and a predicate for each row.
 *
 * Order:
 * - ascending by value. `desc` reverses only the values. Ties keep their row order in both directions.
 * - NaN comes after all numbers, then missing values (`nulls_last`). `nulls_last: false` puts missing values first, then NaN.
 * - -0.0 is equal to 0.0. Strings compare by code point (UTF-8 byte order), not by locale and not by UTF-16 unit.
 * - booleans: false before true. Categoricals: in level order (by code).
 *
 * This file has no Node, DOM or VS Code imports.
 */
import type { ColumnInfo, ErrorCode, Filter, LevelsProfile, RangeProfile, Scalar, SortKey, TimeUnit } from '../../types.ts';
import { civilFromDays, daysFromCivil, zoneOffsets } from '../../../webview/grid/core/format.ts';

/** A cell: a number (floats, int32 and smaller, dates), a bigint (64-bit integers, datetimes, durations, times), a boolean, a string, the code of a categorical, or null for a missing value. */
export type RefValue = number | bigint | boolean | string | null;

export interface RefColumn {
  info: ColumnInfo;
  /** Categorical columns: the levels, in code order. */
  levels?: readonly string[];
  value(r: number): RefValue;
}

export interface RefTable {
  nrows: number;
  columns: readonly RefColumn[];
}

export class RefError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'RefError';
  }
}

export interface SearchSpec { text: string; case_sensitive?: boolean }

/** A `levels` profile counts this number of distinct strings at most. */
export const MAX_LEVELS = 1000;

// ---------------------------------------------------------------------------------------------
// Column kinds
// ---------------------------------------------------------------------------------------------

const INT_TYPES = new Set(['int8', 'int16', 'int32', 'int64', 'uint8', 'uint16', 'uint32', 'uint64']);
const FLOAT_TYPES = new Set(['float32', 'float64']);
const TEMPORAL_TYPES = new Set(['date', 'datetime', 'duration', 'time']);

export const isIntCol = (i: ColumnInfo) => INT_TYPES.has(i.logical_type);
export const isFloatCol = (i: ColumnInfo) => FLOAT_TYPES.has(i.logical_type);
/** Numbers and times: range filters and range profiles. */
export const isRangeCol = (i: ColumnInfo) => INT_TYPES.has(i.logical_type) || FLOAT_TYPES.has(i.logical_type) || TEMPORAL_TYPES.has(i.logical_type);
/** Strings and categoricals: text filters. */
export const isTextCol = (i: ColumnInfo) => i.logical_type === 'string' || i.logical_type === 'categorical';
/** Columns whose values go as 64-bit integers (decimal strings in JSON). */
export const is64Col = (i: ColumnInfo) => i.logical_type === 'int64' || i.logical_type === 'uint64' || i.logical_type === 'datetime'
  || i.logical_type === 'duration' || i.logical_type === 'time';

// ---------------------------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------------------------

/** Compares two strings by code point, which is UTF-8 byte order. */
export function cmpCodePoints(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    let x = a.charCodeAt(i);
    let y = b.charCodeAt(i);
    if (x === y) continue;
    // UTF-16 puts U+E000 to U+FFFF after the surrogates (astral characters). Code points put them before.
    if (x >= 0xd800 && y >= 0xd800) {
      x = x >= 0xe000 ? x - 0x800 : x + 0x2000;
      y = y >= 0xe000 ? y - 0x800 : y + 0x2000;
    }
    return x - y;
  }
  return a.length - b.length;
}

export const V_VALUE = 0, V_NAN = 1, V_MISSING = 2;
export const valueClass = (v: RefValue): number => (v === null ? V_MISSING : typeof v === 'number' && v !== v ? V_NAN : V_VALUE);

/** Compares two values of one column that are present and are not NaN. */
export function cmpValues(a: RefValue, b: RefValue): number {
  if (typeof a === 'string') return cmpCodePoints(a, b as string);
  if (typeof a === 'boolean') return (a ? 1 : 0) - ((b as boolean) ? 1 : 0);
  // Numbers and bigints (one column never has the two types). -0 == 0.
  const x = a as number | bigint, y = b as number | bigint;
  return x < y ? -1 : x > y ? 1 : 0;
}

/** The rank of the class of a value for `nulls_last`: values, NaN, missing. Or: missing, NaN, values. */
const classRank = (cls: number, nullsLast: boolean) => (nullsLast ? cls : 2 - cls);

/** Validates sort keys against the table. Throws RefError. */
export function checkSortKeys(t: RefTable, keys: unknown): asserts keys is SortKey[] {
  if (!Array.isArray(keys)) throw new RefError('BAD_REQUEST', 'Invalid params: keys must be an array.');
  const seen = new Set<number>();
  for (const k of keys as unknown[]) {
    const key = k as Partial<SortKey> | null;
    if (!key || typeof key !== 'object') throw new RefError('BAD_REQUEST', 'Invalid params: each sort key must be an object.');
    if (!Number.isSafeInteger(key.col) || key.col! < 0 || key.col! >= t.columns.length) throw new RefError('BAD_REQUEST', `Invalid params: no column ${String(key.col)}.`);
    if (typeof key.desc !== 'boolean' || typeof key.nulls_last !== 'boolean') throw new RefError('BAD_REQUEST', 'Invalid params: desc and nulls_last must be booleans.');
    if (seen.has(key.col!)) throw new RefError('BAD_REQUEST', `Invalid params: column ${key.col} is a sort key twice.`);
    seen.add(key.col!);
    const info = t.columns[key.col!]!.info;
    if (!info.sortable) throw new RefError('UNSUPPORTED', `This column can't be sorted: ${info.name} holds mixed values.`);
  }
}

/** A comparator of original row numbers by the keys. Ties go by row number. */
export function compareRows(t: RefTable, keys: readonly SortKey[]): (a: number, b: number) => number {
  const cols = keys.map((k) => t.columns[k.col]!);
  return (a, b) => {
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const col = cols[i]!;
      const va = col.value(a), vb = col.value(b);
      const ca = valueClass(va), cb = valueClass(vb);
      if (ca !== cb) return classRank(ca, k.nulls_last) - classRank(cb, k.nulls_last);
      if (ca !== V_VALUE) continue;
      const c = cmpValues(va, vb);
      if (c !== 0) return k.desc ? -c : c;
    }
    return a - b;
  };
}

/** Sorts `rows` (all rows by default) by the keys. */
export function refSort(t: RefTable, keys: readonly SortKey[], rows?: readonly number[]): number[] {
  const out = rows ? [...rows] : Array.from({ length: t.nrows }, (_, r) => r);
  if (keys.length > 0) out.sort(compareRows(t, keys));
  return out;
}

// ---------------------------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------------------------

/** Parses a bound or an `in` value for a numeric column: a number, or a decimal string (64-bit integers, "Infinity"). */
function numberLike(x: unknown, big: boolean): number | bigint | undefined {
  if (typeof x === 'number') return Number.isNaN(x) ? undefined : x;
  if (typeof x !== 'string') return undefined;
  const s = x.trim();
  if (s === 'Infinity' || s === '+Infinity') return Infinity;
  if (s === '-Infinity') return -Infinity;
  if (big && /^[+-]?\d+$/.test(s)) return BigInt(s);
  if (!NUMBER_RE.test(s)) return undefined;
  return Number(s);
}

/** Compares a column value with a bound. In JavaScript, numbers and bigints compare exactly. */
const lt = (a: number | bigint, b: number | bigint) => a < b;

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const PER_SECOND: Record<TimeUnit, bigint> = { s: 1n, ms: 1000n, us: 1000000n, ns: 1000000000n };

/** The UTC instant (seconds) of local midnight at the start of day `days` in zone `tz` (UTC when absent). */
export function localMidnight(days: number, tz?: string): number {
  const local = days * 86400;
  if (!tz) return local;
  const z = zoneOffsets(tz);
  const u0 = local - z.offset(local);
  return local - z.offset(u0);
}

/** Parses an ISO date query. Returns its day number, or undefined. */
export function parseDateQuery(text: string): number | undefined {
  const m = DATE_RE.exec(text.trim());
  if (!m) return undefined;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return undefined;
  const days = daysFromCivil(y, mo, d);
  const [y2, mo2, d2] = civilFromDays(days);
  return y2 === y && mo2 === mo && d2 === d ? days : undefined; // refuses 2024-02-31
}

/**
 * A numeric search query: the value as a float, the integer that it is equal to (if it is an integer), and the half
 * width of the rounding interval. The precision of the query gives this interval: `3.14` matches [3.135, 3.145).
 */
export interface NumberQuery { q: number; int: bigint | null; half: number }
export function parseNumberQuery(text: string): NumberQuery | undefined {
  const s = text.trim();
  if (!NUMBER_RE.test(s)) return undefined;
  const q = Number(s);
  if (!Number.isFinite(q)) return undefined;
  const em = /[eE]([+-]?\d+)$/.exec(s);
  const exp = em ? Number(em[1]) : 0;
  const mant = em ? s.slice(0, em.index) : s;
  const dot = mant.indexOf('.');
  const frac = dot < 0 ? 0 : mant.length - dot - 1;
  const d = Math.max(0, frac - exp);
  let int: bigint | null = null;
  if (dot < 0 && !em) int = BigInt(s);
  else if (Number.isInteger(q) && Math.abs(q) < 2 ** 63) int = BigInt(q);
  return { q, int, half: 0.5 / 10 ** d };
}

type Pred = (r: number) => boolean;

const fold = (s: string) => s.toLowerCase();

function textPred(op: string, text: string, caseSensitive: boolean): (s: string) => boolean {
  if (op === 'regex') {
    let re: RegExp;
    try {
      re = new RegExp(text, caseSensitive ? 'u' : 'iu');
    } catch (e) {
      throw new RefError('BAD_REQUEST', `Invalid regular expression: ${(e as Error).message}`);
    }
    return (s) => re.test(s);
  }
  const want = caseSensitive ? text : fold(text);
  const f = caseSensitive ? (s: string) => s : fold;
  switch (op) {
    case 'contains': return (s) => f(s).includes(want);
    case 'starts_with': return (s) => f(s).startsWith(want);
    default: return (s) => f(s) === want; // equals
  }
}

/** A predicate for a text column: strings directly, and categoricals through their levels. */
function textColumnPred(col: RefColumn, match: (s: string) => boolean): Pred {
  if (col.info.logical_type === 'categorical') {
    const hit = (col.levels ?? []).map(match);
    return (r) => {
      const v = col.value(r);
      return v !== null && hit[v as number] === true;
    };
  }
  return (r) => {
    const v = col.value(r);
    return v !== null && match(v as string);
  };
}

function compileFilter(t: RefTable, f: Filter): Pred {
  if (!f || typeof f !== 'object') throw new RefError('BAD_REQUEST', 'Invalid params: each filter must be an object.');
  if (!Number.isSafeInteger(f.col) || f.col < 0 || f.col >= t.columns.length) throw new RefError('BAD_REQUEST', `Invalid params: no column ${String(f.col)}.`);
  const col = t.columns[f.col]!;
  const info = col.info;
  if (!info.filterable) throw new RefError('UNSUPPORTED', `This column can't be filtered: ${info.name} holds mixed values.`);
  const wrongType = () => new RefError('BAD_REQUEST', `Invalid params: a ${f.op} filter does not apply to ${info.name} (${info.logical_type}).`);
  switch (f.op) {
    case 'range': {
      if (!isRangeCol(info)) throw wrongType();
      const big = is64Col(info);
      const lo = f.min === undefined || f.min === null ? undefined : numberLike(f.min, big);
      const hi = f.max === undefined || f.max === null ? undefined : numberLike(f.max, big);
      if ((f.min != null && lo === undefined) || (f.max != null && hi === undefined)) throw new RefError('BAD_REQUEST', 'Invalid params: range bounds must be numbers or decimal strings.');
      const withMissing = f.include_missing === true;
      return (r) => {
        const v = col.value(r);
        if (v === null) return withMissing;
        if (typeof v === 'number' && v !== v) return false;
        const x = v as number | bigint;
        return (lo === undefined || !lt(x, lo)) && (hi === undefined || !lt(hi, x));
      };
    }
    case 'in': {
      if (!Array.isArray(f.values)) throw new RefError('BAD_REQUEST', 'Invalid params: values must be an array.');
      const values = f.values as Scalar[];
      const withMissing = values.includes(null);
      if (info.logical_type === 'string' || info.logical_type === 'categorical') {
        const set = new Set(values.filter((x): x is string => typeof x === 'string'));
        const p = textColumnPred(col, (s) => set.has(s));
        return (r) => (col.value(r) === null ? withMissing : p(r));
      }
      if (info.logical_type === 'bool') {
        const wantT = values.includes(true), wantF = values.includes(false);
        return (r) => {
          const v = col.value(r);
          return v === null ? withMissing : v ? wantT : wantF;
        };
      }
      if (!isRangeCol(info)) throw wrongType();
      const big = is64Col(info);
      const nums = values.map((x) => (x === null ? undefined : numberLike(x, big))).filter((x): x is number | bigint => x !== undefined);
      return (r) => {
        const v = col.value(r);
        if (v === null) return withMissing;
        const x = v as number | bigint;
        // == compares a bigint and a number exactly. NaN is never equal to a value.
        return nums.some((n) => x == n); // eslint-disable-line eqeqeq
      };
    }
    case 'contains':
    case 'starts_with':
    case 'equals':
    case 'regex': {
      if (!isTextCol(info)) throw wrongType();
      if (typeof f.text !== 'string') throw new RefError('BAD_REQUEST', 'Invalid params: text must be a string.');
      return textColumnPred(col, textPred(f.op, f.text, f.case_sensitive === true));
    }
    case 'is_missing': return (r) => col.value(r) === null;
    case 'not_missing': return (r) => col.value(r) !== null;
    case 'is_true':
    case 'is_false': {
      if (info.logical_type !== 'bool') throw wrongType();
      const want = f.op === 'is_true';
      return (r) => col.value(r) === want;
    }
    default:
      throw new RefError('BAD_REQUEST', `Invalid params: unknown filter op ${JSON.stringify((f as { op?: unknown }).op)}.`);
  }
}

/** The predicate of a global search: a match in a searchable column is enough. Null when no column is searchable. */
export function compileSearch(t: RefTable, s: SearchSpec): Pred | null {
  const preds: Pred[] = [];
  const num = parseNumberQuery(s.text);
  const day = parseDateQuery(s.text);
  const match = textPred('contains', s.text, s.case_sensitive === true);
  for (const col of t.columns) {
    const info = col.info;
    if (!info.filterable) continue;
    if (isTextCol(info)) {
      preds.push(textColumnPred(col, match));
    } else if (num && isIntCol(info)) {
      if (num.int === null) continue;
      const want = is64Col(info) ? num.int : Number(num.int);
      preds.push((r) => col.value(r) === want);
    } else if (num && isFloatCol(info)) {
      const lo = num.q - num.half, hi = num.q + num.half;
      preds.push((r) => {
        const v = col.value(r);
        return typeof v === 'number' && v >= lo && v < hi;
      });
    } else if (day !== undefined && info.logical_type === 'date') {
      preds.push((r) => col.value(r) === day);
    } else if (day !== undefined && info.logical_type === 'datetime') {
      const per = PER_SECOND[info.unit ?? 'ns'];
      const start = BigInt(localMidnight(day, info.tz)) * per;
      const end = BigInt(localMidnight(day + 1, info.tz)) * per;
      preds.push((r) => {
        const v = col.value(r);
        return typeof v === 'bigint' && v >= start && v < end;
      });
    }
  }
  return (r) => preds.some((p) => p(r));
}

/**
 * The predicate of a filter set: all filters and the search must pass (AND). Null when there is nothing to filter (no
 * filters and no search text). Throws RefError for wrong filters.
 */
export function compileRowFilter(t: RefTable, filters: unknown, search?: unknown): Pred | null {
  if (!Array.isArray(filters)) throw new RefError('BAD_REQUEST', 'Invalid params: filters must be an array.');
  if (search !== undefined && search !== null && (typeof search !== 'object' || typeof (search as SearchSpec).text !== 'string')) {
    throw new RefError('BAD_REQUEST', 'Invalid params: search.text must be a string.');
  }
  const preds = (filters as Filter[]).map((f) => compileFilter(t, f));
  const s = search as SearchSpec | undefined | null;
  if (s && s.text !== '') {
    const sp = compileSearch(t, s);
    if (sp) preds.push(sp);
  }
  if (preds.length === 0) return null;
  return (r) => {
    for (const p of preds) if (!p(r)) return false;
    return true;
  };
}

/** The visible rows of a view: the rows that pass the filters, in sort order. */
export function refVisible(t: RefTable, keys: readonly SortKey[], filters: readonly Filter[] = [], search?: SearchSpec): number[] {
  checkSortKeys(t, keys);
  const pred = compileRowFilter(t, filters, search);
  const rows: number[] = [];
  for (let r = 0; r < t.nrows; r++) if (!pred || pred(r)) rows.push(r);
  return refSort(t, keys, rows);
}

// ---------------------------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------------------------

/** A profile bound as JSON: 64-bit values as decimal strings, infinities as "Infinity" / "-Infinity". */
function jsonBound(v: number | bigint | null): number | string | null {
  if (v === null) return null;
  if (typeof v === 'bigint') return String(v);
  if (!Number.isFinite(v)) return v > 0 ? 'Infinity' : '-Infinity';
  return v === 0 ? 0 : v; // -0 as 0
}

export function refProfile(t: RefTable, c: number, kind: unknown): RangeProfile | LevelsProfile {
  if (!Number.isSafeInteger(c) || c < 0 || c >= t.columns.length) throw new RefError('BAD_REQUEST', `Invalid params: no column ${String(c)}.`);
  const col = t.columns[c]!;
  const info = col.info;
  if (!info.filterable) throw new RefError('UNSUPPORTED', `This column can't be profiled: ${info.name} holds mixed values.`);
  if (kind === 'range') {
    if (!isRangeCol(info)) throw new RefError('BAD_REQUEST', `Invalid params: a range profile does not apply to ${info.name} (${info.logical_type}).`);
    let min: number | bigint | null = null, max: number | bigint | null = null, missing = 0, nan = 0;
    for (let r = 0; r < t.nrows; r++) {
      const v = col.value(r);
      if (v === null) { missing++; continue; }
      if (typeof v === 'number' && v !== v) { nan++; continue; }
      const x = v as number | bigint;
      if (min === null || x < min) min = x;
      if (max === null || x > max) max = x;
    }
    const out: RangeProfile = { kind: 'range', min: jsonBound(min), max: jsonBound(max), missing };
    if (isFloatCol(info)) out.nan = nan;
    return out;
  }
  if (kind === 'levels') {
    let missing = 0;
    if (info.logical_type === 'categorical') {
      const levels = col.levels ?? [];
      const counts = new Array<number>(levels.length).fill(0);
      for (let r = 0; r < t.nrows; r++) {
        const v = col.value(r);
        if (v === null) missing++;
        else counts[v as number]!++;
      }
      return { kind: 'levels', levels: levels.map((value, i) => ({ value, count: counts[i]! })), complete: true, missing };
    }
    if (info.logical_type === 'bool') {
      let n0 = 0, n1 = 0;
      for (let r = 0; r < t.nrows; r++) {
        const v = col.value(r);
        if (v === null) missing++;
        else if (v) n1++;
        else n0++;
      }
      return { kind: 'levels', levels: [{ value: false, count: n0 }, { value: true, count: n1 }], complete: true, missing };
    }
    if (info.logical_type === 'string') {
      const counts = new Map<string, number>();
      for (let r = 0; r < t.nrows; r++) {
        const v = col.value(r);
        if (v === null) { missing++; continue; }
        const s = v as string;
        const n = counts.get(s);
        if (n !== undefined) counts.set(s, n + 1);
        else if (counts.size >= MAX_LEVELS) {
          // More than 1,000 distinct values: the first 1,000 that the profile found, without counts.
          return { kind: 'levels', levels: [...counts.keys()].map((value) => ({ value })), complete: false, missing };
        } else counts.set(s, 1);
      }
      const levels = [...counts.entries()].sort((a, b) => cmpCodePoints(a[0], b[0])).map(([value, count]) => ({ value, count }));
      return { kind: 'levels', levels, complete: true, missing };
    }
    throw new RefError('BAD_REQUEST', `Invalid params: a levels profile does not apply to ${info.name} (${info.logical_type}).`);
  }
  throw new RefError('BAD_REQUEST', 'Invalid params: kind must be "range" or "levels".');
}
