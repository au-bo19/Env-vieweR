/** Test helpers: an IPC server in this process, and agents that run as child processes. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { AgentConnection } from '../../src/ipc/connection.ts';
import { newToken } from '../../src/ipc/auth.ts';
import { IpcServer } from '../../src/ipc/server.ts';
import { makeIpcPath } from '../../src/ipc/transport.ts';
import { consoleLogger, nullLogger, type Logger } from '../../src/log.ts';
import type { Hello } from '../../protocol/types.ts';
import { agentVersion, bundledDepots, isPrecompiled, precompileAgent, probeJulia, type JuliaInfo } from '../../src/julia/precompile.ts';
import { enableStartup } from '../../src/julia/startupFile.ts';

export const REPO = path.resolve(import.meta.dirname, '..', '..');
export const MOCK_AGENT = path.join(REPO, 'agents', 'mock', 'main.ts');

export const testLogger: Logger = process.env.VARPANE_TEST_LOG ? consoleLogger(process.env.VARPANE_TEST_LOG as 'debug', '[ext] ') : nullLogger;

export interface TestServer {
  server: IpcServer;
  path: string;
  token: string;
  /** Resolves with the next agent that completes the handshake. */
  nextSession(timeoutMs?: number): Promise<AgentConnection>;
  close(): Promise<void>;
}

export async function startServer(opts: { busyTimeoutMs?: number; handshakeTimeoutMs?: number; logger?: Logger; onRejected?: (h: Hello) => void } = {}): Promise<TestServer> {
  const token = newToken();
  const ipcPath = makeIpcPath();
  const server = new IpcServer({
    path: ipcPath,
    token,
    logger: opts.logger ?? testLogger,
    busyTimeoutMs: opts.busyTimeoutMs ?? 250,
    extensionVersion: 'test',
    ...(opts.handshakeTimeoutMs ? { handshakeTimeoutMs: opts.handshakeTimeoutMs } : {}),
    ...(opts.onRejected ? { onRejected: opts.onRejected } : {}),
  });
  const queue: AgentConnection[] = [];
  const waiters: ((c: AgentConnection) => void)[] = [];
  server.onSession((c) => {
    const w = waiters.shift();
    if (w) w(c);
    else queue.push(c);
  });
  await server.listen();
  return {
    server,
    path: ipcPath,
    token,
    nextSession(timeoutMs = 10000) {
      const q = queue.shift();
      if (q) return Promise.resolve(q);
      return new Promise((resolve, reject) => {
        const w = (c: AgentConnection) => {
          clearTimeout(t);
          resolve(c);
        };
        const t = setTimeout(() => {
          // A waiter that timed out must not take the next session.
          const i = waiters.indexOf(w);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error(`no agent connected within ${timeoutMs} ms`));
        }, timeoutMs);
        waiters.push(w);
      });
    },
    close: () => server.close(),
  };
}

export interface SpawnedAgent {
  proc: ChildProcess;
  /** Sends a control line on stdin (mock agent commands). */
  control(line: string): void;
  /** Resolves with the next JSON line on stdout whose `event` matches. */
  waitFor(event: string, timeoutMs?: number): Promise<Record<string, unknown>>;
  /** All JSON lines on stdout so far. */
  lines: Record<string, unknown>[];
  /** All other lines that the process wrote, on stdout and stderr (what a user would see in the REPL). */
  output: string[];
  exited: Promise<number | null>;
  kill(): void;
}

/**
 * Starts `command args` with VARPANE_IPC and VARPANE_TOKEN set. The function collects the stdout lines that are JSON.
 * `unset` gives the variables to remove from the inherited environment (a test that runs from a VS Code terminal has VARPANE_*).
 */
