// The IPC server, the handshake and the session registry, operated by the mock agent and by raw sockets.
import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { encodeFrame, FrameDecoder } from '../protocol/framing.ts';
import { AgentConnection, RequestError } from '../src/ipc/connection.ts';
import type { Hello } from '../protocol/types.ts';
import { tokenEquals } from '../src/ipc/auth.ts';
import { SessionRegistry, type Session } from '../src/sessions/registry.ts';
import { sleep, spawnMock, startServer, testLogger, until, type SpawnedAgent, type TestServer } from './support/harness.ts';

/** A raw client socket. Resolves `closed` when the server closes it. */
function rawClient(path: string) {
  const sock = net.connect(path);
  const dec = new FrameDecoder();
  const frames: Record<string, unknown>[] = [];
  sock.on('data', (c) => frames.push(...dec.push(c).map((f) => f.header)));
  sock.on('error', () => {});
  const closed = new Promise<void>((r) => sock.on('close', () => r()));
  return { sock, frames, closed, ready: new Promise<void>((r) => sock.on('connect', () => r())) };
}

const goodHello = (token: string, extra: object = {}) => ({
  type: 'hello', protocol: 1, token, language: 'python', language_version: '3.14.0', agent_version: '0', kind: 'repl',
  label: 'raw', pid: 1, cwd: '/', capabilities: [], ...extra,
});

describe('handshake', () => {
  let srv: TestServer;
  beforeEach(async () => { srv = await startServer({ handshakeTimeoutMs: 300 }); });
  afterEach(async () => { await srv.close(); });

  test('the mock agent gets a welcome', async () => {
    const agent = spawnMock(srv, ['--label', 'Mock A']);
    const conn = await srv.nextSession();
    const w = await agent.waitFor('welcome');
    assert.equal(w.session_id, conn.sessionId);
    assert.equal(conn.hello?.label, 'Mock A');
    agent.kill();
  });

  test('a wrong token closes the socket without a reply', async () => {
    const agent = spawnMock(srv, ['--token', 'not-the-token']);
    await agent.waitFor('closed');
    assert.ok(!agent.lines.some((l) => l.event === 'welcome' || l.event === 'reject'));
  });

  test('an unsupported protocol version gets a reject, and the extension is told (the user is warned)', async () => {
    const rejected: Hello[] = [];
    const own = await startServer({ onRejected: (h) => rejected.push(h) });
    try {
      const agent = spawnMock(own, ['--protocol', '99', '--label', 'Old agent']);
      const r = await agent.waitFor('reject');
      assert.deepEqual(r.supported, [1, 1]);
      await agent.waitFor('closed');
      assert.equal(rejected.length, 1);
      assert.equal(rejected[0]!.label, 'Old agent');
    } finally {
      await own.close();
    }
  });

  test('silence closes the socket after the handshake timeout', async () => {
    const c = rawClient(srv.path);
    const t0 = Date.now();
    await c.closed;
    assert.ok(Date.now() - t0 >= 250);
  });

  test('a frame other than hello first, garbage bytes, or an invalid hello close the socket', async () => {
    for (const bytes of [
      encodeFrame({ type: 'request', id: 1, method: 'list_variables', params: {} }),
      new Uint8Array([1, 0, 0, 0, 9, 9]),
      encodeFrame({ type: 'hello', token: srv.token }), // fields are missing
      encodeFrame(goodHello(srv.token, { kind: 'terminal' })),
      encodeFrame({ type: 'hello', x: 'y'.repeat(70 * 1024) }), // above the handshake frame limit
    ]) {
      const c = rawClient(srv.path);
      await c.ready;
      c.sock.write(bytes);
      await c.closed;
      assert.ok(!c.frames.some((f) => f.type === 'welcome'));
    }
  });

  test('a hello pipelined with an event is handled in order', async () => {
    // As the registry does, subscribe synchronously in onSession: the event follows in the same chunk.
    const ev = new Promise((resolve) => srv.server.onSession((conn) => conn.onEvent(resolve)));
    const c = rawClient(srv.path);
    await c.ready;
    c.sock.write(Buffer.concat([encodeFrame(goodHello(srv.token)), encodeFrame({ type: 'event', method: 'idle', params: { generation: 3 } })]));
    assert.deepEqual(await ev, { type: 'event', method: 'idle', params: { generation: 3 } });
    c.sock.destroy();
  });

  test('tokenEquals', () => {
    assert.ok(tokenEquals('abc', 'abc'));
    assert.ok(!tokenEquals('abc', 'abd'));
    assert.ok(!tokenEquals('abc', 'abcd'));
    assert.ok(!tokenEquals('abc', 42));
  });
});

