// What the grid shows (header, filter widgets, session state, profiles) agrees with the agent after Cancel, failures and retries.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { ColumnInfo, ErrorCode, Filter, SortKey, ViewChangeResult } from '../../protocol/types.ts';
import type { ColFilter } from '../../webview/grid/core/filterModel.ts';
import { filterKey, ViewController, type ViewApi, type ViewError } from '../../webview/grid/core/viewctl.ts';
import type { SearchSpec } from '../../webview/shared/messages.ts';

const K = (col: number, desc = false): SortKey => ({ col, desc, nulls_last: true });
const F = (text: string): Filter[] => (text ? [{ col: 1, op: 'contains', text }] : []);
const flush = () => new Promise((r) => setImmediate(r));

interface AgentJob { req: number; arg: { keys: SortKey[] } | { filters: Filter[]; search: SearchSpec | undefined }; cancelled: boolean; resolve(r: ViewChangeResult): void; reject(e: ViewError): void }

/** An agent with one view, as protocol/README.md describes it. The test decides when it reads a message and how a job ends. */
class FakeAgent {
  keys: SortKey[] = [];
  filters: Filter[] = [];
  search: SearchSpec | undefined;
  version = 1;
  sent = 0;
  /** Messages on their way to the agent, in order. */
  readonly inbox: (AgentJob | { cancel: number })[] = [];
  job: AgentJob | null = null;

  readonly api: ViewApi = {
    sort: (keys) => this.call({ keys }),
    filter: (filters, search) => this.call({ filters, search }),
    cancel: (req) => { this.inbox.push({ cancel: req }); },
  };

  private call(arg: AgentJob['arg']) {
    const req = ++this.sent;
    const promise = new Promise<ViewChangeResult>((resolve, reject) => this.inbox.push({ req, arg, cancelled: false, resolve, reject }));
    return { req, promise };
  }

  receive(): void {
    const m = this.inbox.shift();
    if (!m) return;
    if ('cancel' in m) {
      if (this.job?.req === m.cancel) this.fail('CANCELLED');
      return;
    }
    if (this.job) this.fail('CANCELLED'); // a new job cancels the running job
    this.job = m;
  }

  finish(): void {
    const j = this.job;
    if (!j) return;
    this.job = null;
    if ('keys' in j.arg) this.keys = j.arg.keys;
    else {
      this.filters = j.arg.filters;
      this.search = j.arg.search;
    }
    j.resolve({ view_version: ++this.version, nrows_visible: 100 - this.filters.length, nrows_total: 100 });
  }

  fail(code: ErrorCode): void {
    const j = this.job;
    this.job = null;
    j?.reject(Object.assign(new Error('The session is busy.'), { code }));
  }

  async settle(): Promise<void> {
    while (this.inbox.length > 0 || this.job) {
      while (this.inbox.length > 0) this.receive();
      await flush();
      this.finish();
      await flush();
    }
  }
}

function setup() {
  const agent = new FakeAgent();
  const boxes = { filters: [] as Filter[], search: undefined as SearchSpec | undefined };
  const ctl = new ViewController(agent.api, {
    onResult: () => {}, onFirstScreen: () => {}, onRevert: () => {}, onChange: () => {},
    onFilterReverted: (filters, search) => Object.assign(boxes, { filters, search }),
  }, { keys: [], filters: [], version: 1, nrowsVisible: 100 }, 100);
  const type = (filters: Filter[], search?: SearchSpec) => {
    Object.assign(boxes, { filters, search });
    ctl.filter(filters, search);
  };
  const boxesKey = () => filterKey(boxes.filters, boxes.search);
  const agrees = (what = '') => {
    assert.equal(ctl.job, null, `${what}: no job`);
    assert.equal(ctl.jobStatus(), null, `${what}: status`);
    assert.deepEqual(ctl.keys, agent.keys, `${what}: header`);
    assert.deepEqual(ctl.applied.keys, agent.keys, `${what}: applied keys`);
    assert.equal(filterKey(ctl.applied.filters, ctl.applied.search), filterKey(agent.filters, agent.search), `${what}: applied filters`);
    assert.equal(ctl.applied.version, agent.version, `${what}: version`);
    assert.equal(ctl.nrowsVisible, 100 - agent.filters.length, `${what}: rows`);
  };
  return { agent, ctl, boxes, type, boxesKey, agrees };
}

