/**
 * The binary page encoder (builder) and decoder (typed-array views, no copies).
 *
 * The conformance runner, the extension and the webview grid use the decoder. The mock agent uses
 * the builder, which is the TypeScript reference. The Python and Julia agents make the same layout
 * with their own code.
 * This file has no Node or VS Code imports.
 */

import type { BufRef, Encoding, PageColumn, PageDict, PageHeader } from './types.ts';
import { MAX_CELL_BYTES, PAYLOAD_ALIGN } from './types.ts';

// ---------------------------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------------------------

const align = (n: number) => Math.ceil(n / PAYLOAD_ALIGN) * PAYLOAD_ALIGN;
const enc = new TextEncoder();

/** Collects payload buffers. Each buffer starts at an offset that is a multiple of 8. */
export class PayloadWriter {
  readonly parts: Uint8Array[] = [];
  size = 0;

  /** Allocates `length` bytes set to zero. `bytes` has its own buffer, so typed arrays over it are aligned. */
  alloc(length: number): { ref: BufRef; bytes: Uint8Array<ArrayBuffer> } {
    const bytes = new Uint8Array(new ArrayBuffer(align(length)));
    const ref = { offset: this.size, length };
    this.parts.push(bytes);
    this.size += bytes.byteLength;
    return { ref, bytes };
  }

  add(src: Uint8Array): BufRef {
    const { ref, bytes } = this.alloc(src.byteLength);
    bytes.set(src);
    return ref;
  }
}

/** Makes a bitmap (1 bit for each row, LSB first) from a predicate. Returns undefined when all bits are 1. */
function bitmap(w: PayloadWriter, n: number, isSet: (i: number) => boolean): BufRef | undefined {
  let all = true;
  for (let i = 0; i < n && all; i++) if (!isSet(i)) all = false;
  if (all) return undefined;
  const { ref, bytes } = w.alloc((n + 7) >> 3);
  for (let i = 0; i < n; i++) if (isSet(i)) bytes[i >> 3]! |= 1 << (i & 7);
  return ref;
}

/** The same as bitmap, but returns undefined when all bits are 0. */
function bitmapAny(w: PayloadWriter, n: number, isSet: (i: number) => boolean): BufRef | undefined {
  let any = false;
  for (let i = 0; i < n && !any; i++) if (isSet(i)) any = true;
  if (!any) return undefined;
  const { ref, bytes } = w.alloc((n + 7) >> 3);
  for (let i = 0; i < n; i++) if (isSet(i)) bytes[i >> 3]! |= 1 << (i & 7);
  return ref;
}

/** Cuts UTF-8 bytes at `max` and does not split a character. */
export function cutUtf8(b: Uint8Array, max: number): Uint8Array {
  if (b.length <= max) return b;
  let end = max;
  while (end > 0 && (b[end]! & 0xc0) === 0x80) end--; // go back over continuation bytes
  return b.subarray(0, end);
}

type NumEncoding = Exclude<Encoding, 'utf8' | 'dict32' | 'bool'>;

const ARRAY_CTORS = {
  i8: Int8Array, i16: Int16Array, i32: Int32Array, i64: BigInt64Array,
  u8: Uint8Array, u16: Uint16Array, u32: Uint32Array, u64: BigUint64Array,
  f32: Float32Array, f64: Float64Array,
} as const;

type NumArray = InstanceType<(typeof ARRAY_CTORS)[NumEncoding]>;

/** Makes the payload and the header of one page. */
export class PageBuilder {
  readonly w = new PayloadWriter();
  readonly columns: PageColumn[] = [];
  readonly rowCount: number;

  constructor(rowCount: number) {
    this.rowCount = rowCount;
  }

  /** A numeric column. `fill` writes the values into the typed array. `present` identifies the rows that are not missing. */
  numeric<E extends NumEncoding>(col: number, encoding: E, fill: (a: InstanceType<(typeof ARRAY_CTORS)[E]>) => void, present?: (i: number) => boolean): void {
    const C = ARRAY_CTORS[encoding];
    const { ref, bytes } = this.w.alloc(C.BYTES_PER_ELEMENT * this.rowCount);
    fill(new C(bytes.buffer, 0, this.rowCount) as InstanceType<(typeof ARRAY_CTORS)[E]>);
    const pc: PageColumn = { col, encoding, values: ref };
    const v = present && bitmap(this.w, this.rowCount, present);
    if (v) pc.validity = v;
    this.columns.push(pc);
  }

