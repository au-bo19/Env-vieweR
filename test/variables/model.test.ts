// The extension part of the Variables pane against the mock agent: the list demand, the full list, then the differences
// in order. Also the session choice, children and open.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { VarInfo } from '../../protocol/types.ts';
import { SessionRegistry, type Session } from '../../src/sessions/registry.ts';
import { VariablesModel } from '../../src/views/variablesModel.ts';
import type { FromPane, ToPane } from '../../webview/shared/varsMessages.ts';
import { spawnMock, startServer, testLogger, until, type SpawnedAgent, type TestServer } from '../support/harness.ts';

const EPOCH = 77;

describe('variables pane model', () => {
  let srv: TestServer;
  let reg: SessionRegistry;
  let a: SpawnedAgent;
  let b: SpawnedAgent;

  before(async () => {
    srv = await startServer();
    reg = new SessionRegistry({ logger: testLogger, graceMs: 200, autoRefresh: false });
    srv.server.onSession((c) => reg.add(c));
  });
  after(async () => {
    a?.kill();
    b?.kill();
    reg.dispose();
    await srv.close();
  });

  test('no listing without demand; a pane that shows lists, and diffs follow the full list in order', async () => {
    a = spawnMock(srv, ['--label', 'A']);
    await until(() => reg.all().length === 1, 5000, 'session A');
    const s = reg.all()[0]!;
    a.control('run 10');
    await a.waitFor('idle');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(s.varsGeneration, null, 'nothing listed while no pane is visible');
    assert.ok(s.varsDirty);

    const out: ToPane[] = [];
    const opened: [Session, VarInfo][] = [];
    const m = new VariablesModel({ registry: reg, post: (x) => out.push(x), open: (ss, info) => opened.push([ss, info]), logger: testLogger });
    const send = (x: { kind: FromPane['kind'] } & Record<string, unknown>) => m.handle({ ...x, epoch: EPOCH } as FromPane);
    const demand = reg.demandListing();
    await until(() => s.varsGeneration !== null, 5000, 'listing on demand');
    send({ kind: 'ready' });
    const sessions = out.find((x) => x.kind === 'sessions');
    assert.ok(sessions && sessions.kind === 'sessions' && sessions.current === s.id);
    const full = out.find((x) => x.kind === 'vars');
    assert.ok(full && full.kind === 'vars' && full.full && full.changed.some((v) => v.name === 'big'));

    // A command: the pane gets the differences exactly as the registry applied them.
    out.length = 0;
    a.control('run 10');
    await until(() => out.some((x) => x.kind === 'vars'), 5000, 'diff');
    const diff = out.find((x) => x.kind === 'vars')!;
    assert.ok(diff.kind === 'vars' && !diff.full);
    assert.deepEqual(diff.changed.map((v) => v.name).sort(), ['n', 'tmp_2']);
    assert.deepEqual(diff.removed, ['tmp_1']);

    // Children and open.
    out.length = 0;
    send({ kind: 'getChildren', req: 5, sessionId: s.id, path: [{ name: 'cfg' }], offset: 0 });
    await until(() => out.some((x) => x.kind === 'children'), 5000, 'children');
    const kids = out.find((x) => x.kind === 'children')!;
    assert.ok(kids.kind === 'children' && kids.total === 4 && kids.req === 5);
    send({ kind: 'open', sessionId: s.id, info: s.vars.get('big')! });
    assert.equal(opened.length, 1);

    // The model discards messages from another document epoch.
    out.length = 0;
    m.handle({ kind: 'getChildren', epoch: EPOCH + 1, req: 6, sessionId: s.id, path: [{ name: 'cfg' }], offset: 0 });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(out.length, 0);

    // Hidden again: idle events do not cause lists.
    demand.dispose();
    const g = s.varsGeneration;
    a.control('run 10');
    await a.waitFor('idle');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(s.varsGeneration, g);
    m.dispose();
  });

  test('follows the session that last ran code until the user picks one', async () => {
    const out: ToPane[] = [];
    const m = new VariablesModel({ registry: reg, post: (x) => out.push(x), open: () => {}, logger: testLogger });
    const demand = reg.demandListing();
    m.handle({ kind: 'ready', epoch: EPOCH });
    const sa = reg.all().find((s) => s.hello.label === 'A')!;
    assert.equal(m.current, sa.id);
    b = spawnMock(srv, ['--label', 'B']);
    await until(() => reg.all().length === 2, 5000, 'session B');
    const sb = reg.all().find((s) => s.hello.label === 'B')!;
    assert.equal(m.current, sa.id, 'a new connection does not steal the pane');
    b.control('run 10');
    await until(() => m.current === sb.id, 5000, 'follow B after it ran code');
    m.handle({ kind: 'selectSession', epoch: EPOCH, sessionId: sa.id });
    assert.equal(m.current, sa.id);
    b.control('run 10');
    await b.waitFor('idle');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(m.current, sa.id, 'a pick holds');
    a.control('drop');
    await until(() => m.current === sb.id, 5000, 'a disconnected pick falls back to a live session');
    demand.dispose();
    m.dispose();
  });
});
