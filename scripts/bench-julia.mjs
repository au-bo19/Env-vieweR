// Benchmarks for the Julia agent (npm run bench:jl:agent):
//   bench/julia_agent.jl    -> bench/results/julia-agent-<date>.json    (30M-row DataFrame, 1,000 variables, hooks)
//   bench/julia-startup.ts  -> bench/results/julia-startup-<date>.json  (first list, load time, cost of the startup line)
// The script uses the scratch environment (npm run jl:env) and a scratch depot. It does not use ~/.julia.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const date = new Date().toISOString().slice(0, 10);
const depot = path.join(root, '.cache', 'julia-depot');
const b = spawnSync('julia', ['--startup-file=no', '-e', 'print(Sys.BINDIR)'], { encoding: 'utf8' }).stdout.trim();
const env = {
  ...process.env,
  JULIA_DEPOT_PATH: [depot, path.join(b, '..', 'local', 'share', 'julia'), path.join(b, '..', 'share', 'julia')].join(path.delimiter),
  JULIA_LOAD_PATH: ['@', path.join(root, 'agents', 'julia'), '@stdlib'].join(path.delimiter),
};
fs.mkdirSync(path.join(root, 'bench', 'results'), { recursive: true });
let failed = false;
const agentOut = path.join(root, 'bench', 'results', `julia-agent-${date}.json`);
console.log('== agent benchmark (builds a 30M × 20 DataFrame: a few GB of RAM)');
let r = spawnSync('julia', ['--startup-file=no', '--threads=auto', `--project=${path.join(depot, 'environments', 'varpane-test')}`,
  path.join(root, 'bench', 'julia_agent.jl'), agentOut], { stdio: 'inherit', env, cwd: root, timeout: 30 * 60 * 1000 });
failed ||= r.status !== 0;
console.log('\n== startup benchmark');
r = spawnSync(process.execPath, [path.join(root, 'bench', 'julia-startup.ts'), path.join(root, 'bench', 'results', `julia-startup-${date}.json`)],
  { stdio: 'inherit', cwd: root, timeout: 30 * 60 * 1000 });
failed ||= r.status !== 0;
process.exit(failed ? 1 : 0);
