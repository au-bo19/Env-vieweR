// The logical scroll mapping and the scroll bar geometry at 30M rows.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  maxTop, posFromThumb, rowFromThumb, thumb, topToCenter, topToReveal, visibleRows, wheelPixels,
} from '../../webview/grid/core/scroll.ts';

const N = 30_000_000;
const ROW_H = 22;
const BODY_H = 565 - 38 - 12;
const VIS = visibleRows(BODY_H, ROW_H);
const MIN = 24;

describe('scroll mapping', () => {
  test('visible rows and the last position', () => {
    assert.equal(VIS, 23);
    assert.equal(maxTop(N, VIS), N - VIS);
    assert.equal(maxTop(5, VIS), 0, 'a short table does not scroll');
    assert.equal(visibleRows(0, ROW_H), 1);
  });

  test('the thumb keeps its minimum size at 30M rows and spans the track', () => {
    const t0 = thumb(BODY_H, VIS, N, 0, maxTop(N, VIS), MIN);
    assert.equal(t0.len, MIN);
    assert.equal(t0.start, 0);
    const t1 = thumb(BODY_H, VIS, N, maxTop(N, VIS), maxTop(N, VIS), MIN);
    assert.equal(t1.start + t1.len, BODY_H, 'at the end the thumb touches the bottom');
    const small = thumb(BODY_H, VIS, 46, 0, maxTop(46, VIS), MIN);
    assert.equal(Math.round(small.len), Math.round((BODY_H * VIS) / 46), 'a short table gets a proportional thumb');
  });

  test('thumb position and row round-trip within one pixel of travel everywhere', () => {
    const mt = maxTop(N, VIS);
    const room = BODY_H - MIN;
    const rowsPerPixel = mt / room;
    for (const row of [0, 1, 255, 256, 12_345_678, 12_300_000, N / 2, mt - 1, mt]) {
      const t = thumb(BODY_H, VIS, N, row, mt, MIN);
      const back = rowFromThumb(t.start, BODY_H, t.len, N, VIS);
      assert.ok(Math.abs(back - row) <= 1, `row ${row} → thumb ${t.start} → row ${back}`);
    }
    // A drag of one pixel moves approximately rowsPerPixel rows, and each pixel position maps to a valid row.
    let prev = -1;
    for (let px = 0; px <= room; px += 1) {
      const r = rowFromThumb(px, BODY_H, MIN, N, VIS);
      assert.ok(r >= 0 && r <= mt && Number.isInteger(r));
      if (prev >= 0) assert.ok(Math.abs(r - prev - rowsPerPixel) <= 1);
      prev = r;
    }
  });

  test('the first and last rows are reachable by dragging, and drags clamp', () => {
    const mt = maxTop(N, VIS);
    assert.equal(rowFromThumb(-50, BODY_H, MIN, N, VIS), 0);
    assert.equal(rowFromThumb(BODY_H - MIN, BODY_H, MIN, N, VIS), mt);
    assert.equal(rowFromThumb(BODY_H * 2, BODY_H, MIN, N, VIS), mt);
    assert.equal(posFromThumb(10, 100, 100, 50), 0, 'no room: no movement');
  });

  test('wheel deltas in pixels, lines and pages', () => {
    assert.equal(wheelPixels(3, 0, ROW_H, 500), 3);
    assert.equal(wheelPixels(3, 1, ROW_H, 500), 66);
    assert.equal(wheelPixels(1, 2, ROW_H, 500), 500);
  });

  test('reveal moves as little as possible; Go to row centers', () => {
    assert.equal(topToReveal(100, 90, VIS, N), 90, 'already visible');
    assert.equal(topToReveal(50, 90, VIS, N), 50);
    assert.equal(topToReveal(200, 90, VIS, N), 200 - VIS + 1);
    assert.equal(topToReveal(N - 1, 0, VIS, N), N - VIS);
    assert.equal(topToCenter(12_300_000, VIS, N), 12_300_000 - Math.floor(VIS / 2));
    assert.equal(topToCenter(3, VIS, N), 0);
    assert.equal(topToCenter(N - 1, VIS, N), N - VIS);
  });
});
