// The fuzz tests: a short run with a fixed seed. Long runs with other seeds: `node scripts/fuzz.mjs --minutes 60`.
// VARPANE_FUZZ_N and VARPANE_FUZZ_SEED change the size and the seed.
//
// - Frames: the TypeScript, Python and Julia decoders must agree on the same inputs (test/fuzz/frames.ts).
// - The extension side: validateHello against the schema, and the page decoder (test/fuzz/pages.ts).
// - Request parameters, against the mock and the Python and Julia agents in real REPLs (test/fuzz/params.ts).
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentConnection } from '../src/ipc/connection.ts';
import { failures, juliaRunner, pythonRunner, runFrameFuzz, type Runner } from './fuzz/frameRun.ts';
import { hasLoneSurrogateEscape } from './fuzz/frames.ts';
import { fuzzHello, fuzzPages } from './fuzz/pages.ts';
import { runParamFuzz, type ParamFuzzResult } from './fuzz/params.ts';
import {
  CONSOLE_OK,
  ensureJuliaAgent, findTestJulia, findTestPythons, JL_FIXTURE, sleep, spawnJuliaRepl, spawnMock, spawnPythonRepl, startServer,
  type JuliaRepl, type SpawnedAgent, type TestServer,
} from './support/harness.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const WORK = path.join(REPO, '.cache', 'fuzz');
const N = Number(process.env.VARPANE_FUZZ_N ?? 20_000);
const SEED = Number(process.env.VARPANE_FUZZ_SEED ?? 20261215);
const pythons = findTestPythons();
const julia = findTestJulia();

/** Keeps the findings of a failed run, for the replay and for the report. */
function keep(name: string, findings: unknown[]): string {
  fs.mkdirSync(WORK, { recursive: true });
  const file = path.join(WORK, `findings-${name}-${SEED}.json`);
  fs.writeFileSync(file, JSON.stringify(findings, null, 1));
  return file;
}

function assertNoFindings(name: string, findings: { detail: string }[]): void {
  if (findings.length === 0) return;
  const file = keep(name, findings);
  assert.fail(`${findings.length} findings (seed ${SEED}), kept in ${file}; the first: ${findings[0]!.detail}`);
}

test('hasLoneSurrogateEscape reads escapes in order', () => {
  // Each case is JSON text as it occurs in a frame. String.raw keeps its backslashes.
  for (const [text, lone] of [
    [String.raw`"\uD83D\uDE00"`, false], // a pair
    [String.raw`"\uD83D"`, true], // a high half alone
    [String.raw`"\uDE00"`, true], // a low half alone
    [String.raw`"\uD83Dx\uDE00"`, true], // split by text
    [String.raw`"\uD83D\n"`, true], // followed by a different escape
    [String.raw`"\\uD83D\uDE00"`, true], // a finding of the fuzz test: "\\", then the text uD83D, then a lone low half
    [String.raw`"\\uD83D"`, false], // only text after an escaped backslash
    [String.raw`"\\\uD83D\uDE00"`, false], // an escaped backslash, then a pair
    [String.raw`"\u0041\u2028"`, false],
  ] as const) assert.equal(hasLoneSurrogateEscape(text), lone, text);
});

