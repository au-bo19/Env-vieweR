/**
 * Checks with real Julia sessions in a real VS Code window (npm run integration), and the Julia
 * grid benchmark (npm run bench:jl). They need Julia and the scratch environment
 * .cache/julia-depot/environments/varpane-test (npm run jl:env). run.mjs gives VARPANE_INT_JULIA.
 *
 * Sessions (never the ~/.julia of the user):
 * - plain REPL: a terminal that runs `julia -i`. Its first depot is a scratch depot with
 *   config/startup.jl, which contains the Env vieweR line (src/julia/startupFile.ts writes it, as Enable does).
 *   First, the agent is precompiled into the Env vieweR depot of this window, as the background precompilation does.
 * - VSCodeServer: scripts/terminalserver/terminalserver.jl of the installed Julia extension, started the way the Julia
 *   extension starts it, but with a JSON-RPC pipe of this module instead of the extension's pipe. Its `repl/runcode`
 *   request is Shift+Enter. The real Julia extension needs a manual check.
 */
import * as vscode from 'vscode';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { VarPaneApi } from '../extension.ts';
import type { Session } from '../sessions/registry.ts';
import { bundledDepots, probeJulia, type JuliaInfo } from '../julia/precompile.ts';
import { enableStartup } from '../julia/startupFile.ts';
import { openTable, runPlan, waitForSnapshot, type GridBenchDeps, type OpenedTable } from './gridBench.ts';
import { measureHeaderSorts, runRealSortChecks } from './realSortChecks.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Check = (name: string, ok: boolean, detail?: unknown) => void;
type PhaseResult = Record<string, number | null | undefined>;
const fwd = (p: string) => p.replaceAll('\\', '/');

async function until(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) return false;
    await sleep(25);
  }
  return true;
}

export async function nextJuliaSession(api: VarPaneApi, since: number, timeoutMs: number): Promise<Session> {
  const t0 = Date.now();
  for (;;) {
    const s = api.registry.all().find((x) => x.hello.language === 'julia' && x.connectedAt >= since && x.state !== 'disconnected');
    if (s) return s;
    if (Date.now() - t0 > timeoutMs) throw new Error('no Julia session connected in time (startup line, precompiled agent?)');
    await sleep(50);
  }
}

async function waitForVars(api: VarPaneApi, s: Session, names: string[], timeoutMs: number): Promise<boolean> {
  const t0 = Date.now();
  while (!names.every((n) => s.vars.has(n))) {
    if (Date.now() - t0 > timeoutMs || s.state === 'disconnected') return false;
    if (s.state === 'idle') await api.registry.refreshVariables(s.id);
    await sleep(150);
  }
  return true;
}

export interface JuliaSetup {
  j: JuliaInfo;
  repo: string;
  testEnv: string;
  depotPath: string; // JULIA_DEPOT_PATH: the scratch user depot (startup.jl), the package depot, the bundled depots
}

/** Julia, the scratch environment, a scratch user depot with the startup line, and a precompiled agent. */
export async function juliaSetup(api: VarPaneApi, repo: string, name: string): Promise<JuliaSetup | string> {
  const exe = process.env.VARPANE_INT_JULIA ?? 'julia';
  const j = probeJulia(exe);
  if (!j) return `no Julia (${exe})`;
  const pkgDepot = path.join(repo, '.cache', 'julia-depot');
  const testEnv = path.join(pkgDepot, 'environments', 'varpane-test');
  if (!fs.existsSync(path.join(testEnv, 'Manifest.toml'))) return 'no scratch environment: run npm run jl:env';
  const userDepot = path.join(repo, '.cache', 'julia-int', name);
  fs.rmSync(path.join(userDepot, 'config'), { recursive: true, force: true });
  enableStartup(path.join(userDepot, 'config', 'startup.jl'));
  await api.julia.precompile(false, [j]); // into the Env vieweR depot of this window (VARPANE_JULIA_DEPOT)
  return { j, repo, testEnv, depotPath: [userDepot, pkgDepot, ...bundledDepots(j.bindir)].join(path.delimiter) };
}

