// The session parts without vscode: labels, editor links, search (ranking and time), and the links, the restart
// detection and the new labels of the registry (against mock agents).
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { EventMsg, Hello, VarInfo } from '../../protocol/types.ts';
import type { AgentConnection } from '../../src/ipc/connection.ts';
import { fileNameOf, sessionLabel } from '../../src/sessions/labels.ts';
import { activeKernelSession, LinkState, linkedSession, type LinkSession } from '../../src/sessions/links.ts';
import { SessionRegistry, type SessionChange } from '../../src/sessions/registry.ts';
import { matchRank, searchSessions, type SearchSession } from '../../src/sessions/search.ts';
import { Emitter } from '../../src/util/emitter.ts';
import { spawnMock, startServer, testLogger, until, type SpawnedAgent, type TestServer } from '../support/harness.ts';

const hello = (o: Partial<Hello>): Hello => ({
  type: 'hello', protocol: 1, token: 't', language: 'python', language_version: '3.12.1', agent_version: '0', kind: 'repl',
  label: 'Python 3.12', pid: 1, cwd: '/', capabilities: [], ...o,
});

describe('labels', () => {
  test('notebook kernels, the Interactive Window, REPLs', () => {
    assert.equal(sessionLabel(hello({ kind: 'kernel' }), 'file:///c%3A/work/my%20analysis.ipynb'), 'my analysis.ipynb · Python 3.12');
    assert.equal(sessionLabel(hello({ kind: 'kernel', language: 'julia', label: 'Julia 1.13' }), 'file:///home/me/model.ipynb'), 'model.ipynb · Julia 1.13');
    assert.equal(sessionLabel(hello({ kind: 'kernel' }), 'untitled:/Interactive-1.interactive'), 'Interactive 1');
    assert.equal(sessionLabel(hello({ kind: 'kernel' }), 'untitled:/Interactive-2.interactive', 'file:///c%3A/work/scratch.py'), 'Interactive · scratch.py');
    assert.equal(sessionLabel(hello({}), undefined), 'Python 3.12', 'REPL labels are unchanged');
    assert.equal(sessionLabel(hello({ kind: 'native_repl', label: 'Python 3.14 Native REPL' }), undefined), 'Python 3.14 Native REPL');
    assert.equal(sessionLabel(hello({ kind: 'kernel' }), undefined), 'Python 3.12', 'a kernel without a link keeps the agent label');
    assert.equal(fileNameOf('file:///c%3A/a/b.ipynb?x#y'), 'b.ipynb');
    assert.equal(fileNameOf('C:\\a\\b.py'), 'b.py');
  });
});