  bool(col: number, value: (i: number) => boolean, present?: (i: number) => boolean): void {
    const { ref, bytes } = this.w.alloc(this.rowCount);
    for (let i = 0; i < this.rowCount; i++) bytes[i] = value(i) ? 1 : 0;
    const pc: PageColumn = { col, encoding: 'bool', values: ref };
    const v = present && bitmap(this.w, this.rowCount, present);
    if (v) pc.validity = v;
    this.columns.push(pc);
  }

  /** A string column. Null is a missing value. The builder cuts cells at 512 bytes and sets their flag. */
  utf8(col: number, value: (i: number) => string | null): void {
    const n = this.rowCount;
    const cells: (Uint8Array | null)[] = new Array(n);
    const cut: boolean[] = new Array(n).fill(false);
    let total = 0;
    for (let i = 0; i < n; i++) {
      const s = value(i);
      if (s === null) {
        cells[i] = null;
        continue;
      }
      const full = enc.encode(s);
      const b = cutUtf8(full, MAX_CELL_BYTES);
      cut[i] = b.length < full.length;
      cells[i] = b;
      total += b.length;
    }
    const offs = this.w.alloc(4 * (n + 1));
    const data = this.w.alloc(total);
    const o32 = new Int32Array(offs.bytes.buffer, 0, n + 1);
    let o = 0;
    for (let i = 0; i < n; i++) {
      o32[i] = o;
      const b = cells[i];
      if (b) {
        data.bytes.set(b, o);
        o += b.length;
      }
    }
    o32[n] = o;
    const pc: PageColumn = { col, encoding: 'utf8', values: offs.ref, data: data.ref };
    const v = bitmap(this.w, n, (i) => cells[i] !== null);
    if (v) pc.validity = v;
    const t = bitmapAny(this.w, n, (i) => cut[i]!);
    if (t) pc.truncated = t;
    this.columns.push(pc);
  }

  /** A categorical column: int32 codes (-1 or a validity bit for a missing value). The page includes the dictionary when `levels` is given. */
  dict32(col: number, code: (i: number) => number | null, dictVersion: number, levels?: readonly string[]): void {
    const n = this.rowCount;
    const { ref, bytes } = this.w.alloc(4 * n);
    const a = new Int32Array(bytes.buffer, 0, n);
    for (let i = 0; i < n; i++) a[i] = code(i) ?? -1;
    const pc: PageColumn = { col, encoding: 'dict32', values: ref, dict_version: dictVersion };
    const v = bitmap(this.w, n, (i) => a[i]! >= 0);
    if (v) pc.validity = v;
    if (levels) pc.dict = this.dict(levels, dictVersion);
    this.columns.push(pc);
  }

  private dict(levels: readonly string[], version: number): PageDict {
    const bs = levels.map((s) => enc.encode(s));
    const total = bs.reduce((t, b) => t + b.length, 0);
    const offs = this.w.alloc(4 * (levels.length + 1));
    const data = this.w.alloc(total);
    const o32 = new Int32Array(offs.bytes.buffer, 0, levels.length + 1);
    let o = 0;
    bs.forEach((b, i) => {
      o32[i] = o;
      data.bytes.set(b, o);
      o += b.length;
    });
    o32[levels.length] = o;
    return { version, count: levels.length, offsets: offs.ref, data: data.ref };
  }

  /** The original row numbers for sorted or filtered views. */
  rowIds(ids: ArrayLike<number>): PageHeader['row_ids'] {
    const n = this.rowCount;
    const big = Array.prototype.some.call(ids, (x: number) => x > 0x7fffffff);
    if (big) {
      const { ref, bytes } = this.w.alloc(8 * n);
      const a = new BigInt64Array(bytes.buffer, 0, n);
      for (let i = 0; i < n; i++) a[i] = BigInt(ids[i]!);
      return { encoding: 'i64', values: ref };
    }
    const { ref, bytes } = this.w.alloc(4 * n);
    const a = new Int32Array(bytes.buffer, 0, n);
    for (let i = 0; i < n; i++) a[i] = ids[i]!;
    return { encoding: 'i32', values: ref };
  }
}

// ---------------------------------------------------------------------------------------------
// Decoder
// ---------------------------------------------------------------------------------------------

export class PageFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PageFormatError';
  }
}

export interface DecodedColumn {
  col: number;
  encoding: Encoding;
  /** utf8: the int32 offsets (row_count + 1). Other encodings: the values. */
  values: NumArray | Uint8Array;
  data?: Uint8Array;
  validity?: Uint8Array;
  truncated?: Uint8Array;
  /** dict32: the levels, from the page or from the cache of the caller. */
  levels?: readonly string[];
  dictVersion?: number;
}