describe('soak hooks', () => {
  let srv: TestServer;
  beforeEach(async () => { srv = await startServer(); });
  afterEach(async () => {
    AgentConnection.observer = undefined;
    await srv.close();
  });

  test('the connection observer sees every error reply; the mock\'s `fail off` drops a pending failure', async () => {
    const seen: string[] = [];
    AgentConnection.observer = { replyError: (_c, method, code) => seen.push(`${code} ${method}`), protocolError: () => {} };
    const agent = spawnMock(srv);
    const conn = await srv.nextSession();
    agent.control('fail BUSY list_variables');
    await agent.waitFor('fail');
    await assert.rejects(conn.request('list_variables', {}), (e: RequestError) => e.code === 'BUSY');
    assert.deepEqual(seen, ['BUSY list_variables']);
    agent.control('fail INTERNAL list_variables');
    await agent.waitFor('fail');
    agent.control('fail off');
    await until(() => agent.lines.filter((l) => l.event === 'fail').length === 3, 2000);
    const r = await conn.request('list_variables', {});
    assert.ok(r.result.vars.length > 0);
    assert.deepEqual(seen, ['BUSY list_variables']);
    agent.kill();
  });

  // Found by the soak test: a `toolarge` whose sort never went out failed a later filter that was not related.
  test('the mock\'s `toolarge off` drops a pending TOO_LARGE', async () => {
    const agent = spawnMock(srv, ['--rows', '1000']);
    const conn = await srv.nextSession();
    const v = await conn.request('open_view', { path: [{ name: 'big' }] });
    agent.control('toolarge');
    await agent.waitFor('toolarge');
    agent.control('toolarge off');
    await until(() => agent.lines.filter((l) => l.event === 'toolarge').length === 2, 2000);
    const r = await conn.request('set_filter', { view_id: v.result.view_id, filters: [] });
    assert.equal(r.result.nrows_visible, 1000);
    agent.control('toolarge');
    await until(() => agent.lines.filter((l) => l.event === 'toolarge').length === 3, 2000);
    await assert.rejects(conn.request('set_filter', { view_id: v.result.view_id, filters: [] }), (e: RequestError) => e.code === 'TOO_LARGE');
    agent.kill();
  });
});