describe('editor links', () => {
  const s = (id: string, o: Partial<Omit<LinkSession, 'hello'>> & { hello?: Partial<LinkSession['hello']> } = {}): LinkSession => ({
    id, state: 'idle', connectedAt: Number(id.replace(/\D/g, '')) || 1, ...o,
    hello: { kind: 'repl', language: 'python', pid: 100, ...o.hello },
  });
  const nb = 'file:///c%3A/w/a.ipynb';
  const iw = 'untitled:/Interactive-1.interactive';
  const sessions = [
    s('k1', { linkId: nb, hello: { kind: 'kernel' } }),
    s('k2', { linkId: iw, hello: { kind: 'kernel' } }),
    s('n3', { hello: { kind: 'native_repl' } }),
    s('t4', { hello: { ppid: 4242, pid: 77 } }),
    s('j5', { hello: { language: 'julia' } }),
    s('j6', { hello: { language: 'julia', frontend: 'vscode-julia' } }),
    s('j7', { hello: { language: 'julia' } }),
    s('dead8', { state: 'disconnected', linkId: 'file:///c%3A/w/b.ipynb', hello: { kind: 'kernel' } }),
  ];
  const st = new LinkState();

  test('notebooks and the Interactive Window by link id; the Native REPL', () => {
    assert.equal(linkedSession({ kind: 'notebook', uri: nb }, sessions, st), 'k1');
    assert.equal(linkedSession({ kind: 'interactive', uri: iw }, sessions, st), 'k2');
    assert.equal(linkedSession({ kind: 'notebook', uri: 'untitled:Untitled-1.ipynb' }, sessions, st), 'n3', 'an untitled notebook with no kernel: the Native REPL');
    assert.equal(linkedSession({ kind: 'notebook', uri: 'file:///c%3A/w/b.ipynb' }, sessions, st), undefined, 'a disconnected kernel is no link');
    assert.equal(linkedSession({ kind: 'notebook', uri: 'file:///c%3A/w/other.ipynb' }, sessions, st), undefined);
  });

  test('.py files: where their code last ran; .jl files: the Julia extension REPL first', () => {
    const py = 'file:///c%3A/w/scratch.py';
    assert.equal(linkedSession({ kind: 'text', uri: py, type: 'python' }, sessions, st), undefined, 'no run yet: no link');
    st.ranIn(py, { type: 'interactive', linkId: iw });
    assert.equal(linkedSession({ kind: 'text', uri: py, type: 'python' }, sessions, st), 'k2');
    st.ranIn(py, { type: 'terminal', processId: 4242 });
    assert.equal(linkedSession({ kind: 'text', uri: py, type: 'python' }, sessions, st), 't4', 'matched by hello.ppid = the shell pid');
    st.ranIn(py, { type: 'nativeRepl' });
    assert.equal(linkedSession({ kind: 'text', uri: py, type: 'python' }, sessions, st), 'n3');
    assert.equal(linkedSession({ kind: 'text', uri: 'file:///c%3A/w/m.jl', type: 'julia' }, sessions, st), 'j6');
    assert.equal(linkedSession({ kind: 'text', uri: 'file:///c%3A/w/m.jl', type: 'julia' }, sessions.filter((x) => x.id !== 'j6'), st), 'j7', 'else the newest Julia REPL');
    assert.equal(linkedSession({ kind: 'text', uri: 'file:///c%3A/w/readme.md', type: 'markdown' }, sessions, st), undefined);
  });

  test('the active notebook kernel (notebook priority)', () => {
    assert.equal(activeKernelSession({ kind: 'notebook', uri: nb }, sessions), 'k1');
    assert.equal(activeKernelSession({ kind: 'notebook', uri: 'untitled:Untitled-1.ipynb' }, sessions), undefined, 'the Native REPL is not a kernel');
    assert.equal(activeKernelSession({ kind: 'text', uri: 'file:///x.py' }, sessions), undefined);
  });
});

