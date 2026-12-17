// Session conformance: the shared cases against each agent that is available here.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentConnection } from '../src/ipc/connection.ts';
import type { EventMsg } from '../protocol/types.ts';
import { assertSchema, loadSessionCases, match, runCase, skipFor } from './conformance/session-runner.ts';
import {
  CONSOLE_OK,
  ensureJuliaAgent, findTestJulia, findTestPythons, ijuliaEnvReady, JL_FIXTURE, KernelDriver, kernelEnv, kernelPython, PY_SUPPORT_DIR, sleep,
  spawnJuliaRepl, spawnMock, spawnPythonRepl, startServer, until,
  type JuliaRepl, type SpawnedAgent, type TestServer,
} from './support/harness.ts';
import { juliaSnippet, pythonSnippet } from '../src/jupyter/snippets.ts';

const { fixture, cases } = loadSessionCases();

describe(`session conformance (${fixture}): mock agent`, () => {
  let srv: TestServer;
  let agent: SpawnedAgent;
  let conn: AgentConnection;
  const events: unknown[] = [];

  before(async () => {
    srv = await startServer();
    agent = spawnMock(srv);
    conn = await srv.nextSession();
    conn.onEvent((e) => events.push(e));
  });
  after(async () => {
    agent.kill();
    await srv.close();
  });

  test('hello matches the schema', () => {
    assertSchema('Hello', conn.hello, 'hello');
  });

  for (const c of cases) {
    test(c.name, async () => {
      await runCase(conn, c);
    });
  }

  test('events match the schema', async () => {
    agent.control('run 20');
    await agent.waitFor('idle');
    agent.control('dirty');
    await agent.waitFor('vars_dirty');
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(events.length >= 3, `expected busy, idle and vars_dirty events, got ${events.length}`);
    for (const e of events) assertSchema('EventMsg', e, 'event');
  });
});

// The Python agent, in a real basic REPL that the shim loads, with the standard-v1 fixture
// (agents/python/tests/support/fixture.py). It runs two times: with the standard library only (the oldest
// Python found) and with numpy loaded (the numpy backend of the PageWriter).
const pythons = findTestPythons();
// The Python of the standard-library run has no time-zone database (no tzdata on Windows): the cases that need one do not run.
const pyRuns: [string, string | undefined, string, string[]][] = [
  ['stdlib', pythons.stdlib, '', ['tz']],
  ['numpy', pythons.data, 'import numpy', []],
];
for (const [name, python, preload, missing] of pyRuns) {
  describe(`session conformance (${fixture}): Python agent, ${name}`, { skip: python ? false : 'no such Python found' }, () => {
    let srv: TestServer;
    let agent: SpawnedAgent;
    let conn: AgentConnection;
    const events: EventMsg[] = [];

    before(async () => {
      srv = await startServer();
      agent = spawnPythonRepl(srv, python!);
      conn = await srv.nextSession(20000);
      conn.onEvent((e) => events.push(e));
      if (preload) agent.control(preload);
      agent.control('import fixture; fixture.install(globals()); print(\'{"event": "ready"}\')');
      await agent.waitFor('ready', 20000);
      // The names of the fixture show at the next list when the REPL is back at its prompt.
      for (let i = 0; ; i++) {
        try {
          const { result } = await conn.request('list_variables', {});
          if (result.vars.some((v) => v.name === 'big')) break;
        } catch { /* BUSY while the line runs */ }
        if (i > 200) throw new Error('the fixture never appeared');
        await sleep(25);
      }
    });
    after(async () => {
      agent.control('exit()');
      await Promise.race([agent.exited, sleep(3000)]);
      agent.kill();
      await srv.close();
    });

    test('hello matches the schema', () => {
      assertSchema('Hello', conn.hello, 'hello');
      assert.equal(conn.hello!.language, 'python');
      assert.equal(conn.hello!.kind, 'repl');
      assert.equal(conn.hello!.frontend, 'basic');
    });

    for (const c of cases) {
      test(c.name, { skip: skipFor(c, missing) }, async () => {
        await runCase(conn, c);
      });
    }

    test('events match the schema: idle after each command, busy answered at once', async () => {
      const before = events.filter((e) => e.method === 'idle').length;
      agent.control('x = 1');
      await until(() => events.filter((e) => e.method === 'idle').length > before, 5000, 'an idle event');
      agent.control('import time; time.sleep(0.6)');
      await sleep(150);
      const t0 = performance.now();
      await assert.rejects(conn.request('list_variables', {}), (e: Error & { code?: string }) => e.code === 'BUSY');
      assert.ok(performance.now() - t0 < 100, 'BUSY must come at once');
      await until(() => events.filter((e) => e.method === 'idle').length > before + 1, 5000, 'idle after the sleep');
      const { result } = await conn.request('list_variables', {});
      assert.equal(result.busy, false);
      for (const e of events) assertSchema('EventMsg', e, 'event');
    });
  });
}