const framesInclude = (repo: string) => `include("${fwd(path.join(repo, 'bench', 'frames.jl'))}")`;
/** The stall that is important for Julia: user code that never yields. */
const stall = (ms: number) => `vp_t0 = time(); while time() - vp_t0 < ${ms / 1000} end`;

export async function startJuliaTerminal(api: VarPaneApi, js: JuliaSetup, name: string): Promise<{ term: vscode.Terminal; s: Session; control: (cmd: string) => void; tStart: number }> {
  const tStart = Date.now();
  const term = vscode.window.createTerminal({
    name, shellPath: js.j.exe,
    shellArgs: ['-i', '--banner=no', `--project=${js.testEnv}`, '--threads=auto'],
    env: { JULIA_DEPOT_PATH: js.depotPath },
  });
  const s = await nextJuliaSession(api, tStart, 60000);
  const control = (cmd: string) => {
    const [c, a] = cmd.split(/\s+/);
    if (c === 'run' || c === 'runasync') term.sendText(stall(Number(a ?? 1000)));
    else if (c === 'drop') term.dispose();
    else if (c === 'quit') term.sendText('exit()');
  };
  return { term, s, control, tStart };
}

const deps = (api: VarPaneApi): GridBenchDeps => ({ registry: api.registry, mocks: api.mocks, env: api.env, tables: api.tables, log: api.log });

// =================================================================================================
// npm run integration
// =================================================================================================

