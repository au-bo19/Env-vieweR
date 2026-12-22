// The children of expanded nodes in the Variables pane: what the pane gets again after a command, and in which
// order. The last test uses the real Python agent through the registry and the extension part of the pane.
import { describe, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { Path, VarInfo } from '../../protocol/types.ts';
import { SessionRegistry } from '../../src/sessions/registry.ts';
import { VariablesModel } from '../../src/views/variablesModel.ts';
import { ChildLoader, CHILDREN_TIMEOUT_MS } from '../../webview/variables/childLoader.ts';
import { pathKey, VarTree } from '../../webview/variables/rows.ts';
import type { ToPane } from '../../webview/shared/varsMessages.ts';
import { findTestPythons, spawnPythonRepl, startServer, testLogger, until } from '../support/harness.ts';

const v = (path: Path, summary: string, has_children = false): VarInfo => ({
  name: JSON.stringify(path.at(-1)), path, type_name: 'object', kind: 'other', summary, has_children, viewable: false,
});
const root = (name: string, summary = 'object'): VarInfo => ({ ...v([{ name }], summary, true), name });

/** The loader with a tree of `names`, and a list of the requests that it sent. */
function setup(...names: string[]) {
  const tree = new VarTree();
  tree.applyVars(true, names.map((n) => root(n)), []);
  const s = { tree, sent: [] as { req: number; path: Path; offset: number }[], draws: 0, now: 0, shown: true };
  const loader = new ChildLoader({
    tree: () => tree, shown: () => s.shown, draw: () => s.draws++, now: () => s.now, log: () => {},
    send: (req, path, offset) => s.sent.push({ req, path, offset }),
  });
  const last = () => s.sent.at(-1)!;
  return Object.assign(s, {
    loader, last,
    expand(path: Path) {
      tree.toggle(pathKey(path));
      loader.expand(pathKey(path));
    },
    reply: (items: VarInfo[], total = items.length) => loader.children(last().req, items, total),
    values: () => tree.rows().filter((r) => r.depth > 0).map((r) => r.info?.summary ?? r.text),
  });
}

const A: Path = [{ name: 'a' }];
const AX: Path = [...A, { attr: 'x' }];
const page = (from: number, to: number, mark = '') => Array.from({ length: to - from }, (_, i) => v([...A, { index: from + i }], `${from + i}${mark}`));

describe('variables pane: children after a command', () => {
  test('an empty difference gets the expanded nodes again, parents first and one at a time', () => {
    const s = setup('a', 'b');
    s.expand(A);
    s.reply([v(AX, 'list', true)]);
    s.expand(AX);
    s.reply([v([...AX, { index: 0 }], '1')]);
    s.sent.length = 0;
    s.loader.refresh([]);
    assert.deepEqual(s.sent.map((r) => r.path), [A]);
    s.reply([v(AX, 'list', true)]);
    assert.deepEqual(s.sent.map((r) => r.path), [A, AX]);
    s.reply([v([...AX, { index: 0 }], '2')]);
    assert.deepEqual(s.values(), ['list', '2']);
    assert.equal(s.sent.length, 2, 'and nothing more');
  });

  test('no request when nothing is expanded, or while the tree does not show', () => {
    const s = setup('a');
    s.loader.refresh(['a']);
    assert.equal(s.sent.length, 0);
    s.expand(A);
    s.reply([v(AX, '1')]);
    s.shown = false;
    s.loader.refresh([]);
    assert.equal(s.sent.length, 1);
    s.shown = true;
    s.loader.pump();
    assert.equal(s.sent.length, 2);
  });

  test('the same children do not draw, and a changed child writes only its row', () => {
    const s = setup('a');
    s.expand(A);
    s.reply(page(0, 3));
    const rows = s.tree.rows();
    s.draws = 0;
    s.loader.refresh([]);
    assert.deepEqual(s.values(), ['0', '1', '2'], 'the old rows stay until the reply');
    s.reply(page(0, 3));
    assert.equal(s.draws, 0);
    s.tree.takeChanged();
    s.loader.refresh([]);
    s.reply([...page(0, 2), v([...A, { index: 2 }], 'new')]);
    assert.equal(s.draws, 1);
    assert.equal(s.tree.rows(), rows, 'the same row order');
    assert.deepEqual([...s.tree.takeChanged()], [pathKey([...A, { index: 2 }])]);
    assert.deepEqual(s.values(), ['0', '1', 'new']);
  });

  test('all loaded pages come again, and replace the old ones together', () => {
    const s = setup('a');
    s.expand(A);
    s.reply(page(0, 100), 250);
    s.loader.more(pathKey(A));
    assert.equal(s.last().offset, 100, 'a "more" request continues after the loaded children');
    s.reply(page(100, 200), 250);
    s.loader.refresh([]);
    assert.equal(s.last().offset, 0);
    s.reply(page(0, 100, '!'), 250);
    assert.equal(s.values()[0], '0', 'not yet');
    assert.equal(s.last().offset, 100);
    s.reply(page(100, 200, '!'), 250);
    assert.deepEqual([s.values()[0], s.values()[199], s.values().length], ['0!', '199!', 201]);
    // A command between the click on "more" and the reply: the loader gets all three pages.
    s.loader.more(pathKey(A));
    const old = s.last();
    s.loader.refresh([]);
    s.loader.children(old.req, page(200, 250), 250);
    s.reply(page(0, 100), 250);
    s.reply(page(100, 200), 250);
    s.reply(page(200, 250), 250);
    assert.equal(s.values().length, 250);
  });

  test('quick commands: one request at a time, and the reply to an old request does not count', () => {
    const s = setup('a');
    s.expand(A);
    s.reply([v(AX, '0')]);
    s.sent.length = 0;
    for (let i = 0; i < 50; i++) s.loader.refresh([]);
    assert.equal(s.sent.length, 1);
    s.reply([v(AX, 'old')]);
    assert.deepEqual(s.values(), ['0']);
    assert.equal(s.sent.length, 2);
    s.loader.children(s.sent[0]!.req, [v(AX, 'old')], 1);
    s.reply([v(AX, 'new')]);
    assert.deepEqual(s.values(), ['new']);
    assert.equal(s.sent.length, 2);
  });

  test('BUSY: the old children stay and nothing is sent until the next list', () => {
    const s = setup('a', 'b');
    s.expand(A);
    s.reply([v(AX, '0')]);
    s.expand([{ name: 'b' }]);
    s.reply([]);
    s.sent.length = 0;
    s.loader.refresh([]);
    s.loader.error(s.last().req, 'BUSY', '');
    s.loader.expire();
    s.loader.pump();
    assert.equal(s.sent.length, 1);
    assert.deepEqual(s.values(), ['0', 'Empty']);
    s.loader.refresh([]);
    s.reply([v(AX, '1')]);
    assert.deepEqual(s.values(), ['1', 'Empty']);
  });

  test('a click while the session is busy shows the reason, and the next list repairs it', () => {
    const s = setup('a');
    s.expand(A);
    s.loader.error(s.last().req, 'BUSY', '');
    assert.match(s.values()[0]!, /The session is busy/);
    s.loader.refresh([]);
    s.reply([v(AX, '1')]);
    assert.deepEqual(s.values(), ['1']);
  });

  test('a changed variable shows as loading when the reply is late, also after BUSY', () => {
    const s = setup('a', 'b');
    s.expand(A);
    s.reply([v(AX, '0')]);
    s.expand([{ name: 'b' }]);
    s.reply([v([{ name: 'b' }, { attr: 'x' }], '5')]);
    assert.equal(s.loader.refresh(['a']), true);
    assert.deepEqual(s.values(), ['0', '5']);
    s.loader.error(s.last().req, 'BUSY', '');
    s.loader.showLoading();
    assert.deepEqual(s.values(), ['0', 'Loading…', '5']);
  });

  test('no reply: a refresh keeps the children, a click shows the failure', () => {
    const s = setup('a');
    s.expand(A);
    s.reply([v(AX, '0')]);
    s.loader.refresh([]);
    s.now += CHILDREN_TIMEOUT_MS;
    s.loader.expire();
    assert.deepEqual(s.values(), ['0']);
    assert.equal(s.sent.length, 2, 'no new try before the next list');
    s.loader.refresh(['a']);
    s.now += CHILDREN_TIMEOUT_MS;
    s.loader.expire();
    assert.match(s.values()[1]!, /did not answer/);
  });

  test('a child that is gone or has no children now: nothing is requested for it', () => {
    const s = setup('a');
    const AY: Path = [...A, { attr: 'y' }];
    s.expand(A);
    s.reply([v(AX, 'x', true), v(AY, 'y', true)]);
    for (const p of [AX, AY]) {
      s.expand(p);
      s.reply([v([...p, { index: 0 }], '1')]);
    }
    s.sent.length = 0;
    s.loader.refresh([]);
    s.reply([v(AY, 'None')]);
    assert.deepEqual(s.values(), ['None']);
    assert.equal(s.sent.length, 1);
    assert.ok(!s.tree.expanded.has(pathKey(AX)), 'gone');
    // The child gets contents again: it is still expanded.
    s.loader.refresh([]);
    s.reply([v(AX, 'x', true), v(AY, 'y2', true)]);
    assert.deepEqual(s.last().path, AY);
    s.reply([v([...AY, { index: 0 }], '2')]);
    assert.deepEqual(s.values(), ['x', 'y2', '2']);
  });

  test('nodes in a collapsed parent wait until they show', () => {
    const s = setup('a');
    s.expand(A);
    s.reply([v(AX, 'x', true)]);
    s.expand(AX);
    s.reply([v([...AX, { index: 0 }], '1')]);
    s.tree.toggle(pathKey(A));
    s.sent.length = 0;
    s.loader.refresh([]);
    assert.equal(s.sent.length, 0);
    s.expand(A);
    s.reply([v(AX, 'x', true)]);
    s.reply([v([...AX, { index: 0 }], '2')]);
    assert.deepEqual(s.sent.map((r) => r.path), [A, AX]);
    assert.deepEqual(s.values(), ['x', '2']);
  });
});

const python = findTestPythons();

test('real Python agent: in-place changes show in the expanded nodes', { skip: !(python.data ?? python.stdlib) }, async (t: TestContext) => {
  const srv = await startServer({ busyTimeoutMs: 2000 });
  const reg = new SessionRegistry({ logger: testLogger, graceMs: 100, autoRefresh: false });
  srv.server.onSession((c) => reg.add(c));
  const demand = reg.demandListing();
  const repl = spawnPythonRepl(srv, (python.data ?? python.stdlib)!);
  const tree = new VarTree();
  const lists: string[][] = [];
  let requests = 0;
  // The part of webview/variables/main.ts that has no DOM.
  const post = (m: ToPane) => {
    if (m.kind === 'vars') {
      const names = tree.applyVars(m.full, m.changed, m.removed);
      lists.push(names);
      loader.refresh(names);
    } else if (m.kind === 'children') loader.children(m.req, m.items, m.total);
    else if (m.kind === 'childrenError') loader.error(m.req, m.code, m.message);
  };
  const model = new VariablesModel({ registry: reg, post, open: () => {}, logger: testLogger });
  const loader: ChildLoader = new ChildLoader({
    tree: () => tree, shown: () => true, draw: () => {}, now: () => performance.now(), log: () => {},
    send: (req, path, offset) => {
      requests++;
      model.handle({ kind: 'getChildren', epoch: 1, req, sessionId: model.current!, path, offset });
    },
  });
  t.after(async () => {
    repl.kill();
    demand.dispose();
    model.dispose();
    reg.dispose();
    await srv.close();
  });
  await until(() => model.current !== null || reg.all().length > 0, 20000, 'session');
  model.handle({ kind: 'ready', epoch: 1 });
  const child = (path: Path) => tree.children.get(pathKey(path.slice(0, -1)))?.items.find((x) => pathKey(x.path) === pathKey(path))?.summary;
  const expand = async (path: Path, ready: Path) => {
    tree.toggle(pathKey(path));
    loader.expand(pathKey(path));
    await until(() => child(ready) !== undefined, 10000, `children of ${pathKey(path)}`);
  };
  repl.control('class C: pass');
  repl.control('');
  repl.control('obj = C(); obj.n = 1; obj.l = list(range(150)); l = list(range(150))');
  await until(() => tree.vars.has('l') && tree.vars.has('obj'), 20000, 'variables');

  const N: Path = [{ name: 'obj' }, { attr: 'n' }];
  const L: Path = [{ name: 'obj' }, { attr: 'l' }];
  await expand([{ name: 'obj' }], N);
  await expand(L, [...L, { index: 20 }]);
  await expand([{ name: 'l' }], [{ name: 'l' }, { index: 20 }]);
  loader.more(pathKey([{ name: 'l' }]));
  await until(() => child([{ name: 'l' }, { index: 120 }]) === '120', 10000, 'the second page');

  lists.length = 0;
  repl.control('obj.n = 2; obj.l[20] = -6; l[20] = -5; l[120] = -7');
  await until(() => child([{ name: 'l' }, { index: 120 }]) === '-7' && child([...L, { index: 20 }]) === '-6', 10000, 'the new children');
  assert.equal(child(N), '2');
  assert.equal(child([{ name: 'l' }, { index: 20 }]), '-5');
  assert.ok(lists.every((names) => !names.includes('obj') && !names.includes('l')), 'the list did not count them as changed');

  repl.control('del obj.l');
  await until(() => child(L) === undefined, 10000, 'the deleted child goes');
  assert.ok(!tree.expanded.has(pathKey(L)));
  const before = requests;
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(requests - before <= 3, 'no loop of requests');
});
