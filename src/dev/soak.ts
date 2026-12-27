/**
 * The soak test: `npm run integration -- --suite soak [--minutes N] [--seed N]`.
 *
 * These sessions run at the same time: the mock agent (30M × 30), a Python 3.14 terminal REPL (_pyrepl) with pandas 3
 * and polars 2, a Julia REPL through the startup line, the Native REPL server, a Python notebook through the copied
 * Jupyter extension, and an IJulia kernel. test/support/kernel_client.py drives the IJulia kernel directly, because VS
 * Code cannot select a Julia kernel without user input. The real sessions hold the 5M × 20 reference tables.
 *
 * One seeded generator selects weighted actions (WEIGHTS) one after the other, as one user would. Busy user code runs
 * in its session while the next actions continue. The driver logs each action. A failure keeps the seed and the last
 * 500 actions. Monitors check the liveness (pids, terminal exits, webview heartbeats), grids that do not draw, memory
 * (every 60 s) and errors (each error reply, by code and method). Checkpoints put all sessions back into the same
 * state, run a garbage collection and sample the memory. The pass criteria compare the first checkpoint with the last.
 * The session part of each action is one line: bench/soak.py and bench/soak.jl.
 */
import * as vscode from 'vscode';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { ColumnInfo, LevelsProfile, RangeProfile, VarInfo } from '../../protocol/types.ts';
import type { GridAction, GridSnapshot } from '../../webview/shared/messages.ts';
import { Rng } from '../../test/fuzz/rng.ts';
import type { VarPaneApi } from '../extension.ts';
import { AgentConnection } from '../ipc/connection.ts';
import { juliaSnippet } from '../jupyter/snippets.ts';
import type { Logger } from '../log.ts';
import type { Session } from '../sessions/registry.ts';
import type { TablePanel } from '../views/tablePanel.ts';
import { runPlan, type OpenedTable } from './gridBench.ts';
import { waitForSession } from './hostBench.ts';
import { juliaSetup, startJuliaTerminal, type JuliaSetup } from './juliaChecks.ts';
import type { MockAgentProcess } from './mockAgents.ts';
import { notebookJson } from './notebookChecks.ts';
import { NativeReplServer, nextPythonSession, pythonForChecks, pythonServerPath, startTerminalRepl } from './pythonChecks.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fwd = (p: string) => p.replaceAll('\\', '/');
const MB = 1048576;
const r1 = (x: number) => Math.round(x * 10) / 10;

