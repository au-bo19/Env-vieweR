/**
 * Writes protocol/conformance/session/cases.json: the request and response scripts that all agents must
 * pass with the "standard-v1" fixture (refer to protocol/README.md).
 *
 * The expected cells come from the reference generator in agents/mock/table.ts, which defines the
 * reference dataset. The Python and Julia fixtures must make the same values.
 * Run: node protocol/conformance/session/gen-cases.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { CATEGORIES, cell, levelsOf, mix, refTableOf, sfTable, standardTable, SF_ROWS } from '../../../agents/mock/table.ts';
import type { Filter, SortKey } from '../../types.ts';
import { MAX_CELL_BYTES } from '../../types.ts';
import { parseDateQuery, refProfile, refVisible, type SearchSpec } from './reference-engine.ts';

const NROWS = 30_000_000;
const NCOLS = 30;
const big = standardTable(NROWS, NCOLS);

/** A cell as the JSON value that cellToJson() gives (refer to protocol/page.ts). */
function expected(r: number, c: number): string | number | boolean | null {
  const kind = big.kinds[c]!;
  const v = cell(kind, r, c);
  if (v === null) return null;
  if (typeof v === 'bigint') return String(v);
  if (kind === 'cat') return CATEGORIES[v as number]!;
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
  if (typeof v === 'string') {
    const b = new TextEncoder().encode(v);
    if (b.length <= MAX_CELL_BYTES) return v;
    let end = MAX_CELL_BYTES;
    while ((b[end]! & 0xc0) === 0x80) end--;
    return new TextDecoder().decode(b.subarray(0, end));
  }
  return v;
}
const cells = (rows: number[], cols: number[]) => rows.flatMap((r) => cols.map((c) => [r, c, expected(r, c)]));
const allCols = Array.from({ length: NCOLS }, (_, c) => c);

// Rows with special cells. A scan of the generator finds them.
const firstRow = (pred: (r: number) => boolean, from = 0) => {
  for (let r = from; ; r++) if (pred(r)) return r;
};
const longRow = firstRow((r) => mix(r, 2 + 1000) % 97 === 0 && new TextEncoder().encode(String(cell('str_hi', r, 2))).length > MAX_CELL_BYTES);
const nanRow = firstRow((r) => Number.isNaN(cell('f64', r, 1)));
const missingCatRow = firstRow((r) => cell('cat', r, 5) === null);
const missingIntRow = firstRow((r) => cell('i64_null', r, 7) === null);
const missingStrRow = firstRow((r) => cell('str_hi', r, 2) === null);
const longFull = String(cell('str_hi', longRow, 2));

const STATUS_TABLE = { $contains: [{ name: 'big', path: [{ name: 'big' }], kind: 'table', shape: [NROWS, NCOLS], viewable: true, has_children: true }] };

