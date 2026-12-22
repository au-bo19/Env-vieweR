// The cell formatters: numbers, BigInt, dates, datetimes in a zone with DST, durations, and pages from the mock.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { PageBuilder, decodePage, type DictCache } from '../../protocol/page.ts';
import { encodeFrame, FrameDecoder } from '../../protocol/framing.ts';
import type { ColumnInfo, PageHeader } from '../../protocol/types.ts';
import {
  CellFormatter, K_MISSING, K_NAN, K_NUM, K_TEXT, K_TIME, civilFromDays, daysFromCivil, fmtDate, fmtDatetime,
  fmtDuration, fmtFloat, fmtFloat32Full, fmtFloatFull, fmtTimeOfDay, sep3, splitSeconds, zoneOffsets,
} from '../../webview/grid/core/format.ts';
import { buildPage, columnInfos, standardTable } from '../../agents/mock/table.ts';

describe('numbers', () => {
  test('thousands separators', () => {
    assert.equal(sep3('0'), '0');
    assert.equal(sep3('999'), '999');
    assert.equal(sep3('1000'), '1,000');
    assert.equal(sep3('-1234567'), '-1,234,567');
    assert.equal(sep3('30000000'), '30,000,000');
  });

  test('floats: 7 significant digits, exponents at the extremes, special values', () => {
    const cases: [number, string][] = [
      [0, '0'], [-0, '0'], [1, '1'], [-1.5, '-1.5'], [0.1 + 0.2, '0.3'], [123.456, '123.456'],
      [3.14159265358979, '3.141593'], [1234567.891, '1234568'], [123456789.123, '123456789'],
      [999999999999999, '999999999999999'], [1e15, '1e+15'], [-2.5e20, '-2.5e+20'],
      [0.00001, '0.00001'], [0.000012345678, '0.00001234568'], [9.99999e-6, '9.99999e-6'],
      [5e-324, '4.940656e-324'], [Number.MAX_VALUE, '1.797693e+308'],
      [NaN, 'NaN'], [Infinity, 'Inf'], [-Infinity, '-Inf'],
      [9.9999999, '10'], [0.99999999, '1'],
      [Math.fround(0.1), '0.1'], [Math.fround(16777217), '16777216'],
    ];
    for (const [x, s] of cases) assert.equal(fmtFloat(x), s, String(x));
  });

  test('full floats: all digits, the shortest text for float32, special values', () => {
    const f64: [number, string][] = [
      [0.1 + 0.2, '0.30000000000000004'], [Math.PI, '3.141592653589793'], [1234567.891, '1234567.891'], [100, '100'],
      [-0, '-0'], [0, '0'], [NaN, 'NaN'], [Infinity, 'Inf'], [-Infinity, '-Inf'],
      [5e-324, '5e-324'], [Number.MAX_VALUE, '1.7976931348623157e+308'], [1e15, '1e+15'], [0.00001, '0.00001'],
    ];
    for (const [x, s] of f64) assert.equal(fmtFloatFull(x), s);
    const f32: [number, string][] = [
      [0.1, '0.1'], [16777216, '16777216'], [3.14159274, '3.1415927'], [1e-45, '1e-45'], [3.4028235e38, '3.4028235e+38'],
      [-0, '-0'], [NaN, 'NaN'], [-Infinity, '-Inf'], [2.5, '2.5'],
      [123456789, '123456792'], [-16777218, '-16777218'], [2 ** 49, '562949953421312'], [8388607.5, '8388607.5'],
    ];
    for (const [x, s] of f32) assert.equal(fmtFloat32Full(Math.fround(x)), s);
  });

  test('full floats give the same bits back, for random bit patterns', () => {
    const NUM = /^-?\d+(\.\d+)?(e[+-]\d+)?$/; // Excel and R read this as a number
    const view = new DataView(new ArrayBuffer(8));
    let seed = 11;
    const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    for (let k = 0; k < 100_000; k++) {
      view.setUint32(0, rnd());
      view.setUint32(4, rnd());
      const x = view.getFloat64(0), y = view.getFloat32(0);
      if (Number.isFinite(x)) {
        const s = fmtFloatFull(x);
        assert.match(s, NUM);
        assert.ok(Object.is(Number(s), x), s);
      }
      if (Number.isFinite(y)) {
        const s = fmtFloat32Full(y);
        if (Number.isInteger(y) && Math.abs(y) < 1e15) assert.equal(s, Object.is(y, -0) ? '-0' : fmtFloat(y), 'a whole number as the grid shows it');
        assert.match(s, NUM);
        assert.ok(Object.is(Math.fround(Number(s)), y), s);
      }
    }
  });

  test('no shorter text gives the same float32 back, except for whole numbers and three powers of two', () => {
    const view = new DataView(new ArrayBuffer(4));
    const digits = (s: string) => s.replace(/e.*|[-.]/g, '').replace(/^0+|0+$/g, '').length;
    const isShortest = (x: number): boolean => {
      const n = digits(fmtFloat32Full(x));
      if (n < 2 || (Number.isInteger(x) && x < 1e15)) return true;
      const [m, e] = x.toExponential(20).split('e');
      const unit = 10 ** (n - 2);
      const lo = Math.floor(Number(m) * unit);
      return [lo, lo + 1].every((c) => Math.fround(Number(`${c}e${Number(e) - (n - 2)}`)) !== x);
    };
    const longer = [];
    for (let e = -149; e < 128; e++) if (!isShortest(2 ** e)) longer.push(e);
    assert.deepEqual(longer, [-96, 87, 90]);
    let seed = 5;
    for (let k = 0; k < 20_000; k++) {
      view.setUint32(0, (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) & 0x7fffffff);
      const x = view.getFloat32(0);
      if (Number.isFinite(x) && Math.log2(x) % 1 !== 0) assert.ok(isShortest(x), String(x));
    }
  });

  test('64-bit integers through BigInt, beyond 2^53', () => {
    const f = new CellFormatter();
    const b = new PageBuilder(4);
    const vals = [-(2n ** 63n), 2n ** 63n - 1n, 9007199254740993n, 0n];
    b.numeric(0, 'i64', (a) => vals.forEach((v, i) => { a[i] = v; }));
    b.numeric(1, 'u64', (a) => { a[0] = 2n ** 64n - 1n; a[1] = 0n; a[2] = 1n; a[3] = 2n ** 53n + 1n; });
    const page = roundTrip(b, 4);
    const info: ColumnInfo = { name: 'x', logical_type: 'int64', type_name: 'Int64', nullable: false, sortable: true, filterable: true };
    assert.deepEqual([0, 1, 2, 3].map((i) => f.format(page.byCol.get(0)!, info, i)), ['-9223372036854775808', '9223372036854775807', '9007199254740993', '0']);
    assert.equal(f.kind, K_NUM);
    assert.equal(f.format(page.byCol.get(1)!, { ...info, logical_type: 'uint64' }, 0), '18446744073709551615');
    assert.equal(f.format(page.byCol.get(1)!, { ...info, logical_type: 'uint64' }, 3), '9007199254740993');
  });
});

