// Tile keys, the fetch planner (prefetch, fast drags, cancel) and the LRU cache.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CACHE_BYTES, GROUP_COLS, MAX_INFLIGHT, MAX_INFLIGHT_FAST, TILE_ROWS, TileCache,
  groupCount, planFetch, tileBlock, tileGroup, tileKey, tileSpan, visibleTiles, type PlanInput, type TileGrid,
} from '../../webview/grid/core/tiles.ts';

const BIG: TileGrid = { nrows: 30_000_000, ncols: 30 };
const WIDE: TileGrid = { nrows: 1_000_000, ncols: 5000 };

function plan(p: Partial<PlanInput> & Pick<PlanInput, 'grid' | 'vp'>, cached: Iterable<number> = [], inflight: Iterable<number> = []) {
  const c = new Set(cached);
  return planFetch({ fast: false, isCached: (k) => c.has(k), inflight, isBlocked: () => false, ...p });
}

describe('tiles', () => {
  test('keys and spans', () => {
    assert.equal(groupCount(BIG), 1);
    assert.equal(groupCount(WIDE), Math.ceil(5000 / GROUP_COLS));
    const k = tileKey(WIDE, 100, 7);
    assert.equal(tileBlock(WIDE, k), 100);
    assert.equal(tileGroup(WIDE, k), 7);
    const s = tileSpan(WIDE, k);
    assert.equal(s.rowStart, 100 * TILE_ROWS);
    assert.equal(s.rowCount, TILE_ROWS);
    assert.deepEqual([s.cols[0], s.cols.at(-1), s.cols.length], [7 * 32, 7 * 32 + 31, 32]);
    const last = tileSpan(BIG, tileKey(BIG, Math.floor((BIG.nrows - 1) / TILE_ROWS), 0));
    assert.equal(last.rowStart + last.rowCount, BIG.nrows, 'the last tile ends at the last row');
    assert.equal(last.cols.length, 30);
    const lastGroup = tileSpan(WIDE, tileKey(WIDE, 0, groupCount(WIDE) - 1));
    assert.equal(lastGroup.cols.at(-1), 4999);
  });

  test('visible tiles cover the viewport', () => {
    assert.deepEqual(visibleTiles(BIG, { r0: 250, r1: 275, c0: 0, c1: 12 }), [0, 1]);
    assert.deepEqual(visibleTiles(WIDE, { r0: 0, r1: 20, c0: 30, c1: 40 }), [tileKey(WIDE, 0, 0), tileKey(WIDE, 0, 1)]);
    assert.deepEqual(visibleTiles({ nrows: 0, ncols: 3 }, { r0: 0, r1: -1, c0: 0, c1: 2 }), []);
  });

  test('normal scrolling: visible first, then one tile row below and above', () => {
    const p = plan({ grid: BIG, vp: { r0: 1000, r1: 1023, c0: 0, c1: 10 } });
    assert.deepEqual(p.visible, [3]);
    assert.deepEqual(p.request, [3, 4, 2]);
    assert.deepEqual(p.cancel, []);
  });

  test('wide tables also prefetch one column group left and right', () => {
    const vp = { r0: 1000, r1: 1023, c0: 70, c1: 80 }; // group 2
    const p = plan({ grid: WIDE, vp });
    const key = (b: number, g: number) => tileKey(WIDE, b, g);
    assert.deepEqual(p.request, [key(3, 2), key(4, 2), key(2, 2), key(3, 3), key(3, 1)]);
  });

  test('cached and in-flight tiles are not requested again', () => {
    const p = plan({ grid: BIG, vp: { r0: 1000, r1: 1023, c0: 0, c1: 10 } }, [3], [4]);
    assert.deepEqual(p.request, [2]);
    assert.deepEqual(p.cancel, []);
  });

  test('tiles scrolled past are cancelled; neighbours are kept', () => {
    const p = plan({ grid: BIG, vp: { r0: 100_000, r1: 100_023, c0: 0, c1: 10 } }, [], [3, 4, 389, 391, 392]);
    // the block of row 100,000 is 390: keep 389..391, cancel the others
    assert.deepEqual(p.cancel.sort((a, b) => a - b), [3, 4, 392]);
    assert.deepEqual(p.request, [390]);
  });

  test('fast drags fetch only the visible tiles, at most two in flight, cancelling everything else', () => {
    // Row 15,000,000 is in block 58,593. The tile next to it is not prefetched during a drag.
    const p = plan({ grid: BIG, fast: true, vp: { r0: 15_000_000, r1: 15_000_023, c0: 0, c1: 10 } }, [], [5, 6, 58_594]);
    assert.deepEqual(p.cancel.sort((a, b) => a - b), [5, 6, 58_594]);
    assert.deepEqual(p.request, [58_593]);
    // A viewport across a tile boundary needs two tiles. A full fast queue requests nothing more.
    const q = plan({ grid: WIDE, fast: true, vp: { r0: 250, r1: 275, c0: 20, c1: 40 } });
    assert.equal(q.visible.length, 4);
    assert.equal(q.request.length, MAX_INFLIGHT_FAST);
    const r = plan({ grid: WIDE, fast: true, vp: { r0: 250, r1: 275, c0: 20, c1: 40 } }, [], q.request);
    assert.deepEqual(r.request, []);
    assert.deepEqual(r.cancel, []);
  });

  test('blocked tiles (BUSY) are not requested; the in-flight limit holds', () => {
    const p = planFetch({ grid: BIG, vp: { r0: 1000, r1: 1023, c0: 0, c1: 10 }, fast: false, isCached: () => false, inflight: [], isBlocked: (k) => k === 3 });
    assert.deepEqual(p.request, [4, 2]);
    const many = Array.from({ length: MAX_INFLIGHT }, (_, i) => 1000 + i);
    const full = plan({ grid: BIG, vp: { r0: 256_000, r1: 256_023, c0: 0, c1: 10 } }, [], many);
    assert.equal(full.cancel.length, MAX_INFLIGHT - 2, 'tiles next to the viewport stay in flight');
    assert.deepEqual(full.request, [999], 'cancelled tiles free their slots at once');
    const capped = plan({ grid: BIG, vp: { r0: 1000, r1: 1023, c0: 0, c1: 10 } }, [], [2, 3, 4]);
    assert.deepEqual(capped.request, []);
    const limited = planFetch({ grid: WIDE, vp: { r0: 250, r1: 275, c0: 0, c1: 4999 }, fast: false, isCached: () => false, inflight: [], isBlocked: () => false });
    assert.equal(limited.request.length, MAX_INFLIGHT, 'never more than the in-flight limit');
  });
});