const cases = [
  {
    name: 'full listing',
    steps: [
      {
        request: 'list_variables', params: {},
        expect: {
          result: {
            full: true, busy: false, generation: { $type: 'integer' }, removed: [],
            vars: {
              $contains: [
                ...STATUS_TABLE.$contains,
                { name: 'small', kind: 'table', shape: [1000, 3], viewable: true },
                { name: 'cfg', kind: 'collection', has_children: true, viewable: false },
                { name: 'lz', kind: 'lazy', viewable: false },
                { name: 'x', kind: 'scalar', has_children: false },
              ],
            },
          },
        },
      },
    ],
  },
  {
    name: 'diff listing when nothing changed',
    steps: [
      { request: 'list_variables', params: {}, save: { g: 'result.generation' } },
      { request: 'list_variables', params: { since_generation: '$g' }, expect: { result: { full: false, generation: '$g', vars: [], removed: [] } } },
    ],
  },
  {
    name: 'unknown baseline gives a full listing',
    steps: [{ request: 'list_variables', params: { since_generation: 987654321 }, expect: { result: { full: true, vars: STATUS_TABLE } } }],
  },
  {
    name: 'children of a dict with mixed keys, then of a nested list',
    steps: [
      {
        request: 'get_children', params: { path: [{ name: 'cfg' }], offset: 0, limit: 100 },
        expect: {
          result: {
            total: 4,
            items: [
              { path: [{ name: 'cfg' }, { key: 'alpha' }], kind: 'scalar' },
              { path: [{ name: 'cfg' }, { key: 2 }], kind: 'string' },
              { path: [{ name: 'cfg' }, { key: true }] },
              { path: [{ name: 'cfg' }, { entry: 3 }], kind: 'collection', has_children: true },
            ],
          },
        },
      },
      {
        request: 'get_children', params: { path: [{ name: 'cfg' }, { entry: 3 }], offset: 1, limit: 100 },
        expect: { result: { total: 3, items: [{ path: [{ name: 'cfg' }, { entry: 3 }, { index: 1 }] }, { path: [{ name: 'cfg' }, { entry: 3 }, { index: 2 }] }] } },
      },
    ],
  },
  {
    name: 'children are paged',
    steps: [{ request: 'get_children', params: { path: [{ name: 'big' }], offset: 28, limit: 100 }, expect: { result: { total: 30, items: { $len: 2 } } } }],
  },
  {
    name: 'value preview is cut at max_chars',
    steps: [{ request: 'get_value_preview', params: { path: [{ name: 's' }], max_chars: 5 }, expect: { result: { text: { $maxLength: 5 }, truncated: true } } }],
  },
  {
    name: 'open a 30M-row view and read the first page',
    steps: [
      {
        request: 'open_view', params: { path: [{ name: 'big' }] }, save: { v: 'result.view_id' },
        expect: {
          result: {
            view_id: { $type: 'string' }, view_version: { $type: 'integer' }, nrows: NROWS, ncols: NCOLS,
            columns: [
              { name: 'id', logical_type: 'int64', nullable: false },
              { logical_type: 'float64' }, { logical_type: 'string', nullable: true }, { logical_type: 'int64' },
              { logical_type: 'datetime', unit: 'ns', tz: 'America/New_York' }, { logical_type: 'categorical', nullable: true },
              { logical_type: 'bool' }, { logical_type: 'int64', nullable: true }, { logical_type: 'date' },
              { logical_type: 'string' }, { logical_type: 'int32' },
              ...Array.from({ length: NCOLS - 11 }, () => ({ logical_type: { $type: 'string' } })),
            ],
          },
        },
      },
      {
        request: 'get_page', params: { view_id: '$v', row_start: 0, row_count: 100, columns: allCols },
        expect: { page: { row_start: 0, row_count: 100, nrows_visible: NROWS, cells: cells([0, 1, 2, 50, 99], allCols) } },
      },
      { request: 'close_view', params: { view_id: '$v' }, expect: { result: {} } },
    ],
  },
  {
    name: 'pages anywhere in the table, and clipping at the end',
    steps: [
      { request: 'open_view', params: { path: [{ name: 'big' }] }, save: { v: 'result.view_id' } },
      { request: 'get_page', params: { view_id: '$v', row_start: 12_345_678, row_count: 100, columns: allCols }, expect: { page: { row_count: 100, cells: cells([12_345_678, 12_345_777], allCols) } } },
      { request: 'get_page', params: { view_id: '$v', row_start: NROWS - 100, row_count: 100, columns: allCols }, expect: { page: { row_count: 100, cells: cells([NROWS - 100, NROWS - 1], allCols) } } },
      { request: 'get_page', params: { view_id: '$v', row_start: NROWS - 50, row_count: 100, columns: [0] }, expect: { page: { row_start: NROWS - 50, row_count: 50, cells: [[NROWS - 1, 0, String(NROWS - 1)]] } } },
      { request: 'get_page', params: { view_id: '$v', row_start: NROWS, row_count: 10, columns: [0] }, expect: { page: { row_count: 0 } } },
    ],
  },
  {
    name: 'missing values, NaN and truncated strings',
    steps: [
      { request: 'open_view', params: { path: [{ name: 'big' }] }, save: { v: 'result.view_id' } },
      ...[nanRow, missingCatRow, missingIntRow, missingStrRow].map((r) => ({
        request: 'get_page', params: { view_id: '$v', row_start: r, row_count: 1, columns: [1, 2, 5, 7] },
        expect: { page: { cells: cells([r], [1, 2, 5, 7]) } },
      })),
      {
        request: 'get_page', params: { view_id: '$v', row_start: longRow, row_count: 2, columns: [2] },
        expect: { page: { cells: cells([longRow, longRow + 1], [2]), truncated: [[longRow, 2]] } },
      },
      {
        request: 'get_cell', params: { view_id: '$v', row: longRow, col: 2, max_bytes: 1_000_000 },
        expect: { result: { text: longFull, truncated: false } },
      },
      {
        request: 'get_cell', params: { view_id: '$v', row: longRow, col: 2, max_bytes: 10 },
        expect: { result: { text: { $maxBytes: 10 }, truncated: true } },
      },
    ],
  },
  {
    name: 'dictionaries are sent only when the client lacks them',
    steps: [
      { request: 'open_view', params: { path: [{ name: 'big' }] }, save: { v: 'result.view_id' } },
      { request: 'get_page', params: { view_id: '$v', row_start: 0, row_count: 10, columns: [5] }, expect: { result: { columns: [{ col: 5, encoding: 'dict32', dict: { count: CATEGORIES.length } }] } }, save: { dv: 'result.columns.0.dict_version' } },
      {
        request: 'get_page', params: { view_id: '$v', row_start: 1000, row_count: 10, columns: [5], dicts_known: { 5: '$dv' } },
        expect: { result: { columns: [{ col: 5, encoding: 'dict32', dict_version: '$dv', dict: { $absent: true } }] }, page: { cells: cells([1000, 1005, 1009], [5]) } },
      },
    ],
  },
  {
    name: 'columns come back in the requested order',
    steps: [
      { request: 'open_view', params: { path: [{ name: 'big' }] }, save: { v: 'result.view_id' } },
      { request: 'get_page', params: { view_id: '$v', row_start: 5, row_count: 3, columns: [9, 0, 4] }, expect: { result: { columns: [{ col: 9 }, { col: 0 }, { col: 4 }] }, page: { cells: cells([5, 7], [9, 0, 4]) } } },
    ],
  },
  {
    name: 'errors',
    steps: [
      { request: 'get_page', params: { view_id: 'no-such-view', row_start: 0, row_count: 1, columns: [0] }, expect: { error: 'NOT_FOUND' } },
      { request: 'get_children', params: { path: [{ name: 'no_such_variable' }], offset: 0, limit: 10 }, expect: { error: 'NOT_FOUND' } },
      { request: 'open_view', params: { path: [{ name: 'x' }] }, expect: { error: 'UNSUPPORTED' } },
      { request: 'open_view', params: { path: [{ name: 'lz' }] }, expect: { error: 'UNSUPPORTED' } },
      { request: 'open_view', params: { path: [{ name: 'x' }], preview: true }, expect: { error: 'UNSUPPORTED' } },
      { request: 'frobnicate', params: {}, expect: { error: 'UNSUPPORTED' } },
      { request: 'open_view', params: { path: [{ name: 'big' }] }, save: { v: 'result.view_id' } },
      { request: 'estimate_collect', params: { view_id: '$v' }, expect: { error: 'UNSUPPORTED' } },
      { request: 'get_page', params: { view_id: '$v', row_start: -1, row_count: 1, columns: [0] }, expect: { error: 'BAD_REQUEST' } },
      { request: 'get_page', params: { view_id: '$v', row_start: 0, row_count: 1, columns: [NCOLS] }, expect: { error: 'BAD_REQUEST' } },
      { request: 'close_view', params: { view_id: '$v' }, expect: { result: {} } },
      { request: 'get_page', params: { view_id: '$v', row_start: 0, row_count: 1, columns: [0] }, expect: { error: 'NOT_FOUND' } },
      { request: 'cancel', params: { id: 1 }, expect: { result: {} } },
    ],
  },
];

