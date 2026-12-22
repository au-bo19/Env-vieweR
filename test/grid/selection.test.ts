// The selection, the copy limit of 100,000 cells, the TSV escapes, and the column layout.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { PageBuilder, decodePage } from '../../protocol/page.ts';
import { encodeFrame, FrameDecoder } from '../../protocol/framing.ts';
import type { ColumnInfo, LogicalType, PageHeader } from '../../protocol/types.ts';
import { Selection, addCopyRows, cellCount, copyRefusal, fullCellText, rowChunks, toTsv, tsvField } from '../../webview/grid/core/selection.ts';
import { ColumnLayout, MIN_COL_W } from '../../webview/grid/core/layout.ts';

describe('selection and copy', () => {
  test('anchor and active cell make a normalized rectangle, clamped to the table', () => {
    const s = new Selection();
    s.moveTo(10, 5, false, 100, 8);
    s.moveTo(3, 9, true, 100, 8);
    assert.deepEqual(s.range(), { r0: 3, r1: 10, c0: 5, c1: 7 });
    assert.ok(s.contains(5, 6) && !s.contains(11, 6));
    s.moveTo(-4, 2, false, 100, 8);
    assert.deepEqual(s.range(), { r0: 0, r1: 0, c0: 2, c1: 2 });
    s.selectAll(30_000_000, 30);
    assert.equal(cellCount(s.range()), 900_000_000);
  });

  test('copies up to 100,000 cells; larger ones are refused with a plain sentence', () => {
    assert.equal(copyRefusal({ r0: 0, r1: 99_999, c0: 0, c1: 0 }), null);
    assert.equal(copyRefusal({ r0: 0, r1: 9_999, c0: 0, c1: 9 }), null);
    assert.equal(copyRefusal({ r0: 0, r1: 100_000, c0: 0, c1: 0 }), 'Copy is limited to 100,000 cells; the selection has 100,001.');
    assert.equal(copyRefusal({ r0: 0, r1: 29_999_999, c0: 0, c1: 29 }), 'Copy is limited to 100,000 cells; the selection has 900,000,000.');
  });

  test('TSV fields with tabs, newlines and quotes are quoted the way spreadsheets read them', () => {
    assert.equal(tsvField('plain'), 'plain');
    assert.equal(tsvField('a\tb'), '"a\tb"');
    assert.equal(tsvField('line1\nline2'), '"line1\nline2"');
    assert.equal(tsvField('say "hi"'), '"say ""hi"""');
    assert.equal(toTsv([['id', 'name'], ['1', 'a\tb'], ['2', '']]), 'id\tname\n1\t"a\tb"\n2\t');
  });

  test('a copy and the cell popover give full values, with missing values and NaN as the grid shows them', () => {
    const n = 4;
    const b = new PageBuilder(n);
    const big = 2n ** 63n - 1n;
    b.numeric(0, 'f64', (a) => { a[0] = 0.1 + 0.2; a[1] = NaN; a[2] = -Infinity; a[3] = 123456789.123; });
    b.numeric(1, 'f32', (a) => { a[0] = 0.1; a[1] = 3.14159274; a[2] = 1e-30; a[3] = 5; }, (i) => i !== 3);
    b.numeric(2, 'i64', (a) => { a[0] = big; a[1] = -big; a[2] = 0n; a[3] = 1n; });
    b.numeric(3, 'u64', (a) => { a[0] = 2n ** 64n - 1n; a[1] = 0n; a[2] = 0n; a[3] = 1n; });
    b.numeric(4, 'i64', (a) => { a[0] = 1_500_000_000_000_000_001n; a[1] = 0n; a[2] = 0n; a[3] = 0n; });
    b.numeric(5, 'i64', (a) => { a[0] = 1n; a[1] = 0n; a[2] = 0n; a[3] = 0n; });
    b.utf8(6, (i) => ['12345678901234567890.123456789', 'a', 'b', 'c'][i]!);
    const header: PageHeader = { view_id: 'v', view_version: 1, row_start: 0, row_count: n, nrows_visible: n, columns: b.columns };
    const [f] = new FrameDecoder().push(encodeFrame({ type: 'response', id: 1, result: header }, b.w.parts));
    const page = decodePage(f!.header.result as PageHeader, f!.buffer, f!.payloadOffset, f!.payloadLength);
    const types: LogicalType[] = ['float64', 'float32', 'int64', 'uint64', 'datetime', 'duration', 'decimal'];
    const columns: ColumnInfo[] = types.map((t) => ({ name: t, logical_type: t, type_name: t, unit: 'ns', nullable: true, sortable: true, filterable: true }));
    const rows: string[][] = [];
    assert.equal(addCopyRows(rows, page, columns, [0, 1, 2, 3, 4, 5, 6]), 0);
    assert.deepEqual(rows[0], ['0.30000000000000004', '0.1', '9223372036854775807', '18446744073709551615',
      '2017-07-14 02:40:00.000000001', '00:00:00.000000001', '12345678901234567890.123456789']);
    assert.deepEqual(rows.map((r) => r[0]), ['0.30000000000000004', 'NaN', '-Inf', '123456789.123']);
    assert.deepEqual(rows.map((r) => r[1]), ['0.1', '3.1415927', '1e-30', 'NA']);
    assert.equal(fullCellText(page, columns, 0, 3), '123456789.123');
    assert.equal(fullCellText(page, columns, 9, 0), '', 'a column that is not in the page');
  });

  test('copy fetches rows in chunks', () => {
    assert.deepEqual(rowChunks(0, 9999, 4096), [[0, 4096], [4096, 4096], [8192, 1808]]);
    assert.deepEqual(rowChunks(5, 5, 4096), [[5, 1]]);
  });
});