describe('search', () => {
  const v = (name: string): VarInfo => ({ name, path: [{ name }], type_name: 'T', kind: 'scalar', summary: '1', has_children: false, viewable: false });
  const sess = (id: string, names: string[], o: Partial<SearchSession> = {}): SearchSession => ({
    id, label: id.toUpperCase(), state: 'idle', connectedAt: 1, vars: new Map(names.map((n) => [n, v(n)])), ...o,
  });

  test('ranking: shown session first, then by last run; exact, prefix, substring; case-insensitive', () => {
    assert.deepEqual(['df', 'DF2', 'my_df', 'x'].map((n) => matchRank(n, 'df')), [0, 1, 2, -1]);
    const r = searchSessions([
      sess('a', ['my_df', 'df_old', 'df'], { lastExecAt: 10 }),
      sess('b', ['df'], { lastExecAt: 30 }),
      sess('c', ['xdf'], { lastExecAt: 20, state: 'busy' }),
      sess('d', ['df'], { state: 'disconnected', lastExecAt: 99 }),
    ], 'DF', 'a');
    assert.deepEqual(r.hits.map((h) => `${h.sessionId}:${h.info.name}`), ['a:df', 'a:df_old', 'a:my_df', 'b:df', 'c:xdf']);
    assert.equal(r.total, 5);
    assert.equal(r.hits.find((h) => h.sessionId === 'c')!.note, 'running');
    assert.deepEqual(searchSessions([sess('a', ['x'])], '  ', 'a'), { hits: [], total: 0 });
  });

  test('at most 200 hits, the total counts them all; updating notes', () => {
    const many = sess('a', Array.from({ length: 500 }, (_, i) => `v${i}`));
    const r = searchSessions([many, sess('b', ['v1'])], 'v', null, { updating: (id) => id === 'a' });
    assert.equal(r.hits.length, 200);
    assert.equal(r.total, 501);
    assert.equal(r.hits[0]!.note, 'updating');
  });

  test('time over 4 sessions × 1,000 variables: 1,000 queries of 1–3 characters', () => {
    const names = (s: number) => Array.from({ length: 1000 }, (_, i) => `${['df', 'x', 'model', 'data', 'tmp'][i % 5]}_${s}_${i}`);
    const sessions = [0, 1, 2, 3].map((s) => sess(`s${s}`, names(s), { lastExecAt: s }));
    const alphabet = 'abcdefghijklmnopqrstuvwxyz_0123456789';
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const times: number[] = [];
    for (let i = 0; i < 1000; i++) {
      const q = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join('');
      const t0 = performance.now();
      searchSessions(sessions, q, 's0');
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const p50 = times[500]!;
    const max = times[999]!;
    testLogger.info(`search over 4 × 1,000 variables: p50 ${p50.toFixed(3)} ms, max ${max.toFixed(3)} ms`);
    assert.ok(p50 < 5, `search p50 ${p50} ms`); // the nb integration suite records the numbers
  });
});

/** A connection whose list replies the test sends itself. */
function fakeConn(id: string, linkId?: string) {
  const onEvent = new Emitter<EventMsg>();
  const lists: ((generation: number) => void)[] = [];
  const none = () => ({ dispose() {} });
  const conn = {
    sessionId: id, hello: hello(linkId ? { kind: 'kernel', link_id: linkId } : {}), isClosed: true,
    onEvent: onEvent.event, onUnresponsive: none, onResponsive: none, onClose: none,
    request: () => new Promise((resolve) => lists.push((generation) => resolve({ result: { generation, busy: false, full: true, vars: [], removed: [] } }))),
  } as unknown as AgentConnection;
  return { conn, lists, idle: (generation: number) => onEvent.fire({ type: 'event', method: 'idle', params: { generation } }) };
}

describe('registry: a list and events at the same time', () => {
  test('code that ran while a list was on its way leaves the session out of date; the pane lists it again', async () => {
    const reg = new SessionRegistry({ logger: testLogger, graceMs: 300, autoRefresh: false });
    const c = fakeConn('a');
    const s = reg.add(c.conn);
    const pane = reg.demandListing();
    assert.equal(c.lists.length, 1);
    pane.dispose(); // hidden: events do not start lists
    c.idle(1);
    c.lists[0]!(0); // the agent made this list before the code ran
    await until(() => !reg.isListing('a'), 1000, 'the first list');
    assert.equal(s.varsDirty, true);
    const again = reg.demandListing();
    assert.equal(c.lists.length, 2, 'the pane shows again: a new list');
    c.lists[1]!(1);
    await until(() => !reg.isListing('a'), 1000, 'the second list');
    assert.equal(s.varsDirty, false);

    // The agent made the list after the code ran: it is new.
    again.dispose();
    void reg.refreshVariables('a');
    c.idle(2);
    c.lists[2]!(2);
    await until(() => !reg.isListing('a'), 1000, 'the third list');
    assert.equal(s.varsDirty, false);
    reg.dispose();
  });
});

describe('registry: links, restarts, labels', () => {
  let srv: TestServer;
  let reg: SessionRegistry;
  const changes: SessionChange[] = [];
  const agents: SpawnedAgent[] = [];
  const link = 'file:///c%3A/w/analysis.ipynb';

  before(async () => {
    srv = await startServer();
    reg = new SessionRegistry({ logger: testLogger, graceMs: 300, autoRefresh: false, restartWindowMs: 1000, labeler: (h, l) => sessionLabel(h, l) });
    reg.onDidChange((c) => changes.push(c));
    srv.server.onSession((c) => reg.add(c));
  });
  after(async () => {
    for (const a of agents) a.kill();
    reg.dispose();
    await srv.close();
  });

  const start = (...args: string[]) => {
    const a = spawnMock(srv, args);
    agents.push(a);
    return a;
  };

  test('a kernel with a link: label from the notebook name; byLink', async () => {
    start('--kind', 'kernel', '--label', 'Python 3.12', '--link', link);
    await until(() => !!reg.byLink(link), 5000, 'the kernel session');
    assert.equal(reg.byLink(link)!.label, 'analysis.ipynb · Python 3.12');
    assert.equal(reg.byLink('file:///other.ipynb'), undefined);
  });

  test('a restart in the grace period: same label, the old record gone at once, `restarted` instead of added/removed', async () => {
    const old = reg.byLink(link)!;
    changes.length = 0;
    agents.at(-1)!.control('drop');
    await until(() => old.state === 'disconnected', 5000, 'disconnect');
    assert.equal(reg.byLink(link), undefined, 'a disconnected session is no link');
    start('--kind', 'kernel', '--label', 'Python 3.12', '--link', link);
    await until(() => changes.some((c) => c.kind === 'restarted'), 5000, 'restarted');
    const r = changes.find((c) => c.kind === 'restarted')!;
    assert.equal(r.from, old);
    assert.equal(r.session.label, old.label);
    assert.equal(r.session.restartOf, old.id);
    assert.equal(reg.get(old.id), undefined);
    assert.ok(!changes.some((c) => c.kind === 'added' || c.kind === 'removed'));
  });

  test('a restart after the old record was removed (within restartWindowMs) also counts; later, a new session', async () => {
    const old = reg.byLink(link)!;
    agents.at(-1)!.control('drop');
    await until(() => !reg.get(old.id), 5000, 'removed after grace');
    changes.length = 0;
    start('--kind', 'kernel', '--label', 'Python 3.12', '--link', link);
    await until(() => changes.some((c) => c.kind === 'restarted'), 5000, 'restarted after removal');
    const s2 = reg.byLink(link)!;
    assert.equal(s2.label, old.label);
    agents.at(-1)!.control('drop');
    await until(() => !reg.get(s2.id), 5000, 'removed');
    await new Promise((r) => setTimeout(r, 1100)); // after restartWindowMs
    changes.length = 0;
    start('--kind', 'kernel', '--label', 'Python 3.12', '--link', link);
    await until(() => changes.some((c) => c.kind === 'added'), 5000, 'added');
    assert.ok(!changes.some((c) => c.kind === 'restarted'));
  });

  test('REPLs without links stay new sessions with " 2" labels; relink follows a renamed notebook', async () => {
    start('--label', 'Python 3.14');
    start('--label', 'Python 3.14');
    await until(() => reg.all().filter((s) => s.hello.label === 'Python 3.14').length === 2, 5000, 'two REPLs');
    assert.deepEqual(reg.all().filter((s) => s.hello.label === 'Python 3.14').map((s) => s.label).sort(), ['Python 3.14', 'Python 3.14 2']);
    changes.length = 0;
    const renamed = 'file:///c%3A/w/renamed.ipynb';
    reg.relink(link, renamed);
    assert.equal(reg.byLink(link), undefined);
    assert.equal(reg.byLink(renamed)!.label, 'renamed.ipynb · Python 3.12');
    assert.ok(changes.some((c) => c.kind === 'label'));
  });
});