describe('session registry with the mock agent', () => {
  let srv: TestServer;
  let reg: SessionRegistry;
  let agent: SpawnedAgent;
  let s: Session;
  const states: string[] = [];

  beforeEach(async () => {
    srv = await startServer({ busyTimeoutMs: 250 });
    reg = new SessionRegistry({ logger: testLogger, graceMs: 150, autoRefresh: true });
    srv.server.onSession((c) => reg.add(c));
    agent = spawnMock(srv);
    await agent.waitFor('welcome');
    await until(() => reg.all().length === 1 && reg.all()[0]!.varsGeneration !== null, 5000, 'first listing');
    s = reg.all()[0]!;
    states.length = 0;
    reg.onDidChange(({ session, kind }) => { if (kind === 'state') states.push(`${session.state}${session.busyReason ? `:${session.busyReason}` : ''}`); });
  });
  afterEach(async () => {
    agent.kill();
    reg.dispose();
    await srv.close();
  });

  test('connect lists variables; each run produces a diff with new and removed names', async () => {
    assert.equal(s.state, 'idle');
    assert.ok(s.vars.has('big') && s.vars.has('n'));
    assert.equal(s.vars.get('big')!.shape![0], 30_000_000);
    assert.equal(s.varsGeneration, 0);

    agent.control('run 10');
    await until(() => s.varsGeneration === 1, 5000, 'generation 1');
    assert.equal(s.vars.get('n')!.summary, '43');
    assert.ok(s.vars.has('tmp_1'));
    assert.ok(s.lastExecAt !== undefined);

    agent.control('run 10');
    await until(() => s.varsGeneration === 2, 5000, 'generation 2');
    assert.ok(!s.vars.has('tmp_1') && s.vars.has('tmp_2'), 'diff removed tmp_1 and added tmp_2');
    assert.deepEqual(states, ['busy:event', 'idle', 'busy:event', 'idle']);
  });

  test('a stalled agent (Julia-like) is busy, not disconnected, and its late reply still arrives', async () => {
    agent.control('run 1200');
    await until(() => s.state === 'busy', 2000, 'busy event');
    const t0 = performance.now();
    const p = s.conn.request('list_variables', {});
    await until(() => s.busyReason === 'unresponsive', 1000, 'unresponsive');
    const waited = performance.now() - t0;
    assert.ok(waited >= 240 && waited < 600, `marked unresponsive after ${Math.round(waited)} ms`);
    const { result } = await p;
    assert.equal(result.generation, 1, 'the reply came after the run finished');
    assert.ok(performance.now() - t0 > 900);
    await until(() => s.state === 'idle', 2000, 'idle');
    assert.notEqual(s.state, 'disconnected');
  });

  test('a stall without a busy event is still detected by the timeout', async () => {
    // Block the agent without a busy event first: send the request, then the stall starts immediately after it.
    const p = s.conn.request('list_variables', {});
    await p; // warm up
    agent.control('run 800');
    await until(() => s.state === 'busy', 2000, 'busy');
    // Act as if the busy event did not come: put the session back to idle, then ask.
    (s as { state: string }).state = 'idle';
    const q = s.conn.request('get_value_preview', { path: [{ name: 'x' }], max_chars: 10 });
    await until(() => s.state === 'busy' && s.busyReason === 'unresponsive', 1000, 'unresponsive busy');
    await q;
  });

  test('a responsive busy agent (Python-like) answers BUSY; the snapshot is kept and refreshed on idle', async () => {
    const before = s.vars.size;
    agent.control('runasync 400');
    await until(() => s.state === 'busy', 2000, 'busy');
    await reg.refreshVariables(s.id);
    assert.equal(s.state, 'busy');
    assert.equal(s.busyReason, 'error');
    assert.equal(s.vars.size, before, 'last snapshot kept');
    await assert.rejects(s.conn.request('get_children', { path: [{ name: 'cfg' }], offset: 0, limit: 10 }), (e: RequestError) => e.code === 'BUSY');
    await until(() => s.state === 'idle' && s.varsGeneration === 1, 3000, 'idle and refreshed');
  });

  // A sort or filter that is longer than busyTimeoutMs is not user code. No idle event comes after it, so a busy
  // state that only an idle event ends would stay until the next command of the user.
  test('a job longer than busyTimeoutMs does not make the session busy', async () => {
    const { result: v } = await s.conn.request('open_view', { path: [{ name: 'small' }] });
    agent.control('jobdelay 700');
    await agent.waitFor('jobdelay');
    const t0 = performance.now();
    await s.conn.request('set_filter', { view_id: v.view_id, filters: [], search: { text: 'a' } });
    assert.ok(performance.now() - t0 > 600, 'the job was longer than the timeout');
    assert.deepEqual(states, []);
  });

  test('a late reply without an idle event ends the busy state of the timeout', async () => {
    const { result: v } = await s.conn.request('open_view', { path: [{ name: 'small' }] });
    agent.control('silent 700');
    await agent.waitFor('silent');
    await s.conn.request('get_page', { view_id: v.view_id, row_start: 0, row_count: 10, columns: [0], dicts_known: {} });
    assert.deepEqual(states, ['busy:unresponsive', 'idle']);
    assert.equal(s.busyReason, undefined);
  });

  test('a stall while user code runs: the reply of the agent does not end the busy state of the event', async () => {
    agent.control('silent 500 busy');
    await until(() => s.state === 'busy', 2000, 'busy event');
    const p = s.conn.request('get_value_preview', { path: [{ name: 'x' }], max_chars: 10 });
    await until(() => s.busyReason === 'unresponsive', 1000, 'unresponsive');
    await p;
    assert.equal(s.state, 'busy');
    assert.equal(s.busyReason, 'event');
  });

  test('aborting a request during a stall rejects it at once; the late reply is dropped', async () => {
    agent.control('run 600');
    await until(() => s.state === 'busy', 2000, 'busy');
    const ac = new AbortController();
    const p = s.conn.request('list_variables', {}, { signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    const t0 = performance.now();
    await assert.rejects(p, (e: RequestError) => e.code === 'CANCELLED');
    assert.ok(performance.now() - t0 < 200);
    await until(() => s.state === 'idle', 3000, 'idle after the run');
    // The cancel request and the refresh of the registry get their replies after the idle event.
    await until(() => s.conn.pendingCount === 0, 3000, 'no pending requests');
    assert.equal(s.conn.isClosed, false);
  });

  test('a dropped socket fails pending requests, greys the session out, then removes it', async () => {
    agent.control('run 400');
    await until(() => s.state === 'busy', 2000, 'busy');
    const p = s.conn.request('list_variables', {});
    agent.kill();
    await assert.rejects(p, (e: RequestError) => e.code === 'DISCONNECTED');
    assert.equal(s.state, 'disconnected');
    assert.ok(reg.get(s.id));
    await sleep(250);
    assert.equal(reg.get(s.id), undefined, 'removed after the grace period');
  });

  test('vars_dirty triggers a refresh', async () => {
    agent.control('dirty');
    await until(() => s.varsGeneration === 1, 3000, 'refresh after vars_dirty');
  });

  test('labels are made unique', async () => {
    const second = spawnMock(srv);
    await until(() => reg.all().length === 2, 5000, 'second session');
    assert.deepEqual(reg.all().map((x) => x.label).sort(), ['Mock agent', 'Mock agent 2']);
    second.kill();
  });
});