export async function runJuliaChecks(api: VarPaneApi, res: Record<string, unknown>, check: Check, repo: string): Promise<void> {
  const js = await juliaSetup(api, repo, 'plain');
  if (typeof js === 'string') {
    check('Julia checks: Julia and the scratch environment', false, js);
    return;
  }
  const out: Record<string, unknown> = { julia: js.j.version };
  res.julia = out;
  await vscode.commands.executeCommand('envViewer.variables.focus');

  // ---- a plain Julia REPL through the startup line ----
  const { term, s, control, tStart } = await startJuliaTerminal(api, js, 'Env vieweR Julia (plain)');
  out.connectMs = s.connectedAt - tStart;
  // The pane is visible, so the registry gets the variables when the session connects. The first list is complete when varsGeneration is set.
  const firstListed = await until(() => s.varsGeneration !== null, 15000);
  out.firstListingMs = firstListed ? Date.now() - tStart : null;
  check('a Julia REPL loads the agent through the startup line and is listed', s.hello.kind === 'repl' && s.hello.frontend === 'basic' && firstListed,
    { frontend: s.hello.frontend, label: s.label, version: s.hello.language_version, connectMs: out.connectMs, firstListingMs: out.firstListingMs });

  const tBuild = Date.now();
  term.sendText(`${framesInclude(repo)}; df = light_df(30_000_000); nothing`);
  const listed = await waitForVars(api, s, ['df'], 600000);
  out.buildAndListMs = Date.now() - tBuild;
  const df = s.vars.get('df');
  check('the pane lists the 30M × 8 DataFrame', listed && df?.shape?.[0] === 30_000_000 && df.viewable && df.summary === '30000000×8 DataFrame',
    { df: df && { type: df.type_name, shape: df.shape, size: df.size_bytes, summary: df.summary } });

  term.sendText('vp_x = 41');
  await waitForVars(api, s, ['vp_x'], 15000);
  await sleep(300);
  const after = await api.variables.probe();
  check('a command updates the pane with a diff, rewriting only changed rows', after.visible.some((r) => r[0] === 'vp_x' && r[3] === '41')
    && after.lastVarsUpdatedRows >= 1 && after.lastVarsUpdatedRows <= 4, { rowsRewritten: after.lastVarsUpdatedRows });
  term.sendText('vp_x = 42');
  await until(() => s.vars.get('vp_x')?.summary === '42', 15000);
  await sleep(300);
  const changed = await api.variables.probe();
  check('a changed value rewrites exactly its row', changed.visible.some((r) => r[0] === 'vp_x' && r[3] === '42') && changed.lastVarsUpdatedRows === 1,
    { rowsRewritten: changed.lastVarsUpdatedRows });

  let t: OpenedTable | undefined;
  try {
    t = await openTable(deps(api), s, s.vars.get('df')!, control, () => {});
    out.openToFirstPaintMs = t.openToFirstPaintMs;
    check('the 30M-row DataFrame opens in the grid and paints its first rows', t.first.nrows === 30_000_000 && t.first.sample[0]?.[0] === '0',
      { openToFirstPaintMs: t.openToFirstPaintMs, sample: t.first.sample[0]?.slice(0, 8) });
    await gridSmokeJulia(t, out, check);
    // Sort, filter, search, TOO_LARGE and re-apply on the real session. light_df: f64 is column 1,
    // str is column 5 (w00000 to w00999, hashed, 5% missing, so there are no exact counts).
    const sortRes: Record<string, unknown> = {};
    out.sort = sortRes;
    const mem = 'Base.loaded_modules[Base.PkgId(Base.UUID("370917b8-0573-44bd-a6dc-d8fdacce4469"), "VarPaneAgent")].MEMORY_OVERRIDE[]';
    await runRealSortChecks(t, {
      label: 'Julia', nrows: 30_000_000, numCol: 1, strCol: 5, filterText: 'w001', narrowText: 'w0012', searchText: 'w00123',
      send: (c) => term.sendText(c),
      tooLargeOn: `${mem} = () -> (16 << 30, (1 << 30) + 10^6); nothing`,
      tooLargeOff: `${mem} = nothing; nothing`,
      reapply: {
        build: 'vp_r = light_df(1_000_000); nothing',
        rebind: 'vp_keep = vp_r; vp_r = light_df(1_000_000); nothing',
        inPlace: (add) => `vp_r[:, :f64] = vp_r.id .+ ${add}.0; nothing`, // vp_r.f64 .= … would make a new column
        open: async () => {
          if (!(await waitForVars(api, s, ['vp_r'], 60000))) throw new Error('vp_r was not listed');
          return openTable(deps(api), s, s.vars.get('vp_r')!, control, () => {});
        },
      },
    }, sortRes, check);
    // view_stale: the name now holds a different frame. Julia frees the old frame only at the next GC. So the first
    // note is "Data changed" (or "Variable removed" after the collection). Reopen shows the new frame.
    const auto0 = t.panel.relay.stats.autoReapplies;
    term.sendText('df = df[1:1000, :]; GC.gc()');
    const st = await waitForSnapshot(t.panel, (x) => x.stale === 'data_changed' || x.stale === 'removed', 20000);
    check('rebinding the variable shows the stale note with Reopen (view_stale)', st.ok, { stale: st.snap?.stale, ms: st.ms,
      status: st.snap?.statusText, autoReapplies: t.panel.relay.stats.autoReapplies - auto0 });
    t.panel.relay.beforeReopen?.();
    void t.panel.relay.reopen();
    const re = await waitForSnapshot(t.panel, (x) => x.initialized && x.nrows === 1000 && x.firstPaintAt !== null && !x.stale, 15000);
    check('Reopen opens the new value', re.ok, { nrows: re.snap?.nrows });
  } catch (e) {
    check('Julia grid checks', false, (e as Error).stack ?? String(e));
  } finally {
    t?.panel.dispose();
  }

  await vscode.commands.executeCommand('workbench.view.explorer');
  const hidden = await until(() => !api.variables.listing, 5000);
  const g = s.varsGeneration;
  term.sendText('vp_hidden = 1');
  await until(() => s.varsDirty, 5000);
  await sleep(800);
  const noListing = s.varsGeneration === g && !s.vars.has('vp_hidden');
  await vscode.commands.executeCommand('envViewer.variables.focus');
  const relisted = await until(() => s.vars.has('vp_hidden'), 10000);
  check('Julia: while the pane is hidden nothing is listed; shown again, it lists', hidden && noListing && relisted, { hidden, noListing, relisted });

  term.dispose();
  check('closing the Julia terminal disconnects the session', await until(() => s.state === 'disconnected', 10000));

  await vscodeServerChecks(api, js, out, check);
}

