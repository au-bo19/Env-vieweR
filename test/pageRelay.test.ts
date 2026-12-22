// PageRelay against the real mock agent: pages, dictionaries, cancel, busy stalls, epochs, disconnect.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { decodePage, type DictCache } from '../protocol/page.ts';
import type { AgentConnection } from '../src/ipc/connection.ts';
import { AUTO_REAPPLY_MS, PageRelay } from '../src/views/pageRelay.ts';
import { REAPPLY_REQ, type FromWebview, type PageMsg, type ToWebview } from '../webview/shared/messages.ts';
import type { Unstamped } from '../webview/grid/rpc.ts';
import { sleep, spawnMock, startServer, testLogger, until, type SpawnedAgent, type TestServer } from './support/harness.ts';

const EPOCH = 4242;

function makeRelay(conn: AgentConnection, name = 'big', preview = false) {
  const out: ToWebview[] = [];
  const copied: string[] = [];
  const relay = new PageRelay({
    conn, path: [{ name }], title: name, sessionLabel: 'Mock', session: 'idle', preview,
    post: (m) => out.push(m), copy: (t) => copied.push(t), logger: testLogger,
  });
  const send = (m: Unstamped, epoch = EPOCH) => relay.handle({ ...m, epoch } as FromWebview);
  const find = <K extends ToWebview['kind']>(kind: K, req?: number) =>
    out.find((m) => m.kind === kind && (req === undefined || (m as { req?: number }).req === req)) as Extract<ToWebview, { kind: K }> | undefined;
  return { relay, out, copied, send, find };
}