describe('the view controller agrees with the agent', () => {
  test('Cancel while a sort waits for a filter: the header and the widgets go back', async () => {
    const { agent, ctl, boxes, type, agrees } = setup();
    type(F('a'));
    ctl.sort([K(0)]);
    ctl.cancel();
    assert.deepEqual(ctl.keys, [], 'immediately');
    agent.receive();
    agent.receive();
    await flush();
    agrees();
    assert.deepEqual(boxes.filters, []);
  });

  test('Cancel while a filter waits for a sort: the same filter goes out when the user enters it again', async () => {
    const { agent, ctl, boxes, type, agrees } = setup();
    ctl.sort([K(0)]);
    type(F('a'));
    ctl.cancel();
    assert.deepEqual(boxes.filters, [], 'the widgets go back');
    type(F('a')); // before the agent confirms the cancel
    await agent.settle();
    agrees();
    assert.deepEqual(agent.filters, F('a'));
    assert.deepEqual(agent.keys, []);
  });

  test('"Sort anyway" while the waiting filter runs: the filter result counts, then the sort goes out', async () => {
    const { agent, ctl, type, agrees } = setup();
    ctl.sort([K(0)]);
    type(F('a'));
    agent.receive();
    agent.fail('TOO_SLOW');
    await flush();
    agent.receive(); // the filter runs now
    ctl.question!.retry();
    assert.deepEqual(ctl.keys, [K(0)]);
    agent.finish();
    await flush();
    assert.deepEqual(ctl.applied.filters, F('a'));
    await agent.settle();
    agrees();
    assert.deepEqual(agent.keys, [K(0)]);
  });

  test('a sort that was complete before its replacement arrived counts when the replacement fails', async () => {
    const { agent, ctl, agrees } = setup();
    ctl.sort([K(0)]);
    agent.receive();
    agent.finish(); // the reply is on its way
    ctl.sort([K(2)]);
    await flush();
    assert.deepEqual(ctl.keys, [K(2)], 'the header shows the running sort');
    agent.receive();
    agent.receive();
    agent.fail('TOO_LARGE');
    await flush();
    agrees();
    assert.deepEqual(ctl.keys, [K(0)]);
  });

  test('a cancelled job that ends with TOO_SLOW does not ask', async () => {
    const { agent, ctl, agrees } = setup();
    ctl.sort([K(0)]);
    agent.receive();
    ctl.cancel();
    agent.fail('TOO_SLOW');
    await flush();
    assert.equal(ctl.question, null);
    agent.receive();
    agrees();
  });

  test('the question about a filter goes away together with the filter in the widgets', async () => {
    for (const how of ['cancel', 'sort', 'clear'] as const) {
      const { agent, ctl, boxes, type, agrees } = setup();
      type(F('a'));
      agent.receive();
      agent.fail('TOO_SLOW');
      await flush();
      assert.ok(ctl.question);
      if (how === 'cancel') ctl.cancel();
      else if (how === 'sort') ctl.sort([K(0)]);
      else type([]);
      assert.equal(ctl.question, null, how);
      assert.deepEqual(boxes.filters, [], how);
      await agent.settle();
      agrees(how);
    }
  });

  test('random sequences of user actions and agent replies', async () => {
    for (let seed = 1; seed <= 1500; seed++) {
      let s = seed * 7919;
      const rnd = (n: number) => {
        s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
        return (s >> 8) % n;
      };
      const { agent, ctl, type, boxesKey, agrees } = setup();
      const log: string[] = [];
      const say = (x: string) => log.push(x);
      /** The last filter failed (not cancelled): its text stays in the widgets, so that the user can correct it. */
      const kept = () => ctl.question !== null || log.includes('filter failed');
      for (let i = 0; i < 14; i++) {
        const a = rnd(11);
        if (a <= 1) { const k = rnd(3); say(`sort ${k}`); ctl.sort(k ? [K(k)] : []); }
        else if (a <= 3) { const t = ['', 'a', 'b'][rnd(3)]!; say(`filter ${t}`); type(F(t)); }
        else if (a === 4) { say('search'); type([], { text: 'x' }); }
        else if (a === 5) { say('cancel'); ctl.cancel(); }
        else if (a === 6 && ctl.question) { say('retry'); ctl.question.retry(); }
        else if (a <= 8) { say('receive'); agent.receive(); }
        else if (a === 9) { say('finish'); agent.finish(); }
        else if (agent.job) {
          const code = (['TOO_SLOW', 'TOO_LARGE', 'BUSY'] as const)[rnd(3)]!;
          say(`fail ${code}`);
          if ('filters' in agent.job.arg) say('filter failed');
          agent.fail(code);
        }
        if (rnd(2)) await flush();
      }
      await flush();
      await agent.settle();
      const what = `seed ${seed}: ${log.join(', ')}`;
      agrees(what);
      if (!kept()) assert.equal(boxesKey(), filterKey(agent.filters, agent.search), `${what}: widgets`);
      // Entering a request again always applies it.
      type(F('again'));
      type(F('a'));
      ctl.sort([K(1)]);
      await agent.settle();
      agrees(`${what}, again`);
      assert.deepEqual(agent.filters, F('a'), what);
      assert.deepEqual(agent.keys, [K(1)], what);
    }
  });
});

