// Startup benchmarks for Julia, on Windows (console driver):
// - the first list after the REPL starts, precompiled: a real `julia -i` loads the agent through the startup line in a
//   scratch depot. Process start -> hello -> first list_variables answer, and the time until the prompt shows (10
//   runs).
// - the agent's load time (bootstrap: from the line to the return of start()), from the agent's log.
// - the cost of the startup line when VARPANE_IPC is not set: `julia -e 0` with and without the line (25 runs each).
// Usage: node bench/julia-startup.ts [out.json]   (scripts/bench-julia.mjs runs it)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureJuliaAgent, findTestJulia, JL_SCRATCH, spawnJuliaRepl, startServer } from '../test/support/harness.ts';
import { bundledDepots } from '../src/julia/precompile.ts';
import { STARTUP_LINE } from '../src/julia/startupFile.ts';

const out = process.argv[2] ?? path.join('bench', 'results', `julia-startup-${new Date().toISOString().slice(0, 10)}.json`);
const j = findTestJulia();
if (!j) throw new Error('no Julia');
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const res: Record<string, unknown> = { julia: j.version, date: new Date().toISOString() };

// ---- the startup line without VARPANE_IPC ----
const withLine = path.join(JL_SCRATCH, 'startup-cost-with');
const without = path.join(JL_SCRATCH, 'startup-cost-without');
for (const [d, text] of [[withLine, STARTUP_LINE + '\n'], [without, '']] as const) {
  fs.mkdirSync(path.join(d, 'config'), { recursive: true });
  fs.writeFileSync(path.join(d, 'config', 'startup.jl'), text);
}
const env = { ...process.env };
delete env.VARPANE_IPC;
const startMs = (depot: string) => {
  const t0 = performance.now();
  const r = spawnSync(j.exe, ['--startup-file=yes', '--history-file=no', '-e', '0'], {
    env: { ...env, JULIA_DEPOT_PATH: [depot, ...bundledDepots(j.bindir)].join(path.delimiter) },
  });
  if (r.status !== 0) throw new Error(String(r.stderr));
  return performance.now() - t0;
};
startMs(withLine); startMs(without);
const a: number[] = [];
const b: number[] = [];
for (let i = 0; i < 25; i++) {
  a.push(startMs(withLine));
  b.push(startMs(without));
}
res.startupLineInactive = { withLineMedianMs: median(a), withoutMedianMs: median(b), costMs: median(a) - median(b), runs: 25 };
console.log('startup line, inactive:', res.startupLineInactive);

// ---- the first list after the REPL starts, and the agent's load time ----
const depot = await ensureJuliaAgent(j);
const runs: Record<string, number | null>[] = [];
for (let i = 0; i < 10; i++) {
  const srv = await startServer();
  const t0 = performance.now();
  const repl = spawnJuliaRepl(srv, j, depot, { name: 'startup-bench' });
  const conn = await srv.nextSession(60000);
  const tHello = performance.now() - t0;
  await conn.request('list_variables', {});
  const tList = performance.now() - t0;
  await repl.waitText('julia>', 30000);
  const tPrompt = performance.now() - t0;
  let loadMs: number | null = null;
  try {
    const log = fs.readFileSync(path.join(os.tmpdir(), 'varpane-test-logs', `julia-${conn.hello!.pid}.log`), 'utf8');
    loadMs = Number(/started on Julia \S+ in ([\d.]+) ms/.exec(log)?.[1] ?? NaN);
  } catch { /* no log */ }
  runs.push({ helloMs: tHello, firstListingMs: tList, promptShownMs: tPrompt, agentLoadMs: loadMs });
  await repl.quit();
  repl.kill();
  await srv.close();
}
const col = (k: string) => runs.map((r) => r[k]!).filter((x) => x !== null && !Number.isNaN(x)) as number[];
res.replStart = {
  runs,
  helloMedianMs: median(col('helloMs')), firstListingMedianMs: median(col('firstListingMs')),
  promptShownMedianMs: median(col('promptShownMs')), agentLoadMedianMs: median(col('agentLoadMs')),
  targets: { firstListingMs: 1000, agentLoadMs: 300 },
};
console.log('REPL start:', { ...(res.replStart as object), runs: undefined });
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(res, null, 1) + '\n');
console.log(`wrote ${out}`);
