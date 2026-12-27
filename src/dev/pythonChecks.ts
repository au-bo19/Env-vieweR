/**
 * Checks with real Python sessions in a real VS Code window (npm run integration), and the
 * Python grid benchmark (npm run bench:py). They need a Python with numpy, pandas, polars and pyarrow:
 * VARPANE_INT_PYTHON. test/integration/run.mjs sets it from .venvs/py314-new or bench/.venv.
 *
 * Sessions:
 * - terminal REPL: vscode.window.createTerminal with that Python as the shell, so that it gets the
 *   environment collection (VARPANE_* and the shim on PYTHONPATH). On 3.13 and newer, it runs _pyrepl.
 * - basic REPL: the same, with PYTHON_BASIC_REPL=1.
 * - Native REPL: python_files/python_server.py of the installed Python extension, started the way the Python extension
 *   starts it (no env: it gets process.env of the extension host), and driven with its Content-Length JSON-RPC
 *   `execute`. The real Shift+Enter path needs a manual check.
 */
import * as vscode from 'vscode';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VarPaneApi } from '../extension.ts';
import type { Session } from '../sessions/registry.ts';
import { openTable, runPlan, waitForSnapshot, type GridBenchDeps, type OpenedTable } from './gridBench.ts';
import { measureHeaderSorts, runRealSortChecks } from './realSortChecks.ts';

/** light_pandas / light_polars: `value` is column 1 and `word` is column 5. Each of the 50,000 words appears exactly
 * 600 times in 30M rows. So 'w0001' (w00010 to w00019) matches 6,000 rows, and 'w00012' matches 600. */
const PY_SORT_SPEC = {
  nrows: 30_000_000, numCol: 1, strCol: 5, filterText: 'w0001', narrowText: 'w00012', searchText: 'w00012',
  counts: { filter: 6000, narrow: 600, search: 600 },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Check = (name: string, ok: boolean, detail?: unknown) => void;
type PhaseResult = Record<string, number | null | undefined>;

async function until(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) return false;
    await sleep(25);
  }
  return true;
}

/** The next Python session that matches `pred` and connects after `since`. */
export async function nextPythonSession(api: VarPaneApi, since: number, pred: (s: Session) => boolean, timeoutMs: number): Promise<Session> {
  const t0 = Date.now();
  for (;;) {
    const s = api.registry.all().find((x) => x.hello.language === 'python' && x.connectedAt >= since && x.state !== 'disconnected' && pred(x));
    if (s) return s;
    if (Date.now() - t0 > timeoutMs) throw new Error('no Python session connected in time (is the shim on PYTHONPATH?)');
    await sleep(50);
  }
}

/** Waits until the session's list contains `names` (lists on demand: the pane is visible, or the check asks). */
export async function waitForVars(api: VarPaneApi, s: Session, names: string[], timeoutMs: number): Promise<boolean> {
  const t0 = Date.now();
  while (!names.every((n) => s.vars.has(n))) {
    if (Date.now() - t0 > timeoutMs || s.state === 'disconnected') return false;
    if (s.state === 'idle' && !api.registry.autoRefresh) await api.registry.refreshVariables(s.id);
    await sleep(100);
  }
  return true;
}

export function pythonForChecks(): string | undefined {
  const p = process.env.VARPANE_INT_PYTHON;
  return p && fs.existsSync(p) ? p : undefined;
}

const framesImport = (repo: string) => `import sys; sys.path.insert(0, ${JSON.stringify(path.join(repo, 'bench'))}); from frames import *`;

/** A Python REPL in a VS Code terminal. `control` changes benchmark commands into Python code. */
export async function startTerminalRepl(api: VarPaneApi, py: string, name: string, env: Record<string, string> = {}): Promise<{ term: vscode.Terminal; s: Session; control: (cmd: string) => void }> {
  const since = Date.now();
  const term = vscode.window.createTerminal({ name, shellPath: py, shellArgs: ['-q'], env });
  const s = await nextPythonSession(api, since, (x) => x.hello.kind === 'repl', 45000);
  const control = (cmd: string) => {
    const [c, a] = cmd.split(/\s+/);
    if (c === 'run' || c === 'runasync') term.sendText(`import time; time.sleep(${Number(a ?? 1000) / 1000})`);
    else if (c === 'drop') term.dispose();
    else if (c === 'quit') term.sendText('exit()');
  };
  return { term, s, control };
}

