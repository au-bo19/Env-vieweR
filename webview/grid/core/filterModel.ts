/**
 * The model of the filter row. Pure functions, no DOM. It has the widget of each column and the state of each widget.
 * It also parses the text that the user typed and turns all this into protocol filters. This module does not depend on
 * a language: it knows only ColumnInfo.
 */
import type { ColumnInfo, Filter, LevelsProfile, RangeProfile, Scalar, TimeUnit } from '../../../protocol/types.ts';
import { civilFromDays, daysFromCivil, fmtDate, fmtDatetime, fmtFloat, fmtFloatFull, zoneOffsets } from './format.ts';

export type WidgetKind = 'range' | 'levels' | 'text' | 'none';
export type TextMode = 'contains' | 'starts_with' | 'equals' | 'regex';
export type MissingMode = 'any' | 'only' | 'hide';

/** The content of the widget of one column. An absent field means "no constraint". */
export interface ColFilter {
  /** Range widgets: the text in the minimum and maximum boxes. */
  min?: string;
  max?: string;
  /** Levels widgets: the checked values (null for missing). Absent = all. */
  values?: Scalar[];
  /** Text widgets. */
  text?: string;
  mode?: TextMode;
  caseSensitive?: boolean;
  missing?: MissingMode;
}

const INT = new Set(['int8', 'int16', 'int32', 'int64', 'uint8', 'uint16', 'uint32', 'uint64']);
const RANGE = new Set([...INT, 'float32', 'float64', 'date', 'datetime', 'duration', 'time']);

/** The widget for a column. Strings get a checklist after a complete levels profile arrived, else a text box. */
export function widgetKind(info: ColumnInfo, levels?: LevelsProfile | null): WidgetKind {
  if (!info.filterable) return 'none';
  if (RANGE.has(info.logical_type)) return 'range';
  if (info.logical_type === 'categorical' || info.logical_type === 'bool') return 'levels';
  if (info.logical_type === 'string') return levels?.complete ? 'levels' : 'text';
  return 'none';
}

/**
 * The minimum width of a column while the filter row is open, so that its widget is usable. A range needs two boxes and
 * a menu button, text needs a box and a menu button, and levels need one button. In pixels, at the default font.
 */
export const FILTER_FLOOR: Record<WidgetKind, number> = { range: 176, text: 128, levels: 104, none: 0 };

export function filterFloors(columns: readonly ColumnInfo[]): number[] {
  return columns.map((c) => FILTER_FLOOR[widgetKind(c)]);
}

/** The profile that a widget asks for when it first opens. */
export function profileKindFor(info: ColumnInfo): 'range' | 'levels' | null {
  if (!info.filterable) return null;
  if (RANGE.has(info.logical_type)) return 'range';
  if (info.logical_type === 'categorical' || info.logical_type === 'bool' || info.logical_type === 'string') return 'levels';
  return null;
}

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const DT_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?$/;
const PER_SECOND: Record<TimeUnit, bigint> = { s: 1n, ms: 1000n, us: 1000000n, ns: 1000000000n };
const DIGITS: Record<TimeUnit, number> = { s: 0, ms: 3, us: 6, ns: 9 };

export class BoundError extends Error {}

/**
 * The instant for a wall time in a zone, both as counts of a unit (`per` in one second). As a minimum: the first
 * instant whose wall time is `wall` or later. As a maximum: the last instant whose wall time is `wall` or earlier. So a
 * wall time that the clock skips gives the instant of the change (as a maximum, the last one before it), and for a wall
 * time that happens twice, the range contains both.
 */
