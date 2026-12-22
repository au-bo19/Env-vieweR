/**
 * The selection (one rectangle, from an anchor to the active cell), the copy limit, and the TSV output.
 * Pure functions, no DOM.
 */
import { isTruncated, type DecodedPage } from '../../../protocol/page.ts';
import type { ColumnInfo } from '../../../protocol/types.ts';
import { MAX_COPY_CELLS } from '../../shared/messages.ts';
import { CellFormatter, sep3 } from './format.ts';

export interface Cell { r: number; c: number }
/** An inclusive, normalized rectangle. */
export interface Range { r0: number; c0: number; r1: number; c1: number }

export class Selection {
  anchor: Cell = { r: 0, c: 0 };
  active: Cell = { r: 0, c: 0 };
  /** Full rows, selected from the row-number column. */
  wholeRows = false;

  range(): Range {
    return {
      r0: Math.min(this.anchor.r, this.active.r), r1: Math.max(this.anchor.r, this.active.r),
      c0: Math.min(this.anchor.c, this.active.c), c1: Math.max(this.anchor.c, this.active.c),
    };
  }

  /** Moves the active cell, limited to the table. Extends the range when `extend` is true, else collapses it. */
  moveTo(r: number, c: number, extend: boolean, nrows: number, ncols: number): void {
    const cell = { r: clampInt(r, 0, nrows - 1), c: clampInt(c, 0, ncols - 1) };
    this.active = cell;
    if (!extend) {
      this.anchor = { ...cell };
      this.wholeRows = false;
    }
  }

  selectAll(nrows: number, ncols: number): void {
    this.anchor = { r: 0, c: 0 };
    this.active = { r: Math.max(0, nrows - 1), c: Math.max(0, ncols - 1) };
  }

  /** Selects rows r0..r1 across all columns. */
  selectRows(r0: number, r1: number, ncols: number): void {
    this.anchor = { r: r0, c: 0 };
    this.active = { r: r1, c: Math.max(0, ncols - 1) };
    this.wholeRows = true;
  }

  contains(r: number, c: number): boolean {
    const g = this.range();
    return r >= g.r0 && r <= g.r1 && c >= g.c0 && c <= g.c1;
  }
}

const clampInt = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.trunc(x)));

export function cellCount(g: Range): number {
  return (g.r1 - g.r0 + 1) * (g.c1 - g.c0 + 1);
}

/** Null when the range can be copied, else the plain sentence to show. */
export function copyRefusal(g: Range, limit = MAX_COPY_CELLS): string | null {
  const n = cellCount(g);
  if (n <= limit) return null;
  return `Copy is limited to ${sep3(String(limit))} cells; the selection has ${sep3(String(n))}.`;
}

/** One TSV field: quoted (with doubled quotes) when it contains a tab, a newline or a quote, as spreadsheets expect. */
export function tsvField(s: string): string {
  if (!/[\t\n\r"]/.test(s)) return s;
  return '"' + s.replace(/"/g, '""') + '"';
}

/** Rows of fields to TSV text, with "\n" line ends (no CR) and no newline at the end. */
export function toTsv(rows: readonly (readonly string[])[]): string {
  return rows.map((r) => r.map(tsvField).join('\t')).join('\n');
}

const fullFmt = new CellFormatter(true);

/** The full value of a cell of a page (column `c`, row `i` in the page), for a copy and the cell popover. */
export function fullCellText(page: DecodedPage, columns: readonly ColumnInfo[], c: number, i: number): string {
  const col = page.byCol.get(c);
  return col ? fullFmt.format(col, columns[c], i) : '';
}

/** Adds the rows of a page to `rows` as full values. Returns the number of cells that the agent cut. */
export function addCopyRows(rows: string[][], page: DecodedPage, columns: readonly ColumnInfo[], cols: readonly number[]): number {
  let cut = 0;
  for (let i = 0; i < page.header.row_count; i++) {
    rows.push(cols.map((c) => fullCellText(page, columns, c, i)));
    for (const c of cols) {
      const col = page.byCol.get(c);
      if (col && isTruncated(col, i)) cut++;
    }
  }
  return cut;
}

/** Splits rows [r0, r1] into chunks of `chunk` rows at most, for the requests. */
export function rowChunks(r0: number, r1: number, chunk: number): [number, number][] {
  const out: [number, number][] = [];
  for (let s = r0; s <= r1; s += chunk) out.push([s, Math.min(chunk, r1 - s + 1)]);
  return out;
}