/** The Native REPL server of the Python extension, started and driven the way the Python extension does it. */
export class NativeReplServer {
  readonly proc: ChildProcess;
  private buf = Buffer.alloc(0);
  private waiters: ((o: unknown) => void)[] = [];
  private next = 1;

  constructor(py: string, server: string) {
    // No env: as with the Python extension, the server gets process.env of the extension host.
    this.proc = spawn(py, [server], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout!.on('data', (d: Buffer) => {
      this.buf = Buffer.concat([this.buf, d]);
      for (;;) {
        const sep = this.buf.indexOf('\r\n\r\n');
        if (sep < 0) return;
        const m = /Content-Length:\s*(\d+)/i.exec(this.buf.subarray(0, sep).toString());
        const n = m ? Number(m[1]) : 0;
        if (this.buf.length < sep + 4 + n) return;
        const body = this.buf.subarray(sep + 4, sep + 4 + n).toString();
        this.buf = this.buf.subarray(sep + 4 + n);
        try {
          this.waiters.shift()?.(JSON.parse(body));
        } catch { /* the line is not JSON */ }
      }
    });
  }

  execute(code: string): Promise<unknown> {
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: this.next++, method: 'execute', params: [code] }));
    return new Promise((resolve) => {
      this.waiters.push(resolve);
      this.proc.stdin!.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
    });
  }

  exit(): void {
    try {
      const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: this.next++, method: 'exit', params: [] }));
      this.proc.stdin!.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
    } catch { /* the process is gone */ }
    setTimeout(() => this.proc.kill(), 2000).unref();
  }
}

export function pythonServerPath(): string | undefined {
  const dir = process.env.VARPANE_INT_EXTENSIONS ?? path.join(os.homedir(), '.vscode', 'extensions');
  try {
    const found = fs.readdirSync(dir).filter((d) => d.startsWith('ms-python.python-')).sort()
      .map((d) => path.join(dir, d, 'python_files', 'python_server.py')).filter((p) => fs.existsSync(p));
    return found.at(-1);
  } catch {
    return undefined;
  }
}

const deps = (api: VarPaneApi): GridBenchDeps => ({ registry: api.registry, mocks: api.mocks, env: api.env, tables: api.tables, log: api.log });

// =================================================================================================
// npm run integration
// =================================================================================================

