// npm test, before the TypeScript tests: precompile the Julia agent into the scratch Env vieweR depot one time, so
// that the test files (which run in parallel) never use their 60 s hook timeout to compile it. Without Julia, it does nothing.
import { ensureJuliaAgent, findTestJulia } from './harness.ts';

const j = findTestJulia();
if (!j) {
  console.log('no Julia found: the Julia tests will skip');
} else {
  const t0 = Date.now();
  const depot = await ensureJuliaAgent(j);
  console.log(`Julia agent precompiled for Julia ${j.version} in ${depot} (${Math.round((Date.now() - t0) / 1000)} s)`);
}