// The Julia agent, in a real Julia REPL (a hidden console, test/support/console.py) that the startup.jl line loads
// from a scratch depot, with the standard-v1 fixture (agents/julia/VarPaneAgent/test/support/Fixture.jl): `big`
// and `small` are virtual tables, served through a test-only adapter and the real page encoder of the agent.
const julia = CONSOLE_OK ? findTestJulia() : undefined;
describe(`session conformance (${fixture}): Julia agent`, { skip: julia ? false : 'no Julia found (or not Windows: the console driver is Windows-only)' }, () => {
  let srv: TestServer;
  let repl: JuliaRepl;
  let conn: AgentConnection;
  const events: EventMsg[] = [];

  before(async () => {
    srv = await startServer();
    const depot = await ensureJuliaAgent(julia!);
    repl = spawnJuliaRepl(srv, julia!, depot, { name: 'conformance' });
    conn = await srv.nextSession(60000);
    conn.onEvent((e) => events.push(e));
    // A round trip first, then wait for the prompt: the REPL loses the keys that come before it reads the console.
    await conn.request('list_variables', {});
    await repl.waitText('julia>', 60000);
    repl.control(`include(${JSON.stringify(JL_FIXTURE.replaceAll('\\', '/'))}); VarPaneFixture.install()`);
    for (let i = 0; ; i++) {
      try {
        const { result } = await conn.request('list_variables', {});
        if (result.vars.some((v) => v.name === 'big')) break;
      } catch { /* BUSY while the line runs */ }
      if (i > 400) throw new Error(`the fixture never appeared:\n${await repl.screen()}`);
      await sleep(50);
    }
  });
  after(async () => {
    const screen = await repl.quit();
    assert.doesNotMatch(screen, /ERROR|Warning|Stacktrace/, `the REPL showed an error:\n${screen}`);
    repl.kill();
    await srv.close();
  });

  test('hello matches the schema', () => {
    assertSchema('Hello', conn.hello, 'hello');
    assert.equal(conn.hello!.language, 'julia');
    assert.equal(conn.hello!.kind, 'repl');
    assert.equal(conn.hello!.frontend, 'basic');
  });

  // The depot of the REPL has no TimeZones: a datetime search by date in a zone cannot run (Engine.jl,
  // local_midnight_ms), as with the standard-library Python. The unit tests cover it with TimeZones (test/engine.jl).
  for (const c of cases) {
    test(c.name, { skip: skipFor(c, ['tz']) }, async () => {
      await runCase(conn, c);
    });
  }

  test('events match the schema: idle after each command; BUSY at once while user code yields; late answers after a non-yielding run', async () => {
    const idles = () => events.filter((e) => e.method === 'idle').length;
    const busies = () => events.filter((e) => e.method === 'busy').length;
    let i0 = idles();
    let b0 = busies();
    repl.control('vp_x = 1');
    await until(() => idles() > i0, 10000, 'an idle event');
    assert.ok(busies() > b0, 'a busy event before it');
    // sleep() yields: the io task sees the busy flag and replies with BUSY immediately.
    i0 = idles();
    b0 = busies();
    repl.control('sleep(1.0)');
    await until(() => busies() > b0, 5000, 'busy for the sleep');
    const t0 = performance.now();
    await assert.rejects(conn.request('list_variables', {}), (e: Error & { code?: string }) => e.code === 'BUSY');
    assert.ok(performance.now() - t0 < 150, 'BUSY must come at once');
    await until(() => idles() > i0, 10000, 'idle after the sleep');
    // A loop that does not yield: the REPL thread cannot reply until the loop ends. The io task, on a default
    // thread, can still read the request and reply with BUSY. Else the reply comes late, and it is current.
    i0 = idles();
    b0 = busies();
    repl.control('vp_t = time(); while time() - vp_t < 1.5 end; vp_y = 2');
    await sleep(400);
    const t1 = performance.now();
    const during = await conn.request('list_variables', {}).then((r) => r.result, (e: Error & { code?: string }) => e.code);
    if (during !== 'BUSY') {
      assert.equal(typeof during, 'object', `unexpected answer ${String(during)}`);
      assert.ok(performance.now() - t1 > 500, 'a non-BUSY answer comes only after the loop');
    }
    await until(() => idles() > i0, 10000, 'idle after the loop');
    assert.ok(busies() > b0, 'a busy event for the loop');
    const { result } = await conn.request('list_variables', {});
    assert.equal(result.busy, false);
    assert.ok(result.vars.some((v) => v.name === 'vp_y') || (await conn.request('list_variables', {})).result.vars.some((v) => v.name === 'vp_y'),
      'the listing includes the new variable');
    for (const e of events) assertSchema('EventMsg', e, 'event');
  });
});