export async function runPythonChecks(api: VarPaneApi, res: Record<string, unknown>, check: Check, repo: string): Promise<void> {
  const py = pythonForChecks();
  if (!py) {
    check('Python checks: a Python with pandas, polars and pyarrow (VARPANE_INT_PYTHON)', false, 'not found: run node scripts/py-venvs.mjs');
    return;
  }
  const out: Record<string, unknown> = { python: py };
  res.python = out;

  // ---- the Variables pane, visible: it holds a list demand ----
  await vscode.commands.executeCommand('envViewer.variables.focus');
  const shown = await until(() => api.variables.listing, 10000);
  check('Variables pane opens in its activity bar container and asks for listings while visible', shown);

  // ---- a terminal REPL with a pandas and a polars table of 30M rows ----
  const { term, s, control } = await startTerminalRepl(api, py, 'Env vieweR Python (pyrepl)');
  check('a Python terminal REPL loads the agent through the shim', s.hello.kind === 'repl' && (s.hello.frontend === 'pyrepl' || s.hello.frontend === 'basic'),
    { frontend: s.hello.frontend, label: s.label, version: s.hello.language_version });
  const tBuild = Date.now();
  term.sendText(`${framesImport(repo)}; df = light_pandas(30_000_000); pl_df = light_polars(30_000_000)`);
  const listed = await waitForVars(api, s, ['df', 'pl_df'], 240000);
  out.buildAndListMs = Date.now() - tBuild;
  const df = s.vars.get('df');
  check('the pane lists the 30M × 8 pandas and polars frames', listed && df?.shape?.[0] === 30_000_000 && df.viewable,
    { df: df && { type: df.type_name, shape: df.shape, size: df.size_bytes, summary: df.summary }, pl_df: s.vars.get('pl_df')?.summary });
  const pane = await api.variables.probe();
  check('the pane shows them under Data', pane.current === s.id && pane.visible.some((r) => r[0] === 'df') && pane.visible.some((r) => r[0] === 'pl_df'),
    { rows: pane.rows, first: pane.visible.slice(0, 4) });
  // A manual check found this: at the default width of the side bar, Value was not visible, and the first group header
  // was cut (the table button wrapped onto a second line in the row).
  check('the pane fits its width: Value is shown, and no row overflows its height',
    pane.layout.columns.includes('Value') && pane.layout.valueWidth >= 80 && pane.layout.rowsOverflowing === 0,
    pane.layout);

  // A command: the pane applies the differences and writes again only the rows that changed.
  term.sendText('vp_x = 41');
  await waitForVars(api, s, ['vp_x'], 15000);
  await sleep(300);
  const after = await api.variables.probe();
  // The new row, the header of its group (the new group Values) and the other headers whose counts changed: a small number, not all rows.
  check('a command updates the pane with a diff, rewriting only changed rows', after.visible.some((r) => r[0] === 'vp_x' && r[3] === '41')
    && after.lastVarsUpdatedRows >= 1 && after.lastVarsUpdatedRows <= 4,
  { rowsRewritten: after.lastVarsUpdatedRows, rowsShown: after.visible.length, lastRenderMs: Math.round(after.lastRenderMs * 100) / 100 });
  // A new value for a name that exists: the pane writes exactly that row again.
  term.sendText('vp_x = 42');
  await until(() => s.vars.get('vp_x')?.summary === '42', 15000);
  await sleep(300);
  const changed = await api.variables.probe();
  check('a changed value rewrites exactly its row', changed.visible.some((r) => r[0] === 'vp_x' && r[3] === '42') && changed.lastVarsUpdatedRows === 1,
    { rowsRewritten: changed.lastVarsUpdatedRows });

  // A manual check found this: an expanded tuple that got a new value after a failed command still showed the children
  // of the old value.
  const kids = (p: { visible: [string, string, string, string][] }) => p.visible.filter((r) => /^\[\d+\]$/.test(r[0])).map((r) => r[3]);
  term.sendText('vp_t = (10, 20)');
  await until(() => s.vars.get('vp_t')?.summary === '(10, 20)', 15000);
  await sleep(300);
  await api.variables.probe(undefined, 10000, { expand: 'vp_t' });
  let p1 = await api.variables.probe();
  for (let i = 0; i < 50 && kids(p1).join() !== '10,20'; i++) {
    await sleep(100);
    p1 = await api.variables.probe();
  }
  term.sendText('vp_t = matrix(1, 2, 3)');
  await sleep(1000);
  term.sendText('vp_t = (1, 2, 3, 4, 5)');
  await until(() => s.vars.get('vp_t')?.summary === '(1, 2, 3, 4, 5)', 15000);
  let p2 = await api.variables.probe();
  for (let i = 0; i < 50 && kids(p2).join() !== '1,2,3,4,5'; i++) {
    await sleep(100);
    p2 = await api.variables.probe();
  }
  check('an expanded value shows the new children after it is rebound', kids(p1).join() === '10,20' && kids(p2).join() === '1,2,3,4,5',
    { before: kids(p1), after: kids(p2), row: p2.visible.find((r) => r[0] === 'vp_t') });
  // Collapsed, new value, expanded again: the children of the new value, not the old ones.
  await api.variables.probe(undefined, 10000, { expand: 'vp_t' });
  term.sendText('vp_t = (7, 8)');
  await until(() => s.vars.get('vp_t')?.summary === '(7, 8)', 15000);
  await sleep(300);
  await api.variables.probe(undefined, 10000, { expand: 'vp_t' });
  let p3 = await api.variables.probe();
  for (let i = 0; i < 50 && kids(p3).join() !== '7,8'; i++) {
    await sleep(100);
    p3 = await api.variables.probe();
  }
  check('a value rebound while collapsed shows its new children when expanded again', kids(p3).join() === '7,8', { after: kids(p3) });
  await api.variables.probe(undefined, 10000, { expand: 'vp_t' }); // collapse it again

  // ---- the pandas table in the grid ----
  let t: OpenedTable | undefined;
  try {
    t = await openTable(deps(api), s, s.vars.get('df')!, control, () => { /* the terminal closes later */ });
    out.pandasOpenToFirstPaintMs = t.openToFirstPaintMs;
    check('the 30M-row pandas table opens in the grid and paints its first rows', t.first.nrows === 30_000_000 && t.first.sample[0]?.[0] === '0',
      { openToFirstPaintMs: t.openToFirstPaintMs, sample: t.first.sample[0]?.slice(0, 6) });
    await gridSmokePython(t, out, check);

    // Sort, filter, search, TOO_LARGE and re-apply on the real session.
    const pandasSort: Record<string, unknown> = {};
    out.pandas = pandasSort;
    await runRealSortChecks(t, {
      ...PY_SORT_SPEC, label: 'pandas', send: (c) => term.sendText(c),
      tooLargeOn: 'import varpane_agent.engine.memory as vp_m; vp_m._vp_saved = vp_m.available; vp_m.available = lambda: {"total": 16 << 30, "available": (1 << 30) + 10**6, "source": "test", "details": {}}',
      tooLargeOff: 'vp_m.available = vp_m._vp_saved',
      reapply: {
        build: 'vp_r = light_pandas(1_000_000)',
        rebind: 'vp_keep = vp_r; vp_r = light_pandas(1_000_000)',
        inPlace: (add) => `vp_r["value"] = vp_r["id"] + ${add}.0`,
        open: async () => {
          if (!(await waitForVars(api, s, ['vp_r'], 60000))) throw new Error('vp_r was not listed');
          return openTable(deps(api), s, s.vars.get('vp_r')!, control, () => {});
        },
      },
    }, pandasSort, check);

    // view_stale: a new value for df frees the old frame (views hold it through a weak reference). Reopen shows the new frame.
    term.sendText('df = df.head(1000)');
    const st = await waitForSnapshot(t.panel, (x) => x.stale === 'removed', 15000);
    check('rebinding the variable shows "Variable removed" with Reopen (view_stale)', st.ok, { stale: st.snap?.stale, ms: st.ms });
    t.panel.relay.beforeReopen?.();
    void t.panel.relay.reopen();
    const re = await waitForSnapshot(t.panel, (x) => x.initialized && x.nrows === 1000 && x.firstPaintAt !== null && !x.stale, 15000);
    check('Reopen opens the new value', re.ok, { nrows: re.snap?.nrows });
  } catch (e) {
    check('pandas grid checks', false, (e as Error).stack ?? String(e));
  } finally {
    t?.panel.dispose();
  }

  // ---- the polars table ----
  try {
    const tp = await openTable(deps(api), s, s.vars.get('pl_df')!, control, () => {});
    out.polarsOpenToFirstPaintMs = tp.openToFirstPaintMs;
    check('the 30M-row polars table opens in the grid and paints its first rows', tp.first.nrows === 30_000_000 && tp.first.sample[0]?.[0] === '0',
      { openToFirstPaintMs: tp.openToFirstPaintMs, sample: tp.first.sample[0]?.slice(0, 6) });
    const polarsSort: Record<string, unknown> = {};
    out.polars = polarsSort;
    try {
      await runRealSortChecks(tp, { ...PY_SORT_SPEC, label: 'polars', send: (c) => term.sendText(c) }, polarsSort, check);
    } finally {
      tp.panel.dispose();
    }
  } catch (e) {
    check('polars grid checks', false, (e as Error).stack ?? String(e));
  }

  // ---- the pane hidden: no lists, only a flag. Shown again: a new list ----
  await vscode.commands.executeCommand('workbench.view.explorer');
  const hidden = await until(() => !api.variables.listing, 5000);
  const g = s.varsGeneration;
  term.sendText('vp_hidden = 1');
  await until(() => s.varsDirty, 5000);
  await sleep(800);
  const noListing = s.varsGeneration === g && !s.vars.has('vp_hidden');
  await vscode.commands.executeCommand('envViewer.variables.focus');
  const relisted = await until(() => s.vars.has('vp_hidden'), 10000);
  check('while the pane is hidden nothing is listed; shown again, it lists', hidden && noListing && relisted, { hidden, noListing, relisted });

  // ---- 10,000 variables draw quickly ----
  const b = (await api.variables.probe(10000)).bench!;
  out.paneBench = b;
  check('the pane renders 10,000 variables in under 16 ms, and a one-variable diff rewrites one row',
    b.fullMs < 16 && b.diffUpdatedRows === 1, { fullMs: Math.round(b.fullMs * 100) / 100, diffMs: Math.round(b.diffMs * 100) / 100, diffUpdatedRows: b.diffUpdatedRows });

  // ---- the terminal closes: the session disconnects ----
  term.dispose();
  const gone = await until(() => s.state === 'disconnected', 10000);
  check('closing the terminal disconnects the session', gone);

  // ---- basic REPL ----
  try {
    const basic = await startTerminalRepl(api, py, 'Env vieweR Python (basic)', { PYTHON_BASIC_REPL: '1' });
    basic.term.sendText('vp_basic = [1, 2, 3]');
    const ok = await waitForVars(api, basic.s, ['vp_basic'], 20000);
    check('the basic REPL (PYTHON_BASIC_REPL=1) loads the agent and lists variables', ok && basic.s.hello.frontend === 'basic',
      { frontend: basic.s.hello.frontend, value: basic.s.vars.get('vp_basic')?.summary });
    basic.term.dispose();
  } catch (e) {
    check('basic REPL', false, (e as Error).message);
  }

  // ---- Native REPL ----
  const server = pythonServerPath();
  if (!server) {
    check('Native REPL: the Python extension is installed (python_server.py)', false, 'not found');
    return;
  }
  const since = Date.now();
  const nr = new NativeReplServer(py, server);
  try {
    const ns = await nextPythonSession(api, since, (x) => x.hello.kind === 'native_repl', 30000);
    await nr.execute(`${framesImport(repo)}; df = light_pandas(1_000_000); x = 41`);
    const ok = await waitForVars(api, ns, ['df', 'x'], 60000);
    check('the Native REPL server (spawned with the host environment) loads the agent and lists its variables',
      ok && ns.hello.frontend === 'python_server' && !ns.vars.has('input'), { vars: [...ns.vars.keys()].slice(0, 10), label: ns.label });
    const tn = await openTable(deps(api), ns, ns.vars.get('df')!, () => {}, () => {});
    out.nativeReplOpenToFirstPaintMs = tn.openToFirstPaintMs;
    check('a Native REPL table opens in the grid', tn.first.nrows === 1_000_000 && tn.first.sample[0]?.[0] === '0', { openToFirstPaintMs: tn.openToFirstPaintMs });
    tn.panel.dispose();
  } catch (e) {
    check('Native REPL', false, (e as Error).stack ?? String(e));
  } finally {
    nr.exit();
  }
}