describe('column layout', () => {
  test('visible range and hit testing over 5,000 columns', () => {
    const l = new ColumnLayout(Array.from({ length: 5000 }, (_, c) => 100 + (c % 3) * 10));
    assert.equal(l.total, 1666 * 330 + 100 + 110, 'total width');
    assert.deepEqual(l.visibleRange(0, 250), [0, 2]);
    const c = 2500;
    assert.equal(l.colAt(l.left(c)), c);
    assert.equal(l.colAt(l.right(c) - 0.5), c);
    assert.equal(l.colAt(-1), -1);
    assert.equal(l.colAt(l.total), -1);
    const [a, b] = l.visibleRange(l.left(c) + 5, 300);
    assert.equal(a, c);
    assert.ok(b > a && l.left(b) < l.left(c) + 305);
    assert.deepEqual(l.visibleRange(l.total - 50, 300), [4999, 4999]);
  });

  test('resize updates later columns; edges hit within a tolerance; user widths are remembered', () => {
    const l = new ColumnLayout([100, 100, 100]);
    assert.equal(l.edgeAt(99, 4), 0);
    assert.equal(l.edgeAt(203, 4), 1);
    assert.equal(l.edgeAt(150, 4), -1);
    assert.equal(l.edgeAt(301, 4), 2);
    l.setWidth(0, 150, true);
    assert.equal(l.left(2), 250);
    assert.equal(l.total, 350);
    l.setWidth(1, 5, true);
    assert.equal(l.width(1), MIN_COL_W);
    assert.deepEqual(l.userWidths(), { 0: 150, 1: MIN_COL_W });
    assert.ok(l.setWidths([[2, 120]]));
    assert.ok(!l.setWidths([[2, 120]]));
    assert.equal(l.total, 150 + MIN_COL_W + 120);
  });

  test('floors widen what is drawn, not the columns\' own widths; clearing them restores the layout', () => {
    const l = new ColumnLayout([100, 40, 300]);
    assert.equal(l.setFloors(null), false, 'nothing to clear');
    assert.ok(l.setFloors([176, 128, 104]));
    assert.deepEqual([l.width(0), l.width(1), l.width(2)], [176, 128, 300]);
    assert.deepEqual([l.left(1), l.left(2), l.total], [176, 304, 604]);
    assert.equal(l.ownWidth(1), 40);
    l.setWidth(1, 60); // automatic width while the row is open: still drawn at the minimum
    assert.equal(l.width(1), 128);
    assert.equal(l.colAt(200), 1);
    assert.ok(l.setFloors(null));
    assert.deepEqual([l.width(0), l.width(1), l.width(2), l.total], [100, 60, 300, 460]);
  });
});
