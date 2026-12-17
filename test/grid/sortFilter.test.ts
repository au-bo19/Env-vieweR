// The pure modules of the grid: the header sort cycle, the model of the filter row, the view controller.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { ColumnInfo, Filter, SortKey, ViewChangeResult } from '../../protocol/types.ts';
import { clickSort, sortDescription, sortMark } from '../../webview/grid/core/sortState.ts';
import { FILTER_FLOOR, filterFloors, fromFilters, parseBound, rangePlaceholders, toFilters, widgetKind, type ColFilter } from '../../webview/grid/core/filterModel.ts';
import { errorSentence, ViewController, type ViewApi, type ViewError } from '../../webview/grid/core/viewctl.ts';
import type { AppliedView } from '../../webview/shared/messages.ts';

const col = (name: string, logical_type: ColumnInfo['logical_type'], extra: Partial<ColumnInfo> = {}): ColumnInfo =>
  ({ name, logical_type, type_name: logical_type, nullable: true, sortable: true, filterable: true, ...extra });
const COLS: ColumnInfo[] = [
  col('price', 'float64'), col('name', 'string'), col('n', 'int64'), col('day', 'date'),
  col('at', 'datetime', { unit: 'ns', tz: 'America/New_York' }), col('kind', 'categorical'), col('ok', 'bool'),
  col('obj', 'object', { sortable: false, filterable: false }),
];

describe('sort state', () => {
  test('a click cycles ascending, descending, unsorted, and replaces other keys', () => {
    let k: SortKey[] = [];
    k = clickSort(k, 0, false);
    assert.deepEqual(k, [{ col: 0, desc: false, nulls_last: true }]);
    k = clickSort(k, 0, false);
    assert.deepEqual(k, [{ col: 0, desc: true, nulls_last: true }]);
    k = clickSort(k, 0, false);
    assert.deepEqual(k, []);
    k = clickSort([{ col: 1, desc: false, nulls_last: true }, { col: 0, desc: false, nulls_last: true }], 0, false);
    assert.deepEqual(k, [{ col: 0, desc: true, nulls_last: true }], 'a plain click keeps only that column');
  });

  test('Shift+click adds a key, cycles it in place, and removes it after descending', () => {
    let k: SortKey[] = [{ col: 2, desc: true, nulls_last: true }];
    k = clickSort(k, 0, true);
    assert.deepEqual(k.map((x) => [x.col, x.desc]), [[2, true], [0, false]]);
    k = clickSort(k, 0, true);
    assert.deepEqual(k.map((x) => [x.col, x.desc]), [[2, true], [0, true]]);
    k = clickSort(k, 2, true);
    assert.deepEqual(k.map((x) => [x.col, x.desc]), [[0, true]], 'the first key cycled past descending is removed');
  });

  test('marks and the status description', () => {
    const k: SortKey[] = [{ col: 0, desc: true, nulls_last: true }, { col: 1, desc: false, nulls_last: true }];
    assert.equal(sortMark(k, 0), '▼1');
    assert.equal(sortMark(k, 1), '▲2');
    assert.equal(sortMark(k, 2), null);
    assert.equal(sortMark([k[0]!], 0), '▼', 'no number with one key');
    assert.equal(sortDescription(k, COLS), 'price ↓, name ↑');
  });
});