async function gridSmokeJulia(t: OpenedTable, out: Record<string, unknown>, check: Check): Promise<void> {
  const cold = await runPlan(t, { phases: ['baseline', 'wheel-cold'], soakMs: 0, wheelPxPerS: 6000, seed: 1 }, 60000);
  const wc = (cold.phases as Record<string, PhaseResult>)['wheel-cold']!;
  const after = await t.panel.probe();
  check('Julia grid: wheel fling from row 12.3M, right rows, no placeholders at wheel speed, no missed 60 fps frames',
    after.firstRow > 12_300_000 && after.sample[0]?.[0] === String(after.firstRow) && wc.violations === 0 && wc.missed60 === 0,
    { firstRow: after.firstRow, id: after.sample[0]?.[0], violations: wc.violations, missed60: wc.missed60, drawP95: wc.drawP95 });
  const busy = await runPlan(t, { phases: ['baseline', 'busy'], soakMs: 0, wheelPxPerS: 6000, seed: 2 }, 60000);
  const b = (busy.phases as Record<string, PhaseResult>).busy!;
  out.gridSmoke = { 'wheel-cold': wc, busy: b };
  check('Julia grid: a 2 s non-yielding loop while scrolling shows busy, cancels scrolled-past requests, refills, no missed frames',
    b.busyShownMs != null && b.busyShownMs < 400 && b.violations === 0 && b.missed60 === 0,
    { busyShownMs: b.busyShownMs, recoverMs: b.recoverMs, cancelsSent: b.cancelsSent, violations: b.violations, missed60: b.missed60 });
  const before = await t.panel.probe();
  await vscode.commands.executeCommand('workbench.action.files.newUntitledFile');
  await sleep(500);
  t.panel.panel.reveal();
  const restored = await waitForSnapshot(t.panel, (x) => x.initialized && x.firstPaintAt !== null, 10000);
  check('Julia grid: hidden and shown again, the tab reloads at the same row',
    restored.ok && restored.snap?.firstRow === before.firstRow && restored.snap?.sample[0]?.[0] === before.sample[0]?.[0],
    { before: before.firstRow, after: restored.snap?.firstRow });
}

// ---- the VSCodeServer path: terminalserver.jl with the JSON-RPC pipe of this module ------------------

function juliaExtensionDir(): string | undefined {
  const dir = process.env.VARPANE_INT_EXTENSIONS ?? path.join(os.homedir(), '.vscode', 'extensions');
  try {
    return fs.readdirSync(dir).filter((d) => d.startsWith('julialang.language-julia-')).sort()
      .map((d) => path.join(dir, d)).filter((p) => fs.existsSync(path.join(p, 'scripts', 'terminalserver', 'terminalserver.jl'))).at(-1);
  } catch {
    return undefined;
  }
}

/** A small replacement for the JSON-RPC side of the Julia extension (Content-Length framing). */
class ReplRpc {
  private sock: net.Socket | undefined;
  private buf = Buffer.alloc(0);
  private next = 1;
  private pending = new Map<number, (m: Record<string, unknown>) => void>();
  readonly server: net.Server;
  readonly connected: Promise<void>;
  constructor(pipe: string) {
    let ok!: () => void;
    this.connected = new Promise((r) => (ok = r));
    this.server = net.createServer((s) => {
      this.sock = s;
      s.on('data', (d) => this.onData(d));
      ok();
    }).listen(pipe);
  }
  private send(o: object): void {
    const b = Buffer.from(JSON.stringify(o));
    this.sock!.write(`Content-Length: ${b.length}\r\n\r\n`);
    this.sock!.write(b);
  }
  private onData(d: Buffer): void {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const i = this.buf.indexOf('\r\n\r\n');
      if (i < 0) return;
      const n = Number(/Content-Length: (\d+)/.exec(this.buf.subarray(0, i).toString())?.[1] ?? 0);
      if (this.buf.length < i + 4 + n) return;
      const m = JSON.parse(this.buf.subarray(i + 4, i + 4 + n).toString()) as Record<string, unknown>;
      this.buf = this.buf.subarray(i + 4 + n);
      if (m.method && m.id !== undefined) this.send({ jsonrpc: '2.0', id: m.id, result: null }); // a request from Julia
      else if (!m.method && typeof m.id === 'number') this.pending.get(m.id)?.(m);
    }
  }
  /** Shift+Enter: repl/runcode of VSCodeServer. */
  runcode(code: string): Promise<Record<string, unknown>> {
    const id = this.next++;
    this.send({ jsonrpc: '2.0', id, method: 'repl/runcode', params: { filename: 'varpane-test.jl', line: 0, column: 0, code, mod: 'Main', showCodeInREPL: true, showResultInREPL: true, showErrorInREPL: true, softscope: true } });
    return new Promise((r) => this.pending.set(id, r));
  }
  close(): void {
    this.sock?.destroy();
    this.server.close();
  }
}