describe('dates and times', () => {
  test('civil calendar both ways, before and after 1970', () => {
    for (const d of [-719468, -141427, -1, 0, 1, 10957, 11016, 19723, 2932896]) {
      const [y, m, dd] = civilFromDays(d);
      assert.equal(daysFromCivil(y, m, dd), d);
      const js = new Date(d * 86400000);
      if (Math.abs(d) < 1e6) assert.deepEqual([y, m, dd], [js.getUTCFullYear(), js.getUTCMonth() + 1, js.getUTCDate()]);
    }
    assert.equal(fmtDate(0), '1970-01-01');
    assert.equal(fmtDate(-1), '1969-12-31');
    assert.equal(fmtDate(11016), '2000-02-29');
    assert.equal(fmtDate(-719468), '0000-03-01');
    assert.equal(fmtDate(2932896), '9999-12-31');
    assert.equal(fmtDate(2932897), '+10000-01-01');
  });

  test('units split with floor division, also before the epoch', () => {
    assert.deepEqual(splitSeconds(1500n, 'ms'), [1, 500]);
    assert.deepEqual(splitSeconds(-1n, 'ns'), [-1, 999999999]);
    assert.deepEqual(splitSeconds(-1_000_000n, 'us'), [-1, 0]);
  });

  test('naive datetimes in every unit, fraction omitted when zero', () => {
    assert.equal(fmtDatetime(0n, 's'), '1970-01-01 00:00:00');
    assert.equal(fmtDatetime(1_500_000_000n, 's'), '2017-07-14 02:40:00');
    assert.equal(fmtDatetime(1_500_000_000_123n, 'ms'), '2017-07-14 02:40:00.123');
    assert.equal(fmtDatetime(1_500_000_000_000_001n, 'us'), '2017-07-14 02:40:00.000001');
    assert.equal(fmtDatetime(1_500_000_000_000_000_000n, 'ns'), '2017-07-14 02:40:00');
    assert.equal(fmtDatetime(-1n, 'ns'), '1969-12-31 23:59:59.999999999');
    assert.equal(fmtDatetime(-(2n ** 63n), 'ns'), '1677-09-21 00:12:43.145224192');
    assert.equal(fmtDatetime(2n ** 63n - 1n, 'ns'), '2262-04-11 23:47:16.854775807');
  });

  test('America/New_York across both DST changes, matching Intl', () => {
    const tz = 'America/New_York';
    // 2024-03-10 06:59:59Z is 01:59:59 EST. One second later is 03:00:00 EDT.
    const springBefore = BigInt(Date.UTC(2024, 2, 10, 6, 59, 59)) * 1_000_000n;
    assert.equal(fmtDatetime(springBefore, 'ns', tz), '2024-03-10 01:59:59');
    assert.equal(fmtDatetime(springBefore + 1_000_000_000n, 'ns', tz), '2024-03-10 03:00:00');
    // 2024-11-03 05:59:59Z is 01:59:59 EDT. One second later is 01:00:00 EST.
    const fallBefore = BigInt(Date.UTC(2024, 10, 3, 5, 59, 59)) / 1000n;
    assert.equal(fmtDatetime(fallBefore * 1000n, 'ms', tz), '2024-11-03 01:59:59');
    assert.equal(fmtDatetime(fallBefore * 1000n + 1000n, 'ms', tz), '2024-11-03 01:00:00');
    // Random instants from 1900 to 2100 agree with Intl in s, ms, us and ns.
    const intl = new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    let seed = 7;
    for (let k = 0; k < 2000; k++) {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      const sec = -2208988800 + Math.floor((seed / 2 ** 32) * 6311347200);
      const want = intl.format(sec * 1000).replace(', ', ' ');
      assert.equal(fmtDatetime(BigInt(sec), 's', tz), want, `sec ${sec}`);
      assert.equal(fmtDatetime(BigInt(sec) * 1_000_000_000n + 5n, 'ns', tz), `${want}.000000005`);
    }
  });

  test('zones with half-hour offsets, unknown zones, one formatter per zone', () => {
    assert.equal(fmtDatetime(0n, 's', 'Asia/Kolkata'), '1970-01-01 05:30:00');
    assert.equal(fmtDatetime(0n, 's', 'Australia/Lord_Howe'), '1970-01-01 10:00:00');
    assert.equal(fmtDatetime(0n, 's', 'Not/AZone'), '1970-01-01 00:00:00');
    assert.equal(zoneOffsets('Not/AZone').valid, false);
    assert.equal(zoneOffsets('Asia/Kolkata'), zoneOffsets('Asia/Kolkata'));
  });

  test('durations and times of day', () => {
    assert.equal(fmtDuration(0n, 's'), '00:00:00');
    assert.equal(fmtDuration(93784_500n, 'ms'), '1d 02:03:04.500');
    assert.equal(fmtDuration(-1_000_000_000n, 'ns'), '-00:00:01');
    assert.equal(fmtDuration(-1n, 'us'), '-00:00:00.000001');
    assert.equal(fmtTimeOfDay(45296_000_000n, 'us'), '12:34:56');
    assert.equal(fmtTimeOfDay(86399_999n, 'ms'), '23:59:59.999');
  });
});