describe('filter model', () => {
  test('widget kinds by column type', () => {
    assert.equal(widgetKind(COLS[0]!), 'range');
    assert.equal(widgetKind(COLS[3]!), 'range');
    assert.equal(widgetKind(COLS[1]!), 'text');
    assert.equal(widgetKind(COLS[1]!, { kind: 'levels', levels: [], complete: true, missing: 0 }), 'levels');
    assert.equal(widgetKind(COLS[5]!), 'levels');
    assert.equal(widgetKind(COLS[6]!), 'levels');
    assert.equal(widgetKind(COLS[7]!), 'none');
  });

  test('while the filter row is open, columns are drawn wide enough for their widget', () => {
    assert.deepEqual(filterFloors(COLS), [FILTER_FLOOR.range, FILTER_FLOOR.text, FILTER_FLOOR.range, FILTER_FLOOR.range,
      FILTER_FLOOR.range, FILTER_FLOOR.levels, FILTER_FLOOR.levels, 0]);
    assert.ok(FILTER_FLOOR.range > FILTER_FLOOR.text && FILTER_FLOOR.text > FILTER_FLOOR.levels);
  });

  test('bounds: numbers, 64-bit integers, thousands separators, dates, datetimes in the zone, the end of a day', () => {
    assert.equal(parseBound(COLS[0]!, ' 2.5 '), 2.5);
    assert.equal(parseBound(COLS[0]!, '1,000'), 1000);
    assert.equal(parseBound(COLS[0]!, '-Inf'), '-Infinity');
    assert.equal(parseBound(COLS[2]!, '9007199254740993'), '9007199254740993');
    assert.equal(parseBound(COLS[2]!, '-12'), -12);
    assert.equal(parseBound(COLS[0]!, ''), undefined);
    assert.throws(() => parseBound(COLS[0]!, 'abc'), /number/);
    assert.equal(parseBound(COLS[3]!, '1970-01-02'), 1);
    assert.throws(() => parseBound(COLS[3]!, '01/02/1970'), /date/);
    // 2024-03-01 00:00 in New York is 05:00 UTC.
    assert.equal(parseBound(COLS[4]!, '2024-03-01'), String(BigInt(Date.UTC(2024, 2, 1, 5)) * 1_000_000n));
    assert.equal(parseBound(COLS[4]!, '2024-03-01', true), String(BigInt(Date.UTC(2024, 2, 2, 5)) * 1_000_000n - 1n), 'a date as the maximum is the end of the day');
    assert.equal(parseBound(COLS[4]!, '2024-07-01 12:30:15.5'), String(BigInt(Date.UTC(2024, 6, 1, 16, 30, 15)) * 1_000_000n + 500_000_000n), 'summer time');
  });

  test('widget states to filters and back', () => {
    const st = new Map<number, ColFilter>([
      [0, { min: '1', max: '' }],
      [1, { text: 'ab', mode: 'starts_with', caseSensitive: true }],
      [5, { values: ['a', null] }],
      [2, { missing: 'only', min: '5' }],
      [6, { missing: 'hide' }],
      [3, { min: 'nope' }],
      [7, { text: 'x' }],
    ]);
    const { filters, errors } = toFilters(COLS, st);
    assert.deepEqual(filters, [
      { col: 0, op: 'range', min: 1 },
      { col: 1, op: 'starts_with', text: 'ab', case_sensitive: true },
      { col: 2, op: 'is_missing' },
      { col: 5, op: 'in', values: ['a', null] },
      { col: 6, op: 'not_missing' },
    ] satisfies Filter[]);
    assert.deepEqual([...errors.keys()], [3], 'a box that does not parse is reported and left out');
    const back = fromFilters(COLS, filters);
    assert.equal(back.get(0)!.min, '1');
    assert.equal(back.get(1)!.mode, 'starts_with');
    assert.deepEqual(back.get(5)!.values, ['a', null]);
    assert.equal(back.get(2)!.missing, 'only');
    assert.deepEqual(toFilters(COLS, back).filters, filters, 'fromFilters inverts toFilters');
  });

  test('range placeholders show the profile in the column\'s format', () => {
    assert.deepEqual(rangePlaceholders(COLS[3]!, { kind: 'range', min: 0, max: 19723, missing: 0 }), ['1970-01-01', '2024-01-01']);
    assert.deepEqual(rangePlaceholders(COLS[0]!, null), ['min', 'max']);
  });
});