describe('tile cache', () => {
  test('evicts least recently used tiles by bytes', () => {
    const c = new TileCache<string>(100);
    c.set(1, 'a', 40);
    c.set(2, 'b', 40);
    c.set(3, 'c', 40);
    assert.equal(c.bytes, 120);
    c.get(1); // 1 is now the most recent
    assert.deepEqual(c.evict(), [2]);
    assert.equal(c.bytes, 80);
    assert.ok(c.has(1) && c.has(3) && !c.has(2));
  });

  test('protected (visible) tiles survive eviction even over the cap', () => {
    const c = new TileCache<number>(50);
    for (let k = 0; k < 4; k++) c.set(k, k, 30);
    const out = c.evict((k) => k === 0 || k === 1);
    assert.deepEqual(out, [2, 3]);
    assert.equal(c.bytes, 60, 'over the cap until the protected tiles scroll away');
  });

  test('peek does not change recency; grow and replace keep the total right', () => {
    const c = new TileCache<number>(100);
    c.set(1, 1, 40);
    c.set(2, 2, 40);
    c.peek(1);
    c.grow(2, 30);
    assert.equal(c.bytes, 110);
    assert.deepEqual(c.evict(), [1]);
    c.set(2, 22, 10);
    assert.equal(c.bytes, 10);
    c.delete(2);
    assert.equal(c.bytes, 0);
    assert.equal(c.size, 0);
  });

  test('a 30-minute scroll never holds more than the cap plus the visible tiles', () => {
    const c = new TileCache<number>(CACHE_BYTES);
    const tile = 80 * 1024;
    let maxBytes = 0;
    for (let b = 0; b < 20000; b++) {
      c.set(b, b, tile);
      c.evict((k) => k >= b - 1);
      maxBytes = Math.max(maxBytes, c.bytes);
    }
    assert.ok(maxBytes <= CACHE_BYTES + tile, `max ${maxBytes}`);
  });
});
