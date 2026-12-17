// Runs the tests of the Julia agent with a scratch depot (not the ~/.julia of the user).
// Usage: node scripts/test-julia.mjs [julia-executable-or-channel ...]   for example +1.10 +release, or the path
// to a julia.exe (for example, the portable 1.10 in .cache/julia-1.10)
//
// The depot list is the scratch depot and the bundled depots of the Julia installation (for the stdlib caches),
// thus the script does not read or write ~/.julia. A registry update of Pkg can write there.
// When the scratch test environment exists (npm run jl:env), the adapter tests also run in it.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = path.join(root, 'agents', 'julia', 'VarPaneAgent');
const depot = path.join(root, '.cache', 'julia-depot');
/** The environment of the adapter tests: varpane-test-v<major.minor> when it exists (node scripts/jl-env.mjs --versioned). */
const testEnvFor = (ver) => [path.join(depot, 'environments', `varpane-test-v${ver}`), path.join(depot, 'environments', 'varpane-test')]
  .find((e) => fs.existsSync(path.join(e, 'Manifest.toml'))) ?? path.join(depot, 'environments', 'varpane-test');
fs.mkdirSync(depot, { recursive: true });

/** A juliaup channel ("+1.10") goes after `julia`. All other values are the executable. */
const exeOf = (ch) => (ch && !ch.startsWith('+') ? ch : 'julia');
const chArgs = (ch) => (ch && ch.startsWith('+') ? [ch] : []);

function bindir(ch) {
  const r = spawnSync(exeOf(ch), [...chArgs(ch), '--startup-file=no', '-e', 'print(Sys.BINDIR, "|", VERSION.major, ".", VERSION.minor)'], { encoding: 'utf8', env: { ...process.env, JULIA_LOAD_PATH: '@stdlib' } });
  if (r.status !== 0) throw new Error(`julia ${ch} did not start: ${r.stderr}`);
  return r.stdout.trim().split('|');
}

const channels = process.argv.slice(2);
const runs = channels.length ? channels : [''];
let failed = false;
for (const ch of runs) {
  const [b, ver] = bindir(ch);
  const testEnv = testEnvFor(ver);
  const env = {
    ...process.env,
    JULIA_DEPOT_PATH: [depot, path.join(b, '..', 'local', 'share', 'julia'), path.join(b, '..', 'share', 'julia')].join(path.delimiter),
    JULIA_LOAD_PATH: `@${path.delimiter}@stdlib`,
  };
  const suites = [[`--project=${pkg}`, path.join(pkg, 'test', 'runtests.jl')]];
  if (fs.existsSync(path.join(testEnv, 'Manifest.toml'))) {
    // The adapter tests: the packages of the test environment, and the agent from its folder.
    suites.push([`--project=${testEnv}`, path.join(pkg, 'test', 'adapters.jl')]);
  } else {
    console.log(`\n(skipping the adapter tests: no ${path.relative(root, testEnv)}; run npm run jl:env)`);
  }
  for (const [project, file] of suites) {
    const args = [...chArgs(ch), '--startup-file=no', '--color=yes', '--threads=2', project, file];
    console.log(`\n== ${exeOf(ch)} ${args.join(' ')}`);
    const r = spawnSync(exeOf(ch), args, {
      cwd: root,
      stdio: 'inherit',
      env: { ...env, JULIA_LOAD_PATH: [`@`, path.join(root, 'agents', 'julia'), '@stdlib'].join(path.delimiter) },
      timeout: 20 * 60 * 1000,
    });
    if (r.status !== 0) failed = true;
  }
}
process.exit(failed ? 1 : 0);
