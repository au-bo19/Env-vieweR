/**
 * Cell formats from typed arrays. Pure functions, no DOM. This module never calls Intl.NumberFormat for each
 * cell: numbers use custom code, 64-bit integers use BigInt, and datetimes use custom calendar code with one
 * Intl.DateTimeFormat for each time zone. The module uses it one time for each 15-minute bucket to find the UTC offset.
 *
 * Display rules:
 * - integers without thousands separators (row numbers and the status bar use them);
 * - floats with up to 7 significant digits, with an exponent at 1e15 and above, and below 1e-5
 *   (a copy and the cell popover give all digits: fmtFloatFull);
 * - missing values "NA", NaN "NaN", infinities "Inf" and "-Inf";
 * - datetimes as wall time in the zone of the column, with the fraction to the unit, omitted when zero.
 */
import type { ColumnInfo, TimeUnit } from '../../../protocol/types.ts';
import { isPresent, type DecodedColumn } from '../../../protocol/page.ts';

/** How the grid draws a cell. */
export const K_TEXT = 0;
export const K_NUM = 1;
export const K_MISSING = 2;
export const K_NAN = 3;
export const K_TIME = 4;
export const K_BOOL = 5;
export type CellKind = 0 | 1 | 2 | 3 | 4 | 5;

export const MISSING_TEXT = 'NA';

/** Adds thousands separators to a decimal integer string ("-1234567" → "-1,234,567"). */
export function sep3(s: string): string {
  const neg = s.charCodeAt(0) === 45;
  const d = neg ? s.slice(1) : s;
  if (d.length <= 3) return s;
  let out = '';
  let i = d.length;
  while (i > 3) {
    out = ',' + d.slice(i - 3, i) + out;
    i -= 3;
  }
  return (neg ? '-' : '') + d.slice(0, i) + out;
}

export const fmtCount = (n: number) => sep3(String(Math.trunc(n)));

function trimFraction(s: string): string {
  if (s.indexOf('.') < 0) return s;
  let e = s.length;
  while (s.charCodeAt(e - 1) === 48) e--; // '0'
  if (s.charCodeAt(e - 1) === 46) e--; // '.'
  return s.slice(0, e);
}

/** A float with up to 7 significant digits. */
export function fmtFloat(x: number): string {
  if (x !== x) return 'NaN';
  if (x === Infinity) return 'Inf';
  if (x === -Infinity) return '-Inf';
  if (x === 0) return '0';
  const a = Math.abs(x);
  if (a >= 1e15 || a < 1e-5) {
    const s = x.toExponential(6);
    const e = s.indexOf('e');
    return trimFraction(s.slice(0, e)) + s.slice(e);
  }
  const intDigits = Math.floor(Math.log10(a)) + 1;
  const decimals = Math.min(100, Math.max(0, 7 - intDigits));
  const s = trimFraction(x.toFixed(decimals));
  return s === '-0' ? '0' : s;
}

/**
 * The full value of a float: the shortest text that gives the same float64 back, with the exponents of fmtFloat.
 * Whole numbers of 1e15 and above have an exponent, so that parseBound does not read their digits as a 64-bit integer.
 */
export function fmtFloatFull(x: number): string {
  if (x !== x) return 'NaN';
  if (x === Infinity) return 'Inf';
  if (x === -Infinity) return '-Inf';
  if (x === 0) return Object.is(x, -0) ? '-0' : '0';
  const a = Math.abs(x);
  return a >= 1e15 || a < 1e-5 ? x.toExponential() : String(x);
}

/**
 * The full value of a float32: the shortest text that gives the same float32 back ("0.1", not "0.10000000149011612").
 * Whole numbers below 1e15 have all their digits, as in the grid (123456792, not the shorter 123456790).
 * Three powers of two (2^-96, 2^87 and 2^90) get one digit more than necessary.
 */
export function fmtFloat32Full(x: number): string {
  if (!Number.isFinite(x) || (Number.isInteger(x) && Math.abs(x) < 1e15)) return fmtFloatFull(x);
  // Normal float32 values keep all decimals of up to 6 digits, so a shorter text shows as zeros at the end of these 6.
  for (let p = Math.abs(x) < 1.1754943508222875e-38 ? 1 : 6; p < 9; p++) {
    const d = Number(x.toPrecision(p));
    if (Math.fround(d) === x) return fmtFloatFull(d);
  }
  return fmtFloatFull(Number(x.toPrecision(9))); // 9 digits are always sufficient
}

// ---------------------------------------------------------------------------------------------
// Dates and times
// ---------------------------------------------------------------------------------------------

