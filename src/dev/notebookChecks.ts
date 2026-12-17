/**
 * Integration checks with real notebooks (npm run integration -- --suite nb). test/integration/run.mjs
 * copies the installed Jupyter, Jupyter Renderers, Python and Python Environments extensions into the
 * temporary profile and writes the workspace (VARPANE_NB_WS). When the bridge writes a marker file
 * (VARPANE_NB_MARKER), run.mjs pushes Enter on the Jupyter access dialog.
 *
 * Sessions:
 * - Python notebooks A and B, through the Jupyter extension, with the kernel from .venvs/py314-kernel
 *   (opened with openNotebook(uri, pythonEnvironment)).
 * - the Interactive Window, through the command of Shift+Enter (jupyter.execSelectionInteractive) from scratch.py.
 * - a Julia REPL in a terminal, through the startup line.
 * - a Python terminal REPL, through the shim.
 * - an IJulia kernel that test/support/kernel_client.py operates directly, with the snippet of the bridge and
 *   the link ID of an open .ipynb (VS Code cannot select a Julia kernel without user input).
 */
import * as vscode from 'vscode';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { VarPaneApi } from '../extension.ts';
import { juliaSnippet } from '../jupyter/snippets.ts';
import type { Session, SessionChange } from '../sessions/registry.ts';
import { searchTiming } from '../sessions/search.ts';
import type { VarInfo } from '../../protocol/types.ts';
import { waitForSnapshot } from './gridBench.ts';
import { juliaSetup } from './juliaChecks.ts';
import { pythonForChecks } from './pythonChecks.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Check = (name: string, ok: boolean, detail?: unknown) => void;

async function until(cond: () => boolean, timeoutMs: number, step = 25): Promise<boolean> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) return false;
    await sleep(step);
  }
  return true;
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))]! : NaN;
};
const r1 = (x: number) => Math.round(x * 10) / 10;

interface Exec { uri: string; index: number; order: number | undefined; success: boolean | undefined; at: number }

/** The IJulia kernel, operated through the JSON lines of kernel_client.py. */
class IJuliaDriver {
  readonly proc: ChildProcess;
  private waiters: ((o: Record<string, unknown>) => void)[] = [];
  constructor(python: string, client: string) {
    this.proc = spawn(python, ['-u', client, 'serve'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    readline.createInterface({ input: this.proc.stdout! }).on('line', (l) => {
      try {
        const o = JSON.parse(l) as Record<string, unknown>;
        this.waiters.shift()?.(o);
      } catch { /* the line is not JSON */ }
    });
  }
  private cmd(o: object, timeoutMs: number): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`kernel client: no answer to ${JSON.stringify(o).slice(0, 80)}`)), timeoutMs);
      this.waiters.push((x) => { clearTimeout(t); resolve(x); });
      this.proc.stdin!.write(JSON.stringify(o) + '\n');
    });
  }
  start(env: Record<string, string>): Promise<Record<string, unknown>> {
    return this.cmd({ cmd: 'start', lang: 'julia', env, log_name: 'nb-ijulia' }, 260_000);
  }
  run(code: string, api: boolean): Promise<Record<string, unknown>> {
    return this.cmd({ cmd: 'run', code, api, wait: true }, 130_000);
  }
  async shutdown(): Promise<void> {
    await this.cmd({ cmd: 'shutdown' }, 30_000).catch(() => undefined);
    this.proc.kill();
  }
}

const NB_A_CELLS = ['import pandas as pd\ndf = pd.DataFrame({"a": range(100_000), "b": [0.5] * 100_000})', 'a_counter = 0', 'a_counter += 1'];
const NB_B_CELLS = ['df = {"source": "notebook B"}', 'b_counter = 0', 'b_counter += 1'];

