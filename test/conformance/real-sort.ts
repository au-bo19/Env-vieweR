// Checks on a REAL `big` table of 30,000,000 rows, shared by conformance-real.ts (Python: pandas, polars) and
// conformance-real-jl.ts (Julia DataFrame).
//
// The expected answers come from the generator (agents/mock/table.ts, mix()) through the TS reference engine,
// without 30M rows in memory:
// - the first page of each sort exactly. A candidate scan keeps the best 256 rows (most rows need one comparison with
//   the current 256th row), then sorts them.
// - order invariants on sampled pages: the test computes the keys of the page's row IDs again from mix(). They must be
//   in order (ties by row number), and the pages must join in order.
// - nrows_visible exactly for filters and a search: a count pass.
// The checks compare only row IDs, so the cell encodings of the agents (the datetimes of Julia in ms) are not important.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentConnection } from '../../src/ipc/connection.ts';
import type { PageHeader } from '../../protocol/types.ts';
import { framePayload } from '../../protocol/framing.ts';
import { refTableOf, standardTable } from '../../agents/mock/table.ts';
import { compareRows, compileRowFilter, type RefTable } from '../../protocol/conformance/session/reference-engine.ts';

type Key = { col: number; desc: boolean; nulls_last: boolean };

const NROWS = 30_000_000;
const FIRST = 256;

let cached: RefTable | undefined;
const refBig = (): RefTable => (cached ??= refTableOf(standardTable(NROWS, 30)));

/** The first k rows of the sorted order (of the `pass` rows when given), by a candidate scan. */
export function topRows(t: RefTable, keys: readonly Key[], k: number, pass?: (r: number) => boolean): number[] {
  const cmp = compareRows(t, keys);
  const best: number[] = [];
  for (let r = 0; r < t.nrows; r++) {
    if (pass && !pass(r)) continue;
    if (best.length === k && cmp(r, best[k - 1]!) >= 0) continue;
    let lo = 0, hi = best.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cmp(best[mid]!, r) < 0) lo = mid + 1;
      else hi = mid;
    }
    best.splice(lo, 0, r);
    if (best.length > k) best.pop();
  }
  return best;
}

/** The row IDs of a page (original rows from 0). [] when the view is in natural order and sends none. */
async function pageIds(conn: AgentConnection, vid: string, start: number, count: number): Promise<{ ids: number[]; h: PageHeader }> {
  const { result: h, frame } = await conn.request('get_page', { view_id: vid, row_start: start, row_count: count, columns: [0] });
  const payload = framePayload(frame);
  const ri = h.row_ids;
  if (!ri) return { ids: [], h };
  const buf = payload.subarray(ri.values.offset, ri.values.offset + ri.values.length);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const ids: number[] = [];
  const w = ri.encoding === 'i32' ? 4 : 8;
  for (let o = 0; o + w <= buf.byteLength; o += w) ids.push(w === 4 ? dv.getInt32(o, true) : Number(dv.getBigInt64(o, true)));
  return { ids, h };
}

const SORTS: { name: string; keys: Key[] }[] = [
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((c) => ({ name: `column ${c} ascending`, keys: [{ col: c, desc: false, nulls_last: true }] })),
  ...[1, 2, 7].map((c) => ({ name: `column ${c} descending, missing first`, keys: [{ col: c, desc: true, nulls_last: false }] })),
  { name: 'cat ↑, f64 ↓', keys: [{ col: 5, desc: false, nulls_last: true }, { col: 1, desc: true, nulls_last: true }] },
  { name: 'bool ↓, str_lo ↑, i32 ↑', keys: [{ col: 6, desc: true, nulls_last: true }, { col: 9, desc: false, nulls_last: true }, { col: 10, desc: false, nulls_last: true }] },
];

