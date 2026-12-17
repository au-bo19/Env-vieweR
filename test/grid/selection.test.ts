// The selection, the copy limit of 100,000 cells, the TSV escapes, and the column layout.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Selection, cellCount, copyRefusal, rowChunks, toTsv, tsvField } from '../../webview/grid/core/selection.ts';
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