describe('fuzzing', () => {
  test(`frame decoders: TypeScript, Python and Julia agree on ${N} inputs`, { timeout: 600_000 }, () => {
    const runners: Runner[] = [];
    if (pythons.data) runners.push(pythonRunner(pythons.data, 'Python (data venv)'));
    if (pythons.stdlib) runners.push(pythonRunner(pythons.stdlib, 'Python (oldest)'));
    if (julia) runners.push(juliaRunner(julia.exe));
    assert.ok(runners.length >= 2, 'no Python or Julia to compare with');
    const r = runFrameFuzz(SEED, N, runners, WORK);
    const open: Record<string, number> = {};
    for (const f of r.findings) if (f.kind === 'disagreement' && f.open.length) for (const o of f.open) open[o] = (open[o] ?? 0) + 1;
    console.log(`frames: ${JSON.stringify(r.outcomes)}; slowest ms ${JSON.stringify(r.slowestMs)}; permitted differences ${JSON.stringify(open)}`);
    assertNoFindings('frames', failures(r));
  });

  test(`validateHello never throws and agrees with the schema (${N} hellos)`, () => {
    const r = fuzzHello(SEED, N);
    assert.ok(r.accepted > N / 10 && r.accepted < N, `accepted ${r.accepted} of ${N}: the generator is off`);
    assertNoFindings('hello', r.findings);
  });

  test(`the page decoder decodes or refuses with PageFormatError (${N} pages)`, () => {
    const r = fuzzPages(SEED, N);
    assert.ok(r.decoded > N / 20, `only ${r.decoded} pages decoded: the generator is off`);
    assertNoFindings('pages', r.findings);
  });

  const reportParams = (name: string, r: ParamFuzzResult) => {
    const codes: Record<string, number> = {};
    for (const m of Object.values(r.replies)) for (const [k, v] of Object.entries(m)) codes[k] = (codes[k] ?? 0) + v;
    console.log(`params ${name}: ${r.requests} requests, ${r.envelopes} envelopes; ${JSON.stringify(codes)}; slowest ms ${JSON.stringify(r.slowestMs)}`);
  };

  describe('request parameters', () => {
    let srv: TestServer;
    before(async () => { srv = await startServer(); });
    after(async () => { await srv.close(); });

    test(`the mock agent (${N} requests)`, { timeout: 600_000 }, async () => {
      const agent = spawnMock(srv);
      try {
        const conn = await srv.nextSession(10_000);
        const r = await runParamFuzz(conn, SEED, N);
        reportParams('mock', r);
        assertNoFindings('params-mock', r.findings);
      } finally {
        agent.kill();
      }
    });

    for (const [name, python, preload] of [['stdlib', pythons.stdlib, ''], ['numpy', pythons.data, 'import numpy']] as const) {
      test(`the Python agent in a basic REPL, ${name} (${N} requests); nothing reaches the REPL`, { skip: python ? false : 'no such Python', timeout: 600_000 }, async () => {
        const agent: SpawnedAgent = spawnPythonRepl(srv, python!);
        try {
          const conn: AgentConnection = await srv.nextSession(20_000);
          if (preload) agent.control(preload);
          agent.control('import fixture; fixture.install(globals()); print(\'{"event": "ready"}\')');
          await agent.waitFor('ready', 20_000);
          for (let i = 0; ; i++) {
            try {
              if ((await conn.request('list_variables', {})).result.vars.some((v) => v.name === 'big')) break;
            } catch { /* BUSY while the line runs */ }
            if (i > 400) throw new Error('the fixture never appeared');
            await sleep(25);
          }
          const r = await runParamFuzz(conn, SEED, N);
          reportParams(`Python ${name}`, r);
          await sleep(300);
          // The text that a user would see: the prompts are the only text that is permitted.
          const shown = agent.output.join('\n').replace(/(>>> |\.\.\. )/g, '').trim();
          assert.equal(shown, '', `the REPL showed:\n${shown.slice(0, 2000)}`);
          assertNoFindings(`params-python-${name}`, r.findings);
        } finally {
          agent.control('exit()');
          await Promise.race([agent.exited, sleep(3000)]);
          agent.kill();
        }
      });
    }

    test(`the Julia agent in a real REPL (${N} requests); nothing reaches the REPL`, { skip: julia && CONSOLE_OK ? false : 'no Julia', timeout: 900_000 }, async () => {
      const depot = await ensureJuliaAgent(julia!);
      const repl: JuliaRepl = spawnJuliaRepl(srv, julia!, depot, { name: 'fuzz' });
      let screen = '';
      try {
        const conn = await srv.nextSession(60_000);
        await conn.request('list_variables', {});
        await repl.waitText('julia>', 60_000);
        repl.control(`include(${JSON.stringify(JL_FIXTURE.replaceAll('\\', '/'))}); VarPaneFixture.install()`);
        for (let i = 0; ; i++) {
          try {
            if ((await conn.request('list_variables', {})).result.vars.some((v) => v.name === 'big')) break;
          } catch { /* BUSY while the line runs */ }
          if (i > 600) throw new Error(`the fixture never appeared:\n${await repl.screen()}`);
          await sleep(50);
        }
        const r = await runParamFuzz(conn, SEED, N);
        reportParams('Julia', r);
        if (conn.isClosed) {
          // Keep the text of the console: a crash or a hang of the session is the worst finding.
          r.findings.push({ i: -1, method: '-', params: '', detail: `the console after the drop:\n${(await repl.screen()).slice(-4000)}` });
        }
        assertNoFindings('params-julia', r.findings);
      } finally {
        screen = await repl.quit();
        repl.kill();
      }
      assert.doesNotMatch(screen, /ERROR|Warning|Stacktrace/, `the REPL showed an error:\n${screen}`);
    });
  });
});