async function vscodeServerChecks(api: VarPaneApi, js: JuliaSetup, out: Record<string, unknown>, check: Check): Promise<void> {
  const ext = juliaExtensionDir();
  if (!ext) {
    check('VSCodeServer: the Julia extension is installed (terminalserver.jl)', false, 'not found');
    return;
  }
  const id = crypto.randomBytes(6).toString('hex');
  const pipe = (n: string) => (process.platform === 'win32' ? `\\\\.\\pipe\\vsc-jl-varpane-${n}-${id}` : path.join(os.tmpdir(), `vsc-jl-varpane-${n}-${id}`));
  const rpc = new ReplRpc(pipe('repl'));
  const since = Date.now();
  const term = vscode.window.createTerminal({
    name: 'Env vieweR Julia (VSCodeServer)', shellPath: js.j.exe,
    shellArgs: ['-i', '--banner=no', `--project=${js.testEnv}`, '--threads=auto', path.join(ext, 'scripts', 'terminalserver', 'terminalserver.jl'),
      pipe('repl'), pipe('dbg'), pipe('tel'), 'USE_REVISE=false', 'USE_PLOTPANE=false', 'USE_PROGRESS=false', 'ENABLE_SHELL_INTEGRATION=true',
      'DEBUG_MODE=false', 'PLOTS_DEFAULT_MIME='],
    env: { JULIA_DEPOT_PATH: js.depotPath, JULIA_VSCODE_REPL: '1' },
  });
  const states: string[] = [];
  const sub = api.registry.onDidChange(({ session, kind }) => {
    if (kind === 'state' && session.hello.language === 'julia') states.push(session.state);
  });
  try {
    const s = await nextJuliaSession(api, since, 120000);
    const connected = await Promise.race([rpc.connected.then(() => true), sleep(120000).then(() => false)]);
    check('VSCodeServer: the agent loads in a terminalserver.jl REPL (frontend vscode-julia)', s.hello.frontend === 'vscode-julia' && connected,
      { frontend: s.hello.frontend, rpcConnected: connected });
    await sleep(3000); // the REPL connects its hooks (VSCodeServer polls for the REPL interface)
    // Shift+Enter: a run of 1 s that does not yield. Busy, then idle, then the list shows the new variable.
    const g0 = s.generation;
    states.length = 0;
    const r = await rpc.runcode(`vp_tid = Threads.threadid(); ${stall(1000)}; vp_shift = 7`);
    const idleAgain = await until(() => s.generation > g0 && s.state === 'idle', 10000);
    const listed = await waitForVars(api, s, ['vp_shift', 'vp_tid'], 15000);
    check('VSCodeServer: Shift+Enter (repl/runcode) gives an idle edge and the new variables are listed',
      idleAgain && listed && s.vars.get('vp_shift')?.summary === '7', { generation: [g0, s.generation], states, result: r.result ?? r.error });
    check('VSCodeServer: Shift+Enter code runs on the agent worker\'s thread (thread 1)', s.vars.get('vp_tid')?.summary === '1', { vp_tid: s.vars.get('vp_tid')?.summary });
    // Typed input through the ast transform of VSCodeServer.
    const g1 = s.generation;
    term.sendText('vp_typed = 8');
    const typed = await until(() => s.generation > g1, 10000) && await waitForVars(api, s, ['vp_typed'], 15000);
    check('VSCodeServer: typed input gives an idle edge and is listed', typed, { generation: [g1, s.generation] });
    out.vscodeServer = { states };
  } catch (e) {
    check('VSCodeServer checks', false, (e as Error).stack ?? String(e));
  } finally {
    sub.dispose();
    term.dispose();
    rpc.close();
  }
}