export interface DecodedPage {
  header: PageHeader;
  rowIds?: Int32Array | BigInt64Array;
  columns: DecodedColumn[];
  /** The columns, by column index. */
  byCol: Map<number, DecodedColumn>;
}

/** The cached dictionaries for each column index: the version and the levels. */
export type DictCache = Map<number, { version: number; levels: readonly string[] }>;

const dec = new TextDecoder('utf-8');

function view<T>(
  C: { new (b: ArrayBuffer, o: number, n: number): T; readonly BYTES_PER_ELEMENT: number },
  buffer: ArrayBuffer, base: number, ref: BufRef, count: number, what: string,
): T {
  // An empty page has an empty payload without padding, so its base can be unaligned. There is nothing to view.
  if (count === 0) return new C(new ArrayBuffer(0), 0, 0);
  const off = base + ref.offset;
  if (ref.offset % PAYLOAD_ALIGN !== 0) throw new PageFormatError(`${what}: offset ${ref.offset} is not 8-aligned`);
  if (count * C.BYTES_PER_ELEMENT > ref.length) throw new PageFormatError(`${what}: ${ref.length} bytes is too short for ${count} values`);
  if (off + ref.length > buffer.byteLength) throw new PageFormatError(`${what}: buffer reference past the end of the payload`);
  return new C(buffer, off, count);
}

function readStrings(offsets: Int32Array, data: Uint8Array): string[] {
  const out: string[] = new Array(offsets.length - 1);
  for (let i = 0; i < out.length; i++) out[i] = dec.decode(data.subarray(offsets[i]!, offsets[i + 1]!));
  return out;
}

/**
 * Decodes a page into typed-array views over `buffer`. The decoder does not copy cell data.
 * `payloadOffset` is the start of the payload in `buffer` (Frame.payloadOffset).
 * The decoder keeps the dictionaries of the page in `dicts`. dict32 columns without a dictionary get it from `dicts`.
 */
const isCount = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const isRef = (x: unknown): x is BufRef => !!x && typeof x === 'object' && isCount((x as BufRef).offset) && isCount((x as BufRef).length);
const hasOwn = (o: object, k: unknown) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k);

/**
 * Checks the shape of the page header before the decoder reads anything. Without this check, wrong headers caused
 * TypeError and RangeError inside the decoder, and an encoding with the name "constructor" found a property of Object.
 * The agents are trusted, but an error in an agent must end as PageFormatError.
 */
function checkHeader(h: PageHeader): void {
  const bad = (what: string) => { throw new PageFormatError(`page header: ${what}`); };
  if (!h || typeof h !== 'object') bad('not an object');
  for (const k of ['row_start', 'row_count', 'nrows_visible', 'view_version'] as const) if (!isCount(h[k])) bad(`${k} must be a non-negative integer`);
  if (!Array.isArray(h.columns)) bad('columns must be an array');
  for (const c of h.columns) {
    if (!c || typeof c !== 'object' || !isCount(c.col)) bad('a column needs a non-negative integer col');
    const what = `column ${c.col}`;
    if (!(c.encoding === 'utf8' || c.encoding === 'bool' || c.encoding === 'dict32' || hasOwn(ARRAY_CTORS, c.encoding))) bad(`${what}: unknown encoding ${String(c.encoding)}`);
    if (!isRef(c.values)) bad(`${what}: values must be a buffer reference`);
    if (c.encoding === 'utf8' && !isRef(c.data)) bad(`${what}: utf8 without data`);
    for (const k of ['validity', 'truncated'] as const) if (c[k] !== undefined && !isRef(c[k])) bad(`${what}: ${k} must be a buffer reference`);
    if (c.encoding === 'dict32') {
      if (!isCount(c.dict_version)) bad(`${what}: dict32 without dict_version`);
      const d = c.dict;
      if (d !== undefined && (!d || typeof d !== 'object' || !isCount(d.version) || !isCount(d.count) || !isRef(d.offsets) || !isRef(d.data))) bad(`${what}: a malformed dictionary`);
    }
  }
  const ids = h.row_ids;
  if (ids !== undefined && (!ids || typeof ids !== 'object' || (ids.encoding !== 'i32' && ids.encoding !== 'i64') || !isRef(ids.values))) bad('row_ids must be i32 or i64 with a buffer reference');
}