describe('the widgets after Cancel', () => {
  const col = (name: string, logical_type: ColumnInfo['logical_type']): ColumnInfo =>
    ({ name, logical_type, type_name: logical_type, nullable: true, sortable: true, filterable: true });
  const COLS = [col('price', 'float64'), col('name', 'string'), col('n', 'int64')];

  test('only the widgets that do not show the filter of the view change', async () => {
    const { revertedWidgets } = await import('../../webview/grid/core/filterRevert.ts');
    const state = new Map<number, ColFilter>([
      [0, { min: '1,000' }], // applied: the text stays as typed
      [1, { text: 'abc', mode: 'starts_with', caseSensitive: true }], // cancelled
      [2, { min: 'nope' }], // does not parse: marked, never sent
    ]);
    assert.deepEqual([...revertedWidgets(COLS, state, [{ col: 0, op: 'range', min: 1000 }])], [[1, { mode: 'starts_with', caseSensitive: true }]]);
    assert.deepEqual([...revertedWidgets(COLS, new Map(), F('x'))], [[1, { text: 'x', mode: 'contains' }]], 'a removed filter comes back');
    assert.deepEqual([...revertedWidgets(COLS, new Map([[1, { text: 'y', caseSensitive: true }]]), F('x'))], [[1, { text: 'x', mode: 'contains' }]]);
  });
});

describe('the session state of the grid', () => {
  test('a refused page shows busy until a page is answered', async () => {
    const { SessionView } = await import('../../webview/grid/core/sessionView.ts');
    const s = new SessionView();
    assert.equal(s.pageRefused(), true);
    assert.equal(s.state, 'busy');
    assert.equal(s.pageRefused(), false, 'no change');
    assert.equal(s.pageAnswered(), true);
    assert.equal(s.state, 'idle');
    s.pageRefused();
    assert.equal(s.report('idle'), true, 'the extension says idle: the grid tries the pages again');
    assert.equal(s.state, 'idle');
  });

  test('a page that loads does not hide a busy state of the extension', async () => {
    const { SessionView } = await import('../../webview/grid/core/sessionView.ts');
    const s = new SessionView();
    s.pageRefused();
    s.report('busy');
    assert.equal(s.pageAnswered(), false);
    assert.equal(s.state, 'busy');
    s.report('idle');
    assert.equal(s.state, 'idle');
    s.report('disconnected');
    s.pageRefused();
    assert.equal(s.report('idle'), false);
    assert.equal(s.state, 'disconnected');
  });
});

describe('the profiles of the filter widgets', () => {
  test('each caller gets the result of the one request; an error allows a new request', async () => {
    const { ProfileCache } = await import('../../webview/grid/core/profiles.ts');
    const p = new ProfileCache<string, Error>();
    const calls: { resolve(v: string): void; reject(e: Error): void }[] = [];
    const load = () => new Promise<string>((resolve, reject) => calls.push({ resolve, reject }));
    const got: string[] = [];
    const then = (name: string) => (e: Error | null) => got.push(`${name}: ${e ? e.message : p.get(3)}`);
    p.need(3, load); // the focus
    p.need(3, load, then('menu'));
    p.need(3, load, then('menu again'));
    assert.equal(calls.length, 1);
    calls[0]!.reject(new Error('busy'));
    await flush();
    assert.deepEqual(got.splice(0), ['menu: busy', 'menu again: busy']);
    p.need(3, load, then('next opening'));
    assert.equal(calls.length, 2, 'a new try');
    calls[1]!.resolve('levels');
    await flush();
    p.need(3, load, then('ready'));
    assert.deepEqual(got, ['next opening: levels', 'ready: levels']);
    assert.equal(calls.length, 2);
  });
});
