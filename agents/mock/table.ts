/**
 * Deterministic mock tables: each cell is a pure function of (row, column). Thus all pages at all offsets
 * have the same cost, and the conformance cases can give exact values.
 */
import type { ColumnInfo, PageHeader } from '../../protocol/types.ts';
import { PageBuilder } from '../../protocol/page.ts';
import type { RefColumn, RefTable } from '../../protocol/conformance/session/reference-engine.ts';

/** A 32-bit integer hash of (a, b). */
export function mix(a: number, b: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul((b + 0x632be5ab) | 0, 0xc2b2ae35);
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b);
  h ^= h >>> 16;
  return h >>> 0;
}

const SYL = ['ka', 'lo', 'mi', 'ne', 'ru', 'ta', 'vo', 'si', 'an', 'el', 'or', 'um', 'zen', 'qua', 'by', 'dé', 'ü', '漢'];
export const CATEGORIES = ['red', 'green', 'blue', 'cyan', 'magenta', 'yellow', 'black', 'white', 'orange', 'purple'];
const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliett',
  'kilo', 'lima', 'mike', 'november', 'oscar', 'papa', 'quebec', 'romeo', 'sierra', 'tango'];
export const CATEGORY_DICT_VERSION = 1;
const TZ = 'America/New_York';

export type ColKind = 'id' | 'f64' | 'str_hi' | 'i64' | 'dt_tz' | 'cat' | 'bool' | 'i64_null' | 'date' | 'str_lo' | 'i32'
  // The `sf` fixture (for sorts and filters). Refer to SF below.
  | 'f64n' | 'i64x' | 'i32n' | 'str_sf' | 'str_lo2' | 'cat2' | 'g10' | 'obj';
/** The column kinds after the id column, repeated. */
export const CYCLE: readonly ColKind[] = ['f64', 'str_hi', 'i64', 'dt_tz', 'cat', 'bool', 'i64_null', 'date', 'str_lo', 'i32'];

/** `sf`: the levels of its categorical, intentionally not in alphabetical order. */
export const CATEGORIES_SF = ['low', 'medium', 'high', 'critical'];
/** `sf`: the strings with few distinct values (with case pairs). */
export const WORDS_LO_SF = ['pear', 'apple', 'fig', 'kiwi', 'Apple', 'banana'];
/**
 * `sf`: string pieces that sorts often get wrong: É/é pairs, multi-byte and astral characters
 * (U+1F600 sorts after U+FF5A by code point, but before it by UTF-16 unit), prefixes longer than 8 bytes,
 * and strings that are prefixes of other strings.
 */
export const WORDS_SF = ['é', 'É', 'éclair', 'Éclair', 'eclair', 'Eclair', '漢字', '漢', '😀', 'ｚ', 'z', 'a', 'a b', 'ab', 'abc',
  'abcdefgh', 'abcdefghi', 'abcdefgh2', 'ÉCLAIR', 'ÉCLAIRS'];
const I64_MAX = 9223372036854775807n;
const I64_MIN = -9223372036854775808n;

/** The levels of a categorical kind. */
export const levelsOf = (kind: ColKind): readonly string[] => (kind === 'cat2' ? CATEGORIES_SF : CATEGORIES);

