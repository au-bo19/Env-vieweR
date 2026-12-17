// The fault-injection tests, end to end: a real Julia REPL (hidden console, Windows) that the startup.jl line loads,
// with the hostile values of agents/julia/VarPaneAgent/test/support/Hostile.jl. Each request goes over the socket.
// After that, the REPL must show no error, warning or stack trace, its error state must be clean, the agent must
// never have called the forbidden methods, and the REPL must still operate.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { AgentConnection } from '../src/ipc/connection.ts';
import { CONSOLE_OK, ensureJuliaAgent, findTestJulia, REPO, sleep, spawnJuliaRepl, startServer, type JuliaRepl, type TestServer } from './support/harness.ts';

const HOSTILE = path.join(REPO, 'agents', 'julia', 'VarPaneAgent', 'test', 'support', 'Hostile.jl').replaceAll('\\', '/');
const julia = CONSOLE_OK ? findTestJulia() : undefined;

describe('Julia fault injection in a real REPL', { skip: julia ? false : 'no Julia found (or not Windows)' }, () => {
  let srv: TestServer;
  let repl: JuliaRepl;
  let conn: AgentConnection;
  const codes: Record<string, number> = {};
  const np = (n: string) => [{ name: n }];
  async function call(method: string, params: object): Promise<string> {
    try {
      await conn.request(method as 'list_variables', params as never);
      codes.OK = (codes.OK ?? 0) + 1;
      return 'OK';
    } catch (e) {
      const c = (e as { code?: string }).code ?? 'ERR';
      codes[c] = (codes[c] ?? 0) + 1;
      return c;
    }
  }

  before(async () => {
    srv = await startServer();
    repl = spawnJuliaRepl(srv, julia!, await ensureJuliaAgent(julia!), { name: 'faults', args: ['--threads=2'] });
    conn = await srv.nextSession(60000);
    await conn.request('list_variables', {});
    await repl.waitText('julia>', 60000);
    repl.control(`include("${HOSTILE}"); Hostile.install(); vp_calls0 = copy(Hostile.CALLS);`);
    for (let i = 0; ; i++) {
      const r = await conn.request('list_variables', {}).catch(() => undefined);
      if (r?.result.vars.some((v) => v.name === 'many_bad')) break;
      if (i > 400) throw new Error(`the hostile values never appeared:\n${await repl.screen()}`);
      await sleep(50);
    }
  });
  after(async () => {
    await repl.quit();
    repl.kill();
    await srv.close();
  });

  const names = ['bad_vec', 'hang_vec', 'bad_props', 'bad_dict', 'show_throws', 'show_loops', 'show_spins', 'show_huge', 'show_ok',
    'gen', 'imap', 'ifilter', 'countfrom', 'stateful', 'chan', 'cyc', 'self_list', 'deep', 'many_bad'];
  // The methods that list, children and open must never call. A value preview can call them (it runs the `show` of
  // the value on request, on a different thread), so the previews come after this check.
  const FORBIDDEN = ':size, :length, :getindex, :hang_size, :getproperty, :propertynames, :dict_length, :dict_iterate, :gen, :imap, :ifilter, :channel_put';
  async function replCheck(): Promise<string> {
    repl.control(`println("VP_" * "RESULT ", Base.MainInclude.err === nothing, " ", [k for k in (${FORBIDDEN}) if get(Hostile.CALLS, k, 0) != get(vp_calls0, k, 0)], " ", 6 * 7, " VP_" * "END")`);
    await repl.waitText('VP_END', 20000); // made at run time, so that the typed line cannot match
    await sleep(200);
    return repl.screen();
  }

  test('listing, children and open answer every hostile value, none with INTERNAL, calling no forbidden method', async () => {
    await call('list_variables', {});
    for (const n of names) {
      await call('get_children', { path: np(n), offset: 0, limit: 100 });
      await call('open_view', { path: np(n) });
    }
    for (const bad of [{ path: 'x', offset: 0, limit: 1 }, { path: np('deep'), offset: -1, limit: 1 }, { path: [{ name: 'run(`calc`)' }], offset: 0, limit: 1 }]) {
      await call('get_children', bad);
    }
    await call('get_page', { view_id: 'nope', row_start: 0, row_count: 1, columns: [0] });
    assert.equal(codes.INTERNAL ?? 0, 0, JSON.stringify(codes));
    assert.ok((codes.OK ?? 0) > 15, JSON.stringify(codes));
    const screen = await replCheck();
    assert.match(screen, /VP_RESULT true Symbol\[\] 42 VP_END/, screen);
  });

  test('value previews (user show on another thread) are answered, none with INTERNAL', async () => {
    for (const n of names) await call('get_value_preview', { path: np(n), max_chars: 200 });
    assert.equal(codes.INTERNAL ?? 0, 0, JSON.stringify(codes));
  });

  // Sort, filter and search jobs next to the REPL.
  test('sort and filter: hostile isless never called, Vector{Any} unsupported, PCRE match limit is BAD_REQUEST, a command during a sort, cancel, rebind', async () => {
    repl.control('struct VpEvil; x::Int; end; vp_evil = Threads.Atomic{Int}(0); Base.isless(::VpEvil, ::VpEvil) = (Threads.atomic_add!(vp_evil, 1); error("isless")); ' +
      'vp_t = (x = rand(3_000_000), e = [VpEvil(i % 7) for i in 1:3_000_000], a = Any[isodd(i) ? i : string(i) for i in 1:3_000_000], r = fill("a"^28 * "!", 3_000_000));');
    for (let i = 0; ; i++) {
      const r = await conn.request('list_variables', {}).catch(() => undefined);
      if (r?.result.vars.some((v) => v.name === 'vp_t')) break;
      if (i > 400) throw new Error(`vp_t never appeared:\n${await repl.screen()}`);
      await sleep(50);
    }
    const open = async () => (await conn.request('open_view', { path: np('vp_t') })).result.view_id;
    let vid = await open();
    const key = (col: number, desc = false) => [{ col, desc, nulls_last: true }];
    const sortCode = async (col: number, desc = false) => call('set_sort', { view_id: vid, keys: key(col, desc) });
    assert.equal(await sortCode(1), 'UNSUPPORTED');
    assert.equal(await sortCode(2), 'UNSUPPORTED');
    assert.equal(await call('set_filter', { view_id: vid, filters: [{ col: 1, op: 'is_missing' }] }), 'UNSUPPORTED');
    assert.equal(await call('set_filter', { view_id: vid, filters: [{ col: 3, op: 'regex', text: '(a+)+$' }] }), 'BAD_REQUEST');
    // A command typed while a sort runs: the job stops for it. The two complete.
    const sorting = conn.request('set_sort', { view_id: vid, keys: key(0) } as never);
    await sleep(30);
    repl.control('vp_sum = sum(sqrt, vp_t.x); println("VP_" * "SUM ", vp_sum > 0)');
    await repl.waitText('VP_SUM true', 30000);
    const done = await sorting.then((r) => r.result as { view_version: number }, (e: { code?: string }) => e.code);
    assert.equal(typeof done, 'object', `the sort failed: ${String(done)}`);
    // Cancel a sort during the sort.
    let sortId = 0;
    const cancelled = conn.request('set_sort', { view_id: vid, keys: key(0, true) } as never, { onId: (id) => { sortId = id; } });
    await sleep(5);
    await conn.request('cancel', { id: sortId });
    const c = await cancelled.then(() => 'OK', (e: { code?: string }) => e.code);
    assert.ok(c === 'CANCELLED' || c === 'OK', c);
    // The table gets a new value and is freed while a sort runs: the job sorts its snapshot. The view becomes stale.
    const rebound = conn.request('set_sort', { view_id: vid, keys: key(0, true) } as never);
    repl.control('vp_t = nothing; GC.gc()');
    const rr = await rebound.then(() => 'OK', (e: { code?: string }) => e.code);
    assert.ok(['OK', 'CANCELLED', 'STALE', 'BUSY'].includes(rr!), rr);
    repl.control(`println("VP_" * "EVIL ", vp_evil[], " VP_END2")`);
    await repl.waitText('VP_END2', 20000);
    await sleep(200);
    const screen = await repl.screen();
    assert.match(screen, /VP_EVIL 0 VP_END2/, screen);
    assert.equal(codes.INTERNAL ?? 0, 0, JSON.stringify(codes));
    vid = '';
  });

  test('afterwards the REPL shows nothing, its error state is clean, and it still works', async () => {
    const screen = await replCheck();
    assert.match(screen, /VP_RESULT true .* 42 VP_END/, screen);
    assert.doesNotMatch(screen, /ERROR|Warning|Stacktrace|┌/, `the REPL showed an error:\n${screen}`);
  });
});