export function spawnAgent(command: string, args: string[], env: Record<string, string>, unset: string[] = []): SpawnedAgent {
  const full: Record<string, string | undefined> = { ...process.env, ...env };
  for (const k of Object.keys(full)) if (unset.includes(k.toUpperCase())) delete full[k];
  const proc = spawn(command, args, { env: full, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines: Record<string, unknown>[] = [];
  const output: string[] = [];
  readline.createInterface({ input: proc.stderr! }).on('line', (l) => {
    output.push(l);
    if (process.env.VARPANE_TEST_LOG) process.stderr.write(l + '\n');
  });
  const waiters: { event: string; from: number; resolve: (o: Record<string, unknown>) => void }[] = [];
  let consumed = 0;
  readline.createInterface({ input: proc.stdout! }).on('line', (l) => {
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(l);
    } catch {
      output.push(l);
      return;
    }
    lines.push(o);
    for (const w of [...waiters]) {
      if (o.event === w.event) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(o);
      }
    }
  });
  const exited = new Promise<number | null>((resolve) => proc.on('exit', (code) => resolve(code)));
  return {
    proc,
    lines,
    output,
    control: (line) => proc.stdin!.write(line + '\n'),
    waitFor(event, timeoutMs = 10000) {
      // The lines that arrived before this call and that were not used yet also count.
      const idx = lines.findIndex((o, i) => i >= consumed && o.event === event);
      if (idx >= 0) {
        consumed = idx + 1;
        return Promise.resolve(lines[idx]!);
      }
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`agent did not report ${event} within ${timeoutMs} ms`)), timeoutMs);
        waiters.push({
          event,
          from: lines.length,
          resolve: (o) => {
            clearTimeout(t);
            consumed = lines.length;
            resolve(o);
          },
        });
      });
    },
    exited,
    kill: () => proc.kill(),
  };
}

export function spawnMock(srv: { path: string; token: string }, args: string[] = []): SpawnedAgent {
  return spawnAgent(process.execPath, [MOCK_AGENT, ...args], { VARPANE_IPC: srv.path, VARPANE_TOKEN: srv.token });
}

export const PY_SHIM_DIR = path.join(REPO, 'agents', 'python', 'bootstrap');
export const PY_SUPPORT_DIR = path.join(REPO, 'agents', 'python', 'tests', 'support');

/** The Python interpreters for tests: one with the standard library only (the oldest supported) and one with numpy, pandas and polars. */
export function findTestPythons(): { stdlib?: string; data?: string } {
  const out: { stdlib?: string; data?: string } = {};
  const fromEnv = process.env.VARPANE_TEST_PYTHON;
  if (fromEnv) out.stdlib = fromEnv;
  else {
    for (const v of ['3.9', '3.10', '3.12', '3.14']) {
      const r = spawnSync('uv', ['python', 'find', v], { encoding: 'utf8' });
      if (r.status === 0 && r.stdout.trim()) {
        out.stdlib = r.stdout.trim();
        break;
      }
    }
  }
  const scripts = process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python'];
  for (const venv of [path.join(REPO, '.venvs', 'py314-new'), path.join(REPO, 'bench', '.venv')]) {
    const exe = path.join(venv, ...scripts);
    if (fs.existsSync(exe)) {
      out.data = exe;
      break;
    }
  }
  return out;
}

/**
 * A real basic Python REPL (`python -s -i`, piped stdin) that loads the agent through the shim.
 * `control(line)` types a line. The `print('{"event": ...}')` lines on stdout go to `waitFor`.
 */
export function spawnPythonRepl(srv: { path: string; token: string }, python: string, extraEnv: Record<string, string> = {}): SpawnedAgent {
  const env: Record<string, string> = {
    VARPANE_IPC: srv.path,
    VARPANE_TOKEN: srv.token,
    VARPANE_AGENT_DIR: path.join(REPO, 'agents'),
    VARPANE_LOG_DIR: path.join(os.tmpdir(), 'varpane-test-logs'),
    PYTHONPATH: PY_SHIM_DIR,
    PYTHONSTARTUP: '',
    PYTHONNOUSERSITE: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUNBUFFERED: '1',
    ...extraEnv,
  };
  const a = spawnAgent(python, ['-s', '-i', '-q'], env);
  a.control(`import sys; sys.path.insert(0, ${JSON.stringify(PY_SUPPORT_DIR)})`);
  return a;
}