/** Days since 1970-01-01 to [year, month (1-12), day], proleptic Gregorian (the algorithm of H. Hinnant). */
export function civilFromDays(days: number): [number, number, number] {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  return [y, m, d];
}

/** [year, month, day] to days since 1970-01-01, the inverse of civilFromDays. */
export function daysFromCivil(y: number, m: number, d: number): number {
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

const p2 = (n: number) => (n < 10 ? '0' + n : String(n));

function fmtYear(y: number): string {
  if (y >= 0 && y <= 9999) return String(y).padStart(4, '0');
  return (y < 0 ? '-' : '+') + String(Math.abs(y)).padStart(4, '0');
}

export function fmtDate(days: number): string {
  const [y, m, d] = civilFromDays(days);
  return `${fmtYear(y)}-${p2(m)}-${p2(d)}`;
}

const PER_SECOND: Record<TimeUnit, bigint> = { s: 1n, ms: 1000n, us: 1000000n, ns: 1000000000n };
const FRAC_DIGITS: Record<TimeUnit, number> = { s: 0, ms: 3, us: 6, ns: 9 };

/** Splits a count of `unit` into whole seconds (rounded down) and the remainder in `unit`, which is not negative. */
export function splitSeconds(v: bigint, unit: TimeUnit): [number, number] {
  const f = PER_SECOND[unit];
  let s = v / f;
  let r = v % f;
  if (r < 0n) {
    s -= 1n;
    r += f;
  }
  return [Number(s), Number(r)];
}

function fmtClock(secOfDay: number, frac: number, unit: TimeUnit): string {
  const h = Math.floor(secOfDay / 3600);
  const mi = Math.floor((secOfDay % 3600) / 60);
  const s = secOfDay % 60;
  const base = `${p2(h)}:${p2(mi)}:${p2(s)}`;
  return frac === 0 ? base : `${base}.${String(frac).padStart(FRAC_DIGITS[unit], '0')}`;
}

/**
 * The UTC offsets of one IANA zone, from one Intl.DateTimeFormat. The offsets are cached for each
 * 15-minute bucket of UTC time: all modern zones change their offset on a 15-minute boundary.
 */
export class ZoneOffsets {
  readonly tz: string;
  readonly valid: boolean;
  private readonly fmt: Intl.DateTimeFormat | null;
  private readonly cache = new Map<number, number>();

  constructor(tz: string) {
    this.tz = tz;
    let fmt: Intl.DateTimeFormat | null = null;
    try {
      fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hourCycle: 'h23', era: 'short',
        year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
      });
    } catch {
      fmt = null; // an unknown zone: the grid shows UTC
    }
    this.fmt = fmt;
    this.valid = fmt !== null;
  }

  /** The offset in seconds (local = utc + offset) at `utcSeconds`. */
  offset(utcSeconds: number): number {
    if (!this.fmt) return 0;
    const bucket = Math.floor(utcSeconds / 900);
    const hit = this.cache.get(bucket);
    if (hit !== undefined) return hit;
    const t = bucket * 900;
    let off = 0;
    if (Math.abs(t) < 8.64e12) {
      let y = 0, mo = 1, d = 1, h = 0, mi = 0, s = 0, bc = false;
      for (const part of this.fmt.formatToParts(t * 1000)) {
        switch (part.type) {
          case 'year': y = Number(part.value); break;
          case 'month': mo = Number(part.value); break;
          case 'day': d = Number(part.value); break;
          case 'hour': h = Number(part.value); break;
          case 'minute': mi = Number(part.value); break;
          case 'second': s = Number(part.value); break;
          case 'era': bc = part.value.startsWith('B'); break;
          default: break;
        }
      }
      if (bc) y = 1 - y;
      off = daysFromCivil(y, mo, d) * 86400 + h * 3600 + mi * 60 + s - t;
    }
    if (this.cache.size >= 20000) this.cache.clear();
    this.cache.set(bucket, off);
    return off;
  }
}

const zones = new Map<string, ZoneOffsets>();
/** One ZoneOffsets (one Intl.DateTimeFormat) for each zone. */
export function zoneOffsets(tz: string): ZoneOffsets {
  let z = zones.get(tz);
  if (!z) {
    z = new ZoneOffsets(tz);
    zones.set(tz, z);
  }
  return z;
}

/** A datetime: an int64 count of `unit` since the epoch (UTC), shown as wall time in `tz` (UTC when absent). */
export function fmtDatetime(v: bigint, unit: TimeUnit, tz?: string): string {
  const [sec, frac] = splitSeconds(v, unit);
  const local = tz ? sec + zoneOffsets(tz).offset(sec) : sec;
  const days = Math.floor(local / 86400);
  return `${fmtDate(days)} ${fmtClock(local - days * 86400, frac, unit)}`;
}

