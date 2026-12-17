// The model of the Variables pane without DOM: groups, differences, expansion, row versions, formats.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { VarInfo } from '../../protocol/types.ts';
import { columnLayout, FIXED_W, formatAgo, formatSize, groupOf, MIN_NAME_W, MIN_VALUE_W, pathKey, VarTree } from '../../webview/variables/rows.ts';

const v = (name: string, kind: VarInfo['kind'], extra: Partial<VarInfo> = {}): VarInfo => ({
  name, path: [{ name }], type_name: kind, kind, summary: `${name}!`, has_children: false, viewable: false, ...extra,
});

describe('variables pane rows', () => {
  test('groups: tables and 2-D arrays are Data, 1-D arrays are Values, functions collapsed', () => {
    assert.equal(groupOf(v('df', 'table')), 'data');
    assert.equal(groupOf(v('m', 'array', { shape: [3, 4] })), 'data');
    assert.equal(groupOf(v('a', 'array', { shape: [3] })), 'values');
    assert.equal(groupOf(v('lz', 'lazy')), 'data');
    assert.equal(groupOf(v('d', 'collection')), 'collections');
    assert.equal(groupOf(v('f', 'function')), 'functions');
    const t = new VarTree();
    t.applyVars(true, [v('x', 'scalar'), v('df', 'table'), v('f', 'function'), v('d', 'collection')], []);
    assert.deepEqual(t.rows().map((r) => r.type === 'group' ? `[${r.text}]` : r.info!.name), ['[Data]', 'df', '[Values]', 'x', '[Collections]', 'd', '[Functions and Modules]']);
    t.toggleGroup('functions');
    assert.ok(t.rows().some((r) => r.info?.name === 'f'));
  });

  test('names sort naturally, case-insensitively', () => {
    const t = new VarTree();
    t.applyVars(true, ['x10', 'X2', 'x1', 'b'].map((n) => v(n, 'scalar')), []);
    assert.deepEqual(t.rows().filter((r) => r.type === 'var').map((r) => r.info!.name), ['b', 'x1', 'X2', 'x10']);
  });

  test('a diff bumps only the changed rows and keeps the order cached', () => {
    const t = new VarTree();
    t.applyVars(true, [v('a', 'scalar'), v('b', 'scalar'), v('c', 'scalar')], []);
    const before = t.rows();
    t.takeChanged();
    t.applyVars(false, [{ ...v('b', 'scalar'), summary: 'new' }], []);
    const after = t.rows();
    assert.equal(after, before, 'same order array: no structural rebuild');
    const rowB = after.find((r) => r.info?.name === 'b')!;
    assert.equal(rowB.info!.summary, 'new', 'the cached row shows the new value');
    assert.ok(rowB.version > 1, 'and has a new version, so the list redraws it');
    const changed = t.takeChanged();
    assert.ok(changed.has(pathKey([{ name: 'b' }])));
    assert.ok(!changed.has(pathKey([{ name: 'a' }])));
    assert.ok(!changed.has('values'), 'a value change leaves the group header alone');
    t.applyVars(false, [{ ...v('b', 'scalar'), summary: 'new' }], []);
    assert.equal(t.takeChanged().size, 0, 'an identical entry changes nothing');
    t.applyVars(false, [], ['a']);
    assert.notEqual(t.rows(), before, 'a removal rebuilds the order');
    assert.deepEqual(t.rows().filter((r) => r.type === 'var').map((r) => r.info!.name), ['b', 'c']);
  });

  test('a full listing removes names that are gone', () => {
    const t = new VarTree();
    t.applyVars(true, [v('a', 'scalar'), v('b', 'scalar')], []);
    t.applyVars(true, [v('b', 'scalar')], []);
    assert.deepEqual([...t.vars.keys()], ['b']);
  });

  test('expanding fetches, children paged with a "more" row, refresh after a diff', () => {
    const t = new VarTree();
    const cfg = v('cfg', 'collection', { has_children: true });
    t.applyVars(true, [cfg], []);
    const key = pathKey(cfg.path);
    assert.equal(t.toggle(key), true, 'first expand needs a fetch');
    assert.ok(t.rows().some((r) => r.type === 'loading'));
    const kids = Array.from({ length: 100 }, (_, i) => ({ ...v(`[${i}]`, 'scalar'), path: [{ name: 'cfg' }, { index: i }] }));
    t.setChildren(key, 0, kids, 250);
    const rows = t.rows();
    assert.equal(rows.filter((r) => r.depth === 1 && r.type === 'var').length, 100);
    const more = rows.find((r) => r.type === 'more')!;
    assert.match(more.text!, /Show 100 more \(100 of 250\)/);
    assert.equal(t.toggle(key), false, 'collapse');
    // The pane does not get the children of a collapsed node again when its value changes, so a new expand gets
    // them. The loaded children stay on the screen, marked as loading, until the reply comes.
    t.applyVars(false, [{ ...cfg, summary: 'new value' }], []);
    assert.equal(t.toggle(key), true, 'expanding again fetches');
    const again = t.rows();
    assert.equal(again.filter((r) => r.depth === 1 && r.type === 'var').length, 100);
    assert.ok(again.some((r) => r.type === 'loading') && !again.some((r) => r.type === 'more'));
    // an error gets a new try in the same way
    t.setChildrenError(key, 'The session is busy; expand again when it finishes.');
    t.toggle(key);
    assert.equal(t.toggle(key), true);
    assert.ok(!t.rows().some((r) => r.type === 'error'));
    t.setChildren(key, 0, kids.slice(0, 3), 3);
    assert.deepEqual(t.expandedToRefresh(), [key]);
    t.applyVars(false, [], ['cfg']);
    assert.deepEqual(t.expandedToRefresh(), [], 'a removed root forgets its expanded children');
  });

  test('sizes and ages', () => {
    assert.equal(formatSize(v('a', 'scalar', { size_bytes: 512 })), '512 B');
    assert.equal(formatSize(v('a', 'scalar', { size_bytes: 1536 })), '1.50 KB');
    assert.equal(formatSize(v('a', 'table', { size_bytes: 30_000_000 * 8, size_is_lower_bound: true })), '≥ 229 MB');
    assert.equal(formatSize(v('a', 'scalar')), '');
    assert.equal(formatAgo(undefined, 0), '');
    assert.equal(formatAgo(1000, 3000), 'ran just now');
    assert.equal(formatAgo(0 + 1, 125_000), 'ran 2 min ago');
  });

  test('10,000 variables flatten quickly', () => {
    const t = new VarTree();
    const many = Array.from({ length: 10_000 }, (_, i) => v(`v${i}`, i % 3 ? 'scalar' : 'table'));
    const t0 = performance.now();
    t.applyVars(true, many, []);
    const rows = t.rows();
    const ms = performance.now() - t0;
    assert.equal(rows.length, 10_000 + 2);
    assert.ok(ms < 100, `took ${ms.toFixed(1)} ms`);
  });
});