// =================================================================================================
// npm run bench:sort (Julia part): from a header click until the first sorted screen is drawn, end to end,
// on the 30M × 20 reference DataFrame (column 2 is f64 with NaN, 6 is str_hi).
// =================================================================================================

export async function runJuliaSortBench(api: VarPaneApi, repo: string, rounds = 3): Promise<Record<string, unknown>> {
  const js = await juliaSetup(api, repo, 'bench');
  if (typeof js === 'string') throw new Error(js);
  await vscode.commands.executeCommand('envViewer.variables.focus');
  const { term, s, control } = await startJuliaTerminal(api, js, 'Env vieweR Julia sort bench');
  const out: Record<string, unknown> = { julia: js.j.version, frontend: s.hello.frontend };
  try {
    const t0 = Date.now();
    term.sendText(`${framesInclude(repo)}; ref_df = reference_df(30_000_000); nothing`);
    if (!(await waitForVars(api, s, ['ref_df'], 900000))) throw new Error('the reference DataFrame was not listed');
    out.buildMs = Date.now() - t0;
    await sleep(10000); // the warm-up (Warmup.jl) runs after `using DataFrames`. A user also does not sort in the first seconds
    const t = await openTable(deps(api), s, s.vars.get('ref_df')!, control, () => {});
    try {
      out.ref_df = { numeric: await measureHeaderSorts(t, 2, rounds), string: await measureHeaderSorts(t, 6, rounds) };
      api.log.info(`bench:sort ref_df: ${JSON.stringify(out.ref_df)}`);
    } finally {
      t.panel.dispose();
    }
  } finally {
    term.dispose();
  }
  return out;
}

// =================================================================================================
// npm run bench:jl: from the open command to the first paint of the 30M × 20 reference DataFrame
// =================================================================================================

export async function runJuliaGridBench(api: VarPaneApi, repo: string, opens = 5): Promise<Record<string, unknown>> {
  const js = await juliaSetup(api, repo, 'bench');
  if (typeof js === 'string') throw new Error(js);
  await vscode.commands.executeCommand('envViewer.variables.focus');
  const { term, s, control, tStart } = await startJuliaTerminal(api, js, 'Env vieweR Julia bench');
  const out: Record<string, unknown> = { julia: js.j.version, connectMs: s.connectedAt - tStart };
  try {
    const t0 = Date.now();
    term.sendText(`${framesInclude(repo)}; ref_df = reference_df(30_000_000); nothing`);
    if (!(await waitForVars(api, s, ['ref_df'], 900000))) throw new Error('the reference DataFrame was not listed');
    out.buildMs = Date.now() - t0;
    const times: number[] = [];
    for (let i = 0; i < opens; i++) {
      const t = await openTable(deps(api), s, s.vars.get('ref_df')!, control, () => {});
      times.push(t.openToFirstPaintMs);
      if (i === 0) out.first = { sample: t.first.sample[0]?.slice(0, 8), ncols: t.first.ncols, nrows: t.first.nrows };
      t.panel.dispose();
      await sleep(400);
    }
    const sorted = [...times].sort((a, b) => a - b);
    out.ref_df = { info: s.vars.get('ref_df'), openToFirstPaintMs: times, p50: sorted[Math.floor(sorted.length / 2)], max: sorted.at(-1), target: 200 };
    api.log.info(`bench:jl ref_df: open to first paint ${times.join(', ')} ms`);
  } finally {
    term.dispose();
  }
  return out;
}
