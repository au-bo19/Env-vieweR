// Kernel fault injection, Julia part: real IJulia kernels from the scratch environment
// (.cache/julia-depot/environments/varpane-kernel), operated by test/support/kernel_client.py in the same way as
// executeCode of the Jupyter extension operates them, against the real IPC server and session registry.
// The Python part is agents/python/tests/test_kernel_faults.py.
//
// The test measures "No output" on IOPub: no stream, display_data, execute_result or error message for a request
// that Env vieweR caused (the snippet), only their own outputs in user cells, and no output without a parent request.
// When VARPANE_KERNEL_FAULTS_OUT_JL is set, the counts go to it (JSON).
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentConnection } from '../src/ipc/connection.ts';
import { bundledDepots } from '../src/julia/precompile.ts';
import { enableStartup } from '../src/julia/startupFile.ts';
import { juliaSnippet } from '../src/jupyter/snippets.ts';
import { SessionRegistry, type SessionChange } from '../src/sessions/registry.ts';
import { sessionLabel } from '../src/sessions/labels.ts';
import type { EventMsg } from '../protocol/types.ts';
import {
  CONSOLE_OK,
  ensureJuliaAgent, findTestJulia, ijuliaEnvReady, JL_FIXTURE, JL_SCRATCH, KernelDriver, kernelEnv, kernelPython, REPO, sleep, startServer, stdoutOf,
  testLogger, until, type KernelRun, type TestServer,
} from './support/harness.ts';

const kpy = kernelPython();
const julia = CONSOLE_OK ? findTestJulia() : undefined;
const skip = !kpy ? 'no .venvs/py314-kernel (npm run py:venvs)' : !julia ? 'no Julia found (or not Windows)'
  : !ijuliaEnvReady() ? 'no IJulia environment (node scripts/jl-env.mjs --only kernel)' : false;
const HOSTILE = path.join(REPO, 'agents', 'julia', 'VarPaneAgent', 'test', 'support', 'Hostile.jl').replaceAll('\\', '/');
const LINK = 'file:///c%3A/work/model.ipynb';
const RESULTS = { lang: 'julia', cases: 0, injections: 0, varpane_iopub_outputs: 0, unexpected_cell_outputs: 0, orphan_outputs: 0, requests: 0 };

const outputs = (r: KernelRun) => r.outputs.map((o) => o[0]);

async function inject(k: KernelDriver, link = LINK): Promise<KernelRun> {
  const r = await k.run(juliaSnippet(link), true);
  RESULTS.injections++;
  RESULTS.varpane_iopub_outputs += r.outputs.length;
  assert.deepEqual(r.outputs, [], `the snippet showed output: ${JSON.stringify(r.outputs)}`);
  assert.equal(r.status, 'ok');
  return r;
}

async function cell(k: KernelDriver, code: string, expect?: string[]): Promise<KernelRun> {
  const r = await k.run(code, false, 240_000);
  if (expect) {
    if (JSON.stringify(outputs(r)) !== JSON.stringify(expect)) RESULTS.unexpected_cell_outputs++;
    assert.deepEqual(outputs(r), expect, `cell ${code.slice(0, 50)} showed ${JSON.stringify(r.outputs)}`);
  }
  return r;
}

/** Evaluates `expr` (a silent request of the test, not of Env vieweR: it does not count as a cell). */
async function probe(k: KernelDriver, expr: string): Promise<string> {
  const r = await k.run(`println("VPOUT ", ${expr}); nothing`, true, 120_000, true);
  const t = stdoutOf(r);
  assert.match(t, /VPOUT /, JSON.stringify(r));
  return t.split('VPOUT ')[1]!.trim();
}

async function noSession(srv: TestServer, ms: number): Promise<void> {
  const c = await srv.nextSession(ms).catch(() => undefined);
  assert.equal(c, undefined, `an unexpected session connected: ${JSON.stringify(c?.hello)}`);
}

async function kernel(srv: TestServer, depot: string, extra: Record<string, string> = {}, name = 'faults'): Promise<KernelDriver> {
  const k = new KernelDriver(kpy!);
  await k.start('julia', kernelEnv(srv, { VARPANE_JULIA_DEPOT: depot, ...extra }), { logName: `jl-${name}` });
  return k;
}

async function req(conn: AgentConnection, method: string, params: object): Promise<string> {
  RESULTS.requests++;
  try {
    await conn.request(method as 'list_variables', params as never);
    return 'OK';
  } catch (e) {
    return (e as { code?: string }).code ?? 'ERR';
  }
}