// ---------------------------------------------------------------------------------------------
// Sorts, filters, search and profiles on `sf` (10,000 × 12). The reference engine (reference-engine.ts)
// gives the answers. The cases examine pages at the start, in the middle and at the end: cells and row_ids.
// ---------------------------------------------------------------------------------------------

const SF = sfTable();
const SF_REF = refTableOf(SF);
const SFP = [{ name: 'sf' }];
/** A cell of sf (original row r, column c) as cellToJson gives it. */
function sfExpected(r: number, c: number): string | number | boolean | null {
  const kind = SF.kinds[c]!;
  const v = cell(kind, r, c + SF.seed);
  if (v === null) return null;
  if (typeof v === 'bigint') return String(v);
  if (kind === 'cat2') return levelsOf(kind)[v as number]!;
  if (kind === 'obj') return typeof v === 'string' ? `'${v}'` : String(v);
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
  return v;
}
/** Page checks for a list of visible rows: three pages (start, middle, end) of `cols`, with cells and row_ids. */
function pagesOf(rows: number[], cols: number[], n = 40): object[] {
  const total = rows.length;
  const starts = [...new Set([0, Math.max(0, Math.floor(total / 2) - n / 2), Math.max(0, total - n)])];
  return starts.map((start) => {
    const ids = rows.slice(start, start + n);
    return {
      request: 'get_page', params: { view_id: '$v', row_start: start, row_count: n, columns: cols },
      expect: {
        page: {
          row_start: start, row_count: ids.length, nrows_visible: total, row_ids: ids,
          cells: ids.flatMap((r, i) => cols.filter((c) => c !== 11).map((c) => [start + i, c, sfExpected(r, c)])),
        },
      },
    };
  });
}
const K = (col: number, desc = false, nulls_last = true): SortKey => ({ col, desc, nulls_last });
const SORTABLE = SF_REF.columns.map((c, i) => (c.info.sortable ? i : -1)).filter((i) => i >= 0);
const openSf = { request: 'open_view', params: { path: SFP }, save: { v: 'result.view_id' } };
const closeSf = { request: 'close_view', params: { view_id: '$v' }, expect: { result: {} } };
/** The view_version after `steps` sorts and filters since the open. Each sort or filter increases it by one. */
const sortStep = (keys: SortKey[], version: number, rows: number) =>
  ({ request: 'set_sort', params: { view_id: '$v', keys }, expect: { result: { view_version: version, nrows_visible: rows, nrows_total: SF_ROWS } } });