const INFO: Record<ColKind, Omit<ColumnInfo, 'name'>> = {
  id: { logical_type: 'int64', type_name: 'Int64', nullable: false, sortable: true, filterable: true },
  f64: { logical_type: 'float64', type_name: 'Float64', nullable: false, sortable: true, filterable: true },
  str_hi: { logical_type: 'string', type_name: 'String', nullable: true, sortable: true, filterable: true },
  i64: { logical_type: 'int64', type_name: 'Int64', nullable: false, sortable: true, filterable: true },
  dt_tz: { logical_type: 'datetime', type_name: `DateTime[ns, ${TZ}]`, unit: 'ns', tz: TZ, nullable: false, sortable: true, filterable: true },
  cat: { logical_type: 'categorical', type_name: 'Categorical', ordered: false, nullable: true, sortable: true, filterable: true },
  bool: { logical_type: 'bool', type_name: 'Bool', nullable: false, sortable: true, filterable: true },
  i64_null: { logical_type: 'int64', type_name: 'Int64?', nullable: true, sortable: true, filterable: true },
  date: { logical_type: 'date', type_name: 'Date', nullable: false, sortable: true, filterable: true },
  str_lo: { logical_type: 'string', type_name: 'String', nullable: true, sortable: true, filterable: true },
  i32: { logical_type: 'int32', type_name: 'Int32', nullable: false, sortable: true, filterable: true },
  f64n: { logical_type: 'float64', type_name: 'Float64?', nullable: true, sortable: true, filterable: true },
  i64x: { logical_type: 'int64', type_name: 'Int64', nullable: false, sortable: true, filterable: true },
  i32n: { logical_type: 'int32', type_name: 'Int32?', nullable: true, sortable: true, filterable: true },
  str_sf: { logical_type: 'string', type_name: 'String', nullable: true, sortable: true, filterable: true },
  str_lo2: { logical_type: 'string', type_name: 'String', nullable: true, sortable: true, filterable: true },
  cat2: { logical_type: 'categorical', type_name: 'Categorical', ordered: false, nullable: true, sortable: true, filterable: true },
  g10: { logical_type: 'int64', type_name: 'Int64', nullable: false, sortable: true, filterable: true },
  obj: { logical_type: 'object', type_name: 'Any', nullable: false, sortable: false, filterable: false },
};

function hiString(r: number, c: number): string {
  let x = mix(r, c);
  const n = 1 + (x % 6);
  let s = '';
  for (let k = 0; k < n; k++) {
    s += SYL[x % SYL.length];
    x = mix(x, k + 1);
  }
  return mix(r, c + 1000) % 97 === 0 ? s.repeat(60) : s; // some long cells, often longer than 512 bytes
}

const SYL_BYTES = SYL.map((s) => new TextEncoder().encode(s));
const sylScratch = new Int32Array(6);

/**
 * A str_hi cell without the cell string (for the sort keys of the mock): its UTF-8 bytes [offset, offset + 8)
 * as two big-endian words in out[0] (hi) and out[1] (lo), with zero padding after the end, and its byte length
 * in out[2]. The caller must find missing cells.
 */
export function hiPrefix(r: number, c: number, out: Uint32Array, offset = 0): void {
  let x = mix(r, c);
  const n = 1 + (x % 6);
  let len = 0;
  for (let k = 0; k < n; k++) {
    const s = x % SYL.length;
    sylScratch[k] = s;
    len += SYL_BYTES[s]!.length;
    x = mix(x, k + 1);
  }
  const rep = mix(r, c + 1000) % 97 === 0 ? 60 : 1;
  let hi = 0, lo = 0, pos = -(offset % len);
  const t0 = Math.floor(offset / len);
  outer: for (let t = t0; t < rep; t++) {
    for (let k = 0; k < n; k++) {
      for (const byte of SYL_BYTES[sylScratch[k]!]!) {
        if (pos >= 0) {
          if (pos < 4) hi |= byte << (24 - 8 * pos);
          else lo |= byte << (24 - 8 * (pos - 4));
        }
        if (++pos === 8) break outer;
      }
    }
  }
  out[0] = hi >>> 0;
  out[1] = lo >>> 0;
  out[2] = len * rep;
}