// At the default width of the side bar, the Value column was not visible, because Name, Type and Size
// (150 + 110 + 70 px) took the full pane.
describe('variables pane column layout', () => {
  const defaults: [number, number, number] = [150, 110, 70];
  const valueW = (width: number, l: ReturnType<typeof columnLayout>) => width - FIXED_W - l.name - (l.type ?? 0) - (l.size ?? 0);

  test('a wide pane shows every column at the widths set', () => {
    assert.deepEqual(columnLayout(600, defaults), { name: 150, type: 110, size: 70 });
  });

  test('the default side bar (about 300 px) shows Name and Value', () => {
    for (const width of [250, 300, 330]) {
      const l = columnLayout(width, defaults);
      assert.equal(l.type, null, `${width}`);
      assert.equal(l.size, null, `${width}`);
      assert.ok(valueW(width, l) >= MIN_VALUE_W, `${width}: Value ${valueW(width, l)} px`);
    }
  });

  test('Size is hidden before Type', () => {
    const l = columnLayout(420, defaults); // space 308: 330 does not fit, 260 fits
    assert.deepEqual(l, { name: 150, type: 110, size: null });
    assert.ok(valueW(420, l) >= MIN_VALUE_W);
  });

  test('Value always keeps its minimum, at any width and any column widths', () => {
    for (let width = 2 * MIN_NAME_W + FIXED_W + MIN_VALUE_W; width <= 1200; width += 7) {
      for (const w of [defaults, [40, 40, 40], [600, 600, 600], [300, 40, 200]] as [number, number, number][]) {
        const l = columnLayout(width, w);
        assert.ok(valueW(width, l) >= MIN_VALUE_W, `${width} ${w}: Value ${valueW(width, l)} px`);
        assert.ok(l.name >= Math.min(MIN_NAME_W, w[0]) && l.name <= w[0]);
        if (l.type === null) assert.equal(l.size, null, 'Type is hidden only after Size');
      }
    }
  });

  test('Name shrinks when it alone is too wide; the widths set are kept for a wider pane', () => {
    const w: [number, number, number] = [400, 110, 70];
    assert.deepEqual(columnLayout(300, w), { name: 300 - FIXED_W - MIN_VALUE_W, type: null, size: null });
    assert.deepEqual(columnLayout(1000, w), { name: 400, type: 110, size: 70 });
  });

  test('before layout (width 0) nothing changes', () => {
    assert.deepEqual(columnLayout(0, defaults), { name: 150, type: 110, size: 70 });
  });
});
