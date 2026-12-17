// Writes sample cells of the reference generator of the mock as JSON, for agents/python/tests/test_fixture.py.
import { cell, CYCLE, mix, type ColKind } from '../../../mock/table.ts';

const kinds: ColKind[] = ['id', ...CYCLE];
const out: [string, number, number, unknown][] = [];
const rows = [0, 1, 2, 3, 97, 1000, 12_345_678, 29_999_999];
for (let i = 0; i < 300; i++) rows.push(mix(i, 77) % 30_000_000);
for (const r of rows) {
  for (const [k, kind] of kinds.entries()) {
    for (const c of [k, k + 7, k + 20]) {
      const v = cell(kind, r, c);
      out.push([kind, r, c, typeof v === 'bigint' ? `big:${v}` : typeof v === 'number' && Number.isNaN(v) ? 'NaN' : v]);
    }
  }
}
const mixes = [[0, 0], [1, 2], [4294967295, 5], [123456789, 987654321], [30_000_000, 1029]].map(([a, b]) => [a, b, mix(a!, b!)]);
process.stdout.write(JSON.stringify({ cells: out, mixes }));
