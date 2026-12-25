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

  test('impossible dates and times are incorrect text, and send no filter', () => {
    const day = COLS[3]!, at = COLS[4]!;
    for (const s of ['2024-02-30', '2024-02-31', '2023-02-29', '1900-02-29', '2024-04-31', '2024-13-01', '2024-00-10', '2024-01-00', '2024-01-32']) {
      for (const info of [day, at]) for (const isMax of [false, true]) assert.throws(() => parseBound(info, s, isMax), /not a valid date/, s);
    }
    for (const s of ['25:99', '24:00', '24:00:00', '12:60', '12:30:60', '23:59:61.5']) {
      for (const info of [day, at, col('u', 'datetime', { unit: 's' })]) assert.throws(() => parseBound(info, `2024-03-01 ${s}`), /not a valid time/, s);
    }
    for (const s of ['2024-02-29', '2000-02-29', '0000-01-01', '9999-12-31']) assert.equal(parseBound(day, s), Date.parse(`${s}T00:00:00Z`) / 86400000);
    assert.equal(parseBound(col('u', 'datetime', { unit: 'ms' }), '2024-02-29 23:59:59.999'), String(Date.UTC(2024, 1, 29, 23, 59, 59, 999)));
    assert.equal(parseBound(at, '2024-02-29', true), String(BigInt(Date.UTC(2024, 2, 1, 5)) * 1_000_000n - 1n));
    const { filters, errors } = toFilters(COLS, new Map([[3, { min: '2024-02-31' }], [4, { min: '2024-03-01', max: '2024-03-01 25:99' }]]));
    assert.deepEqual(filters, []);
    assert.deepEqual([...errors.keys()], [3, 4]);
  });

  test('range bounds stay the same through the text of the boxes, for each column type', () => {
    let seed = 3;
    const rnd = (n: number) => Math.floor(((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32) * n);
    const view = new DataView(new ArrayBuffer(8));
    const p = (x: number, w = 2) => String(x).padStart(w, '0');
    const float = () => {
      view.setUint32(0, rnd(2 ** 32));
      view.setUint32(4, rnd(2 ** 32));
      const x = view.getFloat64(0);
      return Number.isFinite(x) ? String(x) : 'Inf';
    };
    const plain = () => `${rnd(2) ? '-' : ''}${rnd(1e9)}${rnd(2) ? '.' + p(rnd(1e9), 9) : ''}`;
    const int = () => `${rnd(2) ? '-' : ''}${rnd(1e9)}${rnd(2) ? p(rnd(1e9), 9) : ''}`;
    const date = () => `${p(1850 + rnd(250), 4)}-${p(1 + rnd(12))}-${p(1 + rnd(28))}`;
    const datetime = () => date() + (rnd(3) ? ` ${p(rnd(24))}:${p(rnd(60))}${rnd(2) ? `:${p(rnd(60))}.${p(rnd(1e9), 9)}` : ''}` : '');
    const cases: [ColumnInfo, () => string][] = [
      ...(['float64', 'float32'] as const).flatMap((t): [ColumnInfo, () => string][] => [[col(t, t), float], [col(t, t), plain], [col(t, t), int]]),
      ...(['int8', 'int16', 'int32', 'int64', 'uint8', 'uint16', 'uint32', 'uint64'] as const).flatMap((t): [ColumnInfo, () => string][] => [[col(t, t), int], [col(t, t), float]]),
      ...(['duration', 'time'] as const).flatMap((t): [ColumnInfo, () => string][] => [[col(t, t, { unit: 'us' }), int], [col(t, t, { unit: 'us' }), plain]]),
      [col('date', 'date'), date],
      ...[undefined, 'America/New_York', 'Europe/Berlin', 'America/Havana', 'America/Sao_Paulo', 'Asia/Kolkata', 'Australia/Lord_Howe'].flatMap((tz) =>
        (['s', 'ms', 'us', 'ns'] as const).map((unit): [ColumnInfo, () => string] => [col('at', 'datetime', tz ? { unit, tz } : { unit }), datetime])),
    ];
    for (const [info, text] of cases) {
      const columns = [info];
      for (let k = 0; k < 300; k++) {
        const typed = { min: text(), max: text() };
        const { filters } = toFilters(columns, new Map([[0, typed]]));
        assert.equal(filters.length, 1, JSON.stringify(typed));
        const sent = JSON.parse(JSON.stringify(filters)) as Filter[]; // as the agent gets them
        const back = fromFilters(columns, sent);
        assert.deepEqual(JSON.parse(JSON.stringify(toFilters(columns, back).filters)), sent, `${info.logical_type} ${info.unit} ${info.tz}: ${JSON.stringify([typed, back.get(0)])}`);
      }
    }
  });

  test('bounds that were rounded, and the end of a day on which midnight occurs two times', () => {
    const f = (info: ColumnInfo, r: { min?: number | string; max?: number | string }) => fromFilters([info], [{ col: 0, op: 'range', ...r }]).get(0)!;
    assert.deepEqual(f(COLS[0]!, { min: 3.141592653589793, max: 1.2345678901234567e20 }), { min: '3.141592653589793', max: '1.2345678901234567e+20' });
    assert.equal(f(col('d', 'duration', { unit: 'ns' }), { min: 1234567890123456 }).min, '1234567890123456');
    assert.equal(parseBound(COLS[0]!, '1e999'), 'Infinity', 'JSON would send null, which is no bound');
    const sp = col('at', 'datetime', { unit: 's', tz: 'America/Sao_Paulo' }); // on 2018-02-18 at 00:00, the clock went back to 23:00
    const end = parseBound(sp, '2018-02-17', true)!;
    assert.equal(end, String(Date.UTC(2018, 1, 18, 3) / 1000 - 1));
    assert.equal(parseBound(sp, f(sp, { max: end }).max!, true), end);
    assert.deepEqual(rangePlaceholders(COLS[0]!, { kind: 'range', min: Math.PI, max: 'Infinity', missing: 0 }), ['3.141593', 'Infinity'], 'placeholders are not sent: rounded as the cells');
  });

  test('datetime bounds around clock changes select the rows by their wall time, compared with Intl', () => {
    // [zone, the instant of the change, the seconds that the clock moves]
    const changes: [string, number, number][] = [
      ['America/New_York', Date.UTC(2024, 2, 10, 7), 3600], ['America/New_York', Date.UTC(2024, 10, 3, 6), -3600],
      ['America/Sao_Paulo', Date.UTC(2018, 10, 4, 3), 3600], ['America/Sao_Paulo', Date.UTC(2018, 1, 18, 2), -3600], // midnight
      ['Australia/Lord_Howe', Date.UTC(2024, 9, 5, 15, 30), 1800], ['Australia/Lord_Howe', Date.UTC(2024, 3, 6, 15), -1800],
      ['Pacific/Auckland', Date.UTC(2024, 8, 28, 14), 3600], ['Pacific/Auckland', Date.UTC(2024, 3, 6, 14), -3600],
      ['America/Havana', Date.UTC(2024, 10, 3, 5), -3600], // 01:00 goes back to 00:00
      ['America/Santiago', Date.UTC(2023, 8, 3, 4), 3600], ['America/Santiago', Date.UTC(2024, 3, 7, 3), -3600], // midnight
    ];
    for (const [tz, changeMs, move] of changes) {
      const info = col('at', 'datetime', { unit: 's', tz });
      const intl = new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const wall = (sec: number) => intl.format(sec * 1000).replace(', ', ' ');
      const x = changeMs / 1000;
      const seconds = (s: string) => Date.parse(`${s.replace(' ', 'T')}Z`) / 1000;
      assert.equal(seconds(wall(x)) - seconds(wall(x - 1)) - 1, move, `${tz}: the test has the correct instant`);
      const rows: { u: number; w: string }[] = [];
      for (let u = x - 50 * 3600; u <= x + 50 * 3600; u += 300) for (const v of [u - 1, u]) rows.push({ u: v, w: wall(v) });
      // Wall times that occur twice: the matches have a hole, and the range contains it.
      const twiceFrom = wall(x), twiceTo = wall(x - 1);
      const check = (typed: string, isMax: boolean, matches: (w: string) => boolean) => {
        const bound = Number(parseBound(info, typed, isMax));
        const got = rows.filter((r) => (isMax ? r.u <= bound : r.u >= bound)).map((r) => r.u);
        const want = rows.filter((r) => matches(r.w)).map((r) => r.u);
        const what = `${tz} ${isMax ? 'max' : 'min'} ${typed}`;
        assert.deepEqual([got[0], got.at(-1)], [want[0], want.at(-1)], what);
        const time = typed.length === 10 ? `${typed} ${isMax ? '23:59:59' : '00:00:00'}` : typed;
        if (move > 0 || time < twiceFrom || time > twiceTo) assert.deepEqual(got, want, what);
        const back = fromFilters([info], [{ col: 0, op: 'range', max: String(bound), min: String(bound) }]).get(0)!;
        assert.equal(parseBound(info, isMax ? back.max! : back.min!, isMax), String(bound), `${what}: round trip`);
      };
      const mid = Math.floor(seconds(wall(x)) / 1800) * 1800;
      for (let t = mid - 26 * 3600; t <= mid + 26 * 3600; t += 450) {
        const typed = new Date(t * 1000).toISOString().slice(0, 19).replace('T', ' ');
        check(typed, false, (w) => w >= typed);
        check(typed, true, (w) => w <= typed);
      }
      for (const k of [-1, 0, 1]) {
        const day = new Date((mid + k * 86400) * 1000).toISOString().slice(0, 10);
        check(day, false, (w) => w.slice(0, 10) >= day);
        check(day, true, (w) => w.slice(0, 10) <= day);
      }
    }
    // A time in a gap, to the column's unit.
    const ny = COLS[4]!;
    const gap = BigInt(Date.UTC(2024, 2, 10, 7)) * 1_000_000n;
    assert.equal(parseBound(ny, '2024-03-10 02:30'), String(gap));
    assert.equal(parseBound(ny, '2024-03-10 02:30', true), String(gap - 1n));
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

  // After an in-place change of the table, only the agent knows that the rows of the filter are old.
  const A: Filter[] = [{ col: 1, op: 'contains', text: 'a' }];
  const B: Filter[] = [{ col: 1, op: 'contains', text: 'b' }];
  const tooSlow = () => Object.assign(new Error('slow'), { code: 'TOO_SLOW' as const, detail: { estimated_ms: 45_000 } });

  test('Enter sends the applied filter again, and the new row count applies', async () => {
    const { ctl, sent } = setup();
    ctl.filter(A, { text: 'x' });
    sent[0]!.resolve({ view_version: 2, nrows_visible: 40, nrows_total: 100 });
    await flush();
    ctl.filter(A, { text: 'x' });
    assert.equal(sent.length, 1, 'without `again`, the same set does not go out');
    ctl.filter(A, { text: 'x' }, true);
    assert.equal(sent.length, 2, 'the repeat goes out');
    assert.deepEqual(sent[1]!.arg, { filters: A, search: { text: 'x' } });
    sent[1]!.resolve({ view_version: 3, nrows_visible: 55, nrows_total: 100 });
    await flush();
    assert.equal(ctl.nrowsVisible, 55);
    assert.deepEqual(ctl.applied, { keys: [], filters: A, search: { text: 'x' }, version: 3, nrowsVisible: 55 });
    assert.equal(ctl.job, null);
  });

  test('Enter does not restart the same filter while it runs or waits, and does not send an empty set', async () => {
    const { ctl, sent, cancelled } = setup();
    ctl.filter([], undefined, true);
    ctl.filter([], { text: '' }, true);
    assert.equal(sent.length, 0, 'an empty set');
    ctl.filter(A, undefined);
    ctl.filter(A, undefined, true);
    assert.equal(sent.length, 1, 'the same set runs');
    sent[0]!.resolve({ view_version: 2, nrows_visible: 40, nrows_total: 100 });
    await flush();
    ctl.filter(A, undefined, true);
    ctl.filter(A, undefined, true);
    assert.equal(sent.length, 2, 'the repeat itself runs');
    assert.deepEqual(cancelled, []);
  });

  test('a repeated filter waits for a running sort, one time', async () => {
    const { ctl, sent, cancelled } = setup({ filters: A, nrowsVisible: 40 });
    ctl.sort([K(0)]);
    ctl.filter(A, undefined, true);
    ctl.filter(A, undefined, true);
    assert.equal(sent.length, 1);
    sent[0]!.resolve({ view_version: 2, nrows_visible: 40, nrows_total: 100 });
    await flush();
    assert.deepEqual(sent.map((s) => s.kind), ['sort', 'filter']);
    assert.deepEqual(sent[1]!.arg, { filters: A, search: undefined });
    assert.deepEqual(cancelled, []);
  });

  test('a repeated filter removes the question about another filter', async () => {
    const { ctl, sent } = setup({ filters: A, nrowsVisible: 40 });
    ctl.filter(B, undefined);
    sent[0]!.reject(tooSlow());
    await flush();
    assert.ok(ctl.question);
    ctl.filter(A, undefined, true);
    assert.equal(ctl.question, null);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1]!.arg, { filters: A, search: undefined });
  });

  test('a repeated filter that is too slow asks, and Filter anyway sends it', async () => {
    const { ctl, sent } = setup({ filters: A, nrowsVisible: 40 });
    ctl.filter(A, undefined, true);
    sent[0]!.reject(tooSlow());
    await flush();
    ctl.question!.retry();
    assert.equal(ctl.question, null);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1]!.arg, sent[0]!.arg);
  });

  test('Cancel of a repeated filter keeps the filter, and Enter sends it again', async () => {
    const { ctl, sent } = setup({ filters: A, nrowsVisible: 40 });
    ctl.filter(A, undefined, true);
    ctl.cancel();
    ctl.filter(A, undefined, true);
    assert.equal(sent.length, 2, 'a job that is being cancelled does not count as running');
    await flush();
    assert.equal(ctl.job?.req, sent[1]!.req);
    ctl.cancel();
    await flush();
    assert.equal(ctl.job, null);
    assert.deepEqual(ctl.applied.filters, A);
    assert.equal(ctl.nrowsVisible, 40);
  });

  test('a sort of a filtered view can change the number of visible rows', async () => {
    const { ctl, sent, ev } = setup({ filters: A, search: { text: 'x' }, nrowsVisible: 40 });
    ctl.sort([K(0)]);
    sent[0]!.resolve({ view_version: 2, nrows_visible: 55, nrows_total: 100 });
    await flush();
    assert.equal(ctl.nrowsVisible, 55);
    assert.deepEqual(ctl.applied, { keys: [K(0)], filters: A, search: { text: 'x' }, version: 2, nrowsVisible: 55 });
    assert.equal(ev.results[0]!.nrows_visible, 55);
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
    assert.equal(ctl.errorText(), 'Sorting needs about 480 MB, but only 300 MB is available.');
    tick(11_000);
    assert.equal(ctl.errorText(), null);
    assert.equal(errorSentence('filter', 'BAD_REQUEST', 'Invalid regular expression: missing )'), 'Invalid regular expression: missing ).');
    assert.equal(errorSentence('sort', 'UNSUPPORTED', "This column can't be sorted: it holds mixed values."), "This column can't be sorted: it holds mixed values.");
    assert.equal(errorSentence('sort', 'TOO_SLOW', '', { estimated_ms: 120_000 }), 'Sorting would take about 2 minutes.');
  });
});