/** One cell as a typed JS value: number, bigint, boolean, string, or null for missing. Categoricals give their code. */
export function cell(kind: ColKind, r: number, c: number): number | bigint | boolean | string | null {
  const h = mix(r, c);
  switch (kind) {
    case 'id': return BigInt(r);
    case 'f64': return h % 37 === 0 ? NaN : (h / 4294967296 - 0.5) * 10 ** (h % 9);
    case 'str_hi': return mix(r, c + 2000) % 33 === 0 ? null : hiString(r, c);
    case 'i64': return BigInt(h) * 2147483647n - 4611686018427387904n;
    case 'dt_tz': return 1_500_000_000_000_000_000n + BigInt(h) * 100_000_000n;
    case 'cat': return mix(r, c + 3000) % 20 === 0 ? null : h % CATEGORIES.length;
    case 'bool': return (h & 1) === 1;
    case 'i64_null': return mix(r, c + 4000) % 20 === 0 ? null : BigInt((h % 2000001) - 1000000);
    case 'date': return 10957 + (h % 9000);
    case 'str_lo': return mix(r, c + 5000) % 20 === 0 ? null : WORDS[h % WORDS.length]!;
    case 'i32': return h | 0;
    // ---- sf ----
    case 'f64n':
      switch (h % 20) {
        case 0: return null;
        case 1: return NaN;
        case 2: return 0;
        case 3: return -0;
        case 4: return Infinity;
        case 5: return -Infinity;
        case 6: return 3.14159;
        case 7: return 0.1;
        default: return (((h >>> 8) % 200) - 100) / 4;
      }
    case 'i64x':
      switch (h % 4) {
        case 0: return I64_MAX - BigInt((h >>> 8) % 5);
        case 1: return I64_MIN + BigInt((h >>> 8) % 5);
        case 2: return 9007199254740992n + BigInt((h >>> 8) % 7);
        default: return BigInt(((h >>> 8) % 1000) - 500);
      }
    case 'i32n': return h % 10 === 0 ? null : ((h >>> 4) % 201) - 100;
    case 'str_sf': {
      if (h % 25 === 0) return null;
      if (h % 25 === 1) return '';
      const x = h >>> 5;
      switch (x % 4) {
        case 0: return `https://example.com/items/${x % 37}`;
        case 1: return WORDS_SF[x % WORDS_SF.length]!;
        case 2: return `prefix_shared_${WORDS_SF[(x >>> 3) % WORDS_SF.length]!}`;
        default: return WORDS_SF[x % WORDS_SF.length]! + WORDS_SF[(x >>> 5) % WORDS_SF.length]!;
      }
    }
    case 'str_lo2': return h % 10 === 0 ? null : WORDS_LO_SF[(h >>> 4) % WORDS_LO_SF.length]!;
    case 'cat2': return h % 12 === 0 ? null : (h >>> 4) % CATEGORIES_SF.length;
    case 'g10': return BigInt((h >>> 4) % 10);
    case 'obj': return r % 2 === 0 ? BigInt(r) : String(r); // mixed values: the column cannot be sorted or filtered
  }
}

export interface MockTableSpec {
  nrows: number;
  /** The kind of each column. */
  kinds: ColKind[];
  /** The column names. */
  names: string[];
  /** Added to the column index, so that two tables with the same kinds hold different values. */
  seed: number;
}

/** The reference table: id and the cycle of kinds. */
export function standardTable(nrows: number, ncols: number, seed = 0): MockTableSpec {
  const kinds: ColKind[] = ['id'];
  for (let c = 1; c < ncols; c++) kinds.push(CYCLE[(c - 1) % CYCLE.length]!);
  return { nrows, kinds, names: kinds.map((k, c) => (c === 0 ? 'id' : `${k}_${c}`)), seed };
}

/**
 * The `sf` fixture, 10,000 × 12: the cases that sorts and filters get wrong. Its Python and Julia
 * equivalents (agents/python/tests/support/fixture.py, agents/julia/VarPaneAgent/test/support/Fixture.jl)
 * make each cell through the same mix().
 */
export const SF_ROWS = 10_000;
export function sfTable(nrows = SF_ROWS): MockTableSpec {
  return {
    nrows,
    kinds: ['id', 'f64n', 'i64x', 'i32n', 'str_sf', 'str_lo2', 'cat2', 'bool', 'date', 'dt_tz', 'g10', 'obj'],
    names: ['id', 'f', 'big', 'i32n', 's', 'lo', 'cat', 'b', 'd', 'ts', 'g', 'o'],
    seed: 100,
  };
}

export function columnInfos(t: MockTableSpec): ColumnInfo[] {
  return t.kinds.map((k, c) => ({ name: t.names[c]!, ...INFO[k] }));
}

/** A cell as text (get_cell, previews). `r` is the original row number. */
export function cellText(t: MockTableSpec, r: number, c: number): string {
  const kind = t.kinds[c]!;
  const v = cell(kind, r, c + t.seed);
  if (v === null) return 'missing';
  if (kind === 'cat' || kind === 'cat2') return levelsOf(kind)[v as number]!;
  if (kind === 'date') return new Date((v as number) * 86400000).toISOString().slice(0, 10);
  if (kind === 'dt_tz') return `${v} ns (${TZ})`;
  return String(v);
}