const filterStep = (filters: Filter[], version: number, rows: number, search?: SearchSpec) =>
  ({ request: 'set_filter', params: search ? { view_id: '$v', filters, search } : { view_id: '$v', filters }, expect: { result: { view_version: version, nrows_visible: rows, nrows_total: SF_ROWS } } });

const sfCases: { name: string; needs?: string[]; steps: object[] }[] = [];

sfCases.push({
  name: 'sf: columns, sortable and filterable',
  steps: [
    {
      request: 'open_view', params: { path: SFP }, save: { v: 'result.view_id' },
      expect: {
        result: {
          nrows: SF_ROWS, ncols: 12, view_version: 1,
          columns: SF_REF.columns.map((c) => ({ name: c.info.name, logical_type: c.info.logical_type, sortable: c.info.sortable, filterable: c.info.filterable })),
        },
      },
    },
    closeSf,
  ],
});

// Each sortable column: ascending and descending, with missing values last and first.
for (const col of SORTABLE) {
  const steps: object[] = [openSf];
  let version = 1;
  for (const desc of [false, true]) {
    for (const nulls_last of [true, false]) {
      const keys = [K(col, desc, nulls_last)];
      const rows = refVisible(SF_REF, keys);
      steps.push(sortStep(keys, ++version, SF_ROWS), ...pagesOf(rows, [0, col]));
    }
  }
  steps.push(closeSf);
  sfCases.push({ name: `sf: sort ${SF.names[col]} (${SF.kinds[col]}) both ways, missing last and first`, steps });
}

// More than one key. Ties go by row number.
for (const keys of [[K(10), K(1, true)], [K(5, false, false), K(7, true), K(10)], [K(6, true), K(4)], [K(7), K(9, true)], [K(2, true), K(3, false, false)]]) {
  const rows = refVisible(SF_REF, keys);
  sfCases.push({
    name: `sf: sort by ${keys.map((k) => `${SF.names[k.col]}${k.desc ? '↓' : '↑'}${k.nulls_last ? '' : ' (missing first)'}`).join(', ')}`,
    steps: [openSf, sortStep(keys, 2, SF_ROWS), ...pagesOf(rows, [0, ...keys.map((k) => k.col)]), closeSf],
  });
}