describe('view controller', () => {
  function setup(applied: Partial<AppliedView> = {}) {
    const sent: { req: number; kind: string; arg: unknown; resolve: (r: ViewChangeResult) => void; reject: (e: ViewError) => void }[] = [];
    const cancelled: number[] = [];
    let next = 1;
    let now = 0;
    const call = (kind: string, arg: unknown) => {
      const req = next++;
      const promise = new Promise<ViewChangeResult>((resolve, reject) => sent.push({ req, kind, arg, resolve, reject }));
      return { req, promise };
    };
    const api: ViewApi = {
      sort: (keys) => call('sort', keys),
      filter: (filters, search) => call('filter', { filters, search }),
      cancel: (req) => {
        cancelled.push(req);
        const s = sent.find((x) => x.req === req);
        s?.reject(Object.assign(new Error('Cancelled.'), { code: 'CANCELLED' as const }));
      },
    };
    const ev = { results: [] as ViewChangeResult[], firstScreens: 0, reverts: 0, changes: 0 };
    const ctl = new ViewController(api, {
      onResult: (r) => ev.results.push(r), onFirstScreen: () => ev.firstScreens++, onRevert: () => ev.reverts++, onChange: () => ev.changes++, now: () => now,
    }, { keys: [], filters: [], version: 1, nrowsVisible: 100, ...applied }, 100);
    return { ctl, sent, cancelled, ev, tick: (ms: number) => { now += ms; } };
  }
  const flush = () => new Promise((r) => setImmediate(r));
  const K = (col: number, desc = false): SortKey => ({ col, desc, nulls_last: true });

  test('a sort: the header shows it at once, the result makes it applied', async () => {
    const { ctl, sent, ev } = setup();
    ctl.sort([K(0)]);
    assert.deepEqual(ctl.keys, [K(0)]);
    assert.deepEqual(ctl.applied.keys, []);
    sent[0]!.resolve({ view_version: 2, nrows_visible: 100, nrows_total: 100 });
    await flush();
    assert.deepEqual(ctl.applied.keys, [K(0)]);
    assert.equal(ctl.applied.version, 2);
    assert.equal(ev.results.length, 1);
    assert.equal(ctl.job, null);
  });

  test('a second sort replaces the running one; a filter waits for a running sort', async () => {
    const { ctl, sent, cancelled } = setup();
    ctl.sort([K(0)]);
    ctl.sort([K(1)]);
    assert.deepEqual(cancelled, [1]);
    ctl.filter([{ col: 1, op: 'contains', text: 'a' }], undefined);
    assert.equal(sent.length, 2, 'the filter waits');
    sent[1]!.resolve({ view_version: 3, nrows_visible: 100, nrows_total: 100 });
    await flush();
    assert.equal(sent.length, 3);
    assert.equal(sent[2]!.kind, 'filter');
    sent[2]!.resolve({ view_version: 4, nrows_visible: 40, nrows_total: 100 });
    await flush();
    assert.deepEqual(ctl.applied.keys, [K(1)]);
    assert.equal(ctl.applied.filters.length, 1);
    assert.equal(ctl.nrowsVisible, 40);
    assert.ok(ctl.filtered);
  });

  test('identical filter sets are not sent again', () => {
    const { ctl, sent } = setup();
    ctl.filter([{ col: 1, op: 'contains', text: 'a' }], { text: 'x' });
    ctl.filter([{ col: 1, op: 'contains', text: 'a' }], { text: 'x' });
    assert.equal(sent.length, 1);
  });

  test('progress: a busy note, then after 1 s a percentage; the first screen asks for a refetch', async () => {
    const { ctl, sent, ev, tick } = setup();
    ctl.sort([K(0)]);
    assert.equal(ctl.jobStatus()!.text, 'Sorting…');
    assert.equal(ctl.jobStatus()!.showBar, false);
    ctl.progress(sent[0]!.req, 512, 100, 'first_screen');
    assert.equal(ev.firstScreens, 1);
    tick(1200);
    ctl.progress(sent[0]!.req, 45, 100, 'sort');
    assert.deepEqual(ctl.jobStatus(), { text: 'Sorting… 45%', fraction: 0.45, showBar: true });
    assert.equal(ctl.progress(999, 1, 2), false, 'another request\'s progress is not ours');
  });

  test('Cancel after a first screen reverts; the header goes back to the applied sort', async () => {
    const { ctl, sent, ev } = setup({ keys: [K(2)] });
    ctl.sort([K(0)]);
    ctl.progress(sent[0]!.req, 512, 100, 'first_screen');
    ctl.cancel();
    await flush();
    assert.equal(ev.reverts, 1);
    assert.deepEqual(ctl.keys, [K(2)]);
    assert.equal(ctl.errorText(), null, 'a cancel is not an error');
  });

  test('TOO_SLOW asks; Sort anyway repeats the identical request', async () => {
    const { ctl, sent } = setup();
    ctl.sort([K(0, true)]);
    sent[0]!.reject(Object.assign(new Error('slow'), { code: 'TOO_SLOW' as const, detail: { estimated_ms: 45_000 } }));
    await flush();
    assert.equal(ctl.question?.text, 'Sorting would take about 45 seconds. Sort anyway?');
    assert.deepEqual(ctl.keys, [], 'the header goes back while asking');
    ctl.question!.retry();
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1]!.arg, [K(0, true)]);
    assert.equal(ctl.question, null);
  });

  test('errors in plain words, shown for a while', async () => {
    const { ctl, sent, tick } = setup();
    ctl.sort([K(0)]);
    sent[0]!.reject(Object.assign(new Error('x'), { code: 'TOO_LARGE' as const, detail: { needed_bytes: 480e6, available_bytes: 300e6 } }));
    await flush();
    assert.equal(ctl.errorText(), 'Sorting needs about 480 MB; 300 MB is available.');
    tick(11_000);
    assert.equal(ctl.errorText(), null);
    assert.equal(errorSentence('filter', 'BAD_REQUEST', 'Invalid regular expression: missing )'), 'Invalid regular expression: missing ).');
    assert.equal(errorSentence('sort', 'UNSUPPORTED', "This column can't be sorted: it holds mixed values."), "This column can't be sorted: it holds mixed values.");
    assert.equal(errorSentence('sort', 'TOO_SLOW', '', { estimated_ms: 120_000 }), 'Sorting would take about 2 minutes.');
  });
});
