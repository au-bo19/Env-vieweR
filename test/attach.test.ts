// "Env vieweR: Attach to Session…" end to end: REPLs that started without VARPANE_* variables (a terminal that
// opened before Env vieweR) in a hidden real console. The test types the same line that the command types,
// with a real single-use attach file, and makes sure that:
//   - a session connects, with the expected kind and frontend.
//   - the attach file is gone (the agent deleted it).
//   - the REPL printed nothing: the next prompt comes right after the typed line.
//   - the session lists the namespace of the REPL.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AttachFiles } from '../src/attachFile.ts';
import { attachLine } from '../src/jupyter/snippets.ts';
import type { AgentConnection } from '../src/ipc/connection.ts';
import {
  CONSOLE_OK, ensureJuliaAgent, findTestJulia, kernelPython, REPO, spawnConsole, spawnJuliaRepl, startServer, until,
  type ConsoleRepl,
} from './support/harness.ts';

const win = CONSOLE_OK; // a real console: console.py on Windows, pty_console.py on other systems
const julia = win ? findTestJulia() : undefined;
const kpy = win ? kernelPython('py314-kernel') : undefined;
const ipython = kpy ? path.join(path.dirname(kpy), process.platform === 'win32' ? 'ipython.exe' : 'ipython') : undefined;
const AGENTS = path.join(REPO, 'agents');
const LOGS = path.join(os.tmpdir(), 'varpane-test-logs');
const SCRATCH = path.join(REPO, '.cache', 'attach-test');
// A terminal that opened before Env vieweR has none of these. A test that runs from a VS Code terminal can have them.
const UNSET = ['VARPANE_IPC', 'VARPANE_TOKEN', 'VARPANE_AGENT_DIR', 'VARPANE_LOG_DIR', 'VARPANE_JULIA_DEPOT', 'PYTHONPATH', 'PYTHONSTARTUP'];
// A scratch IPython profile and a scratch Python history: the test never writes ~/.ipython and ~/.python_history of the user.
const PY_ENV = {
  IPYTHONDIR: path.join(SCRATCH, 'ipython'), PYTHON_HISTORY: path.join(SCRATCH, 'python_history'),
  PYTHONNOUSERSITE: '1', PYTHONIOENCODING: 'utf-8',
};

fs.mkdirSync(path.join(SCRATCH, 'ipython'), { recursive: true });

/** Without whitespace, backslashes and `⋮`: the line breaks of the console (with the `\` of _pyrepl or the `⋮` of IPython) cannot break a match. */
const norm = (s: string) => s.replace(/[\s\\⋮]/g, '');

const files = new AttachFiles(LOGS);
after(() => files.dispose());

async function attachCase(opts: {
  start: (srv: { path: string; token: string }) => ConsoleRepl;
  language: 'python' | 'julia';
  prompt: string;
  /** The prompt that must come right after the attach line. */
  nextPrompt: string;
  kind: string;
  frontend: string;
  assign: string;
  marker: string;
  juliaDepot?: string;
}): Promise<void> {
  const srv = await startServer();
  const repl = opts.start(srv);
  let conn: AgentConnection | undefined;
  try {
    await repl.waitText(opts.prompt, 60000);
    const file = files.write({ ipc: srv.path, token: srv.token, log_dir: LOGS, ...(opts.juliaDepot ? { julia_depot: opts.juliaDepot } : {}) });
    const line = attachLine(opts.language, AGENTS, file);
    assert.ok(!line.includes(srv.token), 'the typed line never holds the token');
    repl.control(line);
    conn = await srv.nextSession(60000).catch(async (e) => {
      throw new Error(`${(e as Error).message}:\n${await repl.screen()}`);
    });
    assert.equal(conn.hello?.kind, opts.kind);
    assert.equal(conn.hello?.frontend, opts.frontend);
    await until(() => !fs.existsSync(file), 5000, 'the attach file to be deleted');

    // A terminal on Linux echoes text that comes before the prompt, and that text is then on a line of its own.
    const quiet = norm(line) + norm(opts.nextPrompt);
    for (let i = 0; i < 100 && !norm(await repl.screen()).includes(quiet); i++) await new Promise((r) => setTimeout(r, 50));
    repl.control(opts.assign);
    const c = conn;
    let names: string[] = [];
    for (let i = 0; !names.includes('x_attach'); i++) {
      if (i > 200) throw new Error(`x_attach never listed (${names.join(', ')}):\n${await repl.screen()}`);
      const r = await c.request('list_variables', {}).catch(() => undefined);
      names = r?.result.vars.map((v) => v.name) ?? [];
      await new Promise((r) => setTimeout(r, 50));
    }

    repl.control(opts.marker);
    await repl.waitText('VP_END', 20000); // made at run time, so that the typed line cannot match
    const screen = await repl.screen();
    assert.ok(norm(screen).includes(quiet), `the REPL printed something after the attach line:\n${screen}`);
    assert.doesNotMatch(screen, /ERROR|Error|Warning|Traceback|Stacktrace|┌/, screen);
  } finally {
    await repl.quit();
    repl.kill();
    await srv.close();
  }
}

describe('Attach in a terminal started before Env vieweR', () => {
  test('Julia REPL (no VARPANE_*, no startup line): connects as basic, deletes the file, prints nothing',
    { skip: julia ? false : 'no Julia found', timeout: 180000 }, async () => {
      const depot = await ensureJuliaAgent(julia!);
      await attachCase({
        start: (srv) => spawnJuliaRepl(srv, julia!, depot, { name: 'attach', noStartup: true, unset: UNSET }),
        language: 'julia', prompt: 'julia>', nextPrompt: 'julia>', kind: 'repl', frontend: 'basic',
        assign: 'x_attach = 42', marker: 'println("VP_" * "END")', juliaDepot: depot,
      });
    });

  test('Python REPL (_pyrepl, no shim): connects, deletes the file, prints nothing',
    { skip: kpy ? false : 'no .venvs/py314-kernel', timeout: 120000 }, async () => {
      await attachCase({
        start: () => spawnConsole([kpy!, '-q'], PY_ENV, UNSET),
        language: 'python', prompt: '>>>', nextPrompt: '>>>', kind: 'repl', frontend: 'attach',
        assign: 'x_attach = 42', marker: 'print("VP_" + "END")',
      });
    });

  test('IPython in a terminal (TerminalInteractiveShell): connects as ipython, deletes the file, prints nothing',
    { skip: ipython && fs.existsSync(ipython) ? false : 'no IPython in .venvs/py314-kernel', timeout: 120000 }, async () => {
      await attachCase({
        start: () => spawnConsole([ipython!, '--no-banner', '--colors=NoColor', '--no-confirm-exit'], PY_ENV, UNSET),
        language: 'python', prompt: 'In [1]:', nextPrompt: 'In [2]:', kind: 'repl', frontend: 'ipython',
        assign: 'x_attach = 42', marker: 'print("VP_" + "END")',
      });
    });
});