// All filter types.
const FILTERS: [string, Filter[], SearchSpec?][] = [
  ['range on floats (NaN never, missing included)', [{ col: 1, op: 'range', min: -2.5, max: 3.14159, include_missing: true }]],
  ['range on floats to infinity', [{ col: 1, op: 'range', min: 20, max: 'Infinity' }]],
  ['range on floats without bounds (NaN never)', [{ col: 1, op: 'range' }]],
  ['range on int64 beyond 2^53, as decimal strings', [{ col: 2, op: 'range', min: '9007199254740993', max: '9223372036854775806' }]],
  ['range on a nullable int32', [{ col: 3, op: 'range', max: -50 }]],
  ['range on dates (days)', [{ col: 8, op: 'range', min: 12000, max: 14000 }]],
  ['range on datetimes (ns, decimal strings)', [{ col: 9, op: 'range', min: '1700000000000000000', max: '1800000000000000000' }]],
  ['in on strings, with missing', [{ col: 5, op: 'in', values: ['apple', 'Apple', null] }]],
  ['in on a categorical, by level', [{ col: 6, op: 'in', values: ['critical', 'low'] }]],
  ['in on booleans', [{ col: 7, op: 'in', values: [false] }]],
  ['in on int64 values', [{ col: 10, op: 'in', values: [0, 9, '3'] }]],
  ['contains, case-insensitive (É/é)', [{ col: 4, op: 'contains', text: 'ÉCLAIR' }]],
  ['contains, case-sensitive', [{ col: 4, op: 'contains', text: 'Écl', case_sensitive: true }]],
  ['starts_with on a shared prefix', [{ col: 4, op: 'starts_with', text: 'https://example.com/items/1' }]],
  ['equals, case-insensitive', [{ col: 5, op: 'equals', text: 'APPLE' }]],
  ['equals the empty string', [{ col: 4, op: 'equals', text: '', case_sensitive: true }]],
  ['regex (common subset)', [{ col: 4, op: 'regex', text: '^(ab|z)[a-c]*$', case_sensitive: true }]],
  ['regex on categorical levels', [{ col: 6, op: 'regex', text: 'i[cg]' }]],
  ['contains on categorical levels', [{ col: 6, op: 'contains', text: 'MED' }]],
  ['is_missing on floats (NaN is not missing)', [{ col: 1, op: 'is_missing' }]],
  ['not_missing on strings', [{ col: 4, op: 'not_missing' }]],
  ['is_true', [{ col: 7, op: 'is_true' }]],
  ['is_false', [{ col: 7, op: 'is_false' }]],
  ['three filters together (AND)', [{ col: 10, op: 'range', min: 2, max: 7 }, { col: 5, op: 'not_missing' }, { col: 7, op: 'is_true' }]],
];
for (const [name, filters, search] of FILTERS) {
  const rows = refVisible(SF_REF, [], filters, search);
  sfCases.push({ name: `sf: filter ${name}`, steps: [openSf, filterStep(filters, 2, rows.length, search), ...pagesOf(rows, [0, ...new Set(filters.map((f) => f.col))]), closeSf] });
}

// A filter and a sort together, in the two orders. get_cell in the visible order.
{
  const filters: Filter[] = [{ col: 4, op: 'contains', text: 'a' }];
  const keys = [K(1, true)];
  const fRows = refVisible(SF_REF, [], filters);
  const both = refVisible(SF_REF, keys, filters);
  const sorted = refVisible(SF_REF, keys);
  sfCases.push({
    name: 'sf: filter then sort, sort then filter, view_version increments, get_cell in visible order',
    steps: [
      openSf,
      filterStep(filters, 2, fRows.length), ...pagesOf(fRows, [0, 4]),
      sortStep(keys, 3, fRows.length), ...pagesOf(both, [0, 1, 4]),
      { request: 'get_cell', params: { view_id: '$v', row: 7, col: 0, max_bytes: 100 }, expect: { result: { text: String(both[7]), truncated: false } } },
      filterStep([], 4, SF_ROWS), ...pagesOf(sorted, [0, 1]),
      sortStep([], 5, SF_ROWS), ...pagesOf(Array.from({ length: SF_ROWS }, (_, r) => r), [0]).map((s) => {
        // An unsorted view without a filter has no row_ids.
        const step = JSON.parse(JSON.stringify(s));
        delete step.expect.page.row_ids;
        step.expect.result = { row_ids: { $absent: true } };
        return step;
      }),
      { request: 'get_cell', params: { view_id: '$v', row: 7, col: 0, max_bytes: 100 }, expect: { result: { text: '7', truncated: false } } },
      closeSf,
    ],
  });
}