// The same cases against real Jupyter kernels: the snippet of the bridge starts the agent, sent in the same way
// as executeCode of the Jupyter extension sends it (test/support/kernel_client.py).
const kpy = kernelPython();
const kernelRuns: ['python' | 'julia', string | false][] = [
  ['python', kpy ? false : 'no .venvs/py314-kernel (npm run py:venvs)'],
  ['julia', !kpy ? 'no .venvs/py314-kernel (npm run py:venvs)' : !julia ? 'no Julia found (or not Windows)' : !ijuliaEnvReady() ? 'no IJulia environment (node scripts/jl-env.mjs --only kernel)' : false],
];
for (const [lang, skip] of kernelRuns) {
  describe(`session conformance (${fixture}): ${lang === 'python' ? 'ipykernel' : 'IJulia'} kernel`, { skip }, () => {
    let srv: TestServer;
    let k: KernelDriver;
    let conn: AgentConnection;
    const events: EventMsg[] = [];
    const link = `file:///c%3A/work/conformance-${lang}.ipynb`;

    before(async () => {
      srv = await startServer();
      k = new KernelDriver(kpy!);
      const extra: Record<string, string> = lang === 'julia' ? { VARPANE_JULIA_DEPOT: await ensureJuliaAgent(julia!) } : {};
      await k.start(lang, kernelEnv(srv, extra), { logName: `conformance-${lang}` });
      // The agent first (the fixtures register test adapters with it), then the fixture, as a user cell.
      const inj = await k.run(lang === 'python' ? pythonSnippet(link) : juliaSnippet(link), true);
      assert.deepEqual(inj.outputs, [], 'the snippet showed output');
      conn = await srv.nextSession(60000);
      conn.onEvent((e) => events.push(e));
      const setup = lang === 'python'
        ? `import sys; sys.path.insert(0, ${JSON.stringify(PY_SUPPORT_DIR)}); import fixture; fixture.install(globals())`
        : `include(${JSON.stringify(JL_FIXTURE.replaceAll('\\', '/'))}); VarPaneFixture.install(); nothing`;
      const r = await k.run(setup, false, 240_000);
      assert.equal(r.status, 'ok', JSON.stringify(r.outputs));
      for (let i = 0; ; i++) {
        try {
          const { result } = await conn.request('list_variables', {});
          if (result.vars.some((v) => v.name === 'big')) break;
        } catch { /* BUSY while the snippet completes */ }
        if (i > 400) throw new Error('the fixture never appeared');
        await sleep(25);
      }
    });
    after(async () => {
      await k?.shutdown();
      await srv?.close();
    });

    test('hello matches the schema', () => {
      assertSchema('Hello', conn.hello, 'hello');
      assert.equal(conn.hello!.language, lang);
      assert.equal(conn.hello!.kind, 'kernel');
      assert.equal(conn.hello!.frontend, lang === 'python' ? 'ipykernel' : 'ijulia');
      assert.equal(conn.hello!.link_id, link);
    });

    // The IJulia environment (varpane-kernel) has no TimeZones, as the depot of the Julia REPL. The Python of the
    // kernel venv has tzdata.
    for (const c of cases) {
      test(c.name, { skip: skipFor(c, lang === 'julia' ? ['tz'] : []) }, async () => {
        await runCase(conn, c);
      });
    }

    test('events match the schema: busy and idle around each cell', async () => {
      const idles = () => events.filter((e) => e.method === 'idle').length;
      const i0 = idles();
      const r = await k.run(lang === 'python' ? 'vp_x = 1' : 'vp_x = 1;', false);
      assert.deepEqual(r.outputs, []);
      await until(() => idles() > i0, 10000, 'an idle event');
      assert.ok(events.some((e) => e.method === 'busy'), 'a busy event');
      const { result } = await conn.request('list_variables', {});
      assert.ok(result.vars.some((v) => v.name === 'vp_x'));
      for (const e of events) assertSchema('EventMsg', e, 'event');
    });
  });
}

describe('matcher', () => {
  test('partial objects, $contains, $type, $absent', () => {
    assert.equal(match({ a: 1 }, { a: 1, b: 2 }), null);
    assert.match(match({ a: 1 }, { a: 2 })!, /expected 1/);
    assert.equal(match({ $contains: [{ n: 'x' }] }, [{ n: 'y' }, { n: 'x', k: 1 }]), null);
    assert.notEqual(match({ $contains: [{ n: 'z' }] }, [{ n: 'y' }]), null);
    assert.equal(match({ $type: 'integer' }, 3), null);
    assert.notEqual(match({ $type: 'integer' }, 3.5), null);
    assert.equal(match({ d: { $absent: true } }, { e: 1 }), null);
    assert.notEqual(match({ d: { $absent: true } }, { d: 1 }), null);
    assert.notEqual(match([1, 2], [1, 2, 3]), null);
  });
});