describe('page relay', () => {
  let srv: TestServer;
  let agent: SpawnedAgent;
  let conn: AgentConnection;

  before(async () => {
    srv = await startServer();
    agent = spawnMock(srv);
    conn = await srv.nextSession();
    await agent.waitFor('welcome');
  });
  after(async () => {
    agent.kill();
    await srv.close();
  });

  test('ready → init with the view; pages arrive as the frame buffer and decode', async () => {
    const r = makeRelay(conn);
    r.send({ kind: 'ready' });
    await until(() => !!r.find('init'), 5000, 'init');
    const init = r.find('init')!;
    assert.equal(init.epoch, EPOCH);
    assert.equal(init.nrows, 30_000_000);
    assert.equal(init.columns.length, 30);
    r.send({ kind: 'getPage', req: 1, rowStart: 12_300_000, rowCount: 256, columns: [0, 1, 5], dictsKnown: {} });
    await until(() => !!r.find('page', 1), 5000, 'page');
    const p = r.find('page', 1)! as PageMsg;
    assert.ok(p.buffer instanceof ArrayBuffer);
    assert.equal(p.payloadOffset % 8, 0);
    const dicts: DictCache = new Map();
    const page = decodePage(p.header, p.buffer, p.payloadOffset, p.payloadLength, dicts);
    assert.equal(page.header.row_count, 256);
    assert.equal((page.byCol.get(0)!.values as BigInt64Array)[0], 12_300_000n);
    assert.ok(dicts.has(5), 'the first page carries the categorical dictionary');
    // The webview sends dictsKnown. The relay sends it on, and the agent omits the dictionary.
    r.send({ kind: 'getPage', req: 2, rowStart: 0, rowCount: 10, columns: [5], dictsKnown: { 5: dicts.get(5)!.version } });
    await until(() => !!r.find('page', 2), 5000, 'page 2');
    assert.equal((r.find('page', 2) as PageMsg).header.columns[0]!.dict, undefined);
    r.relay.dispose();
  });

  test('a reloaded webview (new epoch) gets init again; replies to the old epoch are dropped', async () => {
    const r = makeRelay(conn);
    r.send({ kind: 'ready' });
    await r.relay.opened;
    r.send({ kind: 'getPage', req: 1, rowStart: 0, rowCount: 256, columns: [0], dictsKnown: {} });
    r.send({ kind: 'ready' }, EPOCH + 1); // a reload before the reply arrives
    await sleep(200);
    assert.equal(r.out.filter((m) => m.kind === 'init').length, 2);
    assert.equal(r.out.filter((m) => m.kind === 'page').length, 0, 'the old request was aborted');
    r.send({ kind: 'getPage', req: 1, rowStart: 0, rowCount: 1, columns: [0], dictsKnown: {} }, EPOCH); // an old epoch
    await sleep(100);
    assert.equal(r.out.filter((m) => m.kind === 'page').length, 0);
    assert.ok(r.relay.stats.staleDropped >= 1);
    r.relay.dispose();
  });

  test('get_cell returns full text; copy goes to the clipboard callback', async () => {
    const r = makeRelay(conn);
    r.send({ kind: 'ready' });
    await r.relay.opened;
    // Find a str_hi cell (column 2) that the agent cut at 512 bytes.
    r.send({ kind: 'getPage', req: 1, rowStart: 0, rowCount: 2000, columns: [2], dictsKnown: {} });
    await until(() => !!r.find('page', 1), 5000, 'page');
    const p = r.find('page', 1) as PageMsg;
    const col = decodePage(p.header, p.buffer, p.payloadOffset, p.payloadLength).byCol.get(2)!;
    assert.ok(col.truncated, 'the page has cut cells');
    let row = -1;
    for (let i = 0; i < 2000 && row < 0; i++) if ((col.truncated![i >> 3]! & (1 << (i & 7))) !== 0) row = i;
    r.send({ kind: 'getCell', req: 2, row, col: 2 });
    await until(() => !!r.find('cell', 2), 5000, 'cell');
    const cell = r.find('cell', 2)!;
    assert.ok(Buffer.byteLength(cell.text) > 512);
    assert.equal(cell.truncated, false);
    r.send({ kind: 'copy', text: 'a\tb' });
    assert.deepEqual(r.copied, ['a\tb']);
    r.relay.dispose();
  });

  test('while the agent stalls (run 2000) requests stay pending; cancel sends cancel; late replies are delivered', async () => {
    const r = makeRelay(conn);
    r.send({ kind: 'ready' });
    await r.relay.opened;
    const busyEvent = new Promise<void>((resolve) => { const d = conn.onEvent((e) => { if (e.method === 'busy') { d.dispose(); resolve(); } }); });
    agent.control('run 2000');
    await busyEvent;
    const t0 = Date.now();
    r.send({ kind: 'getPage', req: 1, rowStart: 1_000_000, rowCount: 256, columns: [0, 1], dictsKnown: {} });
    r.send({ kind: 'getPage', req: 2, rowStart: 2_000_000, rowCount: 256, columns: [0, 1], dictsKnown: {} });
    await sleep(400);
    assert.equal(r.out.filter((m) => m.kind === 'page' || m.kind === 'pageError').length, 0, 'nothing failed while the agent is silent');
    assert.equal(r.relay.inflightCount, 2);
    const pendingBefore = conn.pendingCount;
    r.send({ kind: 'cancel', req: 1 });
    assert.equal(r.relay.inflightCount, 1);
    assert.equal(conn.pendingCount, pendingBefore, 'the get_page is settled and a cancel request is pending instead');
    await until(() => !!r.find('page', 2), 6000, 'late page');
    assert.ok(Date.now() - t0 >= 1000, 'delivered after the stall');
    assert.equal(r.find('page', 1), undefined, 'the cancelled page is never posted');
    assert.equal(r.find('pageError', 1), undefined);
    await agent.waitFor('idle', 5000);
    r.relay.dispose();
  });

  test('session state is forwarded; disconnect fails pending requests with DISCONNECTED and sticks', async () => {
    const srv2 = await startServer();
    const a2 = spawnMock(srv2);
    try {
      const c2 = await srv2.nextSession();
      const r = makeRelay(c2);
      r.send({ kind: 'ready' });
      await r.relay.opened;
      r.relay.setSessionState('busy');
      assert.equal(r.out.filter((m) => m.kind === 'session').at(-1)?.state, 'busy');
      const busyEvent = new Promise<void>((resolve) => { const d = c2.onEvent((e) => { if (e.method === 'busy') { d.dispose(); resolve(); } }); });
      a2.control('run 3000');
      await busyEvent;
      r.send({ kind: 'getPage', req: 7, rowStart: 0, rowCount: 256, columns: [0], dictsKnown: {} });
      await sleep(50);
      a2.kill(); // the socket closes while the request waits
      await until(() => !!r.find('pageError', 7), 5000, 'pageError');
      assert.equal(r.find('pageError', 7)!.code, 'DISCONNECTED');
      r.relay.setSessionState('disconnected');
      r.relay.setSessionState('idle');
      assert.equal(r.relay.sessionState, 'disconnected', 'disconnected is final');
      r.relay.dispose();
    } finally {
      a2.kill();
      await srv2.close();
    }
  });

  test('view_stale is shown, survives a reload, and Reopen opens a new view', async () => {
    const r = makeRelay(conn);
    r.send({ kind: 'ready' });
    await r.relay.opened;
    const first = r.relay.view!.view_id;
    r.relay.setStale('shape_changed');
    assert.equal(r.find('stale')?.reason, 'shape_changed');
    r.relay.setStale('data_changed');
    assert.equal(r.out.filter((m) => m.kind === 'stale').length, 1, 'data_changed does not hide a shape change');
    r.send({ kind: 'ready' }, EPOCH + 5); // the tab was hidden and shown
    assert.equal(r.out.filter((m) => m.kind === 'stale').length, 2, 'a reloaded document gets the note again');
    r.send({ kind: 'reopen' }, EPOCH + 5);
    await r.relay.opened;
    assert.notEqual(r.relay.view!.view_id, first);
    assert.equal(r.relay.stale, undefined);
    r.out.length = 0;
    r.send({ kind: 'ready' }, EPOCH + 6); // the panel reloads its document after Reopen
    assert.ok(r.find('init'));
    assert.equal(r.find('stale'), undefined);
    r.relay.dispose();
  });

  test('Session restarted: the note sticks until Reopen, which opens the same path in the new session', async () => {
    const other = spawnMock(srv, ['--label', 'Restarted']);
    const conn2 = await srv.nextSession();
    try {
      const r = makeRelay(conn);
      r.send({ kind: 'ready' });
      await r.relay.opened;
      r.relay.setSessionState('disconnected'); // the old kernel died
      r.relay.setRestarted(conn2, 'Restarted', 'idle');
      assert.equal(r.find('stale')?.reason, 'restarted');
      assert.ok(r.relay.restartPending);
      r.relay.setStale('data_changed');
      assert.equal(r.relay.stale, 'restarted', 'only Reopen clears it');
      r.send({ kind: 'ready' }, EPOCH + 1); // hidden and shown: the note again
      assert.equal(r.out.filter((m) => m.kind === 'stale' && m.reason === 'restarted').length, 2);
      r.send({ kind: 'reopen' }, EPOCH + 1);
      await r.relay.opened;
      assert.equal(r.relay.restartPending, false);
      assert.ok(r.relay.view, 'open_view on the new connection');
      r.out.length = 0;
      r.send({ kind: 'ready' }, EPOCH + 2);
      const init = r.find('init')!;
      assert.equal(init.sessionLabel, 'Restarted');
      assert.equal(init.session, 'idle', 'the new session, not the old one\'s disconnected state');
      r.send({ kind: 'getPage', req: 1, rowStart: 0, rowCount: 5, columns: [0], dictsKnown: {} }, EPOCH + 2);
      await until(() => !!r.find('page', 1), 5000, 'a page from the new session');
      r.relay.dispose();
    } finally {
      other.kill();
    }
  });

  test('open_view failure reaches the webview as initError', async () => {
    const out: ToWebview[] = [];
    const relay = new PageRelay({ conn, path: [{ name: 'x' }], title: 'x', sessionLabel: 'Mock', session: 'idle', post: (m) => out.push(m), logger: testLogger });
    relay.handle({ kind: 'ready', epoch: 1 });
    await relay.opened;
    const e = out.find((m) => m.kind === 'initError');
    assert.ok(e && e.kind === 'initError' && e.code === 'UNSUPPORTED');
    relay.dispose();
  });

  // The Python agent replies with BUSY to all requests while user code runs, open_view also. The tab must wait and
  // open when the session is idle, and it must not keep the error.
  test('open_view answered BUSY is sent again when the session is idle; the tab opens', async () => {
    agent.control('runasync 1500');
    await agent.waitFor('busy');
    const r = makeRelay(conn); // the relay sends open_view immediately
    r.send({ kind: 'ready' });
    await sleep(300);
    assert.equal(r.find('initError'), undefined, 'BUSY is not an open failure');
    assert.ok(r.out.some((m) => m.kind === 'session' && m.state === 'busy'), 'the tab says the session is busy');
    r.relay.setSessionState('idle'); // the idle event of the registry (the mock sends idle when runasync ends)
    await until(() => !!r.find('init'), 10000, 'init after the session went idle');
    assert.equal(r.find('init')!.nrows, 30_000_000);
    r.relay.dispose();
  });

  // ---- sorts and filters --------------------------------------------------------------------

  const pageOf = (m: PageMsg) => decodePage(m.header, m.buffer, m.payloadOffset, m.payloadLength, new Map());

  test('a sort shows its first screen at a new version, pages carry row_ids, the result keeps that version', async () => {
    const r = makeRelay(conn);
    r.send({ kind: 'ready' });
    await r.relay.opened;
    const init = r.find('init')!;
    assert.deepEqual(init.capabilities, ['filter.regex']);
    assert.deepEqual(init.applied, { keys: [], filters: [], version: 1, nrowsVisible: 30_000_000 });
    agent.control('jobdelay 1500'); // the full sort ends at least 1.5 s after its first screen
    await agent.waitFor('jobdelay');
    r.send({ kind: 'setSort', req: 1, keys: [{ col: 1, desc: false, nulls_last: true }] });
    await until(() => r.out.some((m) => m.kind === 'progress' && m.req === 1 && m.phase === 'first_screen'), 20000, 'first screen');
    // The rows of the first screen come immediately, at the provisional version. The other rows wait for the job.
    r.send({ kind: 'getPage', req: 2, rowStart: 0, rowCount: 256, columns: [0, 1], dictsKnown: {} });
    r.send({ kind: 'getPage', req: 3, rowStart: 5_000_000, rowCount: 256, columns: [0, 1], dictsKnown: {} });
    await until(() => !!r.find('page', 2), 5000, 'first screen page');
    const p2 = r.find('page', 2) as PageMsg;
    assert.equal(p2.header.view_version, 2);
    assert.ok(p2.header.row_ids, 'a sorted page has row_ids');
    const vals = pageOf(p2).byCol.get(1)!.values as Float64Array;
    for (let i = 1; i < 256; i++) assert.ok(vals[i - 1]! <= vals[i]!, `ascending at ${i}`);
    assert.equal(r.find('page', 3), undefined, 'a page past the first screen waits');
    await until(() => !!r.find('viewChanged', 1), 30000, 'sort result');
    assert.deepEqual(r.find('viewChanged', 1)!.result, { view_version: 2, nrows_visible: 30_000_000, nrows_total: 30_000_000 });
    assert.ok(r.out.some((m) => m.kind === 'progress' && m.req === 1 && m.phase === 'sort'), 'progress events are forwarded');
    await until(() => !!r.find('page', 3), 5000, 'the waiting page');
    assert.equal((r.find('page', 3) as PageMsg).header.view_version, 2);
    assert.deepEqual(r.relay.applied.keys, [{ col: 1, desc: false, nulls_last: true }]);
    agent.control('jobdelay 0');
    await agent.waitFor('jobdelay');
    r.relay.dispose();
  });

  test('Cancel after the first screen reverts under a new version; the old order comes back', async () => {
    const r = makeRelay(conn);
    r.send({ kind: 'ready' });
    await r.relay.opened;
    agent.control('jobdelay 5000');
    await agent.waitFor('jobdelay');
    r.send({ kind: 'setSort', req: 1, keys: [{ col: 3, desc: true, nulls_last: true }] });
    await until(() => r.out.some((m) => m.kind === 'progress' && m.req === 1 && m.phase === 'first_screen'), 20000, 'first screen');
    r.send({ kind: 'getPage', req: 2, rowStart: 1000, rowCount: 10, columns: [0], dictsKnown: {} });
    r.send({ kind: 'cancel', req: 1 });
    await until(() => !!r.find('viewError', 1), 5000, 'the agent\'s CANCELLED, forwarded');
    assert.equal(r.find('viewError', 1)!.code, 'CANCELLED');
    // The pages requested after the reply show the reverted rows: no race with the revert.
    r.send({ kind: 'getPage', req: 4, rowStart: 0, rowCount: 10, columns: [0], dictsKnown: {} });
    await until(() => !!r.find('page', 2) && !!r.find('page', 4), 5000, 'the waiting page, and one asked after the cancel');
    for (const req of [2, 4]) {
      const p = r.find('page', req) as PageMsg;
      assert.equal(p.header.view_version, 3, 'the revert is a new version');
      assert.equal((pageOf(p).byCol.get(0)!.values as BigInt64Array)[0], req === 2 ? 1000n : 0n, 'the table\'s own order');
      assert.equal(p.header.row_ids, undefined);
    }
    assert.equal(r.find('viewChanged', 1), undefined);
    assert.deepEqual(r.relay.applied.keys, []);
    agent.control('jobdelay 0');
    await agent.waitFor('jobdelay');
    r.relay.dispose();
  });

  test('a filter changes the visible rows; profiles; a bad regex is BAD_REQUEST', async () => {
    const r = makeRelay(conn, 'sf');
    r.send({ kind: 'ready' });
    await r.relay.opened;
    r.send({ kind: 'setFilter', req: 1, filters: [{ col: 10, op: 'range', min: 3, max: 4 }], search: { text: 'apple' } });
    await until(() => !!r.find('viewChanged', 1), 10000, 'filter result');
    const res = r.find('viewChanged', 1)!.result;
    assert.ok(res.nrows_visible > 0 && res.nrows_visible < 10000, `${res.nrows_visible} rows`);
    r.send({ kind: 'getPage', req: 2, rowStart: 0, rowCount: 50, columns: [5, 10], dictsKnown: {} });
    await until(() => !!r.find('page', 2), 5000, 'page');
    const page = pageOf(r.find('page', 2) as PageMsg);
    assert.equal(page.header.nrows_visible, res.nrows_visible);
    const g = page.byCol.get(10)!.values as BigInt64Array;
    for (const v of g) assert.ok(v === 3n || v === 4n);
    r.send({ kind: 'getProfile', req: 3, col: 6, profile: 'levels' });
    await until(() => !!r.find('profile', 3), 5000, 'profile');
    const prof = r.find('profile', 3)!.result;
    assert.equal(prof.kind, 'levels');
    assert.deepEqual(prof.kind === 'levels' && prof.levels.map((l) => l.value), ['low', 'medium', 'high', 'critical']);
    r.send({ kind: 'getProfile', req: 4, col: 11, profile: 'levels' });
    await until(() => !!r.find('profileError', 4), 5000, 'profile error');
    assert.equal(r.find('profileError', 4)!.code, 'UNSUPPORTED');
    r.send({ kind: 'setFilter', req: 5, filters: [{ col: 4, op: 'regex', text: '(' }] });
    await until(() => !!r.find('viewError', 5), 5000, 'regex error');
    assert.equal(r.find('viewError', 5)!.code, 'BAD_REQUEST');
    assert.match(r.find('viewError', 5)!.message, /^Invalid regular expression/);
    assert.equal(r.relay.applied.filters.length, 1, 'the failed filter left the previous one');
    r.relay.dispose();
  });

  test('TOO_SLOW, then the identical request confirms; TOO_LARGE carries its numbers', async () => {
    const r = makeRelay(conn, 'sf');
    r.send({ kind: 'ready' });
    await r.relay.opened;
    agent.control('tooslow 45000');
    await agent.waitFor('tooslow');
    const keys = [{ col: 4, desc: true, nulls_last: true }];
    r.send({ kind: 'setSort', req: 1, keys });
    await until(() => !!r.find('viewError', 1), 5000, 'TOO_SLOW');
    assert.equal(r.find('viewError', 1)!.code, 'TOO_SLOW');
    assert.equal(r.find('viewError', 1)!.detail?.estimated_ms, 45000);
    r.send({ kind: 'setSort', req: 2, keys: [{ col: 4, desc: false, nulls_last: true }] });
    await until(() => !!r.find('viewError', 2), 5000, 'a different request is refused too');
    r.send({ kind: 'setSort', req: 3, keys: [{ col: 4, desc: false, nulls_last: true }] });
    await until(() => !!r.find('viewChanged', 3), 5000, 'the repeat is the confirmation');
    agent.control('tooslow 0');
    await agent.waitFor('tooslow');
    agent.control('toolarge');
    await agent.waitFor('toolarge');
    r.send({ kind: 'setFilter', req: 4, filters: [{ col: 7, op: 'is_true' }] });
    await until(() => !!r.find('viewError', 4), 5000, 'TOO_LARGE');
    const e = r.find('viewError', 4)!;
    assert.equal(e.code, 'TOO_LARGE');
    assert.deepEqual(e.detail, { needed_bytes: 480_000_000, available_bytes: 300_000_000 });
    r.relay.dispose();
  });

  test('a quick sort and filter are re-applied by themselves after the data changes', async () => {
    const r = makeRelay(conn, 'sf');
    r.send({ kind: 'ready' });
    await r.relay.opened;
    const first = r.relay.view!.view_id;
    r.send({ kind: 'setFilter', req: 1, filters: [{ col: 7, op: 'is_true' }] });
    await until(() => !!r.find('viewChanged', 1), 5000, 'filter');
    r.send({ kind: 'setSort', req: 2, keys: [{ col: 1, desc: true, nulls_last: true }] });
    await until(() => !!r.find('viewChanged', 2), 5000, 'sort');
    assert.ok(r.relay.timing.sortMs + r.relay.timing.filterMs < AUTO_REAPPLY_MS, JSON.stringify(r.relay.timing));
    const visible = r.find('viewChanged', 1)!.result.nrows_visible;
    r.out.length = 0;
    r.relay.setStale('data_changed');
    await r.relay.opened;
    assert.equal(r.relay.stats.autoReapplies, 1);
    assert.equal(r.find('stale'), undefined, 'no note: it was re-applied');
    assert.notEqual(r.relay.view!.view_id, first);
    const init = r.find('init')!;
    assert.deepEqual(init.applied.keys, [{ col: 1, desc: true, nulls_last: true }]);
    assert.deepEqual(init.applied.filters, [{ col: 7, op: 'is_true' }]);
    assert.equal(init.applied.nrowsVisible, visible);
    r.relay.dispose();
  });

  test('a slow one says "Data changed — Reapply"; Reapply reports progress and re-sends', async () => {
    const r = makeRelay(conn, 'sf');
    r.send({ kind: 'ready' });
    await r.relay.opened;
    r.send({ kind: 'setSort', req: 1, keys: [{ col: 2, desc: false, nulls_last: true }] });
    await until(() => !!r.find('viewChanged', 1), 5000, 'sort');
    r.relay.timing.sortMs = 900; // as if it took 0.9 s
    r.relay.setStale('shape_changed');
    assert.deepEqual(r.find('stale'), { kind: 'stale', epoch: EPOCH, reason: 'shape_changed', reapply: true });
    r.out.length = 0;
    r.send({ kind: 'reapply' });
    await r.relay.opened;
    assert.ok(r.out.some((m) => m.kind === 'progress' && m.req === REAPPLY_REQ && m.phase === 'sort'));
    assert.deepEqual(r.find('init')!.applied.keys, [{ col: 2, desc: false, nulls_last: true }]);
    assert.equal(r.relay.stats.reapplies, 1);
    r.relay.dispose();
  });

  test('without a sort or filter, the plain stale note stays', async () => {
    const r = makeRelay(conn, 'sf');
    r.send({ kind: 'ready' });
    await r.relay.opened;
    r.relay.setStale('data_changed');
    assert.deepEqual(r.find('stale'), { kind: 'stale', epoch: EPOCH, reason: 'data_changed' });
    assert.equal(r.relay.stats.autoReapplies, 0);
    r.relay.dispose();
  });
});