/** A duration: "1d 02:03:04.5", "-00:00:01". */
export function fmtDuration(v: bigint, unit: TimeUnit): string {
  const neg = v < 0n;
  const [sec, frac] = splitSeconds(neg ? -v : v, unit);
  const days = Math.floor(sec / 86400);
  const clock = fmtClock(sec - days * 86400, frac, unit);
  return (neg ? '-' : '') + (days > 0 ? `${days}d ${clock}` : clock);
}

/** A time of day: a count of `unit` since midnight. */
export function fmtTimeOfDay(v: bigint, unit: TimeUnit): string {
  const [sec, frac] = splitSeconds(v, unit);
  return fmtClock(((sec % 86400) + 86400) % 86400, frac, unit);
}

// ---------------------------------------------------------------------------------------------
// Cells
// ---------------------------------------------------------------------------------------------

const utf8 = new TextDecoder('utf-8');

/** Formats cells and writes the kind of each cell to `kind`, so that it does not allocate memory for each cell. */
export class CellFormatter {
  kind: CellKind = K_TEXT;
  private readonly full: boolean;

  /** `full`: floats with all their digits, for a copy and the cell popover. Else rounded, for the grid. */
  constructor(full = false) {
    this.full = full;
  }

  /** The text of row `i` of a decoded page column whose metadata is `info`. */
  format(col: DecodedColumn, info: ColumnInfo | undefined, i: number): string {
    if (!isPresent(col, i)) {
      this.kind = K_MISSING;
      return MISSING_TEXT;
    }
    switch (col.encoding) {
      case 'utf8': {
        this.kind = K_TEXT;
        const o = col.values as Int32Array;
        return utf8.decode(col.data!.subarray(o[i]!, o[i + 1]!));
      }
      case 'bool':
        this.kind = K_BOOL;
        return col.values[i] !== 0 ? 'true' : 'false';
      case 'dict32': {
        const code = col.values[i] as number;
        if (code < 0) {
          this.kind = K_MISSING;
          return MISSING_TEXT;
        }
        this.kind = K_TEXT;
        return col.levels?.[code] ?? `#${code}`;
      }
      case 'i64':
      case 'u64': {
        const v = col.values[i] as bigint;
        const lt = info?.logical_type;
        if (lt === 'datetime' || lt === 'duration' || lt === 'time') {
          this.kind = K_TIME;
          const unit = info?.unit ?? 'ns';
          return lt === 'datetime' ? fmtDatetime(v, unit, info?.tz) : lt === 'duration' ? fmtDuration(v, unit) : fmtTimeOfDay(v, unit);
        }
        this.kind = K_NUM;
        return v.toString();
      }
      case 'f32':
      case 'f64': {
        const x = col.values[i] as number;
        this.kind = x !== x ? K_NAN : K_NUM;
        if (!this.full) return fmtFloat(x);
        return col.encoding === 'f32' ? fmtFloat32Full(x) : fmtFloatFull(x);
      }
      default: {
        const x = col.values[i] as number;
        const lt = info?.logical_type;
        if (lt === 'date') {
          this.kind = K_TIME;
          return fmtDate(x);
        }
        if (lt === 'time' || lt === 'duration' || lt === 'datetime') {
          this.kind = K_TIME;
          const unit = info?.unit ?? 's';
          const b = BigInt(x);
          return lt === 'datetime' ? fmtDatetime(b, unit, info?.tz) : lt === 'duration' ? fmtDuration(b, unit) : fmtTimeOfDay(b, unit);
        }
        this.kind = K_NUM;
        return String(x);
      }
    }
  }
}

/** Numbers align to the right. All other values align to the left. */
export function isRightAligned(info: ColumnInfo | undefined): boolean {
  switch (info?.logical_type) {
    case 'int8': case 'int16': case 'int32': case 'int64':
    case 'uint8': case 'uint16': case 'uint32': case 'uint64':
    case 'float32': case 'float64': case 'decimal':
      return true;
    default:
      return false;
  }
}

/** The typical width in characters of a column of this type, before data arrives. */
export function typicalChars(info: ColumnInfo | undefined): number {
  switch (info?.logical_type) {
    case 'int8': case 'uint8': case 'bool': return 5;
    case 'int16': case 'uint16': return 6;
    case 'int32': case 'uint32': return 11;
    case 'int64': case 'uint64': return 20;
    case 'float32': case 'float64': case 'decimal': return 12;
    case 'date': return 10;
    case 'datetime': return info.unit === 's' || !info.unit ? 19 : 23;
    case 'time': case 'duration': return 12;
    case 'categorical': return 10;
    default: return 16;
  }
}
