// Follow mode, the pin, editor links, restarts and search in the model of the Variables pane, with fake editor
// links and mock agents.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { sessionLabel } from '../../src/sessions/labels.ts';
import { SessionRegistry, type Session } from '../../src/sessions/registry.ts';
import { Emitter } from '../../src/util/emitter.ts';
import { VariablesModel, type EditorLinks } from '../../src/views/variablesModel.ts';
import type { FromPane, ToPane } from '../../webview/shared/varsMessages.ts';
import { sleep, spawnMock, startServer, testLogger, until, type SpawnedAgent, type TestServer } from '../support/harness.ts';

const EPOCH = 5;

class FakeLinks implements EditorLinks {
  linked: string | undefined;
  kernel: string | undefined;
  link: string | undefined;
  private readonly e = new Emitter<void>();
  linkedSession() { return this.linked; }
  activeKernelSession() { return this.kernel; }
  activeLinkId() { return this.link; }
  onDidChange(l: () => void) { return this.e.event(l); }
  /** The active editor changed to a notebook linked to `s` (or to a text editor linked to `s`). */
  activate(s: Session | undefined, notebook: boolean): void {
    this.linked = s?.id;
    this.kernel = notebook && s?.hello.kind === 'kernel' ? s.id : undefined;
    this.link = notebook ? s?.linkId : undefined;
    this.e.fire();
  }
}