const FILTERS: { name: string; filters: unknown[]; search?: { text: string; case_sensitive?: boolean } }[] = [
  { name: 'a float range', filters: [{ col: 1, op: 'range', min: -1, max: 1 }] },
  { name: 'strings in a set, with missing', filters: [{ col: 9, op: 'in', values: ['alpha', 'tango', null] }] },
  { name: 'is_missing on a nullable int64', filters: [{ col: 7, op: 'is_missing' }] },
  { name: 'contains on long strings', filters: [{ col: 2, op: 'contains', text: 'zenqua' }] },
  { name: 'a categorical level and a date range', filters: [{ col: 5, op: 'in', values: ['red'] }, { col: 8, op: 'range', min: 12000, max: 15000 }] },
  { name: 'search with a narrow filter', filters: [{ col: 1, op: 'range', min: 0, max: 0.001 }], search: { text: 'KALO' } },
];

/** Registers the tests inside the describe of the caller. `conn()` gives the connected agent. */
export function realSortTests(conn: () => AgentConnection): void {
  let vid = '';
  const req = async (method: string, params: object) =>
    (await conn().request(method as 'set_sort', { view_id: vid, ...params } as never)).result as { view_version: number; nrows_visible: number };

  test('real 30M: open big for sorting', async () => {
    vid = (await conn().request('open_view', { path: [{ name: 'big' }] })).result.view_id;
    refBig();
  });

  for (const s of SORTS) {
    test(`real 30M: sort ${s.name}: the first page exactly, sampled pages in order`, async () => {
      const t = refBig();
      const r = await req('set_sort', { keys: s.keys });
      assert.equal(r.nrows_visible, NROWS);
      const want = topRows(t, s.keys, FIRST);
      const first = await pageIds(conn(), vid, 0, FIRST);
      assert.equal(first.h.view_version, r.view_version);
      assert.deepEqual(first.ids, want, 'the first page');
      const cmp = compareRows(t, s.keys);
      for (const start of [FIRST - 1, 7_654_321, 15_000_000, NROWS - 500]) {
        const { ids } = await pageIds(conn(), vid, start, 500);
        assert.equal(ids.length, Math.min(500, NROWS - start));
        for (let i = 1; i < ids.length; i++) {
          assert.ok(cmp(ids[i - 1]!, ids[i]!) < 0, `rows ${start + i - 1} and ${start + i} out of order (ids ${ids[i - 1]}, ${ids[i]})`);
        }
      }
      if (s.keys.length === 1) await req('set_sort', { keys: [] });
    });
  }

  for (const f of FILTERS) {
    test(`real 30M: filter ${f.name}: nrows_visible exactly, the first rows in order`, async () => {
      const t = refBig();
      const r = await req('set_filter', { filters: f.filters, ...(f.search ? { search: f.search } : {}) });
      const pred = compileRowFilter(t, f.filters, f.search)!;
      let n = 0;
      let firstRows: number[] = [];
      for (let row = 0; row < t.nrows; row++) {
        if (pred(row)) {
          if (firstRows.length < FIRST) firstRows.push(row);
          n++;
        }
      }
      assert.equal(r.nrows_visible, n, 'nrows_visible');
      // The view keeps the last multi-key sort (bool ↓, str_lo ↑, i32 ↑): the first visible rows in that order.
      const keys = SORTS[SORTS.length - 1]!.keys;
      const want = topRows(t, keys, Math.min(FIRST, n), pred);
      const { ids } = await pageIds(conn(), vid, 0, FIRST);
      assert.deepEqual(ids, want, 'the first visible rows in sort order');
      if (firstRows.length === 0) assert.equal(ids.length, 0);
    });
  }

  test('real 30M: clear the filter and the sort; the view is back to natural order', async () => {
    await req('set_filter', { filters: [] });
    const r = await req('set_sort', { keys: [] });
    assert.equal(r.nrows_visible, NROWS);
    const { ids, h } = await pageIds(conn(), vid, 1000, 3);
    assert.ok(ids.length === 0 || ids.join() === '1000,1001,1002', ids.join());
    assert.equal(h.row_count, 3);
    await conn().request('close_view', { view_id: vid });
  });
}