/** Writes the workspace files of the nb suite (test/integration/run.mjs calls this through the same text). */
export function notebookJson(lang: 'python' | 'julia', cells: string[]): string {
  const kernelspec = lang === 'python' ? { name: 'python3', display_name: 'Python 3', language: 'python' } : { name: 'julia', display_name: 'Julia', language: 'julia' };
  return JSON.stringify({
    cells: cells.map((c) => ({ cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source: [c] })),
    metadata: { kernelspec, language_info: { name: lang } }, nbformat: 4, nbformat_minor: 5,
  }, null, 1);
}

export async function runNotebookChecks(api: VarPaneApi, res: Record<string, unknown>, check: Check, repo: string): Promise<void> {
  const ws = process.env.VARPANE_NB_WS;
  const kpy = process.env.VARPANE_NB_PYTHON;
  const tpy = pythonForChecks();
  if (!ws || !kpy || !tpy) {
    check('nb suite: workspace, kernel venv and terminal Python', false, { ws, kpy, tpy });
    return;
  }
  const out: Record<string, unknown> = {};
  res.nb = out;
  const model = () => api.variables.model!;
  const reg = api.registry;
  for (const f of ['a.ipynb', 'b.ipynb']) fs.writeFileSync(path.join(ws, f), notebookJson('python', f === 'a.ipynb' ? NB_A_CELLS : NB_B_CELLS));
  fs.writeFileSync(path.join(ws, 'ijulia.ipynb'), notebookJson('julia', ['jx = 1']));
  fs.writeFileSync(path.join(ws, 'scratch.py'), 'iw_x = 1\n');
  fs.writeFileSync(path.join(ws, 'model.jl'), 'm = 1\n');
  fs.writeFileSync(path.join(ws, 'notes.txt'), 'An editor with no link.\n');

  // The cell executions and the vars changes, for the times.
  const execs: Exec[] = [];
  const subs: vscode.Disposable[] = [vscode.workspace.onDidChangeNotebookDocument((e) => {
    for (const c of e.cellChanges) {
      if (c.executionSummary && c.executionSummary.success !== undefined) {
        execs.push({ uri: e.notebook.uri.toString(), index: c.cell.index, order: c.executionSummary.executionOrder, success: c.executionSummary.success, at: Date.now() });
      }
    }
  })];
  const changes: (SessionChange & { at: number })[] = [];
  const regSub = reg.onDidChange((c) => changes.push({ ...c, at: Date.now() }));
  const firstVarsAfter = (pred: (s: Session) => boolean, t0: number) => changes.find((c) => c.kind === 'vars' && c.at >= t0 && pred(c.session));

  await vscode.commands.executeCommand('envViewer.variables.focus');
  await until(() => api.variables.listing && api.variables.model?.epoch != null, 15000);

  const jup = await vscode.extensions.getExtension<{ openNotebook(uri: vscode.Uri, env: unknown): Promise<vscode.NotebookDocument> }>('ms-toolsai.jupyter')!.activate();
  const pyext = await vscode.extensions.getExtension<{ environments: { resolveEnvironment(p: string): Promise<unknown> } }>('ms-python.python')!.activate();
  const pyEnv = await pyext.environments.resolveEnvironment(kpy);
  out.pythonEnvResolved = !!pyEnv;

  const runCell = async (nb: vscode.NotebookDocument, index: number, timeoutMs = 180_000): Promise<Exec | undefined> => {
    const t0 = Date.now();
    await vscode.commands.executeCommand('notebook.cell.execute', { ranges: [{ start: index, end: index + 1 }], document: nb.uri });
    await until(() => execs.some((x) => x.uri === nb.uri.toString() && x.index === index && x.at >= t0), timeoutMs, 50);
    return execs.find((x) => x.uri === nb.uri.toString() && x.index === index && x.at >= t0);
  };
  const showText = async (file: string) => {
    await vscode.window.showTextDocument(vscode.Uri.file(path.join(ws, file)), { preview: false });
    await sleep(150);
  };
  const waitVars = async (s: Session, names: string[], ms = 60_000) => until(() => names.every((n) => s.vars.has(n)), ms, 50);

  // ---- the sessions ---------------------------------------------------------------------------------
  const kernelStart: Record<string, number> = {};
  const openRun = async (file: string): Promise<{ nb: vscode.NotebookDocument; s: Session | undefined }> => {
    const uri = vscode.Uri.file(path.join(ws, file));
    const nb = await jup.openNotebook(uri, pyEnv);
    const t0 = Date.now();
    const ex = await runCell(nb, 0);
    const link = uri.toString();
    await until(() => !!reg.byLink(link), 120_000, 50);
    const s = reg.byLink(link);
    if (s) await waitVars(s, ['df']);
    const fv = firstVarsAfter((x) => x.linkId === link, t0);
    if (fv) kernelStart[file] = fv.at - t0;
    out[`${file}:firstCell`] = ex ? { order: ex.order, success: ex.success, msFromRun: ex.at - t0 } : 'no execution seen';
    return { nb, s };
  };
  const A = await openRun('a.ipynb');
  const B = await openRun('b.ipynb');
  for (const nb of [A.nb, B.nb]) await runCell(nb, 1);

  // A Julia REPL through the startup line.
  const js = await juliaSetup(api, repo, 'nb');
  let jl: Session | undefined;
  let jlTerm: vscode.Terminal | undefined;
  if (typeof js !== 'string') {
    const t0 = Date.now();
    jlTerm = vscode.window.createTerminal({ name: 'Julia REPL (nb)', shellPath: js.j.exe, shellArgs: ['-i', '--banner=no', '--threads=auto'], env: { JULIA_DEPOT_PATH: js.depotPath } });
    await until(() => reg.all().some((x) => x.hello.language === 'julia' && x.hello.kind === 'repl' && x.connectedAt >= t0 && x.state !== 'disconnected'), 90_000, 50);
    jl = reg.all().find((x) => x.hello.language === 'julia' && x.hello.kind === 'repl' && x.connectedAt >= t0);
    await sleep(1500);
    jlTerm.sendText('df = (a = [1, 2, 3], b = ["x", "y", "z"]); vp_n = 0;');
    if (jl) await waitVars(jl, ['df']);
  } else out.julia = js;

  // A Python terminal REPL through the shim.
  const tp0 = Date.now();
  const pyTerm = vscode.window.createTerminal({ name: 'Python REPL (nb)', shellPath: tpy, shellArgs: ['-q'] });
  await until(() => reg.all().some((x) => x.hello.language === 'python' && x.hello.kind === 'repl' && x.connectedAt >= tp0), 60_000, 50);
  const py = reg.all().find((x) => x.hello.language === 'python' && x.hello.kind === 'repl' && x.connectedAt >= tp0);
  pyTerm.sendText('df = [1, 2, 3]; vp_n = 0');
  if (py) await waitVars(py, ['df']);

  // The IJulia kernel, driven directly, linked to an open .ipynb.
  const ijUri = vscode.Uri.file(path.join(ws, 'ijulia.ipynb'));
  await vscode.workspace.openNotebookDocument(ijUri);
  let ij: Session | undefined;
  const ijDriver = new IJuliaDriver(kpy, path.join(repo, 'test', 'support', 'kernel_client.py'));
  try {
    const st = await ijDriver.start({ ...(api.env.vars as Record<string, string>) });
    out.ijuliaReadyMs = st.ready_ms;
    const t0 = Date.now();
    const r = await ijDriver.run(juliaSnippet(ijUri.toString()), true);
    out.ijuliaInjectMs = r.ms;
    await until(() => !!reg.byLink(ijUri.toString()), 60_000, 50);
    ij = reg.byLink(ijUri.toString());
    await ijDriver.run('jx = 1;', false);
    if (ij) await waitVars(ij, ['jx']);
    const fv = firstVarsAfter((x) => x.linkId === ijUri.toString(), t0);
    if (fv) kernelStart['ijulia.ipynb (snippet sent)'] = fv.at - t0;
  } catch (e) {
    out.ijuliaError = String(e);
  }

  // The Interactive Window, from scratch.py (Shift+Enter's command).
  await showText('scratch.py');
  const tIw = Date.now();
  await vscode.commands.executeCommand('jupyter.execSelectionInteractive', 'iw_x = 1');
  await until(() => reg.all().some((x) => x.linkId?.endsWith('.interactive') && x.state !== 'disconnected'), 180_000, 50);
  const iw = reg.all().find((x) => x.linkId?.endsWith('.interactive') && x.state !== 'disconnected');
  if (iw) await waitVars(iw, ['iw_x']);
  const fvIw = firstVarsAfter((x) => !!x.linkId?.endsWith('.interactive'), tIw);
  if (fvIw) kernelStart['Interactive Window'] = fvIw.at - tIw;
  out.kernelStartToFirstListingMs = kernelStart;

  const sA = A.s, sB = B.s;
  const label = (s: Session | undefined) => s?.label;
  const pane0 = await api.variables.probe();
  const pyVer = (s: Session | undefined) => s?.hello.label;
  check('1. two notebooks, the Julia REPL and the Python terminal are in the session picker, with the right labels',
    !!sA && !!sB && !!jl && !!py && label(sA) === `a.ipynb · ${pyVer(sA)}` && label(sB) === `b.ipynb · ${pyVer(sB)}` && label(jl) === 'Julia REPL'
      && /^Python 3\.\d+$/.test(label(py) ?? '') && pane0.sessions >= 4,
    { labels: reg.all().filter((x) => x.state !== 'disconnected').map((x) => x.label), sessions: pane0.sessions, ijulia: label(ij), interactive: label(iw) });
  check('the IJulia kernel (driven directly) and the Interactive Window have kernel labels',
    label(ij) === `ijulia.ipynb · ${ij?.hello.label}` && label(iw) === 'Interactive · scratch.py', { ijulia: label(ij), interactive: label(iw) });
  if (!sA || !sB || !jl || !py) {
    await cleanup();
    return;
  }

  // ---- 2. follow mode, and its latency -------------------------------------------------------------------
  await showText('notes.txt');
  const runIn: [Session, () => Promise<unknown>][] = [
    [sA, () => runCell(A.nb, 2)],
    [sB, () => runCell(B.nb, 2)],
    [jl, async () => { jlTerm!.sendText('vp_n += 1;'); }],
    [py, async () => { pyTerm.sendText('vp_n += 1'); }],
  ];
  const latencies: number[] = [];
  const missed: string[] = [];
  for (let round = 0; round < 5; round++) {
    for (const [s, run] of runIn) {
      const n0 = model().switches.length;
      await run();
      const ok = await until(() => model().current === s.id && model().switches.length > n0, 20_000, 10);
      const sw = [...model().switches].reverse().find((x) => x.to === s.id);
      if (!ok || !sw) {
        missed.push(`${round}:${s.label}`);
        continue;
      }
      if (sw.reason !== 'idle' || sw.idleAt === undefined) {
        missed.push(`${round}:${s.label}:${sw.reason}`);
        continue;
      }
      let at: number | undefined;
      for (let i = 0; i < 40 && at === undefined; i++) {
        const snap = await api.variables.probe();
        at = snap.sessionsApplied.find(([seq]) => seq === sw.seq)?.[1];
        if (at === undefined) await sleep(25);
      }
      if (at !== undefined) latencies.push(at - sw.idleAt);
    }
  }
  out.followLatencyMs = { n: latencies.length, p50: r1(pct(latencies, 0.5)), max: r1(Math.max(...latencies)), all: latencies.map(r1), missed };
  check('2. follow mode: each of the four sessions runs code in turn, 5 rounds; the pane switches every time',
    missed.length === 0 && latencies.length === 20, out.followLatencyMs);

  // ---- 3. the pin ----------------------------------------------------------------------------------------
  const ep = () => model().epoch!;
  model().handle({ kind: 'selectSession', epoch: ep(), sessionId: jl.id });
  const pinnedShown = (await api.variables.probe()).pinned;
  await runIn[0]![1]();
  pyTerm.sendText('vp_n += 1');
  await sleep(1500);
  const stayed = model().current === jl.id;
  model().handle({ kind: 'pin', epoch: ep(), pinned: false });
  pyTerm.sendText('vp_n += 1');
  const unpinnedFollows = await until(() => model().current === py.id, 15_000);
  check('3. the pin: pinned (by a pick), runs elsewhere do not switch; unpinned, the next run does', pinnedShown && stayed && unpinnedFollows,
    { pinnedShown, stayed, unpinnedFollows });

  // ---- 4. notebook priority ------------------------------------------------------------------------------
  await vscode.window.showNotebookDocument(A.nb);
  const aShown = await until(() => model().current === sA.id, 10_000);
  const bExec0 = sB.lastExecAt ?? 0;
  await runCell(B.nb, 2);
  await until(() => (sB.lastExecAt ?? 0) > bExec0, 15_000);
  await sleep(300);
  const bIgnored = model().current === sA.id;
  jlTerm!.sendText('vp_n += 1;');
  const replWins = await until(() => model().current === jl.id, 15_000);
  await vscode.window.showNotebookDocument(B.nb);
  const bShown = await until(() => model().current === sB.id, 10_000);
  check('4. notebook priority: with A active, B\'s idle edge does not switch, the Julia REPL\'s does; activating B shows B',
    aShown && bIgnored && replWins && bShown, { aShown, bIgnored, replWins, bShown });

  // ---- 5. editor links -------------------------------------------------------------------------------------
  await showText('scratch.py');
  const iwShown = !!iw && await until(() => model().current === iw.id, 10_000);
  await showText('model.jl');
  const jlShown = await until(() => model().current === jl.id, 10_000);
  check('5. editor links: scratch.py shows the Interactive Window; a .jl file shows the Julia REPL', iwShown && jlShown, { iwShown, jlShown, iw: label(iw) });

  // ---- 6. search -------------------------------------------------------------------------------------------
  await showText('notes.txt');
  await api.variables.probe(undefined, 10_000, { type: 'df' });
  await sleep(300);
  let snap = await api.variables.probe();
  for (let i = 0; i < 40 && snap.searchHits.length < 4; i++) {
    await sleep(50);
    snap = await api.variables.probe();
  }
  const dfHits = snap.searchHits.filter((h) => h[0] === 'df');
  const four = [sA, sB, jl, py].every((s) => dfHits.some((h) => h[1] === s.label)) && dfHits.length === 4;
  const jlHit = snap.searchHits.findIndex((h) => h[0] === 'df' && h[1] === jl.label);
  await api.variables.probe(undefined, 10_000, { enterHit: jlHit });
  await until(() => model().current === jl.id, 10_000);
  let after = await api.variables.probe();
  for (let i = 0; i < 40 && after.selected !== JSON.stringify([{ name: 'df' }]); i++) {
    await sleep(50);
    after = await api.variables.probe();
  }
  check('6. search: df in all four sessions gives four hits, one per session; Enter on the Julia REPL\'s hit shows it and selects df',
    four && model().current === jl.id && after.selected === JSON.stringify([{ name: 'df' }]) && after.searchQuery === '',
    { hits: snap.searchHits, selected: after.selected });

  // The search time in the extension host: 4 sessions × 1,000 cached variables, 1,000 queries of 1 to 3 characters.
  out.searchHost = searchTiming();

  // ---- 8 (before the restart). silence: only the outputs of the cells, execution orders without gaps -------
  const orders = (nb: vscode.NotebookDocument) => execs.filter((x) => x.uri === nb.uri.toString()).map((x) => x.order);
  const consecutive = (xs: (number | undefined)[]) => xs.every((x, i) => x === i + 1);
  const outputsOf = (nb: vscode.NotebookDocument) => nb.getCells().map((c) => c.outputs.length);
  const silence = { aOrders: orders(A.nb), bOrders: orders(B.nb), aOutputs: outputsOf(A.nb), bOutputs: outputsOf(B.nb) };
  const silent = consecutive(silence.aOrders) && consecutive(silence.bOrders) && silence.aOutputs.every((n) => n === 0) && silence.bOutputs.every((n) => n === 0);

  // ---- 7. restart --------------------------------------------------------------------------------------------
  await vscode.window.showNotebookDocument(A.nb);
  await until(() => model().current === sA.id, 10_000);
  const info = sA.vars.get('df') as VarInfo;
  const panel = api.tables.open(sA, info);
  const painted = await waitForSnapshot(panel, (s) => s.initialized && s.firstPaintAt !== null, 30_000);
  const linkA = A.nb.uri.toString();
  const c0 = changes.length;
  const tRestart = Date.now();
  await vscode.commands.executeCommand('jupyter.restartkernel', A.nb.uri);
  await until(() => changes.slice(c0).some((c) => c.kind === 'restarted' && c.from?.id === sA.id), 90_000, 50);
  const rc = changes.slice(c0).find((c) => c.kind === 'restarted' && c.from?.id === sA.id);
  const sA2 = rc?.session;
  const restartedNote = await waitForSnapshot(panel, (s) => s.stale === 'restarted', 15_000);
  const paneAfter = await api.variables.probe();
  const restartListing = sA2 ? firstVarsAfter((x) => x.id === sA2.id, tRestart) : undefined;
  const restartingAt = api.restartingAt.get(linkA);
  if (sA2) await runCell(A.nb, 0);
  const dfBack = !!sA2 && await waitVars(sA2, ['df']);
  panel.relay.handle({ kind: 'reopen', epoch: panel.relay.epoch! });
  const reopened = await waitForSnapshot(panel, (s) => s.initialized && s.firstPaintAt !== null && s.stale == null && s.statusText === '', 30_000);
  const c7 = {
    newSession: !!sA2 && sA2.id !== sA.id, sameLabel: sA2?.label === sA.label, modelShowsNew: model().current === sA2?.id, paneShowsNew: paneAfter.current === sA2?.id,
    tablePainted: painted.ok, restartedNote: restartedNote.ok && restartedNote.snap?.statusText === 'Session restarted', dfBack,
    reopened: reopened.ok, tabMovedToNew: panel.session.id === sA2?.id, reopenedRow0: reopened.snap?.sample[0]?.[0] === '0',
  };
  check('7. restart: the pane keeps the label with a new session id; the tab shows "Session restarted"; Reopen paints df from the new kernel',
    Object.values(c7).every(Boolean),
    { ...c7, newId: sA2?.id, oldId: sA.id, label: sA2?.label, paneCurrent: paneAfter.current, status: restartedNote.snap?.statusText,
      reopenedStatus: reopened.snap?.statusText, reopenedStale: reopened.snap?.stale, reopenedSample: reopened.snap?.sample[0] });
  out.restartToFirstListingMs = restartListing && restartingAt ? restartListing.at - restartingAt : null;
  panel.dispose();

  check('8. silence: every cell of both notebooks has only its own outputs; execution orders 1, 2, 3, … without gaps', silent, silence);

  // ---- 9. Attach ---------------------------------------------------------------------------------------------
  const attachOut: Record<string, unknown> = {};
  out.attach = attachOut;
  // A plain Python without VARPANE_*: isolated (-I: no shim), and the variables removed from os.environ.
  const plain = vscode.window.createTerminal({
    name: 'Plain Python (attach)', shellPath: tpy,
    shellArgs: ['-I', '-i', '-q', '-c', 'import os\nfor k in [k for k in os.environ if k.startswith("VARPANE")]: os.environ.pop(k)'],
  });
  plain.show();
  await sleep(2500);
  const pendingBefore = new Set(api.attachFiles.pending);
  const attached = await api.attach.attachTerminal(plain, 'python', 30_000);
  const file = api.attachFiles.pending.find((f) => !pendingBefore.has(f));
  await sleep(500);
  attachOut.file = file;
  attachOut.fileGone = file ? !fs.existsSync(file) : null;
  plain.show();
  await sleep(300);
  await vscode.commands.executeCommand('workbench.action.terminal.selectAll');
  await vscode.commands.executeCommand('workbench.action.terminal.copySelection');
  const screen = await vscode.env.clipboard.readText();
  await vscode.commands.executeCommand('workbench.action.terminal.clearSelection');
  const token = api.env.vars.VARPANE_TOKEN;
  // conpty breaks long lines with hard newlines, and _pyrepl marks its own line breaks with a "\" at the end:
  // compare without them.
  const flat = screen.replace(/\\\r?\n/g, '').replace(/\s+/g, '');
  attachOut.screenHasPath = !!file && flat.includes(path.basename(file));
  attachOut.screenHasToken = flat.includes(token);
  attachOut.screenChars = screen.length;
  attachOut.screenTail = screen.slice(-400);
  check('9. Attach: a plain python without VARPANE_* connects; its screen shows the attach file\'s path but not the token; the file is gone',
    !!attached && attached.hello.language === 'python' && attachOut.screenHasPath === true && attachOut.screenHasToken === false && attachOut.fileGone === true,
    { ...attachOut, session: attached?.label });
  plain.dispose();

  // ---- measurements: the injection cost for each kernel start (Python, through the Jupyter extension) -------
  const injections: number[] = [];
  const toListing: number[] = [];
  let cur = sA2;
  for (let i = 0; i < 10 && cur; i++) {
    const n0 = api.jupyter.bridge.injections.length;
    const c1 = changes.length;
    const before = cur;
    await vscode.commands.executeCommand('jupyter.restartkernel', A.nb.uri);
    const ok = await until(() => changes.slice(c1).some((c) => c.kind === 'restarted' && c.from?.id === before.id), 90_000, 50);
    // The record of the injection, then a pause: the next restart starts after the kernel became stable.
    // VARPANE_NB_RESTART_PAUSE_MS=0 gives restarts without a pause (the stress case for the second check).
    await until(() => api.jupyter.bridge.injections.slice(n0).some((x) => x.linkId === linkA), 30_000, 20);
    await sleep(Number(process.env.VARPANE_NB_RESTART_PAUSE_MS ?? 1500));
    const rec = api.jupyter.bridge.injections.slice(n0).find((x) => x.linkId === linkA && x.ok);
    if (rec) injections.push(rec.ms);
    cur = changes.slice(c1).find((c) => c.kind === 'restarted' && c.from?.id === before.id)?.session;
    if (!ok || !cur) break;
    const startedAt = api.restartingAt.get(linkA);
    await until(() => !!firstVarsAfter((x) => x.id === cur!.id, 0), 15_000);
    const fv = firstVarsAfter((x) => x.id === cur!.id, 0);
    if (fv && startedAt) toListing.push(fv.at - startedAt);
  }
  const first = api.jupyter.bridge.injections.find((x) => x.linkId === linkA);
  out.pythonInjection = {
    firstWithPromptMs: first?.ms, restarts: injections.length, p50: pct(injections, 0.5), max: Math.max(...injections), all: injections,
    restartToFirstListingMs: { p50: pct(toListing, 0.5), max: Math.max(...toListing), all: toListing },
  };
  check('Python injection through the Jupyter extension, 10 kernel restarts: every restart re-injected', injections.length === 10, out.pythonInjection);
  out.bridgeInjections = api.jupyter.bridge.injections;

  await cleanup();

  async function cleanup(): Promise<void> {
    for (const s of subs) s.dispose();
    regSub.dispose();
    await ijDriver?.shutdown().catch(() => undefined);
    jlTerm?.dispose();
    pyTerm.dispose();
    // Notebooks that ran cells have changes: revert and close them, so that the window closes without a question.
    for (let i = 0; i < 12 && vscode.window.tabGroups.all.some((g) => g.tabs.length > 0); i++) {
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor').then(undefined, () => undefined);
      await sleep(100);
    }
  }
}
