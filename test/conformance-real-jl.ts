// npm run conformance:jl:real: the session conformance cases against the Julia agent, with `big` as a REAL
// DataFrame of 30,000,000 × 30 (bench/conformance_real.jl), in a real REPL that the startup line loads.
// It needs much memory (approximately 20 GB of RAM), so it is not part of npm test. It needs the scratch environment
// (npm run jl:env). The datetime columns are ZonedDateTime, in ms: the runner compares them as ms (datetimeColumnsInMs).
import { after, before, describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentConnection } from '../src/ipc/connection.ts';
import { datetimeColumnsInMs, loadSessionCases, runCase } from './conformance/session-runner.ts';
import { realSortTests } from './conformance/real-sort.ts';
import { ensureJuliaAgent, findTestJulia, JL_FIXTURE, REPO, sleep, spawnJuliaRepl, startServer, type JuliaRepl, type TestServer } from './support/harness.ts';

const { fixture, cases } = loadSessionCases();
const pkgDepot = path.join(REPO, '.cache', 'julia-depot');
const testEnv = path.join(pkgDepot, 'environments', 'varpane-test');
const julia = process.platform === 'win32' ? findTestJulia() : undefined;
const skip = !julia ? 'no Julia (or not Windows)' : !fs.existsSync(path.join(testEnv, 'Manifest.toml')) ? 'no scratch environment: npm run jl:env' : false;
// The columns of the 30-column table whose kind is dt_tz (CYCLE in agents/mock/table.ts).
const DT_COLS = new Set([4, 14, 24]);

describe(`session conformance (${fixture}) with a real 30M × 30 DataFrame (Julia agent)`, { skip }, () => {
  let srv: TestServer;
  let repl: JuliaRepl;
  let conn: AgentConnection;

  before(async () => {
    srv = await startServer();
    repl = spawnJuliaRepl(srv, julia!, await ensureJuliaAgent(julia!), {
      name: 'conformance-real', args: [`--project=${testEnv}`, '--threads=auto'], depots: [pkgDepot],
    });
    conn = await srv.nextSession(120000);
    await conn.request('list_variables', {});
    await repl.waitText('julia>', 120000);
    const build = path.join(REPO, 'bench', 'conformance_real.jl').replaceAll('\\', '/');
    repl.control(`include("${JL_FIXTURE.replaceAll('\\', '/')}"); VarPaneFixture.install(); include("${build}"); vp_t = @elapsed(big = real_big(30_000_000, 30)); nothing`);
    for (let i = 0; ; i++) {
      try {
        const { result } = await conn.request('list_variables', {});
        const big = result.vars.find((v) => v.name === 'big');
        if (big?.type_name === 'DataFrame') break;
      } catch { /* BUSY while the table is made */ }
      if (i > 2400) throw new Error(`the real table never appeared:\n${await repl.screen()}`);
      await sleep(500);
    }
    // The table uses approximately 20 GB live (boxed ZonedDateTime and String elements. A full GC frees nothing).
    // On a machine with 31 GB and other applications open, the free physical memory can fall below the reserve of
    // the agent (the larger of 1 GB and 10% of the RAM: 3.3 GB here), and then each sort correctly replies with
    // TOO_LARGE. These cases examine results, not budgets (the budget has its own tests), so this session keeps no
    // reserve: the budget is still the free memory, and a sort that does not fit still fails.
    repl.control('let m = Base.loaded_modules[Base.PkgId(Base.UUID("370917b8-0573-44bd-a6dc-d8fdacce4469"), "VarPaneAgent")]; m.RESERVE_MIN[] = 0; m.RESERVE_FRAC[] = 0.0; end; nothing');
    await sleep(1000);
  });
  after(async () => {
    await repl.quit();
    repl.kill();
    await srv.close();
  });

  for (const c of cases) {
    // DT_COLS are the datetime columns of big. The sf cases use the virtual sf table (ns) without change.
    test(c.name, async () => {
      await runCase(conn, c.name.startsWith('sf:') ? c : datetimeColumnsInMs(c, DT_COLS));
    });
  }

  realSortTests(() => conn);
});