function instantOf(wall: bigint, per: bigint, tz: string, isMax: boolean): bigint {
  const z = zoneOffsets(tz);
  const sec = Number(wall / per);
  // Offsets are less than one day, so the instant is between these two buckets of 15 minutes.
  let lo = Math.floor(sec / 900) - 97, hi = lo + 194;
  const a = z.offset(lo * 900), b = z.offset(hi * 900);
  const before = wall - BigInt(a) * per, after = wall - BigInt(b) * per;
  if (a === b) return before;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (z.offset(mid * 900) === a) lo = mid;
    else hi = mid;
  }
  const change = BigInt(hi * 900) * per; // the first instant with the offset b
  if (isMax) return after >= change ? after : before < change ? before : change - 1n;
  return before < change ? before : after > change ? after : change;
}

/**
 * Parses the text of a range box for a column. A number stays a number (64-bit integers above 2^53 become decimal
 * strings). A date ("2024-03-01") becomes its day number. A datetime ("2024-03-01 14:30") in the column's zone becomes
 * an int64 count of its unit (a decimal string). A date alone as the maximum of a datetime means the end of that day.
 * For clock changes, see instantOf. Returns undefined for an empty box. For other wrong text, throws BoundError with a
 * short sentence.
 */
export function parseBound(info: ColumnInfo, text: string, isMax = false): number | string | undefined {
  const lt = info.logical_type;
  const raw = text.trim();
  // Thousands separators in numbers: "1,000,000".
  const s = lt === 'date' || lt === 'datetime' ? raw : raw.replace(/[,_]/g, '');
  if (s === '') return undefined;
  if (lt === 'date' || lt === 'datetime') {
    const m = DT_RE.exec(s);
    if (!m) throw new BoundError(lt === 'date' ? 'Type a date like 2024-03-01.' : 'Type a date and time like 2024-03-01 14:30.');
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    const days = daysFromCivil(y, mo, d);
    const [, mo1, d1] = civilFromDays(days);
    if (mo1 !== mo || d1 !== d) throw new BoundError('That is not a valid date.'); // February 30 comes back as March 1
    if (Number(m[4] ?? 0) > 23 || Number(m[5] ?? 0) > 59 || Number(m[6] ?? 0) > 59) throw new BoundError('That is not a valid time.');
    if (lt === 'date') return days;
    const unit = info.unit ?? 'ns';
    const dateOnly = m[4] === undefined;
    const secOfDay = dateOnly ? (isMax ? 86400 : 0) : Number(m[4]) * 3600 + Number(m[5]) * 60 + Number(m[6] ?? 0);
    let v = BigInt(days * 86400 + secOfDay) * PER_SECOND[unit];
    const frac = m[7];
    if (frac && DIGITS[unit] > 0) v += BigInt(frac.slice(0, DIGITS[unit]).padEnd(DIGITS[unit], '0'));
    if (dateOnly && isMax) v -= 1n; // the end of that day
    return String(info.tz ? instantOf(v, PER_SECOND[unit], info.tz, isMax) : v);
  }
  if (s === 'Inf' || s === 'Infinity' || s === '+Inf' || s === '+Infinity') return 'Infinity';
  if (s === '-Inf' || s === '-Infinity') return '-Infinity';
  if (!NUMBER_RE.test(s)) throw new BoundError('Type a number.');
  if (/^[+-]?\d+$/.test(s)) {
    const b = BigInt(s);
    return b > 9007199254740991n || b < -9007199254740991n ? b.toString() : Number(s);
  }
  const x = Number(s);
  return Number.isFinite(x) ? x : x > 0 ? 'Infinity' : '-Infinity'; // "1e999": JSON has no infinite numbers
}

/** A bound as text in the column's format, floats rounded as in the cells: the placeholder of a range box. */
export function boundText(info: ColumnInfo, v: number | string | null): string {
  if (v === null) return '';
  const lt = info.logical_type;
  if (lt === 'date' && typeof v === 'number') return fmtDate(v);
  if (lt === 'datetime' && (typeof v === 'string' || typeof v === 'number') && /^-?\d+$/.test(String(v))) {
    return fmtDatetime(BigInt(v), info.unit ?? 'ns', info.tz);
  }
  if (typeof v === 'number' && !INT.has(lt)) return fmtFloat(v);
  return String(v);
}