// Narrower filters: each step must be equal to a new evaluation.
{
  const seq: Filter[][] = [
    [{ col: 4, op: 'contains', text: 'a' }],
    [{ col: 4, op: 'contains', text: 'ab' }],
    [{ col: 4, op: 'contains', text: 'abc' }, { col: 10, op: 'range', min: 0, max: 8 }],
    [{ col: 4, op: 'contains', text: 'abc' }, { col: 10, op: 'range', min: 2, max: 5 }],
    [{ col: 4, op: 'contains', text: 'ab' }], // a wider filter again
  ];
  const steps: object[] = [openSf, sortStep([K(2)], 2, SF_ROWS)];
  let v = 2;
  for (const f of seq) {
    const rows = refVisible(SF_REF, [K(2)], f);
    steps.push(filterStep(f, ++v, rows.length), ...pagesOf(rows, [0, 2, 4]));
  }
  steps.push(closeSf);
  sfCases.push({ name: 'sf: narrowing a filter step by step, then widening it, on a sorted view', steps });
}

// Global search: text, a number at its precision, a date (the day in the zone of the column).
for (const [name, search, needs] of [
  ['text, case-insensitive', { text: 'éclair' }, undefined],
  ['text, case-sensitive', { text: 'Éclair', case_sensitive: true }, undefined],
  ["a number at the query's precision (3.14 finds 3.14159)", { text: '3.14' }, undefined],
  ['an integer', { text: '-5' }, undefined],
  ["a date, in the column's zone", { text: '2020-02-29' }, ['tz']],
] as [string, SearchSpec, string[] | undefined][]) {
  const rows = refVisible(SF_REF, [], [], search);
  const c: { name: string; needs?: string[]; steps: object[] } = { name: `sf: search ${name}`, steps: [openSf, filterStep([], 2, rows.length, search), ...pagesOf(rows, [0, 1, 4]), closeSf] };
  if (needs) c.needs = needs;
  sfCases.push(c);
}
// A search that the user types gradually: each step must be equal to the direct search. Numbers and dates match
// by value, so a longer text can find rows that the shorter text did not find. Plain text only gets narrower.
// The first date that is in d but not in ts: this case needs no time zones.
const dayOnly = SF_REF.columns[8]!.value;
const plainDate = Array.from({ length: SF_ROWS }, (_, r) => dayOnly(r)).filter((d) => d !== null)
  .map((d) => new Date((d as number) * 86_400_000).toISOString().slice(0, 10))
  .find((text) => /^\d{4}-/.test(text) && refVisible(SF_REF, [], [], { text }).every((r) => dayOnly(r) === parseDateQuery(text)))!;