// ---- Julia ------------------------------------------------------------------------------------

export const JL_SCRATCH = path.join(REPO, '.cache', 'julia-test');
export const JL_FIXTURE = path.join(REPO, 'agents', 'julia', 'VarPaneAgent', 'test', 'support', 'Fixture.jl');
/** A real console: Windows (console.py), or a pseudo-terminal on Linux and macOS (pty_console.py). */
const CONSOLE_DRIVER = path.join(REPO, 'test', 'support', process.platform === 'win32' ? 'console.py' : 'pty_console.py');
/** True when spawnConsole works here. */
export const CONSOLE_OK = process.platform === 'win32' || process.platform === 'linux' || process.platform === 'darwin';

let juliaProbe: JuliaInfo | undefined | null = null;
/** The Julia for tests: VARPANE_TEST_JULIA, else `julia` on PATH. */
export function findTestJulia(): JuliaInfo | undefined {
  if (juliaProbe === null) juliaProbe = probeJulia(process.env.VARPANE_TEST_JULIA ?? 'julia');
  return juliaProbe;
}

/** Precompiles the agent into the scratch Env vieweR depot (once for each agent version). Returns the depot. */
export async function ensureJuliaAgent(j: JuliaInfo): Promise<string> {
  const depot = path.join(JL_SCRATCH, 'varpane-depot');
  const agents = path.join(REPO, 'agents');
  const v = agentVersion(agents);
  if (!isPrecompiled(depot, v, j.version)) {
    const r = await precompileAgent(j, agents, depot, v);
    if (!r.ok) throw new Error(`precompiling the Julia agent failed:\n${r.output}`);
  }
  return depot;
}

/** A Python to run the console driver. */
function driverPython(): string {
  return process.env.VARPANE_TEST_PYTHON ?? findTestPythons().stdlib ?? 'python';
}

export interface ConsoleRepl extends SpawnedAgent {
  /** Waits until `text` is on the console screen. */
  waitText(text: string, timeoutMs?: number): Promise<void>;
  screen(): Promise<string>;
  /** Types `exit()` and resolves with the final screen. */
  quit(): Promise<string>;
}

export interface JuliaRepl extends ConsoleRepl {
  userDepot: string;
}

/**
 * Any program in a real console (test/support/console.py on Windows, pty_console.py on Linux and macOS). `control(line)` types a
 * line and Enter. `unset` removes variables from the inherited environment.
 */
export function spawnConsole(argv: string[], env: Record<string, string>, unset: string[] = []): ConsoleRepl {
  const a = spawnAgent(driverPython(), [CONSOLE_DRIVER, JSON.stringify(argv)], env, unset);
  const send = (cmd: object) => a.proc.stdin!.write(JSON.stringify(cmd) + '\n');
  return {
    ...a,
    control: (line) => send({ type: line + '\n' }),
    async waitText(text, timeoutMs = 30000) {
      send({ waitfor: text, ms: timeoutMs });
      const r = await a.waitFor('waited', timeoutMs + 5000);
      if (r.found !== true) throw new Error(`"${text}" never appeared on the console:\n${String(r.screen)}`);
    },
    async screen() {
      send({ screen: true });
      return String((await a.waitFor('screen')).text);
    },
    async quit() {
      send({ type: 'exit()\n' });
      send({ exit: true, ms: 10000 });
      const r = await a.waitFor('exited', 20000).catch(() => ({ screen: '' }));
      return String(r.screen ?? '');
    },
  };
}

/**
 * A real Julia REPL in a real console (console.py, or pty_console.py on other systems than Windows). The startup.jl line loads
 * the agent from a scratch user depot, with the agent precompiled in a scratch Env vieweR depot.
 * `control(line)` types a line and Enter.
 */