describe('follow mode, pin, links, restarts, search', () => {
  let srv: TestServer;
  let reg: SessionRegistry;
  const agents = new Map<string, SpawnedAgent>();
  const out: ToPane[] = [];
  const links = new FakeLinks();
  let m: VariablesModel;
  const send = (x: Record<string, unknown> & { kind: FromPane['kind'] }) => m.handle({ ...x, epoch: EPOCH } as FromPane);
  const byLabel = (l: string) => reg.all().find((s) => s.label === l && s.state !== 'disconnected')!;
  const lastSessions = () => [...out].reverse().find((x) => x.kind === 'sessions') as Extract<ToPane, { kind: 'sessions' }>;

  async function start(name: string, args: string[]): Promise<Session> {
    const n = reg.all().length;
    const a = spawnMock(srv, args);
    agents.set(name, a);
    await until(() => reg.all().length > n || reg.all().some((s) => s.hello.pid === a.proc.pid), 5000, name);
    await until(() => reg.all().some((s) => s.hello.pid === a.proc.pid), 5000, name);
    return reg.all().find((s) => s.hello.pid === a.proc.pid)!;
  }
  async function run(name: string): Promise<void> {
    const a = agents.get(name)!;
    a.control('run 5');
    await a.waitFor('idle');
    await sleep(60);
  }

  before(async () => {
    srv = await startServer();
    reg = new SessionRegistry({ logger: testLogger, graceMs: 400, autoRefresh: false, labeler: (h, l) => sessionLabel(h, l) });
    srv.server.onSession((c) => reg.add(c));
    m = new VariablesModel({ registry: reg, post: (x) => out.push(x), open: () => {}, links, logger: testLogger, restartWaitMs: 400 });
    send({ kind: 'ready' });
  });
  after(async () => {
    for (const a of agents.values()) a.kill();
    m.dispose();
    reg.dispose();
    await srv.close();
  });

  let nbA: Session, nbB: Session, repl: Session;

  test('an idle edge switches the pane, with the time the idle event arrived', async () => {
    nbA = await start('A', ['--kind', 'kernel', '--label', 'Python 3.12', '--link', 'file:///w/a.ipynb', '--language', 'python']);
    nbB = await start('B', ['--kind', 'kernel', '--label', 'Python 3.12', '--link', 'file:///w/b.ipynb', '--language', 'python']);
    repl = await start('R', ['--label', 'Julia REPL', '--language', 'julia']);
    assert.equal(nbA.label, 'a.ipynb · Python 3.12');
    await run('B');
    assert.equal(m.current, nbB.id);
    await run('R');
    assert.equal(m.current, repl.id);
    const sw = m.switches.at(-1)!;
    assert.equal(sw.reason, 'idle');
    assert.equal(typeof sw.idleAt, 'number');
    assert.equal(lastSessions().seq, sw.seq);
  });

  test('notebook priority: with notebook A active, B\'s idle edge does not switch; a REPL\'s does', async () => {
    links.activate(nbA, true);
    assert.equal(m.current, nbA.id, 'activating a notebook shows its kernel');
    assert.equal(m.switches.at(-1)!.reason, 'editor');
    await run('B');
    assert.equal(m.current, nbA.id, 'a background notebook does not take the pane');
    await run('R');
    assert.equal(m.current, repl.id, 'terminals and REPLs always switch');
    links.activate(nbB, true);
    assert.equal(m.current, nbB.id, 'activating notebook B shows B');
    links.activate(undefined, false);
    assert.equal(m.current, nbB.id, 'an editor with no link leaves the pane');
  });

  test('the pin: a pick pins; runs elsewhere do not switch; unpinned, the next run does', async () => {
    send({ kind: 'selectSession', sessionId: nbA.id });
    assert.equal(m.current, nbA.id);
    assert.equal(m.pinned, true);
    assert.equal(lastSessions().pinned, true);
    await run('R');
    await run('B');
    links.activate(nbB, true);
    assert.equal(m.current, nbA.id, 'pinned: neither runs nor editor changes switch');
    send({ kind: 'pin', pinned: false });
    assert.equal(m.pinned, false);
    links.activate(undefined, false);
    await run('R');
    assert.equal(m.current, repl.id);
  });

  test('search over every session, then reveal: switch without pinning, select the variable', async () => {
    out.length = 0;
    send({ kind: 'search', req: 1, query: 'BIG' });
    const r = out.find((x) => x.kind === 'searchResult') as Extract<ToPane, { kind: 'searchResult' }>;
    assert.ok(r && r.req === 1);
    // No list yet (no demand): the focus gets the variables of the idle sessions with old lists once, and the results
    // update.
    send({ kind: 'searchFocus' });
    await until(() => out.some((x) => x.kind === 'searchResult' && x.hits.length >= 3), 5000, 'hits from all three');
    const hits = (out.filter((x) => x.kind === 'searchResult').at(-1) as Extract<ToPane, { kind: 'searchResult' }>).hits;
    assert.equal(hits[0]!.sessionId, repl.id, 'the shown session first');
    assert.deepEqual(new Set(hits.map((h) => h.sessionId)), new Set([nbA.id, nbB.id, repl.id]));
    out.length = 0;
    send({ kind: 'reveal', sessionId: nbA.id, name: 'big' });
    assert.equal(m.current, nbA.id);
    assert.equal(m.pinned, false);
    const kinds = out.map((x) => x.kind);
    assert.deepEqual(kinds.filter((k) => k !== 'searchResult'), ['sessions', 'vars', 'revealVar']);
  });

  test('a restart swaps the shown session (restart flag, same label); a pin carries over', async () => {
    send({ kind: 'selectSession', sessionId: nbA.id });
    out.length = 0;
    agents.get('A')!.control('drop');
    await until(() => nbA.state === 'disconnected', 5000, 'A disconnected');
    assert.equal(m.current, nbA.id, 'a pinned kernel stays shown (greyed) while it may restart');
    const nbA2 = await start('A2', ['--kind', 'kernel', '--label', 'Python 3.12', '--link', 'file:///w/a.ipynb', '--language', 'python']);
    assert.equal(m.current, nbA2.id);
    assert.equal(nbA2.label, nbA.label);
    assert.equal(m.pinned, true);
    const s = lastSessions();
    assert.equal(s.restart, true);
    assert.equal(m.switches.at(-1)!.reason, 'restart');
    nbA = nbA2;
    send({ kind: 'pin', pinned: false });
  });

  test('a restart with no editor link and no pin (a table tab active): the pane waits for it, then shows it', async () => {
    links.activate(undefined, false);
    links.activate(nbA, false); // a text editor linked to A, so A is shown
    assert.equal(m.current, nbA.id);
    links.activate(undefined, false);
    agents.get('A2')!.control('drop');
    await until(() => nbA.state === 'disconnected', 5000, 'A disconnected');
    await sleep(150);
    assert.equal(m.current, nbA.id, 'a disconnected kernel stays shown while its restart may come');
    const nbA3 = await start('A3', ['--kind', 'kernel', '--label', 'Python 3.12', '--link', 'file:///w/a.ipynb', '--language', 'python']);
    assert.equal(m.current, nbA3.id);
    assert.equal(m.switches.at(-1)!.reason, 'restart');
    nbA = nbA3;
  });

  test('a REPL that goes away: fall back to the active editor\'s link, else the latest run', async () => {
    await run('R');
    assert.equal(m.current, repl.id);
    links.linked = nbB.id; // the active editor links to B (no change event: only the fallback reads it)
    agents.get('R')!.control('drop');
    await until(() => m.current === nbB.id, 5000, 'fallback to the linked session');
    links.linked = undefined;
    // A kernel that does not restart: after the wait, the last session that ran code.
    agents.get('B')!.control('drop');
    await sleep(150);
    assert.equal(m.current, nbB.id, 'still waiting for a restart');
    await until(() => m.current === nbA.id, 5000, 'fallback after the restart wait');
    assert.equal(m.switches.at(-1)!.reason, 'fallback');
  });
});
