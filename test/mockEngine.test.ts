// The engine of the mock agent against the reference engine (property tests with a seeded mix()), and the rules of the
// reference engine on hand-made cases.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { ColumnInfo, Filter, SortKey } from '../protocol/types.ts';
import {
  cmpCodePoints, compileRowFilter, parseNumberQuery, refProfile, refSort, refVisible, type RefTable,
} from '../protocol/conformance/session/reference-engine.ts';
import { KeyCache, sortAll, topK, type JobCtx } from '../agents/mock/engine.ts';
import { mix, refTableOf, sfTable, standardTable, type MockTableSpec } from '../agents/mock/table.ts';

const ctx: JobCtx = { cancelled: false, async tick() { /* no pauses */ } };

/** A seeded generator: mix() over a counter. */
function rng(seed: number) {
  let i = 0;
  return { next: () => mix(seed, i++), pick: <T>(a: readonly T[]) => a[mix(seed, i++) % a.length]!, chance: (p: number) => mix(seed, i++) / 4294967296 < p };
}

function sortable(t: RefTable): number[] {
  return t.columns.map((c, i) => (c.info.sortable ? i : -1)).filter((i) => i >= 0);
}

async function checkSorts(name: string, spec: MockTableSpec, trials: number, seed: number): Promise<void> {
  const ref = refTableOf(spec);
  const cache = new KeyCache();
  const cols = sortable(ref);
  const g = rng(seed);
  for (let t = 0; t < trials; t++) {
    const n = 1 + (t % 3);
    const keyCols = [...cols].sort(() => (g.next() & 1) - 0.5).slice(0, n);
    const keys: SortKey[] = keyCols.map((col) => ({ col, desc: g.chance(0.5), nulls_last: g.chance(0.7) }));
    const kc = await Promise.all(keys.map((k) => cache.get(ctx, spec, ref, k.col, name)));
    const got = Array.from(await sortAll(ctx, ref, keys, kc));
    const want = refSort(ref, keys);
    assert.deepEqual(got, want, `${name}: ${JSON.stringify(keys)}`);
    const top = await topK(ctx, ref, keys, kc, null, 100);
    if (top) assert.deepEqual(Array.from(top), want.slice(0, 100), `${name} top-k: ${JSON.stringify(keys)}`);
  }
}

describe('mock engine against the reference engine', () => {
  test('sf: every sortable column, both directions, both NaN/missing placements', async () => {
    const spec = sfTable();
    const ref = refTableOf(spec);
    const cache = new KeyCache();
    for (const col of sortable(ref)) {
      for (const desc of [false, true]) {
        for (const nulls_last of [true, false]) {
          const keys = [{ col, desc, nulls_last }];
          const got = Array.from(await sortAll(ctx, ref, keys, [await cache.get(ctx, spec, ref, col, 'sf')]));
          assert.deepEqual(got, refSort(ref, keys), `${spec.names[col]} desc=${desc} nulls_last=${nulls_last}`);
        }
      }
    }
  });

  test('random multi-key sorts and top-k (seeded): sf and a 4,000-row standard table', async () => {
    await checkSorts('sf', sfTable(), 40, 11);
    await checkSorts('std', standardTable(4000, 11), 25, 12);
  });

  test('a sort is a permutation, in order, ties by row', async () => {
    const spec = standardTable(20000, 11);
    const ref = refTableOf(spec);
    const keys: SortKey[] = [{ col: 5, desc: true, nulls_last: true }]; // cat: many ties
    const perm = await sortAll(ctx, ref, keys, [await new KeyCache().get(ctx, spec, ref, 5, 's')]);
    const seen = new Uint8Array(spec.nrows);
    for (const r of perm) seen[r] = 1;
    assert.ok(seen.every((x) => x === 1), 'a permutation');
    const cmp = (a: number, b: number) => {
      const va = ref.columns[5]!.value(a), vb = ref.columns[5]!.value(b);
      if (va === null || vb === null) return (va === null ? 1 : 0) - (vb === null ? 1 : 0);
      return (vb as number) - (va as number);
    };
    for (let i = 1; i < perm.length; i++) {
      const c = cmp(perm[i - 1]!, perm[i]!);
      assert.ok(c < 0 || (c === 0 && perm[i - 1]! < perm[i]!), `rows ${i - 1} and ${i}`);
    }
  });
});