async function until(cond: () => boolean, timeoutMs: number, step = 50): Promise<boolean> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) return false;
    await sleep(step);
  }
  return true;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what}: no answer in ${Math.round(ms / 1000)} s`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e as Error); });
  });
}

function alive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

type Key = 'mock' | 'py' | 'jl' | 'native' | 'nb' | 'ijulia';
const ALL_KEYS: Key[] = ['mock', 'py', 'jl', 'native', 'nb', 'ijulia'];

/** The weights of the actions. While no tab is open, tab actions become `open`. */
const WEIGHTS: [string, number][] = [
  ['open', 8], ['close', 3], ['switchEditor', 4], ['reopenStale', 2],
  ['scroll', 10], ['sort', 10], ['filter', 10], ['search', 6], ['cancel', 4],
  ['copy', 3], ['popover', 3],
  ['code', 10], ['busy', 5],
  ['pane', 8],
  ['restart', 1], ['disconnect', 2], ['mockError', 4],
];
const MAX_TABS = 6;
/** A tab whose own session (not a later session of its key) is still connected. */
const liveTab = (t: SoakTab) => t.panel.session.state !== 'disconnected';
/** Error codes that are answers, not faults: the user cancelled, the data changed, the session was busy. */
const EXPECTED = new Set(['CANCELLED', 'STALE', 'BUSY', 'TOO_SLOW', 'NOT_FOUND', 'DISCONNECTED']);

interface RunResult { ok: boolean; ms: number; error?: string; outputs?: string[]; last?: string | null; helper?: string[]; liveMB?: number }

interface SoakSession {
  key: Key;
  lang: 'mock' | 'python' | 'julia';
  /** The registry session that serves this key now. A restart or a new connection replaces it. */
  s: Session | undefined;
  pid: number | undefined;
  pids: number[];
  /** The driver closes, restarts or connects it again: the liveness checks skip it. */
  down: boolean;
  /** The driver recorded a crash: the main loop starts the session again. */
  needsRestart: boolean;
  /** The driver's busy code runs until this time. */
  busyUntil: number;
  /** The reference tables that the session holds. */
  tables: string[];
  restarts: number;
  /** Runs one line in the session. With `wait`, resolves after the line ran (the probe file is written). */
  run(code: string, wait: boolean, timeoutMs?: number): Promise<RunResult>;
  /** Benchmark control commands (`run 2000`). */
  control(cmd: string): void;
  restart(): Promise<void>;
  close(): Promise<void>;
  mock?: () => MockAgentProcess;
}

interface SoakTab {
  n: number;
  ss: SoakSession;
  sessionId: string;
  name: string;
  panel: TablePanel;
  openedAt: number;
  blankSince?: number;
  stuckReported?: boolean;
  misses: number;
  copied?: (text: string) => void;
  ranges: Map<number, [number, number]>;
  texts: Map<number, string>;
}

interface ActionRec { i: number; t: string; ms?: number; action: string; session?: string; ok?: boolean; detail?: unknown }
interface Finding { t: string; kind: string; session?: string; detail?: unknown; action?: number }
/**
 * `liveMB`: the memory in use after the full collection of the checkpoint (only in checkpoint samples): the heap of
 * Julia, or live_bytes() of bench/soak.py for a Python session on Linux.
 */
interface ProcMem { pid: number; privateMB: number | null; workingSetMB: number | null; liveMB?: number }
interface MemSample {
  t: string; minute: number; checkpoint?: number;
  host: { rssMB: number; heapUsedMB: number; privateMB: number | null };
  agents: Partial<Record<Key, ProcMem>>;
  webviews: { paneMB: number | null; tabsMB: (number | null)[] };
}

/** The IJulia kernel, through the JSON lines of kernel_client.py, by request ID. */
class KernelDriver {
  readonly proc: ChildProcess;
  private control: { resolve: (o: Record<string, unknown>) => void; reject: (e: Error) => void } | undefined;
  private readonly runs = new Map<string, (o: Record<string, unknown>) => void>();
  private n = 0;
  exited = false;
  constructor(python: string, client: string, log: Logger) {
    this.proc = spawn(python, ['-u', client, 'serve'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.proc.on('exit', () => { this.exited = true; });
    readline.createInterface({ input: this.proc.stdout! }).on('line', (l) => {
      let o: Record<string, unknown>;
      try {
        o = JSON.parse(l) as Record<string, unknown>;
      } catch {
        return;
      }
      if (o.event === 'ran' && typeof o.rid === 'string') {
        const r = this.runs.get(o.rid);
        this.runs.delete(o.rid);
        r?.(o);
      } else if (o.event === 'sent') {
        // a run without wait: its `ran` comes later
      } else if (o.event === 'error' && !this.control) {
        log.warn(`soak: kernel client: ${String(o.message)}`);
      } else {
        const c = this.control;
        this.control = undefined;
        if (o.event === 'error') c?.reject(new Error(String(o.message)));
        else c?.resolve(o);
      }
    });
  }
  private cmd(o: object, timeoutMs: number): Promise<Record<string, unknown>> {
    return withTimeout(new Promise((resolve, reject) => {
      this.control = { resolve, reject };
      this.proc.stdin!.write(JSON.stringify(o) + '\n');
    }), timeoutMs, `kernel client ${JSON.stringify(o).slice(0, 40)}`);
  }
  start(env: Record<string, string>): Promise<Record<string, unknown>> {
    return this.cmd({ cmd: 'start', lang: 'julia', env, log_name: 'soak-ijulia' }, 300_000);
  }
  restart(): Promise<Record<string, unknown>> {
    return this.cmd({ cmd: 'restart' }, 300_000);
  }
  /** A cell (store_history). The reply is `ran` when the cell is complete. */
  run(code: string, timeoutMs: number, api = false): Promise<Record<string, unknown>> {
    const rid = `r${++this.n}`;
    return withTimeout(new Promise((resolve) => {
      this.runs.set(rid, resolve);
      this.proc.stdin!.write(JSON.stringify({ cmd: 'run', id: rid, code, api, wait: false, timeout: Math.ceil(timeoutMs / 1000) + 30 }) + '\n');
    }), timeoutMs, `IJulia run ${code.slice(0, 40)}`);
  }
  async shutdown(): Promise<void> {
    await this.cmd({ cmd: 'shutdown' }, 30_000).catch(() => undefined);
    this.proc.kill();
  }
}

class Soak {
  readonly minutes: number;
  readonly seed: number;
  readonly rows: number;
  readonly keys: Set<Key>;
  readonly rng: Rng;
  readonly dir: string;
  readonly probeDir: string;
  readonly ws: string;
  readonly checkpointMs: number;
  readonly probeMs: number;
  readonly startedAt = new Date().toISOString();
  t0 = Date.now();
  deadline = 0;
  readonly sessions: SoakSession[] = [];
  readonly tabs: SoakTab[] = [];
  private tabN = 0;
  private probeN = 0;

  // ---- records ----
  readonly ring: ActionRec[] = [];
  actionCount = 0;
  readonly byAction = new Map<string, { n: number; failed: number; ms: number[] }>();
  readonly failures: Finding[] = [];
  readonly anomalies: Finding[] = [];
  readonly anomalyCounts = new Map<string, number>();
  readonly errors = new Map<string, { code: string; method: string; count: number; expected: number; provoked: number; unexpected: number; other: number }>();
  readonly provoked = new Map<AgentConnection, Map<string, number>>();
  readonly memory: MemSample[] = [];
  readonly checkpoints: { k: number; t: string; minute: number; probes: Record<string, unknown>; sample: MemSample }[] = [];
  readonly notifications: { t: string; kind: string; text: string }[] = [];
  notificationsObserved = true;
  readonly sentences = new Map<string, number>();
  readonly logErrors: string[] = [];
  logErrorCount = 0;
  logWarnCount = 0;
  readonly scroll = { phases: 0, frames: 0, over50: 0, missed60: 0, violations: 0, maxIntervalMs: 0, timeouts: 0, byPhase: {} as Record<string, number> };
  readonly heapMax = { paneMB: 0, tabMB: 0 };
  /** The jobs that still ran at the timeout of jobEnd, and that Cancel stopped. */
  private slowCancelled = 0;
  readonly heartbeatMisses = new Map<string, number>();
  readonly copies = { n: 0, cells: 0, mismatches: 0, timeouts: 0 };
  readonly opens: number[] = [];
  readonly sessionInfo: Record<string, unknown> = {};
  private readonly restoreHooks: (() => void)[] = [];
  private readonly timers: ReturnType<typeof setInterval>[] = [];
  private stopping = false;
  private inCheckpoint = false;
  private monitorBusy = { live: false, stuck: false, mem: false };
  private readonly nbExecs: { uri: string; order: number | undefined; success: boolean | undefined; at: number }[] = [];
  private scratchDoc: vscode.Uri | undefined;
  private nb: vscode.NotebookDocument | undefined;
  private readonly api: VarPaneApi;
  private readonly repo: string;
  private readonly outPath: string;

  constructor(api: VarPaneApi, repo: string, outPath: string) {
    this.api = api;
    this.repo = repo;
    this.outPath = outPath;
    this.minutes = Number(process.env.VARPANE_SOAK_MINUTES ?? 10);
    this.seed = Number(process.env.VARPANE_SOAK_SEED ?? Math.floor(Math.random() * 2 ** 31));
    this.rows = Number(process.env.VARPANE_SOAK_ROWS ?? 5_000_000);
    this.keys = new Set((process.env.VARPANE_SOAK_SESSIONS ?? ALL_KEYS.join(',')).split(',').map((k) => k.trim()).filter((k): k is Key => (ALL_KEYS as string[]).includes(k)));
    this.rng = new Rng(this.seed);
    this.dir = path.join(repo, '.cache', 'soak');
    this.probeDir = path.join(this.dir, 'probes');
    fs.rmSync(this.probeDir, { recursive: true, force: true });
    fs.mkdirSync(this.probeDir, { recursive: true });
    this.ws = process.env.VARPANE_NB_WS ?? path.join(this.dir, 'ws');
    fs.mkdirSync(this.ws, { recursive: true });
    // Every hour for 8 hours, every few minutes for 10 minutes (the criteria compare the first checkpoint with the
    // last). At most 15 min between checkpoints. Agents restart about every half hour (restart and disconnect actions),
    // and the memory check compares each process over the warm checkpoints during its life. With checkpoints 52.5 min
    // apart, a 7-hour run compared no process.
    this.checkpointMs = Math.min(15, Math.max(Math.min(2, this.minutes / 2), this.minutes / 8)) * 60_000;
    this.probeMs = Math.min(5 * 60_000, this.checkpointMs / 2);
  }

  private get log(): Logger {
    return this.api.log;
  }

  private ts(): string {
    return new Date().toISOString();
  }

  private pick<T>(xs: readonly T[]): T {
    return xs[this.rng.int(xs.length)]!;
  }

  // ===============================================================================================
  // Records
  // ===============================================================================================

  fail(kind: string, detail: unknown, session?: string): void {
    const f: Finding = { t: this.ts(), kind, ...(session ? { session } : {}), detail, action: this.actionCount };
    this.failures.push(f);
    this.log.error(`soak: FAILURE ${kind}${session ? ` (${session})` : ''}: ${JSON.stringify(detail).slice(0, 600)}`);
    this.writePartial();
  }

  note(kind: string, detail: unknown, session?: string): void {
    this.anomalyCounts.set(kind, (this.anomalyCounts.get(kind) ?? 0) + 1);
    if (this.anomalies.length < 500) this.anomalies.push({ t: this.ts(), kind, ...(session ? { session } : {}), detail, action: this.actionCount });
    this.log.warn(`soak: ${kind}${session ? ` (${session})` : ''}: ${JSON.stringify(detail).slice(0, 400)}`);
  }

  private record(rec: ActionRec): void {
    this.ring.push(rec);
    if (this.ring.length > 500) this.ring.shift();
    const a = this.byAction.get(rec.action) ?? { n: 0, failed: 0, ms: [] };
    a.n++;
    if (rec.ok === false) a.failed++;
    if (rec.ms !== undefined && a.ms.length < 5000) a.ms.push(rec.ms);
    this.byAction.set(rec.action, a);
  }

  private sentence(text: string | null | undefined): void {
    if (!text) return;
    const t = text.replace(/\d[\d,.]*/g, '#').slice(0, 160);
    this.sentences.set(t, (this.sentences.get(t) ?? 0) + 1);
  }

  private sessionOf(conn: AgentConnection): SoakSession | undefined {
    return this.sessions.find((ss) => ss.s?.conn === conn);
  }

  provoke(ss: SoakSession, code: string): void {
    const conn = ss.s?.conn;
    if (!conn) return;
    const m = this.provoked.get(conn) ?? new Map<string, number>();
    m.set(code, (m.get(code) ?? 0) + 1);
    this.provoked.set(conn, m);
  }

  // ===============================================================================================
  // Observers: error replies, notifications, logs, uncaught exceptions
  // ===============================================================================================

  installObservers(): void {
    AgentConnection.observer = {
      replyError: (conn, method, code, message) => {
        const key = `${code} ${method}`;
        const e = this.errors.get(key) ?? { code, method, count: 0, expected: 0, provoked: 0, unexpected: 0, other: 0 };
        e.count++;
        const budget = this.provoked.get(conn);
        const ss = this.sessionOf(conn);
        if (budget && (budget.get(code) ?? 0) > 0) {
          budget.set(code, budget.get(code)! - 1);
          e.provoked++;
        } else if (EXPECTED.has(code)) e.expected++;
        else if (code === 'INTERNAL' || code === 'BAD_REQUEST') {
          e.unexpected++;
          this.fail('unexpected-error', { code, method, message: message.slice(0, 400) }, ss?.key);
        } else {
          e.other++;
          this.note('other-error', { code, method, message: message.slice(0, 300) }, ss?.key);
        }
        this.errors.set(key, e);
      },
      protocolError: (conn, message) => {
        if (message.includes('the driver dropped')) return;
        this.fail('framing-error', { message: message.slice(0, 400) }, this.sessionOf(conn)?.key);
      },
    };
    this.restoreHooks.push(() => { AgentConnection.observer = undefined; });

    // The notifications that Env vieweR shows (the notifications of other extensions are not visible to it).
    const w = vscode.window as unknown as Record<string, unknown>;
    for (const k of ['showInformationMessage', 'showWarningMessage', 'showErrorMessage']) {
      const orig = w[k] as (...a: unknown[]) => unknown;
      try {
        w[k] = (...a: unknown[]) => {
          this.notifications.push({ t: this.ts(), kind: k.replace(/^show|Message$/g, ''), text: String(a[0]).slice(0, 300) });
          return orig.apply(vscode.window, a);
        };
        this.restoreHooks.push(() => { w[k] = orig; });
      } catch {
        this.notificationsObserved = false;
      }
    }

    // The log of Env vieweR: errors and warnings (webview errors arrive here as "webview error: …").
    const log = this.api.log as unknown as Record<'error' | 'warn', (m: string) => void>;
    const oe = log.error, ow = log.warn;
    log.error = (m: string) => {
      oe(m);
      if (m.startsWith('soak:')) return;
      this.logErrorCount++;
      if (this.logErrors.length < 200) this.logErrors.push(`${this.ts()} ${m.slice(0, 400)}`);
      if (/webview (error|unhandled rejection)/.test(m)) this.fail('uncaught-webview', m.slice(0, 600));
    };
    log.warn = (m: string) => {
      ow(m);
      if (!m.startsWith('soak:')) this.logWarnCount++;
    };
    this.restoreHooks.push(() => { log.error = oe; log.warn = ow; });

    const onUncaught = (e: unknown) => {
      const s = (e as Error)?.stack ?? String(e);
      if (fwd(s).includes(fwd(path.join(this.repo, 'dist')))) this.fail('uncaught-host', s.slice(0, 1000));
      else this.note('uncaught-host-other', s.slice(0, 600));
    };
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUncaught);
    this.restoreHooks.push(() => { process.off('uncaughtException', onUncaught); process.off('unhandledRejection', onUncaught); });

    const sub = vscode.window.onDidCloseTerminal((t) => {
      const ss = this.terminalOwner.get(t);
      if (!ss) return;
      this.terminalOwner.delete(t);
      if (!ss.down && !this.stopping) {
        this.fail('crash', { why: 'the terminal closed', exitCode: t.exitStatus?.code, hex: t.exitStatus?.code !== undefined ? `0x${(t.exitStatus.code >>> 0).toString(16)}` : undefined, pid: ss.pid }, ss.key);
        ss.needsRestart = true;
      }
    });
    const nbSub = vscode.workspace.onDidChangeNotebookDocument((e) => {
      for (const c of e.cellChanges) {
        if (c.executionSummary && c.executionSummary.success !== undefined) {
          this.nbExecs.push({ uri: e.notebook.uri.toString(), order: c.executionSummary.executionOrder, success: c.executionSummary.success, at: Date.now() });
          if (this.nbExecs.length > 200) this.nbExecs.splice(0, 100);
        }
      }
    });
    // A session that reconnects (same pid) or restarts (same notebook link) takes the key.
    const regSub = this.api.registry.onDidChange(({ session, kind }) => {
      if (kind !== 'added' && kind !== 'restarted') return;
      for (const ss of this.sessions) {
        if (ss.key === 'nb' || ss.key === 'ijulia') {
          if (ss.s?.linkId && session.linkId === ss.s.linkId && session.hello.pid === ss.pid) ss.s = session;
        } else if (ss.pid !== undefined && session.hello.pid === ss.pid) ss.s = session;
      }
    });
    this.restoreHooks.push(() => { sub.dispose(); nbSub.dispose(); regSub.dispose(); });
  }

  private readonly terminalOwner = new Map<vscode.Terminal, SoakSession>();
  private readonly notedDisconnect = new Map<Key, string>();
  /** The time when the driver first saw each agent process: the memory comparison starts only after one checkpoint interval of warm-up. */
  private readonly pidStart = new Map<number, number>();

  // ===============================================================================================
  // Sessions
  // ===============================================================================================

  private probeFile(ss: SoakSession): string {
    return path.join(this.probeDir, `${ss.key}-${++this.probeN}.txt`);
  }

  /** Waits for a probe file that the session writes. Parses the JSON (Python) or the key=value lines (Julia). */
  private async waitProbe(file: string, timeoutMs: number, t0: number): Promise<RunResult> {
    const got = await until(() => fs.existsSync(file), timeoutMs, 100);
    const ms = Date.now() - t0;
    if (!got) return { ok: false, ms, error: `no probe answer in ${Math.round(timeoutMs / 1000)} s` };
    let text = '';
    for (let i = 0; i < 20; i++) {
      try {
        text = fs.readFileSync(file, 'utf8');
        break;
      } catch {
        await sleep(50);
      }
    }
    try { fs.rmSync(file); } catch { /* already gone */ }
    try {
      const o = JSON.parse(text) as { last: string | null; helperErrors: string[]; live?: number | null };
      return { ok: true, ms, last: o.last, helper: o.helperErrors, ...(o.live ? { liveMB: r1(o.live / MB) } : {}) };
    } catch {
      const lines = text.split(/\r?\n/);
      const last = lines.find((l) => l.startsWith('last='))?.slice(5) ?? '';
      const live = Number(lines.find((l) => l.startsWith('live='))?.slice(5));
      return {
        ok: true, ms, last: last === '' || last === 'nothing' ? null : last, helper: lines.filter((l) => l.startsWith('helper=')).map((l) => l.slice(7)),
        ...(Number.isFinite(live) && live > 0 ? { liveMB: r1(live / MB) } : {}),
      };
    }
  }

  /**
   * Checks the result of a run: an exception that reached the session is a failure (the driver's code never raises).
   */
  checkRun(ss: SoakSession, code: string, r: RunResult): RunResult {
    if (r.last) this.fail('session-exception', { last: r.last, after: code.slice(0, 200) }, ss.key);
    if (r.helper?.length) this.note('helper-error', { errors: r.helper, after: code.slice(0, 200) }, ss.key);
    if (r.outputs?.some((o) => o.startsWith('error'))) this.fail('session-exception', { outputs: r.outputs, after: code.slice(0, 200) }, ss.key);
    else if (r.outputs?.length) this.note('session-output', { outputs: r.outputs.slice(0, 5), after: code.slice(0, 200) }, ss.key);
    return r;
  }

  private bench(): string {
    return path.join(this.repo, 'bench');
  }

  private pyImport(): string {
    const b = this.bench();
    return `import sys; sys.path.insert(0, r"${b}") if r"${b}" not in sys.path else None; import soak as _sk`;
  }

  private sessionCommon(key: Key, lang: SoakSession['lang'], tables: string[]): Omit<SoakSession, 'run' | 'control' | 'restart' | 'close'> {
    return { key, lang, s: undefined, pid: undefined, pids: [], down: true, needsRestart: false, busyUntil: 0, tables, restarts: 0 };
  }

  private adopt(ss: SoakSession, s: Session): void {
    ss.s = s;
    ss.pid = s.hello.pid;
    ss.pids.push(s.hello.pid);
    if (!this.pidStart.has(s.hello.pid)) this.pidStart.set(s.hello.pid, Date.now());
    this.sessionInfo[ss.key] = { label: s.label, frontend: s.hello.frontend, kind: s.hello.kind, version: s.hello.language_version, pids: ss.pids };
  }

  async startMock(): Promise<SoakSession> {
    let m: MockAgentProcess | undefined;
    const launch = async () => {
      const mm = this.api.mocks.start(this.api.env.vars);
      m = mm;
      const s = await waitForSession(this.api.registry, (x) => x.hello.pid === mm.pid, 15000);
      this.adopt(ss, s);
      mm.proc.on('exit', (code) => {
        if (ss.pid === mm.pid && !ss.down && !this.stopping) {
          this.fail('crash', { why: 'the mock agent exited', exitCode: code, pid: mm.pid }, 'mock');
          ss.needsRestart = true;
        }
      });
    };
    const ss: SoakSession = {
      ...this.sessionCommon('mock', 'mock', ['big']),
      run: async () => ({ ok: true, ms: 0 }),
      control: (c) => { if (m && alive(m.pid)) m.control(c); },
      mock: () => m!,
      restart: async () => {
        const old = m;
        if (old && alive(old.pid)) old.control('quit');
        await until(() => !alive(old?.pid), 5000);
        await launch();
      },
      close: async () => { if (m && alive(m.pid)) m.control('quit'); },
    };
    await launch();
    return ss;
  }

  async startPyRepl(py: string): Promise<SoakSession> {
    let term: vscode.Terminal | undefined;
    const launch = async () => {
      const r = await startTerminalRepl(this.api, py, 'Soak Python', { PYTHON_HISTORY: path.join(this.dir, 'python_history') });
      term = r.term;
      this.terminalOwner.set(r.term, ss);
      this.adopt(ss, r.s);
      const res = await ss.run(`${this.pyImport()}; _sk.setup(globals(), ${this.rows}, ${JSON.stringify(ss.tables)})`, true, 900_000);
      if (!res.ok) throw new Error(`Python REPL setup: ${res.error}`);
    };
    const ss: SoakSession = {
      ...this.sessionCommon('py', 'python', ['ref_pandas', 'ref_polars']),
      run: async (code, wait, timeoutMs = 120_000) => {
        if (!term) return { ok: false, ms: 0, error: 'no terminal' };
        if (!wait) {
          term.sendText(code);
          return { ok: true, ms: 0 };
        }
        const file = this.probeFile(ss);
        const t0 = Date.now();
        term.sendText(`${code ? `${code}; ` : ''}_sk.probe(globals(), r"${file}")`);
        return this.checkRun(ss, code, await this.waitProbe(file, timeoutMs, t0));
      },
      control: (cmd) => {
        const [c, a] = cmd.split(/\s+/);
        if (c === 'run' || c === 'runasync') term?.sendText(`_sk.busy("sleep", ${Number(a ?? 1000) / 1000})`);
      },
      restart: async () => {
        const old = ss.pid;
        term?.dispose();
        await until(() => !alive(old), 10000);
        await launch();
      },
      close: async () => { term?.dispose(); },
    };
    await launch();
    return ss;
  }

  async startJulia(js: JuliaSetup): Promise<SoakSession> {
    let term: vscode.Terminal | undefined;
    const launch = async () => {
      const r = await startJuliaTerminal(this.api, js, 'Soak Julia');
      term = r.term;
      this.terminalOwner.set(r.term, ss);
      this.adopt(ss, r.s);
      await sleep(1500);
      const setup = `include("${fwd(path.join(this.bench(), 'frames.jl'))}"); include("${fwd(path.join(this.bench(), 'soak.jl'))}"); ref_df = reference_df(${this.rows}); Soak.small(); Soak.bulk(); Soak.unbulk(); nothing`;
      const res = await ss.run(setup, true, 900_000);
      if (!res.ok) throw new Error(`Julia REPL setup: ${res.error}`);
    };
    const ss: SoakSession = {
      ...this.sessionCommon('jl', 'julia', ['ref_df']),
      run: async (code, wait, timeoutMs = 120_000) => {
        if (!term) return { ok: false, ms: 0, error: 'no terminal' };
        if (!wait) {
          term.sendText(code);
          return { ok: true, ms: 0 };
        }
        const file = this.probeFile(ss);
        const t0 = Date.now();
        // Never a ";" at the start: at the Julia prompt, it changes to shell mode.
        term.sendText(`${code ? `${code}; ` : ''}Soak.probe("${fwd(file)}")`);
        return this.checkRun(ss, code, await this.waitProbe(file, timeoutMs, t0));
      },
      control: (cmd) => {
        const [c, a] = cmd.split(/\s+/);
        if (c === 'run' || c === 'runasync') term?.sendText(`Soak.busy(:spin, ${Number(a ?? 1000) / 1000})`);
      },
      restart: async () => {
        const old = ss.pid;
        term?.dispose();
        await until(() => !alive(old), 15000);
        await launch();
      },
      close: async () => { term?.dispose(); },
    };
    await launch();
    return ss;
  }

  async startNative(py: string, server: string): Promise<SoakSession> {
    let nr: NativeReplServer | undefined;
    const launch = async () => {
      const since = Date.now();
      const n = new NativeReplServer(py, server);
      nr = n;
      n.proc.on('exit', (code) => {
        if (nr === n && !ss.down && !this.stopping) {
          this.fail('crash', { why: 'the Native REPL server exited', exitCode: code, hex: code !== null ? `0x${(code >>> 0).toString(16)}` : undefined, pid: ss.pid }, 'native');
          ss.needsRestart = true;
        }
      });
      // On Windows, the python.exe of a venv is a launcher: the interpreter (hello.pid) is its child process.
      const s = await nextPythonSession(this.api, since, (x) => x.hello.kind === 'native_repl', 60_000);
      this.adopt(ss, s);
      const res = await ss.run(`${this.pyImport()}; _sk.setup(globals(), ${this.rows}, ${JSON.stringify(ss.tables)})`, true, 900_000);
      if (!res.ok) throw new Error(`Native REPL setup: ${res.error}`);
    };
    const exec = async (code: string, timeoutMs: number): Promise<RunResult> => {
      const t0 = Date.now();
      try {
        const r = await withTimeout(nr!.execute(code), timeoutMs, 'Native REPL execute') as { result?: { status?: boolean; output?: string } };
        const out = (r.result?.output ?? '').trim();
        return { ok: r.result?.status !== false, ms: Date.now() - t0, outputs: r.result?.status === false ? [`error: ${out.slice(-600)}`] : out ? [`stdout: ${out.slice(0, 300)}`] : [] };
      } catch (e) {
        return { ok: false, ms: Date.now() - t0, error: (e as Error).message };
      }
    };
    const ss: SoakSession = {
      ...this.sessionCommon('native', 'python', ['nr_pandas']),
      run: async (code, wait, timeoutMs = 120_000) => {
        if (!nr) return { ok: false, ms: 0, error: 'no server' };
        if (!wait) {
          void exec(code, 120_000).then((r) => this.checkRun(ss, code, r));
          return { ok: true, ms: 0 };
        }
        const file = this.probeFile(ss);
        const t0 = Date.now();
        const r = await exec(`${code ? `${code}; ` : ''}_sk.probe(globals(), r"${file}")`, timeoutMs);
        const p = r.ok ? await this.waitProbe(file, 5000, t0) : r;
        return this.checkRun(ss, code, { ...p, ...(r.outputs ? { outputs: r.outputs } : {}), ok: r.ok && p.ok, ...(r.error ? { error: r.error } : {}) });
      },
      control: (cmd) => {
        const [c, a] = cmd.split(/\s+/);
        if (c === 'run' || c === 'runasync') void exec(`_sk.busy("sleep", ${Number(a ?? 1000) / 1000})`, 60_000);
      },
      restart: async () => {
        const old = ss.pid;
        nr?.exit();
        await until(() => !alive(old), 10000);
        await launch();
      },
      close: async () => { nr?.exit(); },
    };
    await launch();
    return ss;
  }

  async startNotebook(kpy: string): Promise<SoakSession> {
    const uri = vscode.Uri.file(path.join(this.ws, 'soak.ipynb'));
    fs.writeFileSync(uri.fsPath, notebookJson('python', ['x = 1']));
    const jup = await vscode.extensions.getExtension<{ openNotebook(uri: vscode.Uri, env: unknown): Promise<vscode.NotebookDocument> }>('ms-toolsai.jupyter')!.activate();
    const pyext = await vscode.extensions.getExtension<{ environments: { resolveEnvironment(p: string): Promise<unknown> } }>('ms-python.python')!.activate();
    const pyEnv = await pyext.environments.resolveEnvironment(kpy);
    const nb = await jup.openNotebook(uri, pyEnv);
    this.nb = nb;
    const link = uri.toString();
    let chain: Promise<unknown> = Promise.resolve();
    const runCell = async (code: string, timeoutMs: number): Promise<RunResult> => {
      const t0 = Date.now();
      const cell = nb.cellAt(0);
      const doc = cell.document;
      const edit = new vscode.WorkspaceEdit();
      edit.replace(doc.uri, new vscode.Range(new vscode.Position(0, 0), doc.lineAt(doc.lineCount - 1).range.end), code);
      await vscode.workspace.applyEdit(edit);
      await vscode.window.showNotebookDocument(nb, { preserveFocus: true, preview: false });
      const mark = Date.now();
      await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: 0, end: 1 }], document: nb.uri });
      const ok = await until(() => this.nbExecs.some((x) => x.uri === link && x.at >= mark), timeoutMs, 50);
      const ex = this.nbExecs.find((x) => x.uri === link && x.at >= mark);
      const dec = new TextDecoder();
      const outputs = nb.cellAt(0).outputs.flatMap((o) => o.items.map((i) => (i.mime === 'application/vnd.code.notebook.error'
        ? `error: ${dec.decode(i.data).slice(0, 600)}` : `${i.mime}: ${dec.decode(i.data).slice(0, 300)}`)));
      return { ok: ok && ex?.success === true, ms: Date.now() - t0, outputs, ...(ok ? {} : { error: `no execution end in ${Math.round(timeoutMs / 1000)} s` }) };
    };
    const queued = (code: string, timeoutMs: number): Promise<RunResult> => {
      const p = chain.then(() => runCell(code, timeoutMs));
      chain = p.catch(() => undefined);
      return p;
    };
    const setup = async () => {
      const t0 = Date.now();
      await until(() => !!this.api.registry.byLink(link) && this.api.registry.byLink(link)!.hello.pid !== ss.pid, 180_000, 100);
      const s = this.api.registry.byLink(link);
      if (!s) throw new Error('the notebook kernel did not connect');
      this.adopt(ss, s);
      const res = await ss.run(`${this.pyImport()}; _sk.setup(globals(), ${this.rows}, ${JSON.stringify(ss.tables)})`, true, 900_000);
      if (!res.ok) throw new Error(`notebook setup: ${res.error ?? JSON.stringify(res.outputs)}`);
      this.log.info(`soak: notebook ready in ${Date.now() - t0} ms`);
    };
    const ss: SoakSession = {
      ...this.sessionCommon('nb', 'python', ['ref_polars']),
      run: async (code, wait, timeoutMs = 120_000) => {
        if (!wait) {
          void queued(code, 120_000).then((r) => this.checkRun(ss, code, r));
          return { ok: true, ms: 0 };
        }
        const file = this.probeFile(ss);
        const t0 = Date.now();
        const r = await queued(`${code ? `${code}; ` : ''}_sk.probe(globals(), r"${file}")`, timeoutMs);
        const p = r.ok ? await this.waitProbe(file, 5000, t0) : r;
        return this.checkRun(ss, code, { ...p, outputs: r.outputs ?? [], ok: r.ok && p.ok, ...(r.error ? { error: r.error } : {}) });
      },
      control: (cmd) => {
        const [c, a] = cmd.split(/\s+/);
        if (c === 'run' || c === 'runasync') void queued(`_sk.busy("sleep", ${Number(a ?? 1000) / 1000})`, 60_000);
      },
      restart: async () => {
        await vscode.commands.executeCommand('jupyter.restartkernel', nb.uri);
        await setup();
      },
      close: async () => { /* the kernel stops with the window */ },
    };
    // The first cell starts the kernel (and the Jupyter access dialog, which the runner answers).
    await runCell('x = 1', 300_000);
    await setup();
    return ss;
  }

  async startIJulia(kpy: string): Promise<SoakSession> {
    const uri = vscode.Uri.file(path.join(this.ws, 'soak-ijulia.ipynb'));
    fs.writeFileSync(uri.fsPath, notebookJson('julia', ['jx = 1']));
    await vscode.workspace.openNotebookDocument(uri);
    const link = uri.toString();
    const k = new KernelDriver(kpy, path.join(this.repo, 'test', 'support', 'kernel_client.py'), this.log);
    let kernelPid: number | undefined;
    const exec = async (code: string, timeoutMs: number): Promise<RunResult> => {
      const t0 = Date.now();
      try {
        const r = await k.run(code, timeoutMs);
        if (r.error) return { ok: false, ms: Date.now() - t0, error: String(r.error) };
        const outs = (r.outputs as unknown[][] | undefined ?? []).map((o) => `${String(o[0])}: ${JSON.stringify(o.slice(1)).slice(0, 300)}`);
        if (r.status === 'error') outs.unshift(`error: ${String(r.ename)}: ${String(r.evalue).slice(0, 400)}`);
        return { ok: r.status === 'ok', ms: Date.now() - t0, outputs: outs };
      } catch (e) {
        return { ok: false, ms: Date.now() - t0, error: (e as Error).message };
      }
    };
    const setup = async () => {
      const since = Date.now();
      const inj = await k.run(juliaSnippet(link), 120_000, true);
      if (inj.status !== 'ok') throw new Error(`IJulia: the snippet failed: ${JSON.stringify(inj).slice(0, 300)}`);
      await until(() => { const s = this.api.registry.byLink(link); return !!s && s.connectedAt >= since; }, 120_000, 100);
      const s = this.api.registry.byLink(link);
      if (!s) throw new Error('the IJulia kernel did not connect');
      this.adopt(ss, s);
      const n = this.rows;
      const code = `using DataFrames; include("${fwd(path.join(this.bench(), 'soak.jl'))}"); ij_df = let n = ${n}; DataFrame(id = 0:n-1, f64 = rand(n), i32 = rand(Int32, n), str = string.("w", lpad.(rand(0:4999, n), 4, '0')), bool = rand(Bool, n), i64 = rand(Int64, n), f64b = randn(n), cat = rand(["red", "green", "blue"], n)) end; Soak.small(); Soak.bulk(); Soak.unbulk(); nothing`;
      const res = await ss.run(code, true, 900_000);
      if (!res.ok) throw new Error(`IJulia setup: ${res.error ?? JSON.stringify(res.outputs)}`);
    };
    const ss: SoakSession = {
      ...this.sessionCommon('ijulia', 'julia', ['ij_df']),
      run: async (code, wait, timeoutMs = 120_000) => {
        if (!wait) {
          void exec(code, 120_000).then((r) => this.checkRun(ss, code, r));
          return { ok: true, ms: 0 };
        }
        const file = this.probeFile(ss);
        const t0 = Date.now();
        const r = await exec(`${code ? `${code}; ` : ''}Soak.probe("${fwd(file)}")`, timeoutMs);
        const p = r.ok ? await this.waitProbe(file, 5000, t0) : r;
        return this.checkRun(ss, code, { ...p, outputs: r.outputs ?? [], ok: r.ok && p.ok, ...(r.error ? { error: r.error } : {}) });
      },
      control: (cmd) => {
        const [c, a] = cmd.split(/\s+/);
        if (c === 'run' || c === 'runasync') void exec(`Soak.busy(:spin, ${Number(a ?? 1000) / 1000})`, 60_000);
      },
      restart: async () => {
        const r = await k.restart();
        kernelPid = Number(r.pid);
        await setup();
      },
      close: async () => { await k.shutdown(); },
    };
    const st = await k.start({ ...(this.api.env.vars as Record<string, string>) });
    kernelPid = Number(st.pid);
    this.log.info(`soak: IJulia kernel pid ${kernelPid} ready in ${String(st.ready_ms)} ms`);
    await setup();
    return ss;
  }

  // ===============================================================================================
  // Tabs
  // ===============================================================================================

  private live(): SoakSession[] {
    return this.sessions.filter((ss) => !ss.down && !ss.needsRestart && ss.s && ss.s.state !== 'disconnected');
  }

  private async snap(t: SoakTab, ms = 3000): Promise<GridSnapshot | undefined> {
    if (t.panel.disposed) return undefined;
    try {
      return await t.panel.probe(ms);
    } catch {
      return undefined;
    }
  }

  private async act(t: SoakTab, a: GridAction): Promise<GridSnapshot | undefined> {
    try {
      return await t.panel.probe(5000, undefined, a);
    } catch {
      return undefined;
    }
  }

  private async waitSnap(t: SoakTab, pred: (s: GridSnapshot) => boolean, timeoutMs: number): Promise<{ ok: boolean; snap: GridSnapshot | undefined; ms: number }> {
    const t0 = Date.now();
    let snap: GridSnapshot | undefined;
    while (Date.now() - t0 < timeoutMs) {
      if (t.panel.disposed) break;
      snap = await this.snap(t, 2000);
      if (snap && pred(snap)) return { ok: true, snap, ms: Date.now() - t0 };
      await sleep(40);
    }
    return { ok: false, snap, ms: Date.now() - t0 };
  }

  async openTab(ss: SoakSession, info: VarInfo): Promise<{ tab: SoakTab; ms: number | null; status: string }> {
    const s = ss.s!;
    const t0 = Date.now();
    const panel = this.api.tables.open(s, info);
    const tab: SoakTab = { n: ++this.tabN, ss, sessionId: s.id, name: info.name, panel, openedAt: t0, misses: 0, ranges: new Map(), texts: new Map() };
    panel.copyTo = (text) => {
      const f = tab.copied;
      tab.copied = undefined;
      f?.(text);
    };
    this.tabs.push(tab);
    panel.onDispose(() => {
      const i = this.tabs.indexOf(tab);
      if (i >= 0) this.tabs.splice(i, 1);
    });
    const busy = s.state === 'busy' || ss.busyUntil > Date.now();
    const w = await this.waitSnap(tab, (x) => x.firstPaintAt !== null || x.errorText != null || (!x.initialized && /not|could|fail|error/i.test(x.statusText)), busy ? 60_000 : 30_000);
    this.sentence(w.snap?.statusText);
    const ms = w.snap?.firstPaintAt != null ? w.snap.firstPaintAt - t0 : null;
    if (ms !== null) this.opens.push(ms);
    else this.note('open-not-painted', { name: info.name, status: w.snap?.statusText, error: w.snap?.errorText, busy, waitedMs: w.ms }, ss.key);
    return { tab, ms, status: w.snap?.statusText ?? '' };
  }

  /** Shows `t` and waits until it is drawn again (the webview of a hidden tab reloads). */
  private async show(t: SoakTab): Promise<GridSnapshot | undefined> {
    if (t.panel.disposed) return undefined;
    if (!t.panel.panel.active) t.panel.panel.reveal(undefined, false);
    const w = await this.waitSnap(t, (x) => x.initialized && (x.firstPaintAt !== null || !!x.stale || x.session === 'disconnected'), 20_000);
    return w.snap;
  }

  private async someTab(pred: (t: SoakTab) => boolean = () => true): Promise<{ t: SoakTab; snap: GridSnapshot } | undefined> {
    const cands = this.tabs.filter((t) => !t.panel.disposed && pred(t));
    if (cands.length === 0) return undefined;
    const t = this.pick(cands);
    const snap = await this.show(t);
    if (!snap) return undefined;
    return { t, snap };
  }

  private columns(t: SoakTab): ColumnInfo[] {
    return t.panel.relay.view?.columns ?? [];
  }

  /**
   * Waits until the change after `before` is applied (a new view version, a new error sentence) and no job runs. A
   * change that sends nothing (the same sort again) is complete after 3 s. The driver cancels a job that still runs at
   * the timeout, as a user would (the slow regular expression of the driver on the mock's 30M rows runs for many
   * minutes). It counts as an anomaly only if Cancel does not stop it within 30 s.
   */
  private async jobEnd(t: SoakTab, before: GridSnapshot | undefined, timeoutMs = 90_000): Promise<{ ok: boolean; snap: GridSnapshot | undefined; ms: number }> {
    const t0 = Date.now();
    // A question ("Sort anyway?") waits for the user: answer it as a user would, then wait for the result.
    const question = (x: GridSnapshot) => /\?$/.test(x.jobText ?? '');
    let w = await this.waitSnap(t, (x) => question(x) || (!x.jobText && (!before || (x.viewVersion ?? 0) > (before.viewVersion ?? 0)
      || (x.errorText ?? null) !== (before.errorText ?? null) || Date.now() - t0 > 3000)), timeoutMs);
    if (w.snap && question(w.snap)) {
      this.sentence(w.snap.jobText);
      const confirm = this.rng.chance(0.5);
      await this.act(t, { kind: confirm ? 'confirm' : 'cancelJob' });
      w = await this.waitSnap(t, (x) => !x.jobText || (question(x) && !confirm), timeoutMs);
      if (w.snap && question(w.snap)) await this.act(t, { kind: 'cancelJob' });
    }
    if (!w.ok && w.snap?.jobText && !t.panel.disposed) {
      const jobText = w.snap.jobText;
      await this.act(t, { kind: 'cancelJob' });
      const c = await this.waitSnap(t, (x) => !x.jobText, 30_000);
      if (c.ok) {
        this.slowCancelled++;
        this.log.info(`soak: a job still running after ${Math.round(timeoutMs / 1000)} s was cancelled in ${c.ms} ms (${t.name}, ${jobText})`);
        w = { ok: true, snap: c.snap, ms: w.ms + c.ms };
      } else {
        this.note('job-not-ended', { tab: t.name, jobText: c.snap?.jobText ?? jobText, ms: w.ms, cancelMs: c.ms }, t.ss.key);
        w = { ok: false, snap: c.snap, ms: w.ms + c.ms };
      }
    } else if (!w.ok) this.note('job-not-ended', { tab: t.name, jobText: w.snap?.jobText, ms: w.ms }, t.ss.key);
    this.sentence(w.snap?.statusText);
    this.sentence(w.snap?.errorText);
    return w;
  }

  // ===============================================================================================
  // Actions
  // ===============================================================================================

  private async aOpen(): Promise<unknown> {
    if (this.tabs.length >= MAX_TABS) return this.aClose();
    const cands = this.live().filter((ss) => ss.s!.state !== 'busy' || this.rng.chance(0.3));
    if (cands.length === 0) return { skipped: 'no live session' };
    const ss = this.pick(cands);
    const s = ss.s!;
    if (s.vars.size === 0 || s.varsDirty) await withTimeout(this.api.registry.refreshVariables(s.id), 30_000, 'listing').catch(() => undefined);
    const vars = [...s.vars.values()].filter((v) => v.viewable);
    if (vars.length === 0) return { skipped: 'nothing viewable', session: ss.key };
    const info = this.pick(vars);
    const r = await this.openTab(ss, info);
    return { session: ss.key, name: info.name, ms: r.ms, status: r.status, tabs: this.tabs.length };
  }

  private async aClose(): Promise<unknown> {
    if (this.tabs.length === 0) return { skipped: 'no tab' };
    const t = this.pick(this.tabs);
    t.panel.dispose();
    return { closed: t.name, session: t.ss.key, tabs: this.tabs.length };
  }

  private async aSwitchEditor(): Promise<unknown> {
    const r = this.rng.float();
    if (r < 0.4 && this.scratchDoc) {
      await vscode.window.showTextDocument(this.scratchDoc, { preview: false, preserveFocus: false });
      return { shown: 'notes.txt' };
    }
    if (r < 0.55 && this.nb) {
      await vscode.window.showNotebookDocument(this.nb, { preview: false, preserveFocus: true });
      return { shown: 'soak.ipynb' };
    }
    const x = await this.someTab();
    return x ? { shown: x.t.name, session: x.t.ss.key, row: x.snap.firstRow, stale: x.snap.stale ?? undefined } : { skipped: 'no tab' };
  }

  private async aReopenStale(): Promise<unknown> {
    const stale: SoakTab[] = [];
    for (const t of this.tabs) {
      const s = await this.snap(t, 1500);
      if (s?.stale) stale.push(t);
    }
    if (stale.length === 0) return { skipped: 'no stale tab' };
    const t = this.pick(stale);
    const before = await this.show(t);
    if (!before?.stale) return { skipped: 'not stale once shown' };
    await this.act(t, { kind: 'reapply' });
    const w = await this.waitSnap(t, (x) => x.initialized && !x.stale && x.firstPaintAt !== null, 60_000);
    return { tab: t.name, session: t.ss.key, stale: before.stale, reapply: before.reapply, ok: w.ok, ms: w.ms, status: w.snap?.statusText };
  }

  private async aScroll(): Promise<unknown> {
    const x = await this.someTab(liveTab);
    if (!x) return this.aOpen();
    const phases = ['wheel', 'wheel', 'wheel-cold', 'thumb-sweep', 'hscroll', 'jumps'] as const;
    let phase: string = this.pick(phases);
    if (phase === 'jumps' && this.rng.chance(0.7)) phase = 'wheel';
    if (x.t.ss.key === 'mock' && this.rng.chance(0.15)) phase = 'busy';
    const opened = { panel: x.t.panel, control: (c: string) => x.t.ss.control(c) } as unknown as OpenedTable;
    try {
      const r = await runPlan(opened, { phases: ['baseline', phase as 'wheel'], soakMs: 0, wheelPxPerS: 6000, seed: this.rng.int(1e9) }, 90_000);
      const p = (r.phases as Record<string, Record<string, number | null>>)[phase] ?? {};
      this.scroll.phases++;
      this.scroll.byPhase[phase] = (this.scroll.byPhase[phase] ?? 0) + 1;
      this.scroll.frames += p.frames ?? 0;
      this.scroll.over50 += p.over50 ?? 0;
      this.scroll.missed60 += p.missed60 ?? 0;
      this.scroll.violations += p.violations ?? 0;
      this.scroll.maxIntervalMs = Math.max(this.scroll.maxIntervalMs, p.intervalMax ?? 0);
      if (typeof r.heapMB === 'number') this.heapMax.tabMB = Math.max(this.heapMax.tabMB, r.heapMB);
      return { tab: x.t.name, session: x.t.ss.key, phase, frames: p.frames, over50: p.over50, missed60: p.missed60, violations: p.violations, intervalMax: p.intervalMax };
    } catch (e) {
      this.scroll.timeouts++;
      this.note('scroll-timeout', { tab: x.t.name, phase, error: (e as Error).message, visible: x.t.panel.panel.visible }, x.t.ss.key);
      return { tab: x.t.name, phase, error: (e as Error).message };
    }
  }

  private async aSort(): Promise<unknown> {
    const x = await this.someTab(liveTab);
    if (!x) return this.aOpen();
    const cols = this.columns(x.t).map((c, i) => [c, i] as const).filter(([c]) => c.sortable).map(([, i]) => i);
    if (cols.length === 0) return { skipped: 'no sortable column' };
    const n = this.rng.range(1, Math.min(3, cols.length));
    const clicks: string[] = [];
    const before = x.snap;
    for (let k = 0; k < n; k++) {
      const col = this.pick(cols);
      const times = this.rng.chance(0.4) ? 2 : 1;
      for (let i = 0; i < times; i++) {
        await this.act(x.t, { kind: 'clickHeader', col, ...(k > 0 ? { shift: true } : {}) });
        clicks.push(`${k > 0 ? '+' : ''}${col}`);
        if (this.rng.chance(0.3)) await sleep(this.rng.range(20, 400));
      }
    }
    const w = await this.jobEnd(x.t, before);
    return { tab: x.t.name, session: x.t.ss.key, clicks, keys: w.snap?.sortKeys?.map((k) => `${k.col}${k.desc ? 'd' : 'a'}`), error: w.snap?.errorText, ms: w.ms, nrows: w.snap?.nrows };
  }

  /** A filter from the column's profile (the driver asks the agent, as the widget does). */
  private async profile(t: SoakTab, col: number, kind: 'range' | 'levels'): Promise<RangeProfile | LevelsProfile | undefined> {
    const v = t.panel.relay.view;
    const s = t.ss.s;
    if (!v || !s || s.id !== t.sessionId) return undefined;
    try {
      const r = await withTimeout(s.conn.request('column_profile', { view_id: v.view_id, col, kind }), 30_000, 'column_profile');
      return r.result as RangeProfile | LevelsProfile;
    } catch {
      return undefined;
    }
  }

  private async aFilter(): Promise<unknown> {
    const x = await this.someTab(liveTab);
    if (!x) return this.aOpen();
    const { t } = x;
    if (!x.snap.filterRow) await this.act(t, { kind: 'toggleFilters' });
    const cols = this.columns(t).map((c, i) => [c, i] as const).filter(([c]) => c.filterable);
    if (cols.length === 0) return { skipped: 'no filterable column' };
    const active = (x.snap.filters ?? []).map((f) => f.col);
    const op = active.length > 0 && this.rng.chance(0.25) ? 'clear' : this.rng.chance(0.2) && (t.ranges.size || t.texts.size) ? this.pick(['narrow', 'widen'] as const) : 'set';
    let a: GridAction;
    let col: number;
    if (op === 'clear') {
      col = this.pick(active);
      t.ranges.delete(col);
      t.texts.delete(col);
      a = { kind: 'filter', col, clear: true };
    } else if (op === 'narrow' || op === 'widen') {
      const keys = [...t.ranges.keys(), ...t.texts.keys()];
      col = this.pick(keys);
      const rg = t.ranges.get(col);
      if (rg) {
        const span = rg[1] - rg[0];
        const d = (op === 'narrow' ? 0.2 : -0.3) * span;
        const lo = rg[0] + d, hi = rg[1] - d;
        t.ranges.set(col, [lo, hi]);
        a = { kind: 'filter', col, min: String(r1(lo)), max: String(r1(hi)) };
      } else {
        const tx = t.texts.get(col) ?? 'w';
        const nt = op === 'narrow' ? tx + this.pick(['0', '1', '2', 'a', 'e']) : tx.slice(0, Math.max(1, tx.length - 1));
        t.texts.set(col, nt);
        a = { kind: 'filter', col, text: nt };
      }
    } else {
      const [info, c] = this.pick(cols);
      col = c;
      const lt = info.logical_type;
      if (this.rng.chance(0.08) && info.nullable) a = { kind: 'filter', col, missing: this.pick(['hide', 'only'] as const) };
      else if (lt === 'date' || lt === 'datetime') {
        const y0 = this.rng.range(2000, 2024);
        const y1 = y0 + this.rng.range(0, 5);
        a = { kind: 'filter', col, min: `${y0}-0${this.rng.range(1, 9)}-1${this.rng.range(0, 9)}`, max: `${y1}-12-31` };
      } else if (/int|float|uint/.test(lt)) {
        const p = await this.profile(t, col, 'range');
        const mn = p?.kind === 'range' && typeof p.min === 'number' ? p.min : 0;
        const mx = p?.kind === 'range' && typeof p.max === 'number' ? p.max : 1000;
        const lo = mn + this.rng.float() * (mx - mn) * 0.8;
        const hi = lo + this.rng.float() * (mx - lo);
        const int = !/float/.test(lt);
        const f = (v: number) => (int ? String(Math.round(v)) : String(v));
        t.ranges.set(col, [lo, hi]);
        a = this.rng.chance(0.3) ? { kind: 'filter', col, min: f(lo) } : { kind: 'filter', col, min: f(lo), max: f(hi) };
      } else if (lt === 'categorical' || lt === 'bool') {
        const p = await this.profile(t, col, 'levels');
        const levels = p?.kind === 'levels' ? p.levels.map((l) => l.value) : lt === 'bool' ? [true, false] : [];
        if (levels.length === 0) return { skipped: 'no levels', col };
        const k = this.rng.range(1, Math.min(4, levels.length));
        const vals = [...new Set(Array.from({ length: k }, () => this.pick(levels)))] as (string | number | boolean | null)[];
        a = { kind: 'filter', col, values: vals };
      } else {
        // Strings: text, a mode, or a regular expression (one of them is slow). The values come from the profile.
        const p = await this.profile(t, col, 'levels');
        const words = p?.kind === 'levels' ? p.levels.map((l) => l.value).filter((v): v is string => typeof v === 'string' && v.length > 0) : [];
        const w = words.length ? this.pick(words) : 'w0';
        const mode = this.pick(['contains', 'contains', 'starts_with', 'equals', 'regex'] as const);
        let text = mode === 'equals' ? w : w.slice(0, this.rng.range(1, Math.max(1, Math.min(4, w.length))));
        if (mode === 'regex') text = this.pick(['^w0', 'w0[0-4]', '(a|e|i)', '[0-9]{3}$', '(.*)(.*)9$', `^${w.slice(0, 2).replace(/[^\w]/g, '')}`]);
        if (p?.kind === 'levels' && p.complete && this.rng.chance(0.3)) {
          a = { kind: 'filter', col, values: [...new Set([this.pick(words.length ? words : [w]), this.pick(words.length ? words : [w])])] };
        } else {
          t.texts.set(col, text);
          a = { kind: 'filter', col, text, mode };
        }
      }
    }
    const before = await this.snap(t);
    await this.act(t, a);
    const w = await this.jobEnd(t, before);
    return { tab: t.name, session: t.ss.key, op, filter: a, nrows: w.snap?.nrows, filters: w.snap?.filters?.length, error: w.snap?.errorText, ms: w.ms };
  }

  private async aSearch(): Promise<unknown> {
    const x = await this.someTab(liveTab);
    if (!x) return this.aOpen();
    const cells = x.snap.sample.flat().filter((c) => c && c.length > 0);
    const r = this.rng.float();
    let text: string;
    if (r < 0.2 || (x.snap.search && r < 0.3)) text = '';
    else if (r < 0.65 && cells.length) {
      const c = this.pick(cells);
      const a = this.rng.int(Math.max(1, c.length - 1));
      text = c.slice(a, a + this.rng.range(1, 6));
    } else if (r < 0.85) text = String(this.rng.int(10_000));
    else text = `20${this.rng.range(0, 2)}${this.rng.range(0, 9)}-`;
    await this.act(x.t, { kind: 'search', text });
    const w = await this.jobEnd(x.t, x.snap);
    return { tab: x.t.name, session: x.t.ss.key, text, nrows: w.snap?.nrows, error: w.snap?.errorText, ms: w.ms };
  }

  private async aCancel(): Promise<unknown> {
    const x = await this.someTab(liveTab);
    if (!x) return this.aOpen();
    const { t } = x;
    const isMock = t.ss.key === 'mock';
    const cols = this.columns(t).map((c, i) => [c, i] as const).filter(([c]) => c.sortable).map(([, i]) => i);
    if (cols.length === 0) return { skipped: 'no sortable column' };
    if (!isMock) return this.cancelOn(t, x.snap, cols);
    t.ss.control(`jobdelay ${this.rng.range(1500, 4000)}`);
    try {
      return await this.cancelOn(t, x.snap, cols);
    } finally {
      t.ss.control('jobdelay 0'); // even when the action fails: a delay that stays on makes all later jobs slow
    }
  }

  private async cancelOn(t: SoakTab, snap0: GridSnapshot, cols: number[]): Promise<unknown> {
    const v0 = snap0.viewVersion ?? 0;
    const col = this.pick(cols);
    await this.act(t, { kind: 'clickHeader', col });
    const when = this.pick(['now', 'random', 'firstScreen'] as const);
    if (when === 'random') await sleep(this.rng.range(30, 1500));
    else if (when === 'firstScreen') await this.waitSnap(t, (s) => (s.viewVersion ?? 0) > v0 || !s.jobText, 10_000);
    const before = await this.snap(t);
    await this.act(t, { kind: 'cancelJob' });
    const w = await this.jobEnd(t, undefined);
    return { tab: t.name, session: t.ss.key, col, when, wasRunning: !!before?.jobText, keys: w.snap?.sortKeys?.map((k) => `${k.col}${k.desc ? 'd' : 'a'}`), error: w.snap?.errorText, ms: w.ms };
  }

  private async aCopy(): Promise<unknown> {
    const x = await this.someTab(liveTab);
    if (!x) return this.aOpen();
    const { t, snap } = x;
    if (snap.nrows === 0 || snap.ncols === 0) return { skipped: 'empty table' };
    const nc = this.rng.range(1, Math.min(10, snap.ncols));
    const nr = this.rng.range(1, Math.min(Math.floor(10_000 / nc), snap.nrows));
    const r0 = Math.min(snap.firstRow + this.rng.int(50), Math.max(0, snap.nrows - nr));
    const c0 = this.rng.int(Math.max(1, snap.ncols - nc + 1));
    const got = new Promise<string>((resolve) => { t.copied = resolve; });
    await this.act(t, { kind: 'copy', r0, c0, r1: r0 + nr - 1, c1: c0 + nc - 1 });
    let text: string | undefined;
    try {
      text = await withTimeout(got, 60_000, 'copy');
    } catch {
      t.copied = undefined;
      this.copies.timeouts++;
      const s = await this.snap(t);
      this.note('copy-timeout', { tab: t.name, rows: nr, cols: nc, status: s?.statusText, error: s?.errorText }, t.ss.key);
      return { tab: t.name, rows: nr, cols: nc, timeout: true };
    }
    this.copies.n++;
    this.copies.cells += nr * nc;
    const lines = text.replace(/\r?\n$/, '').split(/\r?\n/);
    const okShape = lines.length === nr && lines.every((l) => l.split('\t').length === nc);
    if (!okShape) {
      this.copies.mismatches++;
      this.note('copy-mismatch', { tab: t.name, rows: nr, cols: nc, gotLines: lines.length, firstLine: lines[0]?.slice(0, 120) }, t.ss.key);
    }
    return { tab: t.name, session: t.ss.key, rows: nr, cols: nc, bytes: text.length, okShape };
  }

  private async aPopover(): Promise<unknown> {
    const x = await this.someTab(liveTab);
    if (!x) return this.aOpen();
    // The driver can open a cell only where there is one (the grid draws no cell in an empty view).
    if (x.snap.nrows === 0 || x.snap.ncols === 0) return { skipped: 'empty table' };
    const r = Math.min(x.snap.firstRow + this.rng.int(10), Math.max(0, x.snap.nrows - 1));
    const c = Math.min(x.snap.firstCol + this.rng.int(3), Math.max(0, x.snap.ncols - 1));
    await this.act(x.t, { kind: 'popover', r, c });
    await sleep(this.rng.range(200, 1500));
    await this.act(x.t, { kind: 'closePopover' });
    return { tab: x.t.name, session: x.t.ss.key, r, c };
  }

  private realSessions(): SoakSession[] {
    return this.live().filter((ss) => ss.key !== 'mock');
  }

  private async aCode(): Promise<unknown> {
    const cands = this.realSessions();
    if (cands.length === 0) return { skipped: 'no real session' };
    const ss = this.pick(cands);
    const sub = this.pick(['rebind-same', 'rebind-shape', 'rebind-cols', 'change', 'change', 'delete', 'bulk', 'unbulk', 'small'] as const);
    const src = this.pick(ss.tables);
    const py = ss.lang === 'python';
    let code: string;
    switch (sub) {
      case 'rebind-same': case 'rebind-shape': case 'rebind-cols': {
        const how = sub.slice(7);
        code = py ? `_sk.rebind(globals(), "${src}", "${how}")` : `Soak.rebind(:${src}, :${how})`;
        break;
      }
      case 'change': code = py ? '_sk.change(globals())' : 'Soak.change()'; break;
      case 'delete': {
        const name = this.pick(['sk_tab', 'sk_x', 'sk_t', 'sk_d', 'sk_l']);
        code = py ? `_sk.delete(globals(), "${name}")` : `Soak.delete(:${name})`;
        break;
      }
      case 'bulk': code = py ? '_sk.bulk(globals(), 1000)' : 'Soak.bulk(1000)'; break;
      case 'unbulk': code = py ? '_sk.unbulk(globals())' : 'Soak.unbulk(1000)'; break;
      default: code = py ? `sk_x = ${this.rng.int(1000)}` : `sk_x = ${this.rng.int(1000)}`;
    }
    const r = await ss.run(code, true, 180_000);
    if (!r.ok) this.note('code-not-run', { code, error: r.error, state: ss.s?.state, pidAlive: alive(ss.pid) }, ss.key);
    return { session: ss.key, sub, code, ok: r.ok, ms: r.ms };
  }

  private async aBusy(): Promise<unknown> {
    const cands = this.live().filter((ss) => ss.busyUntil < Date.now());
    if (cands.length === 0) return { skipped: 'all busy' };
    const ss = this.pick(cands);
    const sec = r1(0.2 * 100 ** this.rng.float());
    ss.busyUntil = Date.now() + sec * 1000 + 1500;
    if (ss.key === 'mock') {
      const c = this.rng.chance(0.5) ? 'run' : 'runasync';
      ss.control(`${c} ${Math.round(sec * 1000)}`);
      return { session: 'mock', cmd: c, sec };
    }
    const kind = ss.lang === 'python' ? this.pick(['loop', 'numpy', 'sleep'] as const) : this.pick(['spin', 'alloc', 'sleep'] as const);
    const code = ss.lang === 'python' ? `_sk.busy("${kind}", ${sec})` : `Soak.busy(:${kind}, ${sec})`;
    await ss.run(code, false);
    return { session: ss.key, kind, sec };
  }

  private async aPane(): Promise<unknown> {
    const model = this.api.variables.model;
    if (!model || model.epoch == null) return { skipped: 'no pane' };
    const sub = this.pick(['expand', 'expand', 'search', 'switch', 'pin'] as const);
    const snap0 = await this.api.variables.probe(undefined, 5000).catch(() => undefined);
    switch (sub) {
      case 'expand': {
        const s = this.api.registry.all().find((x) => x.id === model.current);
        const vars = s ? [...s.vars.values()].filter((v) => v.has_children) : [];
        if (!vars.length) return { skipped: 'nothing to expand' };
        const v = this.pick(vars);
        await this.api.variables.probe(undefined, 10_000, { expand: v.name }).catch(() => undefined);
        await sleep(this.rng.range(200, 1500));
        const p = await this.api.variables.probe(undefined, 5000).catch(() => undefined);
        if (this.rng.chance(0.6)) await this.api.variables.probe(undefined, 10_000, { expand: v.name }).catch(() => undefined);
        return { sub, name: v.name, session: s?.label, rows: p?.rows };
      }
      case 'search': {
        const all = this.api.registry.all().flatMap((s) => [...s.vars.keys()]);
        const name = all.length ? this.pick(all) : 'sk';
        const q = name.slice(0, this.rng.range(1, 3));
        await this.api.variables.probe(undefined, 10_000, { type: q }).catch(() => undefined);
        await sleep(this.rng.range(200, 800));
        const p = await this.api.variables.probe(undefined, 5000).catch(() => undefined);
        await this.api.variables.probe(undefined, 10_000, { type: '' }).catch(() => undefined);
        return { sub, q, hits: p?.searchHits.length, total: p?.searchTotal };
      }
      case 'switch': {
        const live = this.api.registry.all().filter((s) => s.state !== 'disconnected');
        if (!live.length) return { skipped: 'no session' };
        const s = this.pick(live);
        model.handle({ kind: 'selectSession', epoch: model.epoch, sessionId: s.id });
        return { sub, to: s.label };
      }
      default: {
        const pinned = !(snap0?.pinned ?? false);
        model.handle({ kind: 'pin', epoch: model.epoch, pinned });
        return { sub, pinned };
      }
    }
  }

  private async aRestart(): Promise<unknown> {
    const cands = this.live();
    if (cands.length === 0) return { skipped: 'no session' };
    const ss = this.pick(cands);
    return this.restartSession(ss, 'restart');
  }

  async restartSession(ss: SoakSession, why: string): Promise<unknown> {
    const t0 = Date.now();
    const oldPid = ss.pid;
    ss.down = true;
    try {
      await ss.restart();
      ss.restarts++;
      ss.needsRestart = false;
      return { session: ss.key, why, oldPid, newPid: ss.pid, ms: Date.now() - t0 };
    } catch (e) {
      this.note('restart-failed', { why, error: (e as Error).message }, ss.key);
      ss.needsRestart = true;
      return { session: ss.key, why, error: (e as Error).message };
    } finally {
      ss.busyUntil = 0;
      ss.down = false;
    }
  }

  private async aDisconnect(): Promise<unknown> {
    const cands = this.live();
    if (cands.length === 0) return { skipped: 'no session' };
    const ss = this.pick(cands);
    if (ss.key === 'mock') {
      ss.down = true;
      const old = ss.pid;
      ss.control('drop');
      await until(() => !alive(old), 5000);
      return { session: 'mock', dropped: true, ...(await this.restartSession(ss, 'mock drop') as object) };
    }
    // The extension drops the socket. The agent reconnects with backoff (safety rule 9).
    const old = ss.s!;
    ss.down = true;
    const t0 = Date.now();
    old.conn.close('soak: the driver dropped the socket');
    const back = await until(() => !!ss.s && ss.s.id !== old.id && ss.s.state !== 'disconnected', 30_000, 50);
    ss.down = false;
    if (!back) this.fail('no-reconnect', { pid: ss.pid, pidAlive: alive(ss.pid), waitedMs: Date.now() - t0 }, ss.key);
    return { session: ss.key, reconnected: back, ms: Date.now() - t0, newSession: ss.s?.id };
  }

  private async aMockError(): Promise<unknown> {
    const mock = this.sessions.find((ss) => ss.key === 'mock' && !ss.down && !ss.needsRestart);
    if (!mock) return { skipped: 'no mock' };
    let t = this.tabs.find((x) => x.ss === mock && x.sessionId === mock.s?.id && !x.panel.disposed);
    if (!t) {
      if (this.tabs.length >= MAX_TABS) this.pick(this.tabs).panel.dispose();
      const big = mock.s?.vars.get('big');
      if (!big) {
        await this.api.registry.refreshVariables(mock.s!.id).catch(() => undefined);
      }
      const info = mock.s?.vars.get('big');
      if (!info) return { skipped: 'mock not listed' };
      t = (await this.openTab(mock, info)).tab;
    }
    const snap = await this.show(t);
    if (!snap) return { skipped: 'tab not shown' };
    const sub = this.pick(['toolarge', 'tooslow', 'stale', 'fail', 'fail'] as const);
    const col = this.rng.range(0, 29);
    try {
      return await this.mockErrorAct(mock, t, snap, sub, col);
    } finally {
      // An error that the driver caused but that did not come (the request never went out) must not excuse a later error.
      const conn = mock.s?.conn;
      if (conn) this.provoked.delete(conn);
    }
  }

  private async mockErrorAct(mock: SoakSession, t: SoakTab, snap: GridSnapshot, sub: 'toolarge' | 'tooslow' | 'stale' | 'fail', col: number): Promise<unknown> {
    switch (sub) {
      case 'toolarge': {
        this.provoke(mock, 'TOO_LARGE');
        mock.control('toolarge');
        await this.act(t, { kind: 'clickHeader', col });
        const w = await this.jobEnd(t, snap);
        // A click that sent nothing (the same sort again) leaves the failure for a later request: remove it.
        mock.control('toolarge off');
        return { sub, error: w.snap?.errorText };
      }
      case 'tooslow': {
        mock.control('tooslow 600000');
        await this.act(t, { kind: 'clickHeader', col });
        const q = await this.waitSnap(t, (s) => !!s.jobText || !!s.errorText, 10_000);
        const confirm = this.rng.chance(0.5);
        await this.act(t, { kind: confirm ? 'confirm' : 'cancelJob' });
        mock.control('tooslow 0');
        const w = await this.jobEnd(t, undefined);
        return { sub, question: q.snap?.jobText ?? q.snap?.errorText, confirm, error: w.snap?.errorText };
      }
      case 'stale': {
        const reason = this.pick(['data', 'shape', 'removed'] as const);
        mock.control(`stale ${reason}`);
        const w = await this.waitSnap(t, (s) => !!s.stale, 5000);
        return { sub, reason, shown: w.snap?.stale };
      }
      default: {
        const code = this.pick(['INTERNAL', 'BAD_REQUEST', 'BUSY', 'NOT_FOUND', 'STALE', 'TOO_SLOW', 'TOO_LARGE', 'CANCELLED']);
        const method = this.pick(['set_sort', 'set_filter', 'get_page'] as const);
        this.provoke(mock, code);
        mock.control(`fail ${code} ${method}`);
        if (method === 'set_sort') await this.act(t, { kind: 'clickHeader', col });
        else if (method === 'set_filter') await this.act(t, { kind: 'search', text: String(this.rng.int(100)) });
        else await this.act(t, { kind: 'goToRow', row: this.rng.int(snap.nrows) });
        const w = await this.jobEnd(t, snap, 30_000);
        await sleep(500);
        // A `fail` without a reply would hit a later request of the method: remove the budget and the command.
        mock.control('fail off');
        return { sub, code, method, error: w.snap?.errorText, status: w.snap?.statusText };
      }
    }
  }

  private readonly actions: Record<string, () => Promise<unknown>> = {
    open: () => this.aOpen(), close: () => this.aClose(), switchEditor: () => this.aSwitchEditor(), reopenStale: () => this.aReopenStale(),
    scroll: () => this.aScroll(), sort: () => this.aSort(), filter: () => this.aFilter(), search: () => this.aSearch(), cancel: () => this.aCancel(),
    copy: () => this.aCopy(), popover: () => this.aPopover(), code: () => this.aCode(), busy: () => this.aBusy(), pane: () => this.aPane(),
    restart: () => this.aRestart(), disconnect: () => this.aDisconnect(), mockError: () => this.aMockError(),
  };

  private pickAction(): string {
    const total = WEIGHTS.reduce((a, [, w]) => a + w, 0);
    let x = this.rng.float() * total;
    for (const [name, w] of WEIGHTS) {
      x -= w;
      if (x < 0) return name;
    }
    return 'open';
  }

  async doAction(name: string): Promise<void> {
    const i = ++this.actionCount;
    const t0 = Date.now();
    const rec: ActionRec = { i, t: new Date(t0).toISOString(), action: name };
    this.ring.push(rec);
    if (this.ring.length > 500) this.ring.shift();
    try {
      const detail = await withTimeout(this.actions[name]!(), 6 * 60_000, `action ${name}`);
      rec.detail = detail;
      rec.ok = true;
      const d = detail as { session?: string } | undefined;
      if (d?.session) rec.session = d.session;
    } catch (e) {
      rec.ok = false;
      rec.detail = { error: (e as Error).message };
      this.note('action-error', { action: name, error: (e as Error).stack?.slice(0, 600) ?? String(e) });
    }
    rec.ms = Date.now() - t0;
    const at = this.ring.indexOf(rec);
    if (at >= 0) this.ring.splice(at, 1);
    this.record(rec);
  }

  // ===============================================================================================
  // Monitors
  // ===============================================================================================

  startMonitors(): void {
    this.timers.push(setInterval(() => void this.liveness(), 5000));
    this.timers.push(setInterval(() => void this.stuckCheck(), 5000));
    this.timers.push(setInterval(() => void this.minuteSample(), 60_000));
  }

  private async liveness(): Promise<void> {
    if (this.monitorBusy.live || this.stopping) return;
    this.monitorBusy.live = true;
    try {
      for (const ss of this.sessions) {
        if (ss.down || ss.needsRestart || ss.pid === undefined) continue;
        if (!alive(ss.pid)) {
          await sleep(500);
          if (ss.down || ss.needsRestart) continue;
          this.fail('crash', { why: 'the agent process is gone', pid: ss.pid, sessionState: ss.s?.state, lastActions: this.ring.slice(-5).map((r) => `${r.i} ${r.action}`) }, ss.key);
          ss.needsRestart = true;
        } else if (ss.s?.state === 'disconnected' && Date.now() - (ss.s.disconnectedAt ?? Date.now()) > 30_000 && this.notedDisconnect.get(ss.key) !== ss.s.id) {
          // The agent is alive, but its session stayed disconnected: it did not reconnect.
          this.notedDisconnect.set(ss.key, ss.s.id);
          this.fail('no-reconnect', { pid: ss.pid, since: ss.s.disconnectedAt }, ss.key);
        }
      }
    } finally {
      this.monitorBusy.live = false;
    }
  }

  /** A grid that is still blank 10 s after its session became idle (no job running, not stale or disconnected). */
  private async stuckCheck(): Promise<void> {
    if (this.monitorBusy.stuck || this.stopping) return;
    this.monitorBusy.stuck = true;
    try {
      for (const t of [...this.tabs]) {
        if (t.panel.disposed || !t.panel.panel.visible) {
          t.blankSince = undefined;
          continue;
        }
        const s = await this.snap(t, 3000);
        if (!s) continue;
        const suspect = s.initialized && s.blank && !s.jobText && !s.stale && !s.errorText && s.session === 'idle';
        if (!suspect) {
          t.blankSince = undefined;
          t.stuckReported = false;
          continue;
        }
        t.blankSince ??= Date.now();
        if (Date.now() - t.blankSince > 10_000 && !t.stuckReported) {
          t.stuckReported = true;
          this.fail('stuck-grid', { tab: t.name, firstRow: s.firstRow, inflight: s.inflight, status: s.statusText, counters: s.counters, blankForMs: Date.now() - t.blankSince }, t.ss.key);
        }
      }
    } finally {
      this.monitorBusy.stuck = false;
    }
  }

  private async procMem(pids: number[]): Promise<Map<number, ProcMem>> {
    const out = new Map<number, ProcMem>();
    const ids = [...new Set(pids.filter((p) => p > 0 && alive(p)))];
    if (!ids.length) return out;
    if (process.platform === 'win32') {
      const text = await new Promise<string>((resolve) => {
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          `Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue | Select-Object Id,PrivateMemorySize64,WorkingSet64 | ConvertTo-Json -Compress`],
        { windowsHide: true, timeout: 20_000 }, (_e, stdout) => resolve(stdout ?? ''));
      });
      try {
        const j = JSON.parse(text) as { Id: number; PrivateMemorySize64: number; WorkingSet64: number } | { Id: number; PrivateMemorySize64: number; WorkingSet64: number }[];
        for (const p of Array.isArray(j) ? j : [j]) out.set(p.Id, { pid: p.Id, privateMB: r1(p.PrivateMemorySize64 / MB), workingSetMB: r1(p.WorkingSet64 / MB) });
      } catch { /* there is no output */ }
    } else {
      for (const pid of ids) {
        try {
          const st = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
          const kb = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(st)?.[1] ?? NaN);
          out.set(pid, { pid, privateMB: r1((kb('RssAnon') || kb('VmData')) / 1024), workingSetMB: r1(kb('VmRSS') / 1024) });
        } catch {
          const rss = await new Promise<string>((resolve) => execFile('ps', ['-o', 'rss=', '-p', String(pid)], (_e, so) => resolve(so ?? '')));
          out.set(pid, { pid, privateMB: null, workingSetMB: r1(Number(rss.trim()) / 1024) });
        }
      }
    }
    return out;
  }

  async sample(checkpoint?: number): Promise<MemSample> {
    const mu = process.memoryUsage();
    const pids = [process.pid, ...this.sessions.map((ss) => ss.pid ?? 0)];
    const mem = await this.procMem(pids);
    const agents: Partial<Record<Key, ProcMem>> = {};
    for (const ss of this.sessions) {
      const m = ss.pid !== undefined ? mem.get(ss.pid) : undefined;
      if (m) agents[ss.key] = m;
    }
    const pane = await this.api.variables.probe(undefined, 10_000).catch(() => undefined);
    const tabsMB: (number | null)[] = [];
    for (const t of this.tabs) {
      if (!t.panel.panel.visible) continue;
      const s = await this.snap(t, 5000);
      tabsMB.push(s?.heapMB ?? null);
    }
    const paneMB = pane?.heapMB ?? null;
    if (paneMB !== null) this.heapMax.paneMB = Math.max(this.heapMax.paneMB, paneMB);
    for (const h of tabsMB) if (h !== null) this.heapMax.tabMB = Math.max(this.heapMax.tabMB, h);
    const s: MemSample = {
      t: this.ts(), minute: r1((Date.now() - this.t0) / 60_000), ...(checkpoint !== undefined ? { checkpoint } : {}),
      host: { rssMB: r1(mu.rss / MB), heapUsedMB: r1(mu.heapUsed / MB), privateMB: mem.get(process.pid)?.privateMB ?? null },
      agents, webviews: { paneMB, tabsMB },
    };
    this.memory.push(s);
    return s;
  }

  /** Every 60 s: the memory, and a heartbeat from each visible webview (3 missed heartbeats in a row are a failure). */
  private async minuteSample(): Promise<void> {
    if (this.monitorBusy.mem || this.stopping || this.inCheckpoint) return;
    this.monitorBusy.mem = true;
    try {
      await this.sample();
      const beat = async (id: string, f: () => Promise<unknown>) => {
        try {
          await f();
          this.heartbeatMisses.set(id, 0);
        } catch {
          const n = (this.heartbeatMisses.get(id) ?? 0) + 1;
          this.heartbeatMisses.set(id, n);
          if (n === 3) this.fail('webview-heartbeat', { webview: id, misses: n });
        }
      };
      await beat('pane', () => this.api.variables.probe(undefined, 10_000));
      for (const t of this.tabs) if (t.panel.panel.visible && !t.panel.disposed) await beat(`tab ${t.n} ${t.name}`, () => t.panel.probe(5000));
      this.writePartial();
    } finally {
      this.monitorBusy.mem = false;
    }
  }

  // ===============================================================================================
  // Probes and checkpoints
  // ===============================================================================================

  /** A one-line probe into each real session that must be idle: it must run within 60 s. */
  async probes(why: string): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const ss of this.realSessions()) {
      if (ss.busyUntil > Date.now()) {
        const wait = ss.busyUntil - Date.now();
        if (wait > 30_000) {
          out[ss.key] = { skipped: 'busy by design' };
          continue;
        }
        await sleep(wait);
      }
      const r = await ss.run('', true, 60_000);
      out[ss.key] = { ok: r.ok, ms: r.ms };
      if (!r.ok) this.fail('prompt-timeout', { why, error: r.error, pidAlive: alive(ss.pid), state: ss.s?.state }, ss.key);
    }
    return out;
  }

  async checkpoint(k: number): Promise<void> {
    this.inCheckpoint = true;
    const t0 = Date.now();
    try {
      for (const t of [...this.tabs]) t.panel.dispose();
      const probes: Record<string, unknown> = {};
      for (const ss of this.live()) {
        if (ss.key === 'mock') continue;
        if (ss.busyUntil > Date.now()) await sleep(Math.min(60_000, ss.busyUntil - Date.now()));
        const r = await ss.run(ss.lang === 'python' ? '_sk.reset(globals())' : 'Soak.reset()', true, 120_000);
        probes[ss.key] = { ok: r.ok, ms: r.ms, ...(r.liveMB !== undefined ? { liveMB: r.liveMB } : {}) };
        if (!r.ok) this.fail('prompt-timeout', { why: `checkpoint ${k}`, error: r.error, pidAlive: alive(ss.pid), state: ss.s?.state }, ss.key);
      }
      const model = this.api.variables.model;
      if (model?.epoch != null) model.handle({ kind: 'pin', epoch: model.epoch, pinned: false });
      await this.api.variables.probe(undefined, 10_000, { type: '' }).catch(() => undefined);
      if (this.scratchDoc) await vscode.window.showTextDocument(this.scratchDoc, { preview: false });
      await sleep(5000);
      // Python on Linux: the memory in use after the pause, because polars gives its memory back a few seconds late.
      for (const ss of process.platform === 'linux' ? this.live().filter((x) => x.lang === 'python' && x.key !== 'mock') : []) {
        const r = await ss.run('', true, 60_000);
        if (r.liveMB !== undefined) probes[ss.key] = { ...(probes[ss.key] as object), liveMB: r.liveMB };
      }
      const sample = await this.sample(k);
      for (const [key, p] of Object.entries(probes) as [Key, { liveMB?: number }][]) {
        const a = sample.agents[key];
        if (a && p.liveMB !== undefined) a.liveMB = p.liveMB;
      }
      this.checkpoints.push({ k, t: this.ts(), minute: sample.minute, probes, sample });
      this.log.info(`soak: checkpoint ${k} in ${Date.now() - t0} ms: ${JSON.stringify({ host: sample.host, agents: sample.agents })}`);
    } finally {
      this.inCheckpoint = false;
      this.writePartial();
    }
  }

  // ===============================================================================================
  // The run
  // ===============================================================================================

  async setup(): Promise<void> {
    const want = this.keys;
    const py = pythonForChecks();
    const kpy = process.env.VARPANE_NB_PYTHON;
    this.scratchDoc = vscode.Uri.file(path.join(this.ws, 'notes.txt'));
    fs.writeFileSync(this.scratchDoc.fsPath, 'The soak test switches to this editor to hide the table tabs.\n');
    await vscode.commands.executeCommand('envViewer.variables.focus');
    const add = async (key: Key, f: () => Promise<SoakSession>) => {
      if (!want.has(key)) return;
      const t0 = Date.now();
      try {
        const ss = await f();
        ss.down = false;
        this.sessions.push(ss);
        this.log.info(`soak: ${key} ready in ${Date.now() - t0} ms`);
      } catch (e) {
        this.fail('setup', { error: (e as Error).stack ?? String(e) }, key);
      }
    };
    await add('mock', () => this.startMock());
    if (!py) this.fail('setup', 'no Python with pandas, polars and pyarrow (VARPANE_INT_PYTHON)');
    else {
      await add('py', () => this.startPyRepl(py));
      const server = pythonServerPath();
      if (want.has('native') && !server) this.fail('setup', 'the Python extension (python_server.py) is not installed', 'native');
      else if (server) await add('native', () => this.startNative(py, server));
    }
    if (want.has('jl') || want.has('ijulia')) {
      const js = await juliaSetup(this.api, this.repo, 'soak');
      if (typeof js === 'string') this.fail('setup', js, 'jl');
      else await add('jl', () => this.startJulia(js));
    }
    if (want.has('nb') || want.has('ijulia')) {
      if (!kpy) this.fail('setup', 'no kernel Python (VARPANE_NB_PYTHON: run through test/integration/run.mjs --suite soak)');
      else {
        await add('nb', () => this.startNotebook(kpy));
        await add('ijulia', () => this.startIJulia(kpy));
      }
    }
  }

  async run(): Promise<void> {
    this.t0 = Date.now();
    this.deadline = this.t0 + this.minutes * 60_000;
    this.log.info(`soak: ${this.minutes} min, seed ${this.seed}, sessions ${this.sessions.map((s) => s.key).join(', ')}, checkpoints every ${r1(this.checkpointMs / 60_000)} min`);
    await this.sample();
    this.startMonitors();
    let nextCheckpoint = this.t0 + this.checkpointMs;
    let nextProbe = this.t0 + this.probeMs;
    let k = 0;
    while (Date.now() < this.deadline - 5000) {
      if (Date.now() >= nextCheckpoint) {
        await this.checkpoint(++k);
        nextCheckpoint += this.checkpointMs;
        nextProbe = Date.now() + this.probeMs;
        continue;
      }
      if (Date.now() >= nextProbe) {
        const tp = Date.now();
        const p = await this.probes('periodic');
        this.record({ i: ++this.actionCount, t: new Date(tp).toISOString(), ms: Date.now() - tp, action: 'probe', ok: true, detail: p });
        nextProbe = Date.now() + this.probeMs;
        continue;
      }
      const crashed = this.sessions.find((ss) => ss.needsRestart && !ss.down);
      if (crashed) {
        const r = await this.restartSession(crashed, 'after a crash');
        this.record({ i: ++this.actionCount, t: this.ts(), action: 'recover', ok: !(r as { error?: string }).error, detail: r });
        continue;
      }
      let name = this.pickAction();
      if (this.tabs.length === 0 && ['close', 'scroll', 'sort', 'filter', 'search', 'cancel', 'copy', 'popover', 'reopenStale'].includes(name)) name = 'open';
      await this.doAction(name);
      await sleep(this.rng.range(150, 1200));
    }
    // The last checkpoint, at the end.
    await this.checkpoint(++k);
    const tp = Date.now();
    const p = await this.probes('final');
    this.record({ i: ++this.actionCount, t: new Date(tp).toISOString(), ms: Date.now() - tp, action: 'probe', ok: true, detail: p });
  }

  async teardown(): Promise<void> {
    this.stopping = true;
    for (const t of this.timers) clearInterval(t);
    for (const t of [...this.tabs]) t.panel.dispose();
    for (const ss of this.sessions) {
      ss.down = true;
      await withTimeout(ss.close(), 30_000, `close ${ss.key}`).catch(() => undefined);
    }
    // Notebooks that ran cells have changes: revert and close them, so that the window closes without a question.
    for (let i = 0; i < 12 && vscode.window.tabGroups.all.some((g) => g.tabs.length > 0); i++) {
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor').then(undefined, () => undefined);
      await sleep(100);
    }
    for (const h of this.restoreHooks.reverse()) {
      try { h(); } catch { /* continue to restore */ }
    }
  }

  // ===============================================================================================
  // Results
  // ===============================================================================================

  criteria(): Record<string, { ok: boolean; [k: string]: unknown }> {
    const crashes = this.failures.filter((f) => ['crash', 'prompt-timeout', 'session-exception', 'webview-heartbeat', 'uncaught-host', 'no-reconnect'].includes(f.kind));
    const unexpected = this.failures.filter((f) => ['unexpected-error', 'framing-error', 'uncaught-webview', 'uncaught-host'].includes(f.kind));
    const stuck = this.failures.filter((f) => f.kind === 'stuck-grid');
    const setup = this.failures.filter((f) => f.kind === 'setup');
    // Memory: the host from the first checkpoint to the last. Each agent process over the checkpoints that occurred
    // during its life, from its first warm checkpoint (at least one interval after its start: the compiler and the
    // caches warm up first) to its last. A process with fewer than two warm checkpoints is not compared. For Julia, the
    // measure is the heap in use after the full collection of the checkpoint (its private bytes keep the memory that
    // the collector freed, and change by a few hundred MB in both directions). For Python on Linux, the measure is the
    // memory in use too, because glibc keeps memory that the worker threads freed (live_bytes() of bench/soak.py). For
    // the other processes, the measure is the private bytes. The mock is a test double: the result shows it, but does not judge it.
    const cps = this.checkpoints;
    const growth: Record<string, unknown> = {};
    let memOk = true;
    if (cps.length >= 2) {
      const first = cps[0]!.sample, last = cps[cps.length - 1]!.sample;
      const g = (last.host.privateMB ?? last.host.rssMB) - (first.host.privateMB ?? first.host.rssMB);
      growth.host = { firstMB: first.host.privateMB ?? first.host.rssMB, lastMB: last.host.privateMB ?? last.host.rssMB, growthMB: r1(g), heapUsedGrowthMB: r1(last.host.heapUsedMB - first.host.heapUsedMB) };
      if (g >= 100) memOk = false;
      for (const key of ALL_KEYS) {
        const pids = [...new Set(cps.map((c) => c.sample.agents[key]?.pid).filter((p): p is number => p !== undefined))];
        if (pids.length === 0) continue;
        const julia = key === 'jl' || key === 'ijulia';
        const pythonLive = !julia && key !== 'mock' && process.platform === 'linux';
        const live = julia || pythonLive;
        const measure = (m: ProcMem) => (live ? m.liveMB ?? null : m.privateMB ?? m.workingSetMB);
        const compared: unknown[] = [];
        let worst = -Infinity;
        for (const pid of pids) {
          const started = this.pidStart.get(pid) ?? this.t0;
          const warm = cps.filter((c) => c.sample.agents[key]?.pid === pid && Date.parse(c.t) >= started + this.checkpointMs * 0.9)
            .map((c) => ({ k: c.k, m: c.sample.agents[key]! })).filter((x) => measure(x.m) !== null);
          if (warm.length < 2) continue;
          const f = warm[0]!, l = warm[warm.length - 1]!;
          const d = measure(l.m)! - measure(f.m)!;
          worst = Math.max(worst, d);
          compared.push({ pid, checkpoints: `${f.k}-${l.k}`, firstMB: measure(f.m), lastMB: measure(l.m), growthMB: r1(d),
            ...(live ? { privateGrowthMB: r1((l.m.privateMB ?? 0) - (f.m.privateMB ?? 0)) } : {}) });
        }
        const judged = key !== 'mock';
        if (judged && worst >= 100) memOk = false;
        // A run of one hour or more must compare each judged session. A shorter run may not be able to do this.
        if (judged && compared.length === 0 && this.minutes >= 60) memOk = false;
        growth[key] = compared.length
          ? { measure: julia ? 'live heap' : pythonLive ? 'memory in use' : 'private bytes', maxGrowthMB: r1(worst), compared, notCompared: pids.length - compared.length, ...(judged ? {} : { note: 'reported, not judged (test double)' }) }
          : { note: 'not compared: no process lived through two warm checkpoints', processes: pids.length };
      }
    } else growth.note = 'fewer than two checkpoints';
    const heapOk = this.heapMax.paneMB < 150 && this.heapMax.tabMB < 150;
    return {
      zeroSessionCrashes: { ok: crashes.length === 0, n: crashes.length },
      zeroUnexpectedErrors: { ok: unexpected.length === 0, n: unexpected.length },
      memoryGrowthUnder100MB: { ok: memOk && cps.length >= 2, ...growth },
      webviewsUnder150MB: { ok: heapOk, paneMaxMB: this.heapMax.paneMB, tabMaxMB: this.heapMax.tabMB },
      noStuckGrid: { ok: stuck.length === 0, n: stuck.length },
      allSessionsStarted: { ok: setup.length === 0 && this.sessions.length === this.keys.size, started: this.sessions.map((s) => s.key), wanted: [...this.keys] },
    };
  }

  result(finished: boolean): Record<string, unknown> {
    const crit = this.criteria();
    const q = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))]! : null; };
    return {
      suite: 'soak', vscode: vscode.version, platform: process.platform, electronNode: process.versions.node,
      startedAt: this.startedAt, finishedAt: this.ts(), finished, hostPid: process.pid,
      options: { minutes: this.minutes, seed: this.seed, rows: this.rows, sessions: [...this.keys], checkpointMinutes: r1(this.checkpointMs / 60_000), probeMinutes: r1(this.probeMs / 60_000), weights: Object.fromEntries(WEIGHTS) },
      replay: `npm run integration -- --suite soak --minutes ${this.minutes} --seed ${this.seed}`,
      ok: finished && Object.values(crit).every((c) => c.ok),
      criteria: crit,
      sessions: Object.fromEntries(this.sessions.map((ss) => [ss.key, { ...(this.sessionInfo[ss.key] as object), restarts: ss.restarts }])),
      actions: {
        total: this.actionCount,
        byName: Object.fromEntries([...this.byAction].map(([k, v]) => [k, { n: v.n, failed: v.failed, p50ms: q(v.ms, 0.5), p95ms: q(v.ms, 0.95), maxMs: v.ms.length ? Math.max(...v.ms) : null }])),
      },
      failures: this.failures,
      anomalies: { counts: Object.fromEntries(this.anomalyCounts), list: this.anomalies },
      errors: [...this.errors.values()].sort((a, b) => b.count - a.count),
      user: {
        notifications: this.notifications, notificationsObserved: this.notificationsObserved,
        statusSentences: Object.fromEntries([...this.sentences].sort((a, b) => b[1] - a[1]).slice(0, 80)),
        scroll: this.scroll, copies: this.copies,
        slowJobsCancelled: this.slowCancelled,
        openToFirstPaintMs: { n: this.opens.length, p50: q(this.opens, 0.5), p95: q(this.opens, 0.95), max: this.opens.length ? Math.max(...this.opens) : null },
        logErrors: this.logErrorCount, logWarnings: this.logWarnCount, logErrorLines: this.logErrors.slice(0, 50),
      },
      memory: { checkpoints: this.checkpoints, samples: this.memory, heapMax: this.heapMax },
      lastActions: this.ring,
    };
  }

  writePartial(): void {
    try {
      fs.writeFileSync(this.outPath, JSON.stringify(this.result(false), null, 1));
    } catch { /* optional step */ }
  }
}

/**
 * The soak suite. If the result file of this run exists (the run writes it continuously) and shows that the run
 * did not finish, the extension host restarted during the run. That is a failure, and the run stops.
 */
export async function runSoak(api: VarPaneApi, outPath: string, repo: string): Promise<Record<string, unknown>> {
  if (fs.existsSync(outPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(outPath, 'utf8')) as Record<string, unknown>;
      if (prev.suite === 'soak' && prev.finished === false) {
        const failures = [...(prev.failures as Finding[] ?? []), { t: new Date().toISOString(), kind: 'crash', session: 'extension host', detail: { why: 'the extension host restarted during the soak', oldPid: prev.hostPid, newPid: process.pid } }];
        return { ...prev, failures, finished: true, ok: false, hostRestarted: true };
      }
    } catch { /* the file is not from this run */ }
  }
  const soak = new Soak(api, repo, outPath);
  soak.installObservers();
  try {
    await soak.setup();
    soak.writePartial();
    if (soak.sessions.length > 0) await soak.run();
  } catch (e) {
    soak.fail('driver', (e as Error).stack ?? String(e));
  } finally {
    await soak.teardown();
  }
  return soak.result(true);
}