for (const [name, texts, needs] of [
  ['a number', ['3', '31', '31.'], undefined],
  ['a number with decimals', ['3', '3.', '3.1', '3.14'], undefined],
  ['a negative number', ['-', '-5', '-50'], undefined],
  ['a date', [plainDate.slice(0, 7), plainDate.slice(0, 9), plainDate], undefined],
  ["a date, in the column's zone", ['2020-02', '2020-02-2', '2020-02-29'], ['tz']],
  ['plain text', ['é', 'éc', 'éclair'], undefined],
] as [string, string[], string[] | undefined][]) {
  const steps: object[] = [openSf];
  let v = 1;
  const add = (search?: SearchSpec) => {
    const rows = refVisible(SF_REF, [], [], search);
    steps.push(filterStep([], ++v, rows.length, search), ...(search ? pagesOf(rows, [0, 4]) : []));
  };
  for (const text of texts) add({ text });
  add();
  add({ text: texts.at(-1)! }); // directly
  steps.push(closeSf);
  const c: { name: string; needs?: string[]; steps: object[] } = { name: `sf: search typed gradually, then directly: ${name}`, steps };
  if (needs) c.needs = needs;
  sfCases.push(c);
}
{
  const search = { text: 'apple' };
  const filters: Filter[] = [{ col: 7, op: 'is_true' }];
  const rows = refVisible(SF_REF, [K(10, true)], filters, search);
  sfCases.push({
    name: 'sf: search with a filter and a sort',
    steps: [openSf, sortStep([K(10, true)], 2, SF_ROWS), filterStep(filters, 3, rows.length, search), ...pagesOf(rows, [0, 5, 7, 10]), closeSf],
  });
}

// Profiles: the full table, not the filtered view.
sfCases.push({
  name: 'sf: column profiles (range and levels)',
  steps: [
    openSf,
    filterStep([{ col: 7, op: 'is_true' }], 2, refVisible(SF_REF, [], [{ col: 7, op: 'is_true' }]).length),
    ...[[1, 'range'], [2, 'range'], [3, 'range'], [8, 'range'], [9, 'range'], [10, 'range'], [5, 'levels'], [6, 'levels'], [7, 'levels'], [4, 'levels']].map(([col, kind]) => ({
      request: 'column_profile', params: { view_id: '$v', col, kind }, expect: { result: refProfile(SF_REF, col as number, kind) },
    })),
    closeSf,
  ],
});

// Errors.
sfCases.push({
  name: 'sf: errors (unknown column, unsortable column, bad regex, wrong filter type, unknown view)',
  steps: [
    openSf,
    { request: 'set_sort', params: { view_id: '$v', keys: [K(12)] }, expect: { error: 'BAD_REQUEST' } },
    { request: 'set_sort', params: { view_id: '$v', keys: [K(11)] }, expect: { error: 'UNSUPPORTED' } },
    { request: 'set_filter', params: { view_id: '$v', filters: [{ col: 11, op: 'is_missing' }] }, expect: { error: 'UNSUPPORTED' } },
    { request: 'set_filter', params: { view_id: '$v', filters: [{ col: 4, op: 'regex', text: '(' }] }, expect: { error: 'BAD_REQUEST' } },
    { request: 'set_filter', params: { view_id: '$v', filters: [{ col: 4, op: 'range', min: 1 }] }, expect: { error: 'BAD_REQUEST' } },
    { request: 'set_filter', params: { view_id: '$v', filters: [{ col: 99, op: 'is_missing' }] }, expect: { error: 'BAD_REQUEST' } },
    { request: 'column_profile', params: { view_id: '$v', col: 4, kind: 'range' }, expect: { error: 'BAD_REQUEST' } },
    { request: 'column_profile', params: { view_id: '$v', col: 11, kind: 'levels' }, expect: { error: 'UNSUPPORTED' } },
    // A failed request does not change the view.
    { request: 'get_page', params: { view_id: '$v', row_start: 0, row_count: 1, columns: [0] }, expect: { result: { view_version: 1, row_ids: { $absent: true } }, page: { nrows_visible: SF_ROWS } } },
    closeSf,
    { request: 'set_sort', params: { view_id: '$v', keys: [K(0)] }, expect: { error: 'NOT_FOUND' } },
    { request: 'set_filter', params: { view_id: 'no-such-view', filters: [] }, expect: { error: 'NOT_FOUND' } },
  ],
});

cases.push(...(sfCases as typeof cases));

const out = path.join(import.meta.dirname, 'cases.json');
fs.writeFileSync(out, JSON.stringify({
  $comment: 'Generated by gen-cases.ts; do not edit. See protocol/conformance/README.md.',
  fixture: 'standard-v1',
  cases,
}, null, 1) + '\n');
console.log(`wrote ${cases.length} session cases to ${path.relative(process.cwd(), out)} (long string row ${longRow}, NaN row ${nanRow})`);
