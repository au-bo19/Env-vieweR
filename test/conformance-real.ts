// npm run conformance:py:real: the session conformance cases against the Python agent, with `big` as a REAL table
// of 30,000,000 × 30 (pandas 3 with Arrow strings, then polars 2), made from the same generator as the mock
// (agents/python/tests/support/realtables.py). It needs much memory: approximately 7 GB of RAM and one minute for
// each table, so it is not part of npm test. It needs .venvs/py314-new (or VARPANE_REAL_PYTHON).
import { after, before, describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentConnection } from '../src/ipc/connection.ts';
import { loadSessionCases, runCase } from './conformance/session-runner.ts';
import { realSortTests } from './conformance/real-sort.ts';
import { REPO, sleep, spawnPythonRepl, startServer, type SpawnedAgent, type TestServer } from './support/harness.ts';

const { fixture, cases } = loadSessionCases();
const exe = process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python'];
const python = process.env.VARPANE_REAL_PYTHON ?? path.join(REPO, '.venvs', 'py314-new', ...exe);

const builds: [string, string][] = [
  ['pandas 3, str[pyarrow]', 'big = realtables.pandas_frame(30_000_000, 30, "str_pyarrow")'],
  ['polars 2, Enum', 'big = realtables.polars_frame(30_000_000, 30, "enum")'],
];

for (const [name, build] of builds) {
  describe(`session conformance (${fixture}) with a real 30M × 30 table: ${name}`, { skip: fs.existsSync(python) ? false : `no ${python}` }, () => {
    let srv: TestServer;
    let agent: SpawnedAgent;
    let conn: AgentConnection;

    before(async () => {
      srv = await startServer();
      agent = spawnPythonRepl(srv, python);
      conn = await srv.nextSession(30000);
      agent.control(`import fixture, realtables; fixture.install(globals()); ${build}; print('{"event": "ready", "type": "' + type(big).__module__ + '"}')`);
      await agent.waitFor('ready', 600000);
      // The REPL prints `ready` after `big` got the real table. Wait until the REPL is idle again.
      for (let i = 0; ; i++) {
        try {
          const { result } = await conn.request('list_variables', {});
          if (result.vars.some((v) => v.name === 'big')) break;
        } catch { /* BUSY */ }
        if (i > 400) throw new Error('the table never appeared');
        await sleep(50);
      }
    });
    after(async () => {
      agent.control('exit()');
      await Promise.race([agent.exited, sleep(10000)]);
      agent.kill();
      await srv.close();
    });

    for (const c of cases) {
      test(c.name, async () => {
        await runCase(conn, c);
      });
    }

    realSortTests(() => conn);
  });
}