export function spawnJuliaRepl(srv: { path: string; token: string }, j: JuliaInfo, varpaneDepot: string,
  opts: { name?: string; args?: string[]; env?: Record<string, string>; depots?: string[]; noStartup?: boolean; unset?: string[] } = {}): JuliaRepl {
  const userDepot = path.join(JL_SCRATCH, `user-depot-${opts.name ?? 'repl'}`);
  fs.rmSync(path.join(userDepot, 'config'), { recursive: true, force: true });
  if (!opts.noStartup) enableStartup(path.join(userDepot, 'config', 'startup.jl'));
  const env: Record<string, string> = {
    VARPANE_IPC: srv.path,
    VARPANE_TOKEN: srv.token,
    VARPANE_AGENT_DIR: path.join(REPO, 'agents'),
    VARPANE_LOG_DIR: path.join(os.tmpdir(), 'varpane-test-logs'),
    VARPANE_JULIA_DEPOT: varpaneDepot,
    JULIA_DEPOT_PATH: [userDepot, ...(opts.depots ?? []), ...bundledDepots(j.bindir)].join(path.delimiter),
    ...opts.env,
  };
  for (const k of opts.unset ?? []) delete env[k];
  const argv = [j.exe, '-i', '--banner=no', '--history-file=no', '--color=no', ...(opts.args ?? [])];
  return { ...spawnConsole(argv, env, opts.unset), userDepot };
}

// ---- Jupyter kernels ----------------------------------------------------------------------------

