/**
 * The widgets after Cancel: they go back to the filters of the view. Pure function, no DOM.
 */
import type { ColumnInfo, Filter } from '../../../protocol/types.ts';
import { fromFilters, toFilters, type ColFilter } from './filterModel.ts';

/**
 * The new states of the widgets that do not show `filters`. The function leaves out a widget that already shows its
 * filter (its text stays as the user typed it), and a widget whose text does not parse (it is marked). A widget
 * that becomes empty keeps its text mode.
 */
export function revertedWidgets(columns: readonly ColumnInfo[], state: ReadonlyMap<number, ColFilter>, filters: readonly Filter[]): Map<number, ColFilter> {
  const want = fromFilters(columns, filters);
  const out = new Map<number, ColFilter>();
  for (const col of new Set([...state.keys(), ...want.keys()])) {
    const now = state.get(col) ?? {};
    const shown = toFilters(columns, new Map([[col, now]])).filters;
    if (JSON.stringify(shown) === JSON.stringify(filters.filter((f) => f.col === col))) continue;
    const next = want.get(col) ?? {};
    if (next.text === undefined) {
      if (now.mode !== undefined) next.mode = now.mode;
      if (now.caseSensitive !== undefined) next.caseSensitive = now.caseSensitive;
    }
    out.set(col, next);
  }
  return out;
}