/**
 * Makes a page of the given columns for the visible rows [rowStart, rowStart + rowCount) of a view with
 * `nvisible` rows. `rows` maps visible rows to original rows (a sorted or filtered view. The page then
 * carries row_ids). Without it, the view shows the table in its own order. The page includes the dictionary
 * of a categorical column unless dictsKnown shows that the client has the current version.
 */
export function buildPage(t: MockTableSpec, viewId: string, viewVersion: number, rowStart: number, rowCount: number, cols: number[],
  dictsKnown: Record<string, number> = {}, rows?: ArrayLike<number>, nvisible = rows ? rows.length : t.nrows): { header: PageHeader; parts: Uint8Array[] } {
  const n = Math.max(0, Math.min(rowCount, (rows ? rows.length : t.nrows) - rowStart));
  const b = new PageBuilder(n);
  const ids = new Float64Array(n);
  for (let i = 0; i < n; i++) ids[i] = rows ? rows[rowStart + i]! : rowStart + i;
  for (const c of cols) {
    const kind = t.kinds[c]!;
    const hc = c + t.seed;
    const v = (i: number) => cell(kind, ids[i]!, hc);
    switch (kind) {
      case 'id':
        b.numeric(c, 'i64', (a) => { for (let i = 0; i < n; i++) a[i] = BigInt(ids[i]!); });
        break;
      case 'i64':
      case 'dt_tz':
      case 'i64x':
      case 'g10':
        b.numeric(c, 'i64', (a) => { for (let i = 0; i < n; i++) a[i] = v(i) as bigint; });
        break;
      case 'i64_null':
        b.numeric(c, 'i64', (a) => { for (let i = 0; i < n; i++) a[i] = (v(i) as bigint | null) ?? 0n; }, (i) => v(i) !== null);
        break;
      case 'f64':
        b.numeric(c, 'f64', (a) => { for (let i = 0; i < n; i++) a[i] = v(i) as number; });
        break;
      case 'f64n':
        b.numeric(c, 'f64', (a) => { for (let i = 0; i < n; i++) a[i] = (v(i) as number | null) ?? 0; }, (i) => v(i) !== null);
        break;
      case 'date':
      case 'i32':
        b.numeric(c, 'i32', (a) => { for (let i = 0; i < n; i++) a[i] = v(i) as number; });
        break;
      case 'i32n':
        b.numeric(c, 'i32', (a) => { for (let i = 0; i < n; i++) a[i] = (v(i) as number | null) ?? 0; }, (i) => v(i) !== null);
        break;
      case 'bool':
        b.bool(c, (i) => v(i) as boolean);
        break;
      case 'str_hi':
      case 'str_lo':
      case 'str_sf':
      case 'str_lo2':
        b.utf8(c, (i) => v(i) as string | null);
        break;
      case 'obj':
        b.utf8(c, (i) => { const x = v(i); return typeof x === 'string' ? `'${x}'` : String(x); });
        break;
      case 'cat':
      case 'cat2': {
        const known = dictsKnown[String(c)] === CATEGORY_DICT_VERSION;
        b.dict32(c, (i) => v(i) as number | null, CATEGORY_DICT_VERSION, known ? undefined : levelsOf(kind));
        break;
      }
    }
  }
  const header: PageHeader = { view_id: viewId, view_version: viewVersion, row_start: rowStart, row_count: n, nrows_visible: nvisible, columns: b.columns };
  if (rows) header.row_ids = b.rowIds(ids);
  return { header, parts: b.w.parts };
}

/** The table as the reference engine sees it (protocol/conformance/session/reference-engine.ts). */
export function refTableOf(t: MockTableSpec): RefTable {
  const infos = columnInfos(t);
  return {
    nrows: t.nrows,
    columns: t.kinds.map((kind, c) => {
      const hc = c + t.seed;
      const col: RefColumn = { info: infos[c]!, value: (r: number) => cell(kind, r, hc) };
      if (kind === 'cat' || kind === 'cat2') col.levels = levelsOf(kind);
      return col;
    }),
  };
}