/** The grid smoke checks against a Python session. */
async function gridSmokePython(t: OpenedTable, out: Record<string, unknown>, check: Check): Promise<void> {
  const cold = await runPlan(t, { phases: ['baseline', 'wheel-cold'], soakMs: 0, wheelPxPerS: 6000, seed: 1 }, 60000);
  const wc = (cold.phases as Record<string, PhaseResult>)['wheel-cold']!;
  const after = await t.panel.probe();
  check('pandas grid: wheel fling from row 12.3M, right rows, no placeholders at wheel speed, no missed 60 fps frames',
    after.firstRow > 12_300_000 && after.sample[0]?.[0] === String(after.firstRow) && wc.violations === 0 && wc.missed60 === 0,
    { firstRow: after.firstRow, id: after.sample[0]?.[0], violations: wc.violations, missed60: wc.missed60, drawP95: wc.drawP95 });
  const busy = await runPlan(t, { phases: ['baseline', 'busy'], soakMs: 0, wheelPxPerS: 6000, seed: 2 }, 60000);
  const b = (busy.phases as Record<string, PhaseResult>).busy!;
  out.gridSmoke = { 'wheel-cold': wc, busy: b };
  check('pandas grid: a 2 s time.sleep while scrolling shows busy, cancels scrolled-past requests, refills, no missed frames',
    b.busyShownMs != null && b.busyShownMs < 400 && b.violations === 0 && b.missed60 === 0,
    { busyShownMs: b.busyShownMs, recoverMs: b.recoverMs, cancelsSent: b.cancelsSent, violations: b.violations, missed60: b.missed60 });
  const before = await t.panel.probe();
  await vscode.commands.executeCommand('workbench.action.files.newUntitledFile');
  await sleep(500);
  t.panel.panel.reveal();
  const restored = await waitForSnapshot(t.panel, (s) => s.initialized && s.firstPaintAt !== null, 10000);
  check('pandas grid: hidden and shown again, the tab reloads at the same row',
    restored.ok && restored.snap?.firstRow === before.firstRow && restored.snap?.sample[0]?.[0] === before.sample[0]?.[0],
    { before: before.firstRow, after: restored.snap?.firstRow });
}

