// Long fuzz runs: each target for --minutes, with new seeds until the time is over. `npm test` runs a
// short version with fixed seeds (test/fuzz.test.ts).
//
//   node scripts/fuzz.mjs [--minutes 60] [--target all|frames|hello|pages|mock|python|julia] [--seed N]
//
// Writes bench/results/fuzz-<date>-<target>-<minutes>min.json: the inputs for each target, the findings (with seeds, to run them again), the times.
// The load is low: one or two cores and much less than 1 GB. But do not run it at the same time as a 30M-row run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const repo = path.resolve(import.meta.dirname, '..');
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const minutes = Number(arg('minutes', '60'));
const target = arg('target', 'all');
let seed = Number(arg('seed', String(Date.now() % 1_000_000_000)));
const want = (t) => target === 'all' || target === t;

const { runFrameFuzz, failures, pythonRunner, juliaRunner } = await import('../test/fuzz/frameRun.ts');
const { fuzzHello, fuzzPages } = await import('../test/fuzz/pages.ts');
const { runParamFuzz } = await import('../test/fuzz/params.ts');
const h = await import('../test/support/harness.ts');

const work = path.join(repo, '.cache', 'fuzz');
const out = { startedAt: new Date().toISOString(), machine: `${os.cpus().length} CPUs, ${Math.round(os.totalmem() / 2 ** 30)} GB`, node: process.version, minutesPerTarget: minutes, targets: {} };
// The name contains the target and the minutes, thus a short run does not overwrite a long run of the same day.
const resultFile = path.join(repo, 'bench', 'results', `fuzz-${out.startedAt.slice(0, 10)}-${target}-${minutes}min.json`);
fs.mkdirSync(path.dirname(resultFile), { recursive: true });
const save = () => fs.writeFileSync(resultFile, JSON.stringify(out, null, 1) + '\n');

/** Runs `step(seed)` with new seeds until the time of the target is over. step returns { inputs, findings, extra? }. */
async function until(name, step) {
  const t = { inputs: 0, seeds: [], findings: [], open: {}, ms: 0 };
  out.targets[name] = t;
  const end = Date.now() + minutes * 60_000;
  const t0 = Date.now();
  while (Date.now() < end) {
    const s = seed++;
    const r = await step(s);
    t.inputs += r.inputs;
    t.seeds.push(s);
    for (const f of r.findings) t.findings.push({ seed: s, ...f });
    for (const [k, v] of Object.entries(r.open ?? {})) t.open[k] = (t.open[k] ?? 0) + v;
    if (r.extra) t.last = r.extra;
    t.ms = Date.now() - t0;
    save();
    console.log(`${name}: seed ${s}, ${t.inputs} inputs, ${t.findings.length} findings, ${Math.round(t.ms / 1000)} s`);
    if (t.findings.length > 200) break; // sufficient to examine
  }
}

const pythons = h.findTestPythons();
const julia = h.findTestJulia();

if (want('frames')) {
  const runners = [];
  if (pythons.data) runners.push(pythonRunner(pythons.data, 'Python (data venv)'));
  if (pythons.stdlib) runners.push(pythonRunner(pythons.stdlib, 'Python (oldest)'));
  if (julia) runners.push(juliaRunner(julia.exe));
  await until('frames', (s) => {
    const r = runFrameFuzz(s, 20_000, runners, work);
    const open = {};
    for (const f of r.findings) if (f.kind === 'disagreement') for (const o of f.open) open[o] = (open[o] ?? 0) + 1;
    return { inputs: r.inputs, findings: failures(r), open, extra: { outcomes: r.outcomes, slowestMs: r.slowestMs } };
  });
}
if (want('hello')) await until('hello', (s) => { const r = fuzzHello(s, 50_000); return { inputs: r.checked, findings: r.findings }; });
if (want('pages')) await until('pages', (s) => { const r = fuzzPages(s, 20_000); return { inputs: r.checked, findings: r.findings, extra: { decoded: r.decoded, slowestMs: r.slowestMs } }; });

/** Fuzzes the parameters against one agent that stays alive for all seeds. A new agent starts when the agent stops or disconnects. */
async function paramTarget(name, start) {
  const srv = await h.startServer();
  let s = null;
  try {
    await until(name, async (sd) => {
      if (!s || s.conn.isClosed) {
        s?.stop();
        s = await start(srv);
      }
      const r = await runParamFuzz(s.conn, sd, 20_000);
      const shown = s.shown?.() ?? '';
      if (shown) r.findings.push({ i: -1, method: '-', params: '', detail: `the REPL showed: ${shown.slice(0, 2000)}` });
      return { inputs: r.requests, findings: r.findings, extra: { replies: r.replies, slowestMs: r.slowestMs, slow: r.slow.slice(0, 20) } };
    });
  } finally {
    s?.stop();
    await srv.close();
  }
}

if (want('mock')) {
  await paramTarget('params-mock', async (srv) => {
    const a = h.spawnMock(srv);
    return { conn: await srv.nextSession(10_000), stop: () => a.kill() };
  });
}
if (want('python')) {
  for (const [name, py, preload] of [['params-python-stdlib', pythons.stdlib, ''], ['params-python-numpy', pythons.data, 'import numpy']]) {
    if (!py) continue;
    await paramTarget(name, async (srv) => {
      const a = h.spawnPythonRepl(srv, py);
      const conn = await srv.nextSession(20_000);
      if (preload) a.control(preload);
      a.control('import fixture; fixture.install(globals()); print(\'{"event": "ready"}\')');
      await a.waitFor('ready', 20_000);
      for (let i = 0; i < 400; i++) {
        try {
          if ((await conn.request('list_variables', {})).result.vars.some((v) => v.name === 'big')) break;
        } catch { /* busy */ }
        await h.sleep(25);
      }
      let seen = 0;
      return {
        conn,
        stop: () => a.kill(),
        shown: () => {
          const text = a.output.slice(seen).join('\n').replace(/(>>> |\.\.\. )/g, '').trim();
          seen = a.output.length;
          return text;
        },
      };
    });
  }
}
if (want('julia') && julia && process.platform === 'win32') {
  await paramTarget('params-julia', async (srv) => {
    const depot = await h.ensureJuliaAgent(julia);
    const repl = h.spawnJuliaRepl(srv, julia, depot, { name: 'fuzz-long' });
    const conn = await srv.nextSession(60_000);
    await conn.request('list_variables', {});
    await repl.waitText('julia>', 60_000);
    repl.control(`include(${JSON.stringify(h.JL_FIXTURE.replaceAll('\\', '/'))}); VarPaneFixture.install()`);
    for (let i = 0; i < 600; i++) {
      try {
        if ((await conn.request('list_variables', {})).result.vars.some((v) => v.name === 'big')) break;
      } catch { /* busy */ }
      await h.sleep(50);
    }
    return { conn, stop: () => { void repl.quit().finally(() => repl.kill()); } };
  });
}

out.endedAt = new Date().toISOString();
save();
const total = Object.values(out.targets).reduce((a, t) => a + t.findings.length, 0);
console.log(`wrote ${path.relative(repo, resultFile)}; ${total} findings`);
process.exit(total ? 1 : 0);