describe('reference engine rules', () => {
  const info = (lt: ColumnInfo['logical_type'], extra: Partial<ColumnInfo> = {}): ColumnInfo => ({ name: lt, logical_type: lt, type_name: lt, nullable: true, sortable: true, filterable: true, ...extra });
  const table = (cols: { info: ColumnInfo; vals: (number | bigint | string | boolean | null)[]; levels?: string[] }[]): RefTable => ({
    nrows: cols[0]!.vals.length,
    columns: cols.map((c) => ({ info: c.info, ...(c.levels ? { levels: c.levels } : {}), value: (r: number) => c.vals[r]! })),
  });

  test('NaN after numbers, then missing; nulls_last false mirrors it; -0 equals 0; ties by row in both directions', () => {
    const t = table([{ info: info('float64'), vals: [1, NaN, null, -0, 0, 2, NaN, 1] }]);
    assert.deepEqual(refSort(t, [{ col: 0, desc: false, nulls_last: true }]), [3, 4, 0, 7, 5, 1, 6, 2]);
    assert.deepEqual(refSort(t, [{ col: 0, desc: true, nulls_last: true }]), [5, 0, 7, 3, 4, 1, 6, 2]);
    assert.deepEqual(refSort(t, [{ col: 0, desc: false, nulls_last: false }]), [2, 1, 6, 3, 4, 0, 7, 5]);
  });

  test('strings by code point: astral after U+FF5A, "a" before "a\\0", É before é', () => {
    assert.ok(cmpCodePoints('😀', 'ｚ') > 0);
    assert.ok('😀' < 'ｚ', 'UTF-16 order would differ');
    assert.ok(cmpCodePoints('a', 'a\0') < 0);
    assert.ok(cmpCodePoints('É', 'é') < 0);
    assert.ok(cmpCodePoints('Z', 'a') < 0);
  });

  test('filters: range with 64-bit bounds, in with null, text case folding, regex errors', () => {
    const t = table([
      { info: info('int64'), vals: [9007199254740993n, 5n, null, -1n] },
      { info: info('string'), vals: ['Éclair', 'éclair', null, 'abc'] },
      { info: info('categorical'), vals: [0, 1, null, 2], levels: ['low', 'high', 'mid'] },
    ]);
    const rows = (f: Filter[], s?: { text: string; case_sensitive?: boolean }) => refVisible(t, [], f, s);
    assert.deepEqual(rows([{ col: 0, op: 'range', min: '9007199254740992' }]), [0]);
    assert.deepEqual(rows([{ col: 0, op: 'range', max: 5, include_missing: true }]), [1, 2, 3]);
    assert.deepEqual(rows([{ col: 1, op: 'in', values: ['abc', null] }]), [2, 3]);
    assert.deepEqual(rows([{ col: 1, op: 'contains', text: 'ÉCL' }]), [0, 1]);
    assert.deepEqual(rows([{ col: 1, op: 'contains', text: 'Écl', case_sensitive: true }]), [0]);
    assert.deepEqual(rows([{ col: 2, op: 'starts_with', text: 'H' }]), [1]);
    assert.deepEqual(rows([{ col: 1, op: 'regex', text: '^[ée]c' }]), [0, 1]);
    assert.throws(() => compileRowFilter(t, [{ col: 1, op: 'regex', text: '(' }]), /Invalid regular expression/);
    assert.throws(() => compileRowFilter(t, [{ col: 9, op: 'is_missing' }]), /no column/);
    assert.deepEqual(rows([], { text: 'MID' }), [3], 'search: categorical levels');
    assert.deepEqual(rows([], { text: '5' }), [1], 'search: integers equal to the query');
  });

  test('numeric search at the query\'s precision; dates in the column\'s zone', () => {
    assert.deepEqual(parseNumberQuery('3.14'), { q: 3.14, int: null, half: 0.005 });
    assert.equal(parseNumberQuery('1e6')!.int, 1000000n);
    assert.equal(parseNumberQuery('abc'), undefined);
    const ns = (iso: string) => BigInt(Date.parse(iso)) * 1_000_000n;
    const t = table([
      { info: info('float64'), vals: [3.14159, 3.145, 0.1, -0, 12.4] },
      { info: info('datetime', { unit: 'ns', tz: 'America/New_York' }), vals: [ns('2024-03-01T04:59:59Z'), ns('2024-03-01T05:00:00Z'), ns('2024-03-02T04:59:59Z'), ns('2024-03-02T05:00:00Z'), null] },
    ]);
    assert.deepEqual(refVisible(t, [], [], { text: '3.14' }), [0]);
    assert.deepEqual(refVisible(t, [], [], { text: '0' }), [2, 3], '0.1 rounds to 0');
    assert.deepEqual(refVisible(t, [], [], { text: '12' }), [4]);
    assert.deepEqual(refVisible(t, [], [], { text: '2024-03-01' }), [1, 2], 'the New York day, not the UTC day');
  });

  test('profiles', () => {
    const t = table([
      { info: info('float64'), vals: [1, NaN, null, -Infinity, 5] },
      { info: info('string'), vals: ['b', 'a', null, 'b', 'é'] },
      { info: info('bool'), vals: [true, false, null, true, true] },
    ]);
    assert.deepEqual(refProfile(t, 0, 'range'), { kind: 'range', min: '-Infinity', max: 5, missing: 1, nan: 1 });
    assert.deepEqual(refProfile(t, 1, 'levels'), { kind: 'levels', levels: [{ value: 'a', count: 1 }, { value: 'b', count: 2 }, { value: 'é', count: 1 }], complete: true, missing: 1 });
    assert.deepEqual(refProfile(t, 2, 'levels'), { kind: 'levels', levels: [{ value: false, count: 1 }, { value: true, count: 3 }], complete: true, missing: 1 });
    assert.throws(() => refProfile(t, 1, 'range'), /does not apply/);
  });
});
