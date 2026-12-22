// The end of an agent view, and the jobs of a tab that is hidden and shown: PageRelay against a fake connection
// (each reply is a decision of the test), and one run against the real Python agent.
import { describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { EventMsg } from '../protocol/types.ts';
import { RequestError, type AgentConnection } from '../src/ipc/connection.ts';
import { Emitter } from '../src/util/emitter.ts';
import { CLOSE_RETRY_MS, closeView, viewsToClose } from '../src/views/closeViews.ts';
import { PageRelay } from '../src/views/pageRelay.ts';
import type { FromWebview, ToWebview } from '../webview/shared/messages.ts';
import type { Unstamped } from '../webview/grid/rpc.ts';
import { findTestPythons, sleep, spawnPythonRepl, startServer, testLogger, until } from './support/harness.ts';

interface Sent {
  id: number;
  method: string;
  params: Record<string, unknown>;
  aborted: boolean;
  ok(result: object): Promise<void>;
  fail(code: string): Promise<void>;
}

const settled = () => new Promise<void>((r) => setImmediate(r));

/** A connection without a socket. */
class FakeConn {
  isClosed = false;
  hello = { capabilities: [] };
  sent: Sent[] = [];
  listeners = 0;
  private readonly events = new Emitter<EventMsg>();
  private readonly closes = new Emitter<{ reason: string }>();
  private readonly count = <T>(e: Emitter<T>) => (l: (x: T) => void) => {
    const d = e.event(l);
    this.listeners++;
    let live = true;
    return { dispose: () => { if (live) this.listeners--; live = false; d.dispose(); } };
  };
  readonly onEvent = this.count(this.events);
  readonly onClose = this.count(this.closes);
  private readonly rejects = new Map<number, (e: Error) => void>();

  request(method: string, params: Record<string, unknown>, opts: { signal?: AbortSignal; onId?: (id: number) => void } = {}): Promise<unknown> {
    const err = (code: string) => new RequestError(method as 'open_view', { code: code as 'BUSY', message: code });
    if (this.isClosed) return Promise.reject(err('DISCONNECTED'));
    return new Promise((resolve, reject) => {
      const id = this.sent.length + 1;
      const s: Sent = {
        id, method, params, aborted: false,
        ok: (result) => { this.rejects.delete(id); resolve({ result, frame: {} }); return settled(); },
        fail: (code) => { this.rejects.delete(id); reject(err(code)); return settled(); },
      };
      opts.signal?.addEventListener('abort', () => { s.aborted = true; this.rejects.delete(id); reject(err('CANCELLED')); }, { once: true });
      this.rejects.set(id, () => reject(err('DISCONNECTED')));
      this.sent.push(s);
      opts.onId?.(id);
    });
  }

  event(method: string, params: object): Promise<void> {
    this.events.fire({ type: 'event', method, params } as EventMsg);
    return settled();
  }

  idle(): Promise<void> {
    return this.event('idle', { generation: 1 });
  }

  close(): Promise<void> {
    this.isClosed = true;
    for (const r of this.rejects.values()) r(new Error());
    this.closes.fire({ reason: 'test' });
    return settled();
  }

  of(method: string): Sent[] {
    return this.sent.filter((s) => s.method === method);
  }

  get conn(): AgentConnection {
    return this as unknown as AgentConnection;
  }
}

const VIEW = { view_id: 'v1', nrows: 100, ncols: 1, view_version: 1, columns: [{ name: 'a', logical_type: 'int' }] };
const KEYS = [{ col: 0, desc: false, nulls_last: true }];

function makeRelay(c: FakeConn) {
  const out: ToWebview[] = [];
  let reloads = 0;
  const relay = new PageRelay({ conn: c.conn, path: [{ name: 't' }], title: 't', sessionLabel: 'S', session: 'idle', post: (m) => out.push(m), logger: testLogger });
  relay.onReload = () => { reloads++; };
  const send = (m: Unstamped, epoch: number) => relay.handle({ ...m, epoch } as FromWebview);
  return { relay, out, send, reloads: () => reloads };
}

async function opened(c: FakeConn) {
  const r = makeRelay(c);
  r.send({ kind: 'ready' }, 1);
  await c.of('open_view')[0]!.ok(VIEW);
  return r;
}

describe('views that are not needed any more', () => {
  test('a tab closed while the session is busy: close_view goes out again at the idle event', async () => {
    const c = new FakeConn();
    const r = await opened(c);
    r.relay.dispose();
    await c.of('close_view')[0]!.fail('BUSY');
    assert.equal(c.of('close_view').length, 1, 'no retry while the session is busy');
    await c.idle();
    assert.equal(c.of('close_view').length, 2);
    await c.of('close_view')[1]!.fail('BUSY'); // the next command runs already
    await c.idle();
    assert.deepEqual(c.of('close_view').map((s) => s.params), Array(3).fill({ view_id: 'v1' }));
    await c.of('close_view')[2]!.ok({});
    assert.equal(viewsToClose(c.conn), 0);
    assert.equal(c.listeners, 0, 'no listener stays');
    await c.idle();
    assert.equal(c.of('close_view').length, 3);
  });

  test('an idle event that comes before the BUSY reply is not lost', async () => {
    const c = new FakeConn();
    closeView(c.conn, 'v1', testLogger);
    await c.idle();
    assert.equal(c.sent.length, 1, 'one request at a time for each view');
    await c.sent[0]!.fail('BUSY');
    assert.equal(c.sent.length, 2);
    await c.sent[1]!.fail('NOT_FOUND'); // closed already
    assert.equal(viewsToClose(c.conn), 0);
    assert.equal(c.listeners, 0);
  });

  test('without an idle event there is a small number of timed retries; an idle event still closes the view', async () => {
    const c = new FakeConn();
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      closeView(c.conn, 'v1', testLogger);
      for (const [i, ms] of CLOSE_RETRY_MS.entries()) {
        await c.sent[i]!.fail('BUSY');
        mock.timers.tick(ms - 1);
        assert.equal(c.sent.length, i + 1);
        mock.timers.tick(1);
        assert.equal(c.sent.length, i + 2);
      }
      await c.sent.at(-1)!.fail('BUSY');
      mock.timers.tick(3_600_000);
      assert.equal(c.sent.length, CLOSE_RETRY_MS.length + 1, 'no polling');
      await c.idle();
      assert.equal(c.sent.length, CLOSE_RETRY_MS.length + 2);
      await c.sent.at(-1)!.ok({});
      assert.equal(c.listeners, 0);
    } finally {
      mock.timers.reset();
    }
  });

  test('the connection closes while a close waits, or while its request is in progress: no retry, nothing stays', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      for (const reply of [true, false]) {
        const c = new FakeConn();
        const r = await opened(c);
        r.relay.dispose();
        if (reply) await c.of('close_view')[0]!.fail('BUSY');
        await c.close();
        mock.timers.tick(3_600_000);
        await settled();
        assert.equal(c.of('close_view').length, 1);
        assert.equal(viewsToClose(c.conn), 0);
        assert.equal(c.listeners, 0);
      }
      assert.deepEqual(unhandled, []);
    } finally {
      mock.timers.reset();
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('a view that opens after its tab closed is closed, also when the session is busy again', async () => {
    const c = new FakeConn();
    const r = makeRelay(c);
    r.relay.dispose();
    await c.of('open_view')[0]!.ok(VIEW);
    await c.of('close_view')[0]!.fail('BUSY');
    await c.idle();
    assert.equal(c.of('close_view').length, 2);
  });

  test('Reopen: the old view closes when the session is idle; a tab closed during the reopen closes the new view', async () => {
    const c = new FakeConn();
    const r = await opened(c);
    void r.relay.reopen();
    await c.of('close_view')[0]!.fail('BUSY');
    r.relay.dispose(); // open_view has no reply yet
    await c.of('open_view')[1]!.ok({ ...VIEW, view_id: 'v2' });
    assert.deepEqual(c.of('close_view').map((s) => s.params.view_id), ['v1', 'v1', 'v2'], 'a new view to close also tries the others again');
    await c.of('close_view')[1]!.fail('BUSY');
    await c.of('close_view')[2]!.fail('BUSY');
    await c.idle();
    assert.deepEqual(c.of('close_view').slice(3).map((s) => s.params.view_id), ['v1', 'v2']);
  });

  test('a Reopen during the first open: only the view of the Reopen stays', async () => {
    const c = new FakeConn();
    const r = makeRelay(c);
    r.send({ kind: 'ready' }, 1);
    const again = r.relay.reopen();
    await c.of('open_view')[1]!.ok({ ...VIEW, view_id: 'v2' });
    await again;
    await c.of('open_view')[0]!.ok(VIEW);
    assert.equal(r.relay.view!.view_id, 'v2');
    assert.equal(r.relay.openError, undefined);
    assert.deepEqual(c.of('close_view').map((s) => s.params.view_id), ['v1']);
  });

  const python = findTestPythons().data;
  test('the real Python agent: a tab closed during time.sleep leaves no view', { skip: python ? false : 'no Python with pandas' }, async () => {
    const srv = await startServer();
    const agent = spawnPythonRepl(srv, python!);
    try {
      const conn = await srv.nextSession(30000);
      const code = async (method: 'list_variables' | 'get_page', params: object) => {
        try {
          await conn.request(method, params as never);
          return 'ok';
        } catch (e) {
          return (e as RequestError).code;
        }
      };
      const untilCode = async (want: string, method: 'list_variables' | 'get_page', params: object, ms: number) => {
        const t0 = Date.now();
        let got = '';
        while ((got = await code(method, params)) !== want && Date.now() - t0 < ms) await sleep(20);
        return got;
      };
      agent.control(`import time, pandas as pd; df = pd.DataFrame({"a": range(100)}); print('{"event": "ready"}')`);
      await agent.waitFor('ready', 60000);
      assert.equal(await untilCode('ok', 'list_variables', {}, 10000), 'ok');
      const relay = new PageRelay({ conn, path: [{ name: 'df' }], title: 'df', sessionLabel: 'S', session: 'idle', post: () => { /* no webview */ }, logger: testLogger });
      await relay.opened;
      const page = { view_id: relay.view!.view_id, row_start: 0, row_count: 1, columns: [0], dicts_known: {} };
      assert.equal(await code('get_page', page), 'ok');
      agent.control(`time.sleep(1.5); print('{"event": "slept"}')`);
      assert.equal(await untilCode('BUSY', 'list_variables', {}, 5000), 'BUSY');
      relay.dispose();
      assert.equal(await code('get_page', page), 'BUSY', 'the tab closed while the code runs');
      await agent.waitFor('slept', 10000);
      assert.equal(await untilCode('NOT_FOUND', 'get_page', page, 3000), 'NOT_FOUND', 'the view is gone');
    } finally {
      agent.kill();
      await srv.close();
    }
  });
});

describe('a tab that is hidden and shown during a sort or filter', () => {
  test('the sort continues; its result reloads the new document, which gets the sort in its init', async () => {
    const c = new FakeConn();
    const r = await opened(c);
    r.send({ kind: 'setSort', req: 1, keys: KEYS }, 1);
    r.send({ kind: 'getPage', req: 2, rowStart: 0, rowCount: 10, columns: [0], dictsKnown: {} }, 1);
    r.send({ kind: 'ready' }, 2); // the new document. Its req numbers start at 1 again
    const sort = c.of('set_sort')[0]!;
    assert.equal(sort.aborted, false, 'the sort continues');
    assert.equal(c.of('get_page')[0]!.aborted, true, 'nobody needs the page');
    r.out.length = 0;
    r.send({ kind: 'getPage', req: 1, rowStart: 0, rowCount: 10, columns: [0], dictsKnown: {} }, 2);
    assert.equal(sort.aborted, false, 'the same req number is a different request');
    await c.event('progress', { id: sort.id, done: 1, total: 2, phase: 'sort' });
    r.send({ kind: 'cancel', req: 1 }, 2);
    assert.equal(c.of('get_page')[1]!.aborted, true, 'cancel is for the page of the new document');
    assert.equal(c.of('cancel').length, 0);
    await sort.ok({ view_version: 2, nrows_visible: 100, nrows_total: 100 });
    assert.equal(r.out.length, 0, 'nothing with a req that the new document did not send');
    assert.equal(r.reloads(), 1);
    r.send({ kind: 'ready' }, 3);
    const init = r.out.find((m) => m.kind === 'init');
    assert.deepEqual(init?.kind === 'init' && init.applied, { keys: KEYS, filters: [], version: 2, nrowsVisible: 100 });
    r.relay.dispose();
  });

  test('a filter that ends while the tab is hidden shows in the next init, without a reload', async () => {
    const c = new FakeConn();
    const r = await opened(c);
    const filters = [{ col: 0, op: 'is_true' as const }];
    r.send({ kind: 'setFilter', req: 1, filters }, 1);
    await c.of('set_filter')[0]!.ok({ view_version: 2, nrows_visible: 7, nrows_total: 100 });
    r.out.length = 0;
    r.send({ kind: 'ready' }, 2);
    const init = r.out.find((m) => m.kind === 'init');
    assert.deepEqual(init?.kind === 'init' && init.applied, { keys: [], filters, version: 2, nrowsVisible: 7 });
    assert.equal(r.reloads(), 0);
    r.relay.dispose();
  });

  test('a new sort in the new document replaces the old one (the agent cancels it), without a reload', async () => {
    const c = new FakeConn();
    const r = await opened(c);
    r.send({ kind: 'setSort', req: 1, keys: KEYS }, 1);
    await c.event('progress', { id: c.of('set_sort')[0]!.id, done: 1, total: 2, phase: 'first_screen' });
    r.send({ kind: 'ready' }, 2);
    r.out.length = 0;
    const desc = [{ ...KEYS[0]!, desc: true }];
    r.send({ kind: 'setSort', req: 1, keys: desc }, 2);
    await c.of('set_sort')[0]!.fail('CANCELLED');
    assert.equal(r.out.length, 0);
    const result = { view_version: 4, nrows_visible: 100, nrows_total: 100 };
    await c.of('set_sort')[1]!.ok(result);
    assert.deepEqual(r.out, [{ kind: 'viewChanged', req: 1, result, epoch: 2 }]);
    assert.deepEqual(r.relay.applied.keys, desc);
    assert.equal(r.reloads(), 0);
    r.relay.dispose();
  });

  test('an old sort that ends during a filter of the new document: the reload waits for the filter', async () => {
    const c = new FakeConn();
    const r = await opened(c);
    r.send({ kind: 'setSort', req: 1, keys: KEYS }, 1);
    r.send({ kind: 'ready' }, 2);
    r.send({ kind: 'setFilter', req: 1, filters: [{ col: 0, op: 'is_true' }] }, 2);
    await c.of('set_sort')[0]!.ok({ view_version: 2, nrows_visible: 100, nrows_total: 100 });
    assert.equal(r.reloads(), 0);
    await c.of('set_filter')[0]!.ok({ view_version: 3, nrows_visible: 7, nrows_total: 100 });
    assert.equal(r.reloads(), 1, 'the header must show the sort');
    r.relay.dispose();
  });

  test('a re-apply continues, and a closed tab stops a sort that a hidden document started', async () => {
    const c = new FakeConn();
    const r = await opened(c);
    r.send({ kind: 'setSort', req: 1, keys: KEYS }, 1);
    await c.of('set_sort')[0]!.ok({ view_version: 2, nrows_visible: 100, nrows_total: 100 });
    const again = r.relay.reopen();
    r.send({ kind: 'ready' }, 2);
    await c.of('open_view')[1]!.ok({ ...VIEW, view_id: 'v2' });
    r.send({ kind: 'ready' }, 3);
    assert.equal(c.of('set_sort')[1]!.aborted, false);
    await c.of('set_sort')[1]!.ok({ view_version: 2, nrows_visible: 100, nrows_total: 100 });
    await again;
    assert.deepEqual(r.relay.applied.keys, KEYS);
    r.send({ kind: 'ready' }, 4);
    r.send({ kind: 'setSort', req: 1, keys: [] }, 4);
    r.send({ kind: 'ready' }, 5);
    r.relay.dispose();
    assert.equal(c.of('set_sort')[2]!.aborted, true);
  });
});