async function waitListed(conn: AgentConnection, name: string, ms = 20000): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    const r = await conn.request('list_variables', {}).catch(() => undefined);
    if (r?.result.vars.some((v) => v.name === name)) return;
    if (Date.now() - t0 > ms) throw new Error(`${name} was never listed`);
    await sleep(50);
  }
}

describe('Julia kernel fault injection (IJulia)', { skip }, () => {
  let srv: TestServer;
  let depot: string;
  let reg: SessionRegistry;
  const changes: SessionChange[] = [];

  before(async () => {
    depot = await ensureJuliaAgent(julia!);
    srv = await startServer();
    reg = new SessionRegistry({ logger: testLogger, graceMs: 30_000, autoRefresh: false, labeler: (h, l) => sessionLabel(h, l) });
    reg.onDidChange((c) => changes.push(c));
  });
  after(async () => {
    reg?.dispose();
    await srv?.close();
    const out = process.env.VARPANE_KERNEL_FAULTS_OUT_JL;
    if (out) fs.writeFileSync(out, JSON.stringify(RESULTS));
  });

  test('injection is silent, idempotent, restores the execution count, and keeps Main and In/Out as they were', async () => {
    RESULTS.cases++;
    const k = await kernel(srv, depot);
    try {
      const c1 = await cell(k, 'x = 1', ['execute_result']);
      const c2 = await cell(k, 'y = x + 1;', []);
      const q = 'repr((IJulia.n, sort(collect(keys(IJulia.In))), sort(collect(keys(IJulia.Out))), sort([n for n in names(Main) if !startswith(string(n), "#")])))';
      const before0 = await probe(k, q);
      await inject(k);
      const conn = await srv.nextSession(60000);
      assert.equal(conn.hello!.kind, 'kernel');
      assert.equal(conn.hello!.frontend, 'ijulia');
      assert.equal(conn.hello!.link_id, LINK);
      assert.match(conn.hello!.label, /^Julia \d+\.\d+$/);
      assert.equal(await probe(k, q), before0, 'the injection changed the execution count, In, Out or Main');
      await inject(k); // a second injection: the same agent
      await noSession(srv, 1500);
      assert.equal(conn.isClosed, false);
      const c3 = await cell(k, 'z = 3;', []);
      assert.deepEqual([c1.execution_count, c2.execution_count, c3.execution_count], [1, 2, 3], 'execution counts have a gap');
      // The names of IJulia (In, Out, ans, clear_history, IJulia) are not in the list.
      const { result } = await conn.request('list_variables', {});
      assert.deepEqual(result.vars.map((v) => v.name).sort(), ['x', 'y', 'z']);
    } finally {
      await k.shutdown();
    }
  });

  test('dormant: without VARPANE_*, with a wrong agent folder, and with the agent not precompiled', async () => {
    RESULTS.cases++;
    const empty = path.join(JL_SCRATCH, 'empty-varpane-depot');
    fs.mkdirSync(empty, { recursive: true });
    // Not precompiled: a copy of the agents folder (a source path for which no depot has a compile cache. The test
    // suite of the agent compiles the original into the scratch depot that the kernel uses).
    const copy = path.join(REPO, '.cache', 'agents-uncompiled');
    fs.rmSync(copy, { recursive: true, force: true });
    fs.cpSync(path.join(REPO, 'agents', 'julia'), path.join(copy, 'julia'), { recursive: true });
    for (const [name, extra] of [
      ['noenv', { VARPANE_IPC: '', VARPANE_TOKEN: '' }],
      ['wrongdir', { VARPANE_AGENT_DIR: path.join(REPO, '.cache', 'no-such-agents') }],
      ['notprecompiled', { VARPANE_AGENT_DIR: copy, VARPANE_JULIA_DEPOT: empty }],
    ] as [string, Record<string, string>][]) {
      const k = await kernel(srv, depot, extra, name);
      try {
        await cell(k, 'a = 1;', []);
        await inject(k);
        await noSession(srv, 2000);
        const r = await cell(k, 'b = 2;', []);
        // kernel.jl puts the count back each time it runs. Without VARPANE_IPC or the folder, it never runs.
        if (name === 'notprecompiled') assert.equal(r.execution_count, 2, 'count restored when kernel.jl ran');
      } finally {
        await k.shutdown();
      }
    }
  });

  test('the Enable line in startup.jl stays dormant in a kernel until the snippet, which connects as kind kernel', async () => {
    RESULTS.cases++;
    const userDepot = path.join(JL_SCRATCH, 'user-depot-kernel');
    fs.rmSync(path.join(userDepot, 'config'), { recursive: true, force: true });
    enableStartup(path.join(userDepot, 'config', 'startup.jl'));
    const depots = [userDepot, path.join(REPO, '.cache', 'julia-depot'), ...bundledDepots(julia!.bindir)].join(path.delimiter);
    const k = await kernel(srv, depot, { JULIA_DEPOT_PATH: depots }, 'startup');
    try {
      await cell(k, 'a = 1;', []);
      await noSession(srv, 3000);
      await inject(k);
      const conn = await srv.nextSession(60000);
      assert.equal(conn.hello!.kind, 'kernel');
      assert.equal(conn.hello!.link_id, LINK);
      await noSession(srv, 1000);
    } finally {
      await k.shutdown();
    }
  });

  test('busy: BUSY at once during a yielding cell; no reply during a non-yielding one (counts as busy); answers after', async () => {
    RESULTS.cases++;
    const k = await kernel(srv, depot);
    try {
      await inject(k);
      const conn = await srv.nextSession(60000);
      await conn.request('list_variables', {});
      const yielding = k.run('sleep(1.5); slept = 1;', false);
      await sleep(400);
      const t0 = performance.now();
      assert.equal(await req(conn, 'list_variables', {}), 'BUSY');
      assert.ok(performance.now() - t0 < 150, 'BUSY must come at once while the cell yields');
      assert.deepEqual(outputs(await yielding), []);
      await waitListed(conn, 'slept');
      let unresponsive = 0;
      conn.onUnresponsive(() => unresponsive++);
      const spin = k.run('vp_t = time(); while time() - vp_t < 1.5 end; spun = 1;', false);
      await sleep(400);
      const pending = conn.request('list_variables', {}).then(() => 'OK', (e: { code?: string }) => e.code ?? 'ERR');
      await sleep(600);
      assert.ok(unresponsive > 0, 'no reply within 250 ms while the cell spins: the session counts as busy');
      assert.deepEqual(outputs(await spin), []);
      assert.ok(['OK', 'BUSY'].includes(await pending));
      await waitListed(conn, 'spun');
    } finally {
      await k.shutdown();
    }
  });

  test('hostile values, every request: no INTERNAL, no forbidden method, clean error state; a failing cell; logs never in a cell', async () => {
    RESULTS.cases++;
    const k = await kernel(srv, depot);
    try {
      await inject(k);
      const conn = await srv.nextSession(60000);
      await cell(k, `include("${HOSTILE}"); Hostile.install(); vp_calls0 = copy(Hostile.CALLS); nothing`, []);
      await waitListed(conn, 'many_bad');
      const codes: Record<string, number> = {};
      const count = (c: string) => { codes[c] = (codes[c] ?? 0) + 1; };
      count(await req(conn, 'list_variables', {}));
      const names = ['bad_vec', 'hang_vec', 'bad_props', 'bad_dict', 'show_throws', 'show_loops', 'show_spins', 'show_huge', 'show_ok',
        'gen', 'imap', 'ifilter', 'countfrom', 'stateful', 'chan', 'cyc', 'self_list', 'deep', 'many_bad'];
      for (const n of names) {
        count(await req(conn, 'get_children', { path: [{ name: n }], offset: 0, limit: 100 }));
        count(await req(conn, 'open_view', { path: [{ name: n }] }));
      }
      const FORBIDDEN = ':size, :length, :getindex, :hang_size, :getproperty, :propertynames, :dict_length, :dict_iterate, :gen, :imap, :ifilter, :channel_put';
      const forbidden = await probe(k, `repr([kk for kk in (${FORBIDDEN}) if get(Hostile.CALLS, kk, 0) != get(vp_calls0, kk, 0)])`);
      for (const n of names) count(await req(conn, 'get_value_preview', { path: [{ name: n }], max_chars: 200 }));
      assert.equal(codes.INTERNAL ?? 0, 0, JSON.stringify(codes));
      assert.equal(forbidden, 'Symbol[]', 'listing, children and open called a forbidden method');
      assert.equal(await probe(k, 'Base.MainInclude.err === nothing'), 'true', 'the agent left an error state');
      // A failed user cell: its own error, and the agent still gives lists after it.
      const bad = await cell(k, 'error("boom")', ['error']);
      assert.equal(bad.status, 'error');
      await cell(k, 'after_error = 1;', []);
      await waitListed(conn, 'after_error');
      const io = await k.iopub();
      RESULTS.orphan_outputs += io.orphans.length;
      assert.deepEqual(io.orphans, [], 'output without a parent request (an agent task wrote to stdout or stderr)');
      // Hooks never raise an exception into a cell: break the queues of the agent, then run cells.
      await k.run('let VA = Base.loaded_modules[Base.PkgId(Base.UUID("370917b8-0573-44bd-a6dc-d8fdacce4469"), "VarPaneAgent")]; a = VA.AGENT[]; close(a.q); close(a.events); end; nothing', true);
      for (const c of ['p = 1;', 'error("again")', 'q = 2;']) {
        const r = await cell(k, c);
        assert.doesNotMatch(JSON.stringify(r.iopub), /InvalidStateException|Channel is closed|Env vieweR/, 'a hook error reached a cell');
      }
    } finally {
      await k.shutdown();
    }
  });

  test('disconnect mid-page: the agent reconnects; cells keep running silently', async () => {
    RESULTS.cases++;
    const k = await kernel(srv, depot);
    try {
      await inject(k);
      const conn = await srv.nextSession(60000);
      await cell(k, `include(${JSON.stringify(JL_FIXTURE.replaceAll('\\', '/'))}); VarPaneFixture.install(); nothing`, []);
      await waitListed(conn, 'big');
      const { result: v } = await conn.request('open_view', { path: [{ name: 'big' }] });
      const page = conn.request('get_page', { view_id: v.view_id, row_start: 0, row_count: 10000, columns: Array.from({ length: v.ncols }, (_, i) => i) }).catch(() => undefined);
      await sleep(20);
      conn.close('test drops the socket');
      await page;
      const c2 = await srv.nextSession(30000);
      assert.equal(c2.hello!.link_id, LINK);
      assert.equal(await req(c2, 'get_page', { view_id: v.view_id, row_start: 0, row_count: 1, columns: [0] }), 'NOT_FOUND');
      for (let i = 0; i < 3; i++) await cell(k, `c${i} = ${i};`, []);
      await waitListed(c2, 'c2');
    } finally {
      await k.shutdown();
    }
  });

  test('restart: the new process gets the agent again on re-injection; the registry sees a restart with the same label', async () => {
    RESULTS.cases++;
    // Its own server: each session here goes to the registry, none to the shared queue.
    const rsrv = await startServer();
    const k = await kernel(rsrv, depot);
    const sub = rsrv.server.onSession((c) => reg.add(c));
    try {
      await inject(k);
      await until(() => !!reg.byLink(LINK), 60000, 'the first session');
      const s1 = reg.byLink(LINK)!;
      assert.equal(s1.label, 'model.ipynb · ' + s1.hello.label);
      await cell(k, 'before = 1;', []);
      changes.length = 0;
      await k.restart();
      await until(() => reg.get(s1.id)?.state === 'disconnected', 20000, 'the old session disconnected');
      await cell(k, 'after = 2;', []);
      await inject(k);
      await until(() => changes.some((c) => c.kind === 'restarted'), 60000, 'a restarted change');
      const r = changes.find((c) => c.kind === 'restarted')!;
      assert.equal(r.from!.id, s1.id);
      assert.equal(r.session.label, s1.label, 'the restarted kernel keeps its label');
      assert.notEqual(r.session.hello.pid, s1.hello.pid);
      assert.equal(reg.get(s1.id), undefined, 'the old record is removed at once');
      assert.ok(!changes.some((c) => c.kind === 'added' || c.kind === 'removed'), 'a restart is not added + removed');
      await waitListed(r.session.conn, 'after');
    } finally {
      sub.dispose();
      await k.shutdown();
      await rsrv.close();
    }
  });

  test('interrupt during a cell: the cell gets InterruptException; the agent keeps working', async () => {
    RESULTS.cases++;
    const k = await kernel(srv, depot);
    try {
      await inject(k);
      const conn = await srv.nextSession(60000);
      const events: EventMsg[] = [];
      conn.onEvent((e) => events.push(e));
      const long = k.run('sleep(10)', false);
      long.catch(() => undefined); // awaited below. A failed assertion before that must not leave it unhandled
      await sleep(600);
      assert.equal(await req(conn, 'list_variables', {}), 'BUSY');
      await k.interrupt();
      const r = await long;
      assert.equal(r.status, 'error');
      // IJulia runs cells through include_string: the InterruptException arrives in a LoadError.
      assert.match(`${r.ename} ${r.evalue}`, /InterruptException/);
      await until(() => events.some((e) => e.method === 'idle'), 10000, 'idle after the interrupted cell');
      await cell(k, 'survived = 1;', []);
      await waitListed(conn, 'survived');
    } finally {
      await k.shutdown();
    }
  });
});
