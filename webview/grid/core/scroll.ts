/**
 * Logical scroll: the vertical position is a (fractional) row index, never pixels, because
 * 30M rows × 22 px would be more than the limit of approximately 32M pixels for a browser element. The
 * horizontal position is in pixels. The same thumb calculation serves the two scroll bars. Pure functions, no DOM.
 */

/** The rows that fit fully in the body. Always 1 or more. */
export function visibleRows(bodyH: number, rowH: number): number {
  return Math.max(1, Math.floor(bodyH / rowH));
}

/** The largest first-row position: the last row is then fully visible at the bottom. */
export function maxTop(nrows: number, visible: number): number {
  return Math.max(0, nrows - visible);
}

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

export interface Thumb {
  /** The start of the thumb, from the start of the track. */
  start: number;
  len: number;
}

/**
 * The thumb geometry for a track of `trackLen` pixels that shows `visible` of `total` units at position
 * `pos` (0..maxPos). The thumb is never shorter than `minLen`. Thus, for 30M rows, its size does not show
 * the ratio, but its position still maps linearly to the row: firstRow = fraction × maxPos.
 */
export function thumb(trackLen: number, visible: number, total: number, pos: number, maxPos: number, minLen: number): Thumb {
  if (trackLen <= 0) return { start: 0, len: 0 };
  const len = Math.min(trackLen, Math.max(minLen, total > 0 ? (trackLen * visible) / total : trackLen));
  const room = trackLen - len;
  const start = maxPos > 0 && room > 0 ? (clamp(pos, 0, maxPos) / maxPos) * room : 0;
  return { start, len };
}

/** The position for a thumb whose start is at `start` pixels (from a drag): the inverse of `thumb`. */
export function posFromThumb(start: number, trackLen: number, thumbLen: number, maxPos: number): number {
  const room = trackLen - thumbLen;
  if (room <= 0 || maxPos <= 0) return 0;
  return clamp(start / room, 0, 1) * maxPos;
}

/** The row position for a thumb drag, rounded to a whole row, so that a dragged view starts on a row boundary. */
export function rowFromThumb(start: number, trackLen: number, thumbLen: number, nrows: number, visible: number): number {
  return Math.round(posFromThumb(start, trackLen, thumbLen, maxTop(nrows, visible)));
}

/** Changes the delta of a wheel event to pixels (deltaMode 0 pixels, 1 lines, 2 pages). */
export function wheelPixels(delta: number, mode: number, lineH: number, pageLen: number): number {
  return mode === 1 ? delta * lineH : mode === 2 ? delta * pageLen : delta;
}

/** The new top that brings `row` into view with the smallest movement. */
export function topToReveal(row: number, top: number, visible: number, nrows: number): number {
  let t = top;
  if (row < t) t = row;
  else if (row > t + visible - 1) t = row - visible + 1;
  return clamp(t, 0, maxTop(nrows, visible));
}

/** The top that puts `row` in the center (Go to row). */
export function topToCenter(row: number, visible: number, nrows: number): number {
  return clamp(row - Math.floor(visible / 2), 0, maxTop(nrows, visible));
}