export function decodePage(header: PageHeader, buffer: ArrayBuffer, payloadOffset: number, payloadLength: number, dicts?: DictCache): DecodedPage {
  checkHeader(header);
  const n = header.row_count;
  const end = payloadOffset + payloadLength;
  const buf = end === buffer.byteLength ? buffer : buffer.slice(0, end); // the bounds checks stop at the end of the payload
  const columns: DecodedColumn[] = [];
  const byCol = new Map<number, DecodedColumn>();
  const bits = (ref: BufRef | undefined, what: string) => (ref ? view(Uint8Array, buf, payloadOffset, ref, (n + 7) >> 3, what) : undefined);
  for (const c of header.columns) {
    const what = `column ${c.col}`;
    let d: DecodedColumn;
    if (c.encoding === 'utf8') {
      if (!c.data) throw new PageFormatError(`${what}: utf8 without data`);
      const offs = view(Int32Array, buf, payloadOffset, c.values, n + 1, what);
      const data = view(Uint8Array, buf, payloadOffset, c.data, c.data.length, what);
      if (n > 0 && (offs[0]! < 0 || offs[n]! > data.length)) throw new PageFormatError(`${what}: string offsets out of range`);
      for (let i = 0; i < n; i++) if (offs[i + 1]! < offs[i]!) throw new PageFormatError(`${what}: string offsets decrease`);
      d = { col: c.col, encoding: 'utf8', values: offs, data };
    } else if (c.encoding === 'bool') {
      d = { col: c.col, encoding: 'bool', values: view(Uint8Array, buf, payloadOffset, c.values, n, what) };
    } else if (c.encoding === 'dict32') {
      d = { col: c.col, encoding: 'dict32', values: view(Int32Array, buf, payloadOffset, c.values, n, what) };
      if (c.dict_version === undefined) throw new PageFormatError(`${what}: dict32 without dict_version`);
      d.dictVersion = c.dict_version;
      if (c.dict) {
        const offs = view(Int32Array, buf, payloadOffset, c.dict.offsets, c.dict.count + 1, `${what} dictionary`);
        const data = view(Uint8Array, buf, payloadOffset, c.dict.data, c.dict.data.length, `${what} dictionary`);
        d.levels = readStrings(offs, data);
        dicts?.set(c.col, { version: c.dict.version, levels: d.levels });
      } else {
        const cached = dicts?.get(c.col);
        if (cached && cached.version === c.dict_version) d.levels = cached.levels;
      }
    } else {
      const C = ARRAY_CTORS[c.encoding];
      if (!C) throw new PageFormatError(`${what}: unknown encoding ${String(c.encoding)}`);
      d = { col: c.col, encoding: c.encoding, values: view(C as never, buf, payloadOffset, c.values, n, what) as NumArray };
    }
    const v = bits(c.validity, `${what} validity`);
    if (v) d.validity = v;
    const t = bits(c.truncated, `${what} truncated`);
    if (t) d.truncated = t;
    columns.push(d);
    byCol.set(c.col, d);
  }
  const page: DecodedPage = { header, columns, byCol };
  if (header.row_ids) {
    page.rowIds = header.row_ids.encoding === 'i64'
      ? view(BigInt64Array, buf, payloadOffset, header.row_ids.values, n, 'row_ids')
      : view(Int32Array, buf, payloadOffset, header.row_ids.values, n, 'row_ids');
  }
  return page;
}

export const isPresent = (c: DecodedColumn, i: number) => !c.validity || (c.validity[i >> 3]! & (1 << (i & 7))) !== 0;
export const isTruncated = (c: DecodedColumn, i: number) => !!c.truncated && (c.truncated[i >> 3]! & (1 << (i & 7))) !== 0;

/**
 * A cell as a JSON value, in the form of the conformance cases:
 * null for a missing value, 64-bit integers as decimal strings, NaN and infinities as "NaN", "Infinity" and
 * "-Infinity", and categoricals as their level. Booleans and strings stay as they are (the agent can cut strings).
 */
export function cellToJson(c: DecodedColumn, i: number): string | number | boolean | null {
  if (!isPresent(c, i)) return null;
  switch (c.encoding) {
    case 'utf8': {
      const o = c.values as Int32Array;
      return dec.decode(c.data!.subarray(o[i]!, o[i + 1]!));
    }
    case 'bool':
      return c.values[i] !== 0;
    case 'dict32': {
      const code = c.values[i] as number;
      if (code < 0) return null;
      if (!c.levels) throw new PageFormatError(`column ${c.col}: dictionary version ${c.dictVersion} not available`);
      return c.levels[code] ?? null;
    }
    case 'i64':
    case 'u64':
      return String(c.values[i]);
    default: {
      const x = c.values[i] as number;
      return Number.isFinite(x) ? x : String(x);
    }
  }
}
