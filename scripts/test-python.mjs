// Runs the tests of the Python agent (stdlib unittest) on each supported Python on this computer.
// Usage: node scripts/test-python.mjs [python-executable ...]
// Without arguments: 3.9–3.14 through `uv python find`, the 32-bit 3.13 on Windows if it is available,
// and each scratch venv in .venvs/ (pandas, polars, numpy, pyarrow, DuckDB; refer to scripts/py-venvs.mjs).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function findPythons() {
  const found = [];
  for (const v of ['3.9', '3.10', '3.11', '3.12', '3.13', '3.14']) {
    const r = spawnSync('uv', ['python', 'find', v], { encoding: 'utf8' });
    const exe = r.status === 0 ? r.stdout.trim() : '';
    if (exe && !found.includes(exe)) found.push(exe);
  }
  const x86 = 'C:\\Program Files (x86)\\Python313-32\\python.exe';
  if (process.platform === 'win32' && fs.existsSync(x86)) found.push(x86);
  // uv can resolve a version to an interpreter that is already in the list.
  const key = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  return found.filter((p, i) => found.findIndex((q) => key(q) === key(p)) === i);
}

// The scratch venvs with pandas, polars, numpy, pyarrow and DuckDB (scripts/py-venvs.mjs), if they exist.
function findVenvs() {
  const dir = path.join(root, '.venvs');
  if (!fs.existsSync(dir)) return [];
  const exe = process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python'];
  return fs.readdirSync(dir).map((v) => path.join(dir, v, ...exe)).filter((p) => fs.existsSync(p));
}

const pythons = process.argv.length > 2 ? process.argv.slice(2) : [...findPythons(), ...findVenvs()];
if (pythons.length === 0) {
  console.error('no Python found (install uv, or pass interpreters as arguments)');
  process.exit(1);
}
const failures = [];
for (const py of pythons) {
  const ver = spawnSync(py, ['-c', 'import platform,struct,importlib.util as u,importlib as i;print(platform.python_version(), 8*struct.calcsize("P"), "bit", *[m+" "+i.import_module(m).__version__ for m in ("pandas","polars","numpy","pyarrow","duckdb") if u.find_spec(m)])'], { encoding: 'utf8' }).stdout.trim();
  // -I: isolated mode, thus the PYTHONPATH, site-packages and sitecustomize of the user do not go into the tests.
  const r = spawnSync(py, ['-I', '-m', 'unittest', 'discover', '-s', path.join(root, 'agents', 'python', 'tests')], { cwd: root, encoding: 'utf8', timeout: 600000 });
  const summary = (r.stderr || '').trim().split('\n').slice(-3).join(' ').replace(/-+/g, '').trim();
  console.log(`${r.status === 0 ? 'PASS' : 'FAIL'} Python ${ver}: ${summary}`);
  if (r.status !== 0) {
    failures.push(py);
    console.log(r.stderr);
  }
}
process.exit(failures.length ? 1 : 0);