// =================================================================================================
// npm run bench:sort (Python part): from a header click until the first sorted screen is drawn, end to end, on the 30M
// x 20 reference tables. One REPL has pandas 3 with Arrow strings and polars. Then another REPL has pandas with object
// strings. They run one at a time, because each holds several GB. Columns: 1 is f64 (NaN), 2 is str_hi.
// =================================================================================================

export async function runPythonSortBench(api: VarPaneApi, repo: string, rounds = 3): Promise<Record<string, unknown>> {
  const py = pythonForChecks();
  if (!py) throw new Error('no Python with pandas, polars and pyarrow (VARPANE_INT_PYTHON)');
  await vscode.commands.executeCommand('envViewer.variables.focus');
  const out: Record<string, unknown> = { python: py };
  for (const group of [[['ref_pandas', 'reference_pandas'], ['ref_polars', 'reference_polars']], [['ref_pandas_obj', 'reference_pandas_object']]]) {
    const { term, s, control } = await startTerminalRepl(api, py, 'Env vieweR sort bench');
    out.frontend = s.hello.frontend;
    out.version = s.hello.language_version;
    try {
      const t0 = Date.now();
      term.sendText(`${framesImport(repo)}; ${group.map(([n, f]) => `${n} = ${f}(30_000_000)`).join('; ')}`);
      if (!(await waitForVars(api, s, group.map(([n]) => n!), 900000))) throw new Error(`${group.map(([n]) => n).join(', ')} were not listed`);
      out[`build_${group[0]![0]}_ms`] = Date.now() - t0;
      for (const [name] of group) {
        const t = await openTable(deps(api), s, s.vars.get(name!)!, control, () => {});
        try {
          const r: Record<string, unknown> = { numeric: await measureHeaderSorts(t, 1, rounds), string: await measureHeaderSorts(t, 2, rounds) };
          out[name!] = r;
          api.log.info(`bench:sort ${name}: ${JSON.stringify(r)}`);
        } finally {
          t.panel.dispose();
        }
      }
    } finally {
      term.dispose();
      await sleep(3000); // the REPL stops and frees its tables before the next REPL makes its tables
    }
  }
  return out;
}

