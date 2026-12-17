/**
 * Column geometry: widths, prefix sums, the visible range for horizontal virtualization, and the hit
 * test for resize handles. Pure functions, no DOM. It operates for thousands of columns (binary search).
 */

export const MIN_COL_W = 36;
export const MAX_AUTO_COL_W = 360;

export class ColumnLayout {
  /** The own widths of the columns (automatic or set by the user). */
  private w: Float64Array;
  /**
   * The minimum widths while the filter row is open, so that the filter widget of each column is usable.
   * A minimum increases the drawn width, not the own width of the column: when the filter row closes, each
   * column gets its own width back.
   */
  private floor: Float64Array | null = null;
  /** x[c] is the left edge of column c in content pixels. x[n] is the total width. */
  private x: Float64Array;
  /** The columns that the user resized. The automatic width does not change them. */
  readonly userSized = new Set<number>();

  constructor(widths: readonly number[]) {
    this.w = Float64Array.from(widths, (v) => Math.max(MIN_COL_W, v));
    this.x = new Float64Array(widths.length + 1);
    this.recompute(0);
  }

  get count(): number {
    return this.w.length;
  }

  get total(): number {
    return this.x[this.w.length]!;
  }

  /** The drawn width: the own width of the column, or its minimum while a minimum is set. */
  width(c: number): number {
    const f = this.floor?.[c] ?? 0;
    return Math.max(this.w[c]!, f);
  }

  /** The own width of the column, without the minimum. */
  ownWidth(c: number): number {
    return this.w[c]!;
  }

  /** Sets (or with null clears) the minimum widths. False when there was nothing to clear. */
  setFloors(floors: readonly number[] | null): boolean {
    if (floors === null && this.floor === null) return false;
    this.floor = floors === null ? null : Float64Array.from({ length: this.w.length }, (_, c) => floors[c] ?? 0);
    this.recompute(0);
    return true;
  }

  left(c: number): number {
    return this.x[c]!;
  }

  right(c: number): number {
    return this.x[c + 1]!;
  }

  private recompute(from: number): void {
    for (let c = from; c < this.w.length; c++) this.x[c + 1] = this.x[c]! + this.width(c);
  }

  /** Sets a width. Returns true if the width changed. */
  setWidth(c: number, width: number, byUser = false): boolean {
    const v = Math.max(MIN_COL_W, Math.round(width));
    if (byUser) this.userSized.add(c);
    if (this.w[c] === v) return false;
    this.w[c] = v;
    this.recompute(c);
    return true;
  }

  /** Sets more than one width with one prefix-sum update. */
  setWidths(widths: Iterable<[number, number]>): boolean {
    let from = Infinity;
    for (const [c, width] of widths) {
      const v = Math.max(MIN_COL_W, Math.round(width));
      if (this.w[c] !== v) {
        this.w[c] = v;
        from = Math.min(from, c);
      }
    }
    if (from === Infinity) return false;
    this.recompute(from);
    return true;
  }

  /** The column that contains content x, or -1 outside all columns. */
  colAt(cx: number): number {
    const n = this.w.length;
    if (n === 0 || cx < 0 || cx >= this.total) return -1;
    let lo = 0, hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.x[mid]! <= cx) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** The columns visible in [scrollX, scrollX + viewW): an inclusive range. c1 < c0 when there are none. */
  visibleRange(scrollX: number, viewW: number): [number, number] {
    const n = this.w.length;
    if (n === 0 || viewW <= 0) return [0, -1];
    const c0 = Math.max(0, this.colAt(Math.max(0, scrollX)));
    let c1 = this.colAt(Math.min(this.total - 0.001, scrollX + viewW - 0.001));
    if (c1 < 0) c1 = n - 1;
    return [c0, c1];
  }

  /** The column whose right edge is within `tol` pixels of content x, or -1. */
  edgeAt(cx: number, tol: number): number {
    const c = this.colAt(cx);
    if (c >= 0 && Math.abs(this.right(c) - cx) <= tol) return c;
    if (c > 0 && Math.abs(this.right(c - 1) - cx) <= tol) return c - 1;
    if (c < 0 && this.w.length > 0 && Math.abs(this.total - cx) <= tol) return this.w.length - 1;
    return -1;
  }

  /** The widths that the user set, to save the view state. */
  userWidths(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const c of this.userSized) out[c] = this.w[c]!;
    return out;
  }
}

/** The scrollX that keeps column `c` at the same screen position after the widths to its left changed. */
export function anchoredScrollX(layout: ColumnLayout, c: number, offsetInCol: number): number {
  return layout.left(c) + offsetInCol;
}
