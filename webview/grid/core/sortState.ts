/**
 * The sort keys as the header of the grid edits them. Pure functions, no DOM.
 *
 * - Click a header: ascending, then descending, then unsorted. The column becomes the only key.
 * - Shift+click: adds the column as the next key, or changes its direction in place if it is already a key
 *   (and removes it after descending).
 * A sort from the header always puts missing values last (`nulls_last: true`).
 */
import type { ColumnInfo, SortKey } from '../../../protocol/types.ts';

type Dir = 'asc' | 'desc' | null;

const dirOf = (keys: readonly SortKey[], col: number): Dir => {
  const k = keys.find((x) => x.col === col);
  return k ? (k.desc ? 'desc' : 'asc') : null;
};
const nextDir = (d: Dir): Dir => (d === null ? 'asc' : d === 'asc' ? 'desc' : null);

/** The keys after a header click on `col` (with or without Shift). */
export function clickSort(keys: readonly SortKey[], col: number, shift: boolean): SortKey[] {
  const next = nextDir(dirOf(keys, col));
  if (!shift) return next === null ? [] : [{ col, desc: next === 'desc', nulls_last: true }];
  const i = keys.findIndex((k) => k.col === col);
  if (i < 0) return [...keys, { col, desc: false, nulls_last: true }];
  if (next === null) return keys.filter((k) => k.col !== col);
  return keys.map((k) => (k.col === col ? { ...k, desc: next === 'desc' } : k));
}

/** The header mark for column `col`: "▲" or "▼", with the number of the key when there is more than one key. */
export function sortMark(keys: readonly SortKey[], col: number): string | null {
  const i = keys.findIndex((k) => k.col === col);
  if (i < 0) return null;
  const arrow = keys[i]!.desc ? '▼' : '▲';
  return keys.length > 1 ? `${arrow}${i + 1}` : arrow;
}

/** "price ↓, name ↑" for the status bar. */
export function sortDescription(keys: readonly SortKey[], columns: readonly ColumnInfo[]): string {
  return keys.map((k) => `${columns[k.col]?.name ?? `#${k.col}`} ${k.desc ? '↓' : '↑'}`).join(', ');
}

export const sameKeys = (a: readonly SortKey[], b: readonly SortKey[]) =>
  a.length === b.length && a.every((k, i) => k.col === b[i]!.col && k.desc === b[i]!.desc && k.nulls_last === b[i]!.nulls_last);
