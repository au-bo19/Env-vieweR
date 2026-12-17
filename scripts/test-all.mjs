// npm test: the type check, the schema check, the TypeScript tests, Python on all versions, Julia.
import { spawnSync } from 'node:child_process';

const steps = [
  ['typecheck', 'npm run --silent typecheck'],
  ['schema is current', 'npm run --silent schema:check'],
  ['build', 'npm run --silent build'],
  ['Julia agent precompiled (test depot)', 'node test/support/precompile.ts'],
  ['TypeScript tests', 'npm run --silent test:ts'],
  ['Python tests', 'npm run --silent test:py'],
  ['Julia tests', 'npm run --silent test:jl'],
];
const results = [];
for (const [name, cmd] of steps) {
  console.log(`\n=== ${name}: ${cmd}`);
  const t = Date.now();
  const r = spawnSync(cmd, { stdio: 'inherit', shell: true });
  results.push([name, r.status === 0, Math.round((Date.now() - t) / 1000)]);
}
console.log('\n=== summary');
for (const [name, ok, s] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} (${s} s)`);
process.exit(results.every(([, ok]) => ok) ? 0 : 1);
