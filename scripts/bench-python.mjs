// npm run bench:agent: measurements on the agent side, written to bench/results/.
//   python-agent-<date>.json   30M-row tables: open_view and first page (pandas 3, polars 2, pyarrow in
//                              .venvs/py314-new; pandas 2 and polars 1 in .venvs/py310-old); 1,000 variables
//   python-shim-<date>.json    the cost of the inactive shim for each Python start, the agent import, the hook cost
//   python-faults-<date>.json  the counts of the fault-injection suite, on each Python and venv
// Usage: node scripts/bench-python.mjs [--rows N] [--skip agent,shim,faults]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const rows = opt('rows') ?? '30000000';
const skip = new Set((opt('skip') ?? '').split(',').filter(Boolean));
const date = new Date().toISOString().slice(0, 10);
const out = (name) => path.join(root, 'bench', 'results', `python-${name}-${date}.json`);
const exe = process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python'];
const venv = (n) => { const p = path.join(root, '.venvs', n, ...exe); return fs.existsSync(p) ? p : undefined; };
const run = (cmd, args, env = {}) => {
  console.log(`$ ${path.basename(cmd)} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env }, timeout: 60 * 60 * 1000 });
  return r.status === 0;
};
fs.mkdirSync(path.join(root, 'bench', 'results'), { recursive: true });
let ok = true;

if (!skip.has('agent')) {
  const parts = [];
  for (const [name, only] of [['py314-new', 'pandas_str_pyarrow,pandas_str_python,polars,pyarrow,listing'], ['py310-old', 'pandas_str_pyarrow,pandas_str_python,polars,pyarrow']]) {
    const py = venv(name);
    if (!py) {
      console.warn(`skipping ${name}: run node scripts/py-venvs.mjs`);
      continue;
    }
    const tmp = path.join(os.tmpdir(), `varpane-agent-${name}.json`);
    ok = run(py, [path.join('bench', 'python_agent.py'), '--rows', rows, '--only', only, '--out', tmp]) && ok;
    if (fs.existsSync(tmp)) parts.push({ venv: name, ...JSON.parse(fs.readFileSync(tmp, 'utf8')) });
  }
  fs.writeFileSync(out('agent'), JSON.stringify({ rows: Number(rows), runs: parts }, null, 1) + '\n');
  console.log(`wrote ${path.relative(root, out('agent'))}`);
}

if (!skip.has('shim')) {
  ok = run(process.platform === 'win32' ? 'python' : 'python3', [path.join('bench', 'python_shim.py'), '--runs', '48', '--out', out('shim')]) && ok;
}

if (!skip.has('faults')) {
  // The fault suite on each interpreter that test-python.mjs finds. Each run writes its counts.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'varpane-faults-'));
  const pys = [];
  for (const v of ['3.9', '3.10', '3.11', '3.12', '3.13', '3.14']) {
    const r = spawnSync('uv', ['python', 'find', v], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim() && !pys.includes(r.stdout.trim())) pys.push(r.stdout.trim());
  }
  for (const n of ['py310-old', 'py314-new', 'py314-nopa']) if (venv(n)) pys.push(venv(n));
  const results = [];
  for (const [i, py] of pys.entries()) {
    const f = path.join(dir, `${i}.json`);
    const pass = run(py, ['-I', '-m', 'unittest', 'discover', '-s', path.join('agents', 'python', 'tests'), '-p', 'test_faults.py'], { VARPANE_FAULTS_OUT: f });
    ok = pass && ok;
    const counts = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
    results.push({ exe: py, pass, ...counts });
  }
  fs.writeFileSync(out('faults'), JSON.stringify({ started: new Date().toISOString(), runs: results }, null, 1) + '\n');
  console.log(`wrote ${path.relative(root, out('faults'))}`);
}
process.exit(ok ? 0 : 1);