/** The scratch venv with ipykernel and jupyter_client (scripts/py-venvs.mjs), when it exists. */
export function kernelPython(name = 'py314-kernel'): string | undefined {
  const exe = path.join(REPO, '.venvs', name, ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  return fs.existsSync(exe) ? exe : undefined;
}

/** The scratch environment of IJulia (node scripts/jl-env.mjs --only kernel), when it exists. */
export function ijuliaEnvReady(): boolean {
  return fs.existsSync(path.join(REPO, '.cache', 'julia-depot', 'environments', 'varpane-kernel', 'Manifest.toml'));
}

export const KERNEL_CLIENT = path.join(REPO, 'test', 'support', 'kernel_client.py');

export interface KernelRun {
  rid: string;
  status: string;
  execution_count: number | null;
  input_count: number | null;
  ms: number;
  iopub: unknown[][];
  outputs: unknown[][];
  ename?: string | null;
  evalue?: string | null;
  error?: string;
}

/**
 * A real Jupyter kernel that test/support/kernel_client.py (`serve`) drives: started without a kernelspec. The code
 * goes as executeCode of the Jupyter extension sends it (api), or as a notebook cell.
 */
export class KernelDriver {
  readonly proc: ChildProcess;
  private readonly waiters = new Map<string, (o: Record<string, unknown>) => void>();
  private readonly events: Record<string, unknown>[] = [];
  private eventWaiter: { event: string; resolve: (o: Record<string, unknown>) => void } | undefined;
  private n = 0;
  readonly exited: Promise<number | null>;

  constructor(python: string) {
    this.proc = spawn(python, ['-u', KERNEL_CLIENT, 'serve'], { cwd: REPO, stdio: ['pipe', 'pipe', process.env.VARPANE_TEST_LOG ? 'inherit' : 'ignore'] });
    readline.createInterface({ input: this.proc.stdout! }).on('line', (l) => {
      let o: Record<string, unknown>;
      try {
        o = JSON.parse(l);
      } catch {
        return;
      }
      if (o.event === 'ran' && typeof o.rid === 'string' && this.waiters.has(o.rid)) {
        const w = this.waiters.get(o.rid)!;
        this.waiters.delete(o.rid);
        w(o);
        return;
      }
      if (this.eventWaiter && o.event === this.eventWaiter.event) {
        const w = this.eventWaiter;
        this.eventWaiter = undefined;
        w.resolve(o);
        return;
      }
      this.events.push(o);
    });
    this.exited = new Promise((r) => this.proc.on('exit', (c) => r(c)));
  }

  private cmd(o: object): void {
    this.proc.stdin!.write(JSON.stringify(o) + '\n');
  }

  private next(event: string, timeoutMs: number): Promise<Record<string, unknown>> {
    const i = this.events.findIndex((e) => e.event === event || e.event === 'error');
    if (i >= 0) {
      const e = this.events.splice(i, 1)[0]!;
      return e.event === 'error' ? Promise.reject(new Error(String(e.message))) : Promise.resolve(e);
    }
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`kernel client: no ${event} within ${timeoutMs} ms`)), timeoutMs);
      this.eventWaiter = { event, resolve: (o) => { clearTimeout(t); resolve(o); } };
    });
  }

  async start(lang: 'python' | 'julia', env: Record<string, string>, opts: { python?: string; juliaArgs?: string[]; logName?: string; timeoutMs?: number } = {}): Promise<{ ready_ms: number; pid: number }> {
    this.cmd({ cmd: 'start', lang, env, python: opts.python, julia_args: opts.juliaArgs, log_name: opts.logName, timeout: (opts.timeoutMs ?? 240_000) / 1000 });
    return (await this.next('started', (opts.timeoutMs ?? 240_000) + 10_000)) as unknown as { ready_ms: number; pid: number };
  }

  /**
   * Sends code. Resolves when the code completed. api=true: as executeCode (store_history false). silent: the
   * probes of the test, which must not count as cells.
   */
  run(code: string, api = true, timeoutMs = 120_000, silent = false): Promise<KernelRun> {
    const rid = `r${++this.n}`;
    const p = new Promise<KernelRun>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`kernel client: ${code.slice(0, 50)} did not finish in ${timeoutMs} ms`)), timeoutMs + 5000);
      this.waiters.set(rid, (o) => {
        clearTimeout(t);
        resolve(o as unknown as KernelRun);
      });
    });
    this.cmd({ cmd: 'run', id: rid, code, api, silent, wait: false, timeout: timeoutMs / 1000 });
    return p;
  }

  async restart(): Promise<number> {
    this.cmd({ cmd: 'restart' });
    return Number((await this.next('restarted', 250_000)).ms);
  }

  async interrupt(): Promise<void> {
    this.cmd({ cmd: 'interrupt' });
    await this.next('interrupted', 10_000);
  }

  /** All IOPub messages so far, and the output messages that belong to no request of this client. */
  async iopub(): Promise<{ messages: { parent: string; short: unknown[]; api: boolean | null }[]; orphans: unknown[][] }> {
    this.cmd({ cmd: 'iopub' });
    return (await this.next('iopub', 10_000)) as never;
  }

  async shutdown(): Promise<void> {
    this.cmd({ cmd: 'shutdown' });
    await Promise.race([this.next('exited', 30_000).catch(() => undefined), sleep(30_000)]);
    this.proc.stdin!.end();
    await Promise.race([this.exited, sleep(5000)]);
    if (this.proc.exitCode === null) this.proc.kill();
  }
}

/** The stdout text of a run (the probes of the test print JSON there). */
export function stdoutOf(r: KernelRun): string {
  return r.iopub.filter((m) => m[0] === 'stream' && m[1] === 'stdout').map((m) => String(m[2])).join('');
}

/** The environment that a local kernel gets from VS Code: VARPANE_* (and the Python shim). */
export function kernelEnv(srv: { path: string; token: string }, extra: Record<string, string> = {}): Record<string, string> {
  return {
    VARPANE_IPC: srv.path,
    VARPANE_TOKEN: srv.token,
    VARPANE_AGENT_DIR: path.join(REPO, 'agents'),
    VARPANE_LOG_DIR: path.join(os.tmpdir(), 'varpane-test-logs'),
    PYTHONPATH: PY_SHIM_DIR,
    PYTHONIOENCODING: 'utf-8',
    ...extra,
  };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls `cond` until it is true. */
export async function until(cond: () => boolean, timeoutMs = 5000, what = 'condition'): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}
