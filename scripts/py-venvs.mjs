// Creates the scratch venvs for the tests of the Python adapters (.venvs/, git-ignored), with uv.
// Usage: node scripts/py-venvs.mjs [name ...]   (default: all)
//   py310-old   Python 3.10, pandas 2.x, polars 1.x, numpy 1.26, pyarrow, DuckDB 1.x
//   py314-new   Python 3.14, pandas 3.x, polars 2.x, numpy 2.x, pyarrow, DuckDB 2.x
//   py314-nopa  Python 3.14, pandas 3.x, polars 2.x, numpy 2.x, DuckDB 2.x, no pyarrow (python string storage)
//   py314-kernel  Python 3.14 with ipykernel and jupyter_client (kernel tests), pandas, polars
//   py39-kernel   Python 3.9 with ipykernel 6 and jupyter_client (kernel tests), pandas
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const VENVS = {
  'py310-old': { python: '3.10', packages: ['pandas>=2.2,<3', 'polars>=1.20,<2', 'numpy>=1.26,<2', 'pyarrow>=17', 'duckdb>=1.1,<2'] },
  'py314-new': { python: '3.14', packages: ['pandas>=3', 'polars>=2', 'numpy>=2', 'pyarrow', 'duckdb>=2'] },
  'py314-nopa': { python: '3.14', packages: ['pandas>=3', 'polars>=2', 'numpy>=2', 'duckdb>=2'] },
  // Jupyter kernels. Only these venvs contain ipykernel and jupyter_client. The tests start the kernels with
  // `python -m ipykernel_launcher -f <file>`, thus no kernelspec is installed.
  'py314-kernel': { python: '3.14', packages: ['ipykernel', 'jupyter_client', 'pandas>=3', 'polars>=2', 'numpy>=2', 'pyarrow'] },
  // ipykernel 6 still runs on 3.9, and it gives its cell files different names.
  'py39-kernel': { python: '3.9', packages: ['ipykernel>=6,<7', 'jupyter_client', 'pandas', 'numpy'] },
};

const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(VENVS);
let failed = false;
for (const name of names) {
  const spec = VENVS[name];
  if (!spec) {
    console.error(`unknown venv ${name}`);
    failed = true;
    continue;
  }
  const dir = path.join(root, '.venvs', name);
  const run = (args) => {
    console.log(`$ uv ${args.join(' ')}`);
    const r = spawnSync('uv', args, { stdio: 'inherit' });
    return r.status === 0;
  };
  if (!fs.existsSync(dir) && !run(['venv', '--python', spec.python, dir])) {
    failed = true;
    continue;
  }
  const py = path.join(dir, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  if (!run(['pip', 'install', '--python', py, ...spec.packages])) failed = true;
}
process.exit(failed ? 1 : 0);