/** Encodes a page through a real frame and decodes it, as the grid gets it. */
function roundTrip(b: PageBuilder, n: number, dicts?: DictCache) {
  const header: PageHeader = { view_id: 'v', view_version: 1, row_start: 0, row_count: n, nrows_visible: n, columns: b.columns };
  return decodeFrame(encodeFrame({ type: 'response', id: 1, result: header }, b.w.parts), dicts);
}

function decodeFrame(bytes: Uint8Array, dicts?: DictCache) {
  const [f] = new FrameDecoder().push(bytes);
  return decodePage(f!.header.result as PageHeader, f!.buffer, f!.payloadOffset, f!.payloadLength, dicts);
}

describe('cells from mock pages', () => {
  test('every kind of the reference table, missing values, NaN and categoricals', () => {
    const t = standardTable(30_000_000, 30);
    const infos = columnInfos(t);
    const cols = Array.from({ length: 30 }, (_, c) => c);
    const { header, parts } = buildPage(t, 'v', 1, 12_300_000, 256, cols);
    const dicts: DictCache = new Map();
    const page = decodeFrame(encodeFrame({ type: 'response', id: 1, result: header }, parts), dicts);
    const f = new CellFormatter();
    const kinds = new Map<string, Set<number>>();
    for (const c of cols) {
      for (let i = 0; i < 256; i++) {
        const s = f.format(page.byCol.get(c)!, infos[c], i);
        assert.equal(typeof s, 'string');
        const k = t.kinds[c]!;
        if (!kinds.has(k)) kinds.set(k, new Set());
        kinds.get(k)!.add(f.kind);
        if (k === 'id') assert.equal(s, String(12_300_000 + i));
        if (k === 'cat' && f.kind === K_TEXT) assert.ok(['red', 'green', 'blue', 'cyan', 'magenta', 'yellow', 'black', 'white', 'orange', 'purple'].includes(s));
        if (k === 'dt_tz') assert.match(s, /^20\d\d-\d\d-\d\d \d\d:\d\d:\d\d(\.\d{9})?$/);
        if (k === 'date') assert.match(s, /^20\d\d-\d\d-\d\d$/);
        if (f.kind === K_MISSING) assert.equal(s, 'NA');
      }
    }
    assert.deepEqual([...kinds.get('f64')!].sort(), [K_NUM, K_NAN].sort(), 'floats include NaN');
    assert.ok(kinds.get('str_hi')!.has(K_MISSING) && kinds.get('cat')!.has(K_MISSING) && kinds.get('i64_null')!.has(K_MISSING));
    assert.deepEqual([...kinds.get('dt_tz')!], [K_TIME]);
    assert.deepEqual([...kinds.get('i64')!], [K_NUM]);
    // The next page for the same categorical columns omits the dictionary. The cache supplies it.
    const known = Object.fromEntries([...dicts].map(([c, d]) => [String(c), d.version]));
    const next = buildPage(t, 'v', 1, 0, 4, [5], known);
    assert.equal(next.header.columns[0]!.dict, undefined);
    const p2 = decodeFrame(encodeFrame({ type: 'response', id: 2, result: next.header }, next.parts), dicts);
    assert.notEqual(f.format(p2.byCol.get(5)!, infos[5], 0).charAt(0), '#');
  });
});
