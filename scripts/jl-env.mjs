// Creates the scratch Julia environments for the tests and benchmarks:
//   .cache/julia-depot/environments/varpane-test    (DataFrames, CategoricalArrays, PooledArrays, Tables,
//     Arrow, TimeZones, OrderedCollections, SentinelArrays, DataAPI)
//   .cache/julia-depot/environments/varpane-kernel  (IJulia, DataFrames: for the kernel tests)
// The depot list is the scratch depot and the bundled depots of Julia, thus the script does not read or write ~/.julia.
// The script tells the build step of IJulia not to install a kernelspec (IJULIA_NODEFAULTKERNEL). All Jupyter
// directories point into .cache/jupyter, thus the script does not write to the Jupyter data directory of the user.
// Usage: node scripts/jl-env.mjs [--only test|kernel] [--versioned] [julia-executable]
//   --versioned: give the environments the name of the Julia version (varpane-test-v1.10). Thus a different Julia
//   (for example, the portable 1.10 in .cache/julia-1.10) gets its own environments and the default ones do not change.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const depot = path.join(root, '.cache', 'julia-depot');
const args = process.argv.slice(2);
const oi = args.indexOf('--only');
const only = oi >= 0 ? args.splice(oi, 2)[1] : undefined;
const vi = args.indexOf('--versioned');
const versioned = vi >= 0 && args.splice(vi, 1).length > 0;
const julia = args[0] ?? 'julia';

const ENVS = {
  test: { dir: 'varpane-test', pkgs: ['DataFrames', 'CategoricalArrays', 'PooledArrays', 'Tables', 'Arrow', 'TimeZones', 'OrderedCollections', 'SentinelArrays', 'DataAPI'] },
  kernel: { dir: 'varpane-kernel', pkgs: ['IJulia', 'DataFrames'] },
};

const jupyterDirs = (base = path.join(root, '.cache', 'jupyter')) => ({
  JUPYTER_DATA_DIR: path.join(base, 'data'),
  JUPYTER_CONFIG_DIR: path.join(base, 'config'),
  JUPYTER_RUNTIME_DIR: path.join(base, 'runtime'),
  JUPYTER_PATH: path.join(base, 'data'),
  JUPYTER_CONFIG_PATH: path.join(base, 'config'),
});

const probe = spawnSync(julia, ['--startup-file=no', '-e', 'print(Sys.BINDIR, "|", VERSION.major, ".", VERSION.minor)'], { encoding: 'utf8', env: { ...process.env, JULIA_LOAD_PATH: '@stdlib' } }).stdout.trim();
const [b, ver] = probe.split('|');
const suffix = versioned ? `-v${ver}` : '';
const JULIA_DEPOT_PATH = [depot, path.join(b, '..', 'local', 'share', 'julia'), path.join(b, '..', 'share', 'julia')].join(path.delimiter);
let status = 0;
for (const [name, spec] of Object.entries(ENVS)) {
  if (only && only !== name) continue;
  const env = path.join(depot, 'environments', spec.dir + suffix);
  fs.mkdirSync(env, { recursive: true });
  const script = `
using Pkg
Pkg.activate(${JSON.stringify(env.replaceAll('\\', '/'))})
Pkg.add([${spec.pkgs.map((p) => JSON.stringify(p)).join(', ')}])
Pkg.precompile()
Pkg.status()
`;
  console.log(`creating ${path.relative(root, env)} with ${spec.pkgs.join(', ')}`);
  const jd = jupyterDirs();
  for (const d of Object.values(jd)) fs.mkdirSync(d, { recursive: true });
  const r = spawnSync(julia, ['--startup-file=no', '-e', script], {
    stdio: 'inherit',
    env: {
      ...process.env, JULIA_DEPOT_PATH, JULIA_LOAD_PATH: `@${path.delimiter}@stdlib`, JULIA_PKG_PRECOMPILE_AUTO: '0',
      ...jd, IJULIA_NODEFAULTKERNEL: '1',
      // The build of IJulia looks for a `jupyter` program. Point it at a program that does not exist, thus the build
      // does not find (or install) a real one.
      JUPYTER: path.join(root, '.cache', 'jupyter', 'no-jupyter'),
    },
    timeout: 60 * 60 * 1000,
  });
  if (r.status !== 0) status = r.status ?? 1;
}
process.exit(status);