/** A bound as text for a range box. parseBound gives the same bound back. */
function exactBoundText(info: ColumnInfo, v: number | string): string {
  const lt = info.logical_type;
  if (typeof v === 'number' && lt !== 'date' && lt !== 'datetime') return Number.isSafeInteger(v) ? String(v) : fmtFloatFull(v);
  return boundText(info, v);
}

/** The range profile as "min – max" placeholders. */
export function rangePlaceholders(info: ColumnInfo, p: RangeProfile | null | undefined): [string, string] {
  if (!p) return ['min', 'max'];
  return [boundText(info, p.min) || 'min', boundText(info, p.max) || 'max'];
}

/** True when the widget of a column has a constraint. */
export function isActive(f: ColFilter | undefined): boolean {
  if (!f) return false;
  return (f.missing !== undefined && f.missing !== 'any') || !!f.min?.trim() || !!f.max?.trim() || f.values !== undefined || !!f.text;
}

/**
 * The protocol filters for the widgets of all columns, in column order, and the columns whose text the function
 * could not parse (with their sentence). These columns are not in the filters until the user corrects the text.
 */
export function toFilters(columns: readonly ColumnInfo[], state: ReadonlyMap<number, ColFilter>): { filters: Filter[]; errors: Map<number, string> } {
  const filters: Filter[] = [];
  const errors = new Map<number, string>();
  for (const col of [...state.keys()].sort((a, b) => a - b)) {
    const f = state.get(col)!;
    const info = columns[col];
    if (!info || !info.filterable || !isActive(f)) continue;
    if (f.missing === 'only') {
      filters.push({ col, op: 'is_missing' });
      continue;
    }
    if (f.missing === 'hide') filters.push({ col, op: 'not_missing' });
    if (f.min?.trim() || f.max?.trim()) {
      try {
        const min = parseBound(info, f.min ?? '');
        const max = parseBound(info, f.max ?? '', true);
        const r: Filter = { col, op: 'range' };
        if (min !== undefined) r.min = min;
        if (max !== undefined) r.max = max;
        filters.push(r);
      } catch (e) {
        errors.set(col, (e as Error).message);
      }
    }
    if (f.values !== undefined) filters.push({ col, op: 'in', values: f.values });
    if (f.text) {
      const t: Filter = { col, op: f.mode ?? 'contains', text: f.text };
      if (f.caseSensitive) t.case_sensitive = true;
      filters.push(t);
    }
  }
  return { filters, errors };
}

/**
 * The widget states that show a set of filters (after a hide and show, a Reopen or a re-apply): the
 * inverse of toFilters for the filters that it makes. Range bounds come back as text that gives
 * exactly the same bounds.
 */
export function fromFilters(columns: readonly ColumnInfo[], filters: readonly Filter[]): Map<number, ColFilter> {
  const out = new Map<number, ColFilter>();
  const get = (c: number) => {
    let f = out.get(c);
    if (!f) out.set(c, (f = {}));
    return f;
  };
  for (const f of filters) {
    const info = columns[f.col];
    if (!info) continue;
    const s = get(f.col);
    switch (f.op) {
      case 'is_missing': s.missing = 'only'; break;
      case 'not_missing': s.missing = 'hide'; break;
      case 'range':
        if (f.min !== undefined) s.min = exactBoundText(info, f.min);
        if (f.max !== undefined) s.max = exactBoundText(info, f.max);
        break;
      case 'in': s.values = [...f.values]; break;
      case 'contains': case 'starts_with': case 'equals': case 'regex':
        s.text = f.text;
        s.mode = f.op;
        if (f.case_sensitive) s.caseSensitive = true;
        break;
      default: break;
    }
  }
  return out;
}

/** The label of a level in a checklist. */
export function levelLabel(v: Scalar): string {
  if (v === null) return 'NA';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (v === '') return '(empty)';
  return String(v);
}
