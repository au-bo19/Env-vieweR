/**
 * A decoded tile with memoized cell text. Pure functions, no DOM. The typed arrays of the page view the frame buffer
 * that the extension sent, without a copy. The tile memoizes the formatted string of each cell the first time the grid
 * draws it. It reports the estimated size of these strings, so that the cache can count it.
 */
import type { ColumnInfo } from '../../../protocol/types.ts';
import { isTruncated, type DecodedColumn, type DecodedPage } from '../../../protocol/page.ts';
import { CellFormatter, type CellKind } from './format.ts';

/** The estimated bytes for one memoized string of `len` characters (header and UTF-16 data). */
export const stringCost = (len: number) => 32 + 2 * len;

export class TileData {
  readonly page: DecodedPage;
  readonly rowStart: number;
  readonly rowCount: number;
  /** The first column index of the group of the tile. */
  readonly col0: number;
  /** The bytes that the tile holds: the frame buffer and the memoized strings. */
  bytes: number;
  private readonly cols: (DecodedColumn | undefined)[];
  private readonly infos: (ColumnInfo | undefined)[];
  private readonly text: (string | undefined)[][];
  private readonly kinds: Uint8Array[];
  private readonly fmt: CellFormatter;
  /** The last kind that text() returned. */
  kind: CellKind = 0;

  constructor(page: DecodedPage, bufferBytes: number, col0: number, ncols: number, columns: readonly ColumnInfo[], fmt: CellFormatter) {
    this.page = page;
    this.rowStart = page.header.row_start;
    this.rowCount = page.header.row_count;
    this.col0 = col0;
    this.bytes = bufferBytes;
    this.fmt = fmt;
    this.cols = [];
    this.infos = [];
    this.text = [];
    this.kinds = [];
    for (let j = 0; j < ncols; j++) {
      this.cols.push(page.byCol.get(col0 + j));
      this.infos.push(columns[col0 + j]);
      this.text.push(new Array(this.rowCount));
      this.kinds.push(new Uint8Array(this.rowCount));
    }
  }

  /** True when the page contains column c. */
  hasCol(c: number): boolean {
    return this.cols[c - this.col0] !== undefined;
  }

  /**
   * The text of the absolute column `c`, row `i` in the tile. Sets `kind`. The estimated bytes that the
   * memoization adds go to `bytes` and to `grew`.
   */
  cell(c: number, i: number): string {
    const j = c - this.col0;
    const memo = this.text[j]!;
    const s = memo[i];
    if (s !== undefined) {
      this.kind = this.kinds[j]![i]! as CellKind;
      return s;
    }
    const col = this.cols[j];
    let t: string;
    if (!col) {
      t = '';
      this.kind = 0;
    } else {
      t = this.fmt.format(col, this.infos[j], i);
      this.kind = this.fmt.kind;
    }
    memo[i] = t;
    this.kinds[j]![i] = this.kind;
    const cost = stringCost(t.length);
    this.bytes += cost;
    this.grew += cost;
    return t;
  }

  /** The bytes that the memoization added since the caller last reset this value. */
  grew = 0;

  /** The agent cut the cell at 512 bytes. */
  truncated(c: number, i: number): boolean {
    const col = this.cols[c - this.col0];
    return !!col && isTruncated(col, i);
  }

  /** The original row number (from 0) of tile row i, from row_ids, or undefined when the page has no row_ids. */
  rowId(i: number): number | undefined {
    const ids = this.page.rowIds;
    if (!ids) return undefined;
    const v = ids[i]!;
    return typeof v === 'bigint' ? Number(v) : v;
  }
}