describe('previews of lazy queries', () => {
  let srv: TestServer;
  let agent: SpawnedAgent;
  let conn: AgentConnection;
  const sizes = (r: ReturnType<typeof makeRelay>) => r.out.filter((m) => m.kind === 'previewSize').map((m) => m.size);
  const delay = async (ms: number) => {
    agent.control(`querydelay ${ms}`);
    await sleep(50);
  };

  before(async () => {
    srv = await startServer();
    agent = spawnMock(srv);
    conn = await srv.nextSession();
    await agent.waitFor('welcome');
  });
  after(async () => {
    agent.kill();
    await srv.close();
  });

  test('the first rows, marked as a preview, then the size of the full result; a shown tab gets both again', async () => {
    const r = makeRelay(conn, 'lz', true);
    r.send({ kind: 'ready' });
    await until(() => sizes(r).at(-1)?.state === 'done', 5000, 'size');
    const init = r.find('init')!;
    assert.deepEqual([init.nrows, init.preview], [1000, { complete: false, collect_call: 'collect()' }]);
    assert.ok(r.out.findIndex((m) => m.kind === 'init') < r.out.findIndex((m) => m.kind === 'previewSize'));
    assert.deepEqual(sizes(r).at(-1), { state: 'done', nrows: 12_004_701, bytes: 12_004_701 * 64 });
    r.out.length = 0;
    r.send({ kind: 'ready' }, EPOCH + 1);
    assert.deepEqual([r.find('init')?.preview, sizes(r).map((s) => s.state)], [{ complete: false, collect_call: 'collect()' }, ['done']]);
    r.relay.dispose();
  });

  test('a normal table has no preview messages', async () => {
    const r = makeRelay(conn, 'small');
    r.send({ kind: 'ready' });
    await r.relay.opened;
    r.send({ kind: 'countRows' });
    await sleep(100);
    assert.deepEqual([r.find('init')?.preview, sizes(r)], [undefined, []]);
    r.relay.dispose();
  });

  test('a query that must run fully waits for the user; the count shows progress, stops, and completes', async () => {
    const r = makeRelay(conn, 'lz_slow', true);
    r.send({ kind: 'ready' });
    await until(() => sizes(r).at(-1)?.state === 'unknown', 5000, 'unknown size');
    await delay(1500);
    r.send({ kind: 'countRows' });
    await until(() => { const s = sizes(r).at(-1)!; return s.state === 'running' && !!s.nrows; }, 5000, 'progress');
    r.send({ kind: 'stopCount' });
    const s = sizes(r).at(-1)!;
    assert.ok(s.state === 'partial' && s.nrows > 0 && s.nrows < 5_000_000);
    await delay(0);
    assert.equal(sizes(r).at(-1), s, 'no message after the stop');
    r.send({ kind: 'countRows' });
    await until(() => sizes(r).at(-1)?.state === 'done', 5000, 'count');
    agent.control('fail QUERY_FAILED estimate_collect');
    await sleep(50);
    r.send({ kind: 'countRows' });
    await until(() => sizes(r).at(-1)?.state === 'failed', 5000, 'failure');
    r.relay.dispose();
  });

  test('a closed tab cancels the running query, and no view stays', async () => {
    await delay(20_000);
    const errors: string[] = [];
    const Conn = conn.constructor as typeof AgentConnection;
    Conn.observer = { replyError: (_c, method, code) => errors.push(`${method} ${code}`), protocolError: () => {} };
    const r = makeRelay(conn, 'lz', true);
    r.send({ kind: 'ready' });
    await sleep(700); // longer than the busy limit: the progress shows that the session is alive
    assert.equal(r.relay.sessionState, 'idle');
    r.relay.dispose();
    await until(() => errors.length > 0, 5000, 'the cancelled reply');
    Conn.observer = undefined;
    assert.deepEqual(errors, ['open_view CANCELLED']);
    assert.equal(conn.pendingCount, 0);
    await delay(0);
  });

  test('a data change never runs the query again without the user', async () => {
    const r = makeRelay(conn, 'lz', true);
    r.send({ kind: 'ready' });
    await until(() => sizes(r).at(-1)?.state === 'done', 5000, 'size');
    r.send({ kind: 'setSort', req: 1, keys: [{ col: 0, desc: true, nulls_last: true }] });
    await until(() => !!r.find('viewChanged', 1), 5000, 'sort');
    r.relay.setStale('data_changed');
    await sleep(100);
    assert.equal(r.relay.stats.autoReapplies, 0);
    assert.deepEqual(r.find('stale'), { kind: 'stale', epoch: EPOCH, reason: 'data_changed', reapply: true });
    r.send({ kind: 'reapply' });
    await until(() => r.out.filter((m) => m.kind === 'init').length === 2, 5000, 'the preview runs again');
    assert.equal(r.relay.applied.keys.length, 1);
    await until(() => sizes(r).at(-1)?.state === 'done', 5000, 'size again');
    r.relay.dispose();
  });

  test('a failed query shows its message', async () => {
    agent.control('fail QUERY_FAILED open_view');
    await sleep(50);
    const r = makeRelay(conn, 'lz', true);
    r.send({ kind: 'ready' });
    await until(() => !!r.find('initError'), 5000, 'error');
    assert.equal(r.find('initError')!.code, 'QUERY_FAILED');
    r.relay.dispose();
  });
});