// =================================================================================================
// npm run bench:py: the time from the open command of a tab to its first paint, on the 30M x 20 reference tables
// =================================================================================================

export async function runPythonGridBench(api: VarPaneApi, repo: string, opens = 5): Promise<Record<string, unknown>> {
  const py = pythonForChecks();
  if (!py) throw new Error('no Python with pandas, polars and pyarrow (VARPANE_INT_PYTHON)');
  await vscode.commands.executeCommand('envViewer.variables.focus');
  const { term, s, control } = await startTerminalRepl(api, py, 'Env vieweR bench');
  const out: Record<string, unknown> = { python: py, frontend: s.hello.frontend, version: s.hello.language_version };
  try {
    const t0 = Date.now();
    term.sendText(`${framesImport(repo)}; ref_pandas = reference_pandas(30_000_000); ref_polars = reference_polars(30_000_000)`);
    if (!(await waitForVars(api, s, ['ref_pandas', 'ref_polars'], 600000))) throw new Error('the reference tables were not listed');
    out.buildMs = Date.now() - t0;
    for (const name of ['ref_pandas', 'ref_polars']) {
      const times: number[] = [];
      for (let i = 0; i < opens; i++) {
        const t = await openTable(deps(api), s, s.vars.get(name)!, control, () => {});
        times.push(t.openToFirstPaintMs);
        if (i === 0) out[`${name}_first`] = { sample: t.first.sample[0]?.slice(0, 8), ncols: t.first.ncols, nrows: t.first.nrows };
        t.panel.dispose();
        await sleep(400);
      }
      const sorted = [...times].sort((a, b) => a - b);
      out[name] = { info: s.vars.get(name), openToFirstPaintMs: times, p50: sorted[Math.floor(sorted.length / 2)], max: sorted.at(-1), target: 200 };
      api.log.info(`bench:py ${name}: open to first paint ${times.join(', ')} ms`);
    }
  } finally {
    term.dispose();
  }
  return out;
}
