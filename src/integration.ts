/**
 * A self-check without user input in a real VS Code window. test/integration/run.mjs runs it and sets
 * VARPANE_INTEGRATION_OUT. The check writes its results as JSON to that path and closes the window.
 * VARPANE_INTEGRATION_SUITE selects a different suite: grid (the full grid benchmark, npm run bench:grid),
 * py (the Python first-paint benchmark, npm run bench:py), soak (the soak test,
 * npm run integration -- --suite soak, src/dev/soak.ts) and others.
 */
import * as vscode from 'vscode';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VarPaneApi } from './extension.ts';
import { benchInHost, waitForSession } from './dev/hostBench.ts';
import { formatSessions } from './sessions/report.ts';
import { openMockTable, runFullGridBench, runPlan, waitForSnapshot, type GridBenchDeps } from './dev/gridBench.ts';
import { runPythonChecks, runPythonGridBench, runPythonSortBench } from './dev/pythonChecks.ts';
import { runJuliaChecks, runJuliaGridBench, runJuliaSortBench } from './dev/juliaChecks.ts';
import { runNotebookChecks } from './dev/notebookChecks.ts';
import { runPreviewChecks } from './dev/previewChecks.ts';
import { runMockSortChecks } from './dev/sortChecks.ts';
import { runSoak } from './dev/soak.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) return false;
    await sleep(10);
  }
  return true;
}

type PhaseResult = Record<string, number | null | undefined>;

/** The repository root: the bundle runs from dist/. */
// VARPANE_INT_REPO: the repository, when the extension runs from an installed test VSIX (run.mjs --vsix).
const REPO = process.env.VARPANE_INT_REPO ?? path.resolve(__dirname, '..');

export async function runIntegrationCheck(api: VarPaneApi, outPath: string, activationStart: number): Promise<void> {
  if (process.env.VARPANE_INTEGRATION_SUITE === 'grid') return runGridSuite(api, outPath);
  if (process.env.VARPANE_INTEGRATION_SUITE === 'py') return runPyGridSuite(api, outPath);
  if (process.env.VARPANE_INTEGRATION_SUITE === 'jl') return runJlGridSuite(api, outPath);
  if (process.env.VARPANE_INTEGRATION_SUITE === 'jlcheck') return runJlOnly(api, outPath);
  if (process.env.VARPANE_INTEGRATION_SUITE === 'nb') return runNbSuite(api, outPath);
  if (process.env.VARPANE_INTEGRATION_SUITE === 'settings') return runSettingsSuite(api, outPath);
  if (process.env.VARPANE_INTEGRATION_SUITE === 'sortmock') return runSortMockOnly(api, outPath);
  if (process.env.VARPANE_INTEGRATION_SUITE === 'preview') return runPreviewOnly(api, outPath);
  if (process.env.VARPANE_INTEGRATION_SUITE === 'sort') return runSortBenchSuite(api, outPath);
  if (process.env.VARPANE_INTEGRATION_SUITE === 'soak') return finish(outPath, await runSoak(api, outPath, REPO));
  // The mock checks get lists on demand, as if the Variables pane were visible. The demand ends before the Python checks.
  const demand = api.registry.demandListing();
  const res: Record<string, unknown> = { vscode: vscode.version, platform: process.platform, electronNode: process.versions.node, startedAt: new Date().toISOString() };
  const checks: { name: string; ok: boolean; detail?: unknown }[] = [];
  const check = (name: string, ok: boolean, detail?: unknown) => {
    checks.push({ name, ok, ...(detail !== undefined ? { detail } : {}) });
    api.log.info(`integration: ${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ` ${JSON.stringify(detail)}` : ''}`);
  };
  try {
    res.activationMs = Math.round(performance.now() - activationStart);
    check('extension host process.env has VARPANE_IPC', process.env.VARPANE_IPC === api.env.vars.VARPANE_IPC);

    check('envViewer.disconnectedGraceSeconds of the profile applies (1 s)', api.registry.graceMs === 1000, { graceMs: api.registry.graceMs });

    // A new terminal gets VARPANE_* through environmentVariableCollection.
    const envFile = path.join(os.tmpdir(), `varpane-int-${process.pid}.json`);
    try { fs.unlinkSync(envFile); } catch { /* the file does not exist yet */ }
    const term = vscode.window.createTerminal({
      name: 'Env vieweR env check',
      shellPath: process.execPath,
      shellArgs: ['-e', `require('fs').writeFileSync(${JSON.stringify(envFile)}, JSON.stringify({ipc: process.env.VARPANE_IPC, token: process.env.VARPANE_TOKEN, dir: process.env.VARPANE_AGENT_DIR}))`],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    });
    const gotEnv = await until(() => fs.existsSync(envFile), 15000);
    const termEnv = gotEnv ? JSON.parse(fs.readFileSync(envFile, 'utf8')) : null;
    check('a new terminal gets VARPANE_IPC, VARPANE_TOKEN and VARPANE_AGENT_DIR',
      !!termEnv && termEnv.ipc === api.env.vars.VARPANE_IPC && termEnv.token === api.env.vars.VARPANE_TOKEN && termEnv.dir === api.env.vars.VARPANE_AGENT_DIR,
      termEnv ? { ipcMatches: termEnv.ipc === api.env.vars.VARPANE_IPC } : 'no output');
    term.dispose();

    // A mock agent connects, and the registry gets its variables.
    const m = api.mocks.start(api.env.vars);
    const t0 = performance.now();
    const s = await waitForSession(api.registry, (x) => x.hello.pid === m.pid, 15000);
    const listed = await until(() => s.varsGeneration !== null, 5000);
    res.connectToListingMs = Math.round(performance.now() - t0);
    check('mock agent connects and lists variables', listed && s.vars.has('big'), { vars: s.vars.size });
    res.showSessions = formatSessions(api.registry.all()).split('\n').slice(0, 8);

    // The busy handling in the extension host.
    m.control('run 1000');
    await until(() => s.state === 'busy', 3000);
    const req = s.conn.request('list_variables', {});
    const unresponsive = await until(() => s.busyReason === 'unresponsive', 1000);
    await req;
    const idle = await until(() => s.state === 'idle' && s.varsGeneration === 1, 3000);
    check('stalled agent shows busy (no reply in 250 ms), then idle with new variables', unresponsive && idle);
    m.control('quit');
    await until(() => s.state === 'disconnected', 3000);
    check('quit agent is disconnected', s.state === 'disconnected');

    // The page round trip, measured in the extension host.
    res.rtt = await benchInHost(api.registry, api.mocks, api.env, 3000);
    const p95 = (res.rtt as { roundTripMs: { p95: number } }).roundTripMs.p95;
    check('100 × 30 page round trip p95 < 5 ms (extension host)', p95 < 5, { p95 });

    await gridSmoke(api, res, check);
    // Sorts, filters and search in the grid against the mock with 30M rows.
    await runMockSortChecks(deps(api), res, check);
    demand.dispose();

    // Real Python sessions (terminal REPL, basic REPL, Native REPL server), the Variables pane.
    await runPythonChecks(api, res, check, REPO);
    await runPreviewChecks(api, res, check);

    // Real Julia sessions (a plain REPL through the startup line, the VSCodeServer path).
    await runJuliaChecks(api, res, check, REPO);
  } catch (e) {
    check('no exception', false, (e as Error).stack ?? String(e));
  }
  res.checks = checks;
  res.ok = checks.every((c) => c.ok);
  await finish(outPath, res);
}

async function finish(outPath: string, res: Record<string, unknown>): Promise<void> {
  fs.writeFileSync(outPath, JSON.stringify(res, null, 1));
  if (process.env.VARPANE_INTEGRATION_CLOSE === '1') {
    await sleep(300);
    await vscode.commands.executeCommand('workbench.action.closeWindow');
  }
}

const deps = (api: VarPaneApi): GridBenchDeps => ({ registry: api.registry, mocks: api.mocks, env: api.env, tables: api.tables, log: api.log });

/** The table viewer against the mock with 30M rows: first paint, a cold start at row 12.3M, a stall, hide and show, disconnect. */
async function gridSmoke(api: VarPaneApi, res: Record<string, unknown>, check: (name: string, ok: boolean, detail?: unknown) => void): Promise<void> {
  const t = await openMockTable(deps(api), []);
  try {
    res.gridOpenToFirstPaintMs = t.openToFirstPaintMs;
    check('table viewer opens big (30M × 30) and paints the first rows', t.first.nrows === 30_000_000 && t.first.ncols === 30 && t.first.sample[0]?.[0] === '0',
      { openToFirstPaintMs: t.openToFirstPaintMs, sample: t.first.sample[0] });

    // The text of the selected cell must stay readable: select a cell and compare its pixels, with and
    // without focus, in the default dark theme, the light theme and the two high-contrast themes.
    const wb = vscode.workspace.getConfiguration('workbench');
    const theme0 = wb.inspect<string>('colorTheme')?.globalValue;
    const sel: Record<string, unknown> = {};
    try {
      for (const theme of ['Default Dark Modern', 'Default Light Modern', 'Default High Contrast', 'Default High Contrast Light']) {
        await wb.update('colorTheme', theme, vscode.ConfigurationTarget.Global);
        await sleep(700); // the webview reads the CSS variables of the theme again on the next frame
        for (const focused of [true, false]) {
          const s = (await t.panel.probe(5000, { r: 2, c: 1, focused })).selectionPixels;
          sel[`${theme}${focused ? '' : ' (unfocused)'}`] = s;
        }
      }
    } finally {
      await wb.update('colorTheme', theme0, vscode.ConfigurationTarget.Global);
    }
    res.gridSelection = sel;
    const sp = Object.values(sel) as ({ contrast: number; text: string } | undefined)[];
    check('a selected cell\'s text differs from its fill (contrast ≥ 3:1) in dark, light and high-contrast themes, focused or not',
      sp.length === 8 && sp.every((s) => s !== undefined && s.text !== '' && s.contrast >= 3),
      Object.fromEntries(Object.entries(sel).map(([k, v]) => [k, (v as { contrast?: number } | undefined)?.contrast])));

    const cold = await runPlan(t, { phases: ['baseline', 'wheel-cold'], soakMs: 0, wheelPxPerS: 6000, seed: 1 }, 60000);
    const wc = (cold.phases as Record<string, PhaseResult>)['wheel-cold']!;
    const after = await t.panel.probe();
    check('wheel fling from row 12.3M: right rows, no placeholders at wheel speed, no missed 60 fps frames',
      after.firstRow > 12_300_000 && after.sample[0]?.[0] === String(after.firstRow) && wc.violations === 0 && wc.missed60 === 0,
      { firstRow: after.firstRow, id: after.sample[0]?.[0], violations: wc.violations, missed60: wc.missed60, drawP95: wc.drawP95, allowedBlank: wc.allowedBlank });

    const busy = await runPlan(t, { phases: ['baseline', 'busy'], soakMs: 0, wheelPxPerS: 6000, seed: 2 }, 60000);
    const b = (busy.phases as Record<string, PhaseResult>).busy!;
    res.gridSmoke = { 'wheel-cold': wc, busy: b };
    check('session stall (mock run 2000) while scrolling: busy shown, scrolled-past requests cancelled, no missed frames, refills',
      b.busyShownMs != null && b.busyShownMs < 400 && (b.cancelsSent ?? 0) > 0 && b.violations === 0 && b.missed60 === 0,
      { busyShownMs: b.busyShownMs, stallMs: b.stallMs, recoverMs: b.recoverMs, cancelsSent: b.cancelsSent, violations: b.violations, missed60: b.missed60 });

    // Hidden and shown again: the webview reloads (no retainContextWhenHidden) and restores its scroll position.
    const before = await t.panel.probe();
    await vscode.commands.executeCommand('workbench.action.files.newUntitledFile');
    await sleep(500);
    t.panel.panel.reveal();
    const restored = await waitForSnapshot(t.panel, (s) => s.initialized && s.firstPaintAt !== null, 10000);
    check('hidden and shown again: the tab reloads at the same row and refills',
      restored.ok && restored.snap?.firstRow === before.firstRow && restored.snap?.sample[0]?.[0] === before.sample[0]?.[0],
      { before: before.firstRow, after: restored.snap?.firstRow, ms: restored.ms });

    t.mock.control('drop');
    const disc = await waitForSnapshot(t.panel, (s) => s.session === 'disconnected', 5000);
    check('the tab shows "Session disconnected" when the socket closes', disc.ok && disc.snap?.statusText === 'Session disconnected', { status: disc.snap?.statusText });
  } finally {
    t.close();
  }
}

/** npm run bench:py: the time from the open command to the first paint of the 30M × 20 pandas 3 and polars reference tables in a Python REPL. */
async function runPyGridSuite(api: VarPaneApi, outPath: string): Promise<void> {
  const res: Record<string, unknown> = { vscode: vscode.version, platform: process.platform, startedAt: new Date().toISOString() };
  try {
    res.result = await runPythonGridBench(api, REPO, Number(process.env.VARPANE_BENCH_OPENS ?? 5));
    res.ok = true;
  } catch (e) {
    res.ok = false;
    res.error = (e as Error).stack ?? String(e);
    api.log.error(`Python grid benchmark failed: ${res.error as string}`);
  }
  await finish(outPath, res);
}

/** npm run bench:jl: the time from the open command to the first paint of the 30M × 20 reference DataFrame in a Julia REPL. */
async function runJlGridSuite(api: VarPaneApi, outPath: string): Promise<void> {
  const res: Record<string, unknown> = { vscode: vscode.version, platform: process.platform, startedAt: new Date().toISOString() };
  try {
    res.result = await runJuliaGridBench(api, REPO, Number(process.env.VARPANE_BENCH_OPENS ?? 5));
    res.ok = true;
  } catch (e) {
    res.ok = false;
    res.error = (e as Error).stack ?? String(e);
    api.log.error(`Julia grid benchmark failed: ${res.error as string}`);
  }
  await finish(outPath, res);
}

/**
 * npm run bench:sort: the time from a header click to the first sorted screen, on the 30M × 20 reference
 * tables (pandas 3 with Arrow strings, polars, pandas with object strings, a Julia DataFrame). One table
 * set at a time. Each part gives its report, also if the other part fails.
 */
async function runSortBenchSuite(api: VarPaneApi, outPath: string): Promise<void> {
  const res: Record<string, unknown> = { vscode: vscode.version, platform: process.platform, startedAt: new Date().toISOString() };
  const errors: string[] = [];
  const rounds = Number(process.env.VARPANE_BENCH_ROUNDS ?? 3);
  try {
    res.python = await runPythonSortBench(api, REPO, rounds);
  } catch (e) {
    errors.push(`Python: ${(e as Error).stack ?? String(e)}`);
  }
  try {
    res.julia = await runJuliaSortBench(api, REPO, rounds);
  } catch (e) {
    errors.push(`Julia: ${(e as Error).stack ?? String(e)}`);
  }
  res.targetClickToPaintMs = 400;
  res.ok = errors.length === 0;
  if (errors.length) {
    res.error = errors.join('\n');
    api.log.error(`sort benchmark: ${res.error as string}`);
  }
  await finish(outPath, res);
}

/** The settings of the profile that run.mjs writes for this suite (node test/integration/run.mjs --suite settings). */
async function runSettingsSuite(api: VarPaneApi, outPath: string): Promise<void> {
  const res: Record<string, unknown> = { vscode: vscode.version, platform: process.platform, startedAt: new Date().toISOString() };
  const checks: { name: string; ok: boolean; detail?: unknown }[] = [];
  const check = (name: string, ok: boolean, detail?: unknown) => {
    checks.push({ name, ok, detail });
    api.log.info(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  };
  const vars = api.env.vars;
  const tokenInHost = () => Object.values(process.env).includes(vars.VARPANE_TOKEN);
  try {
    check('injectProcessEnv off: the token is not in the process.env of the extension host', !tokenInHost());
    // The folder of the suite (test/integration/run.mjs) sets injectProcessEnv to true and autoAttach to false.
    const folderFile = vscode.workspace.workspaceFolders?.[0] && vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, '.vscode', 'settings.json');
    const folderSettings = folderFile ? JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(folderFile)).toString('utf8')) : {};
    const cfg = vscode.workspace.getConfiguration('envViewer');
    check('the settings of the folder cannot turn injectProcessEnv on',
      folderSettings['envViewer.nativeRepl.injectProcessEnv'] === true && cfg.get('nativeRepl.injectProcessEnv') === false && !tokenInHost());
    check('the settings of the folder can turn jupyter.autoAttach off', cfg.get('jupyter.autoAttach') === false);
    check('disconnectedGraceSeconds applies', api.registry.graceMs === 7000, { graceMs: api.registry.graceMs });
    check('the budget settings apply', vars.VARPANE_MEMORY_RESERVE_MB === '4096' && vars.VARPANE_TOO_SLOW_S === '90');
    await vscode.workspace.getConfiguration('envViewer').update('memoryReserveMB', 2048, vscode.ConfigurationTarget.Global);
    check('a change of a budget setting applies to new sessions', await until(() => vars.VARPANE_MEMORY_RESERVE_MB === '2048', 5000));
    check('the token is still not in process.env after the change', !tokenInHost());
  } catch (e) {
    check('no exception', false, (e as Error).stack ?? String(e));
  }
  res.checks = checks;
  res.ok = checks.every((c) => c.ok);
  await finish(outPath, res);
}

/** Only the checks of the previews of lazy queries (node test/integration/run.mjs --suite preview), for development. */
async function runPreviewOnly(api: VarPaneApi, outPath: string): Promise<void> {
  const res: Record<string, unknown> = { vscode: vscode.version, platform: process.platform, startedAt: new Date().toISOString() };
  const checks: { name: string; ok: boolean; detail?: unknown }[] = [];
  const check = (name: string, ok: boolean, detail?: unknown) => {
    checks.push({ name, ok, detail });
    api.log.info(`${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail)}`);
  };
  try {
    await runPreviewChecks(api, res, check);
  } catch (e) {
    check('no exception', false, (e as Error).stack ?? String(e));
  }
  res.checks = checks;
  res.ok = checks.every((c) => c.ok);
  await finish(outPath, res);
}

/** Only the mock sort checks (node test/integration/run.mjs --suite sortmock), for development. */
async function runSortMockOnly(api: VarPaneApi, outPath: string): Promise<void> {
  const res: Record<string, unknown> = { vscode: vscode.version, platform: process.platform, startedAt: new Date().toISOString() };
  const checks: { name: string; ok: boolean; detail?: unknown }[] = [];
  const check = (name: string, ok: boolean, detail?: unknown) => {
    checks.push({ name, ok, detail });
    api.log.info(`${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail)}`);
  };
  const demand = api.registry.demandListing();
  try {
    await runMockSortChecks(deps(api), res, check);
  } catch (e) {
    check('no exception', false, (e as Error).stack ?? String(e));
  }
  demand.dispose();
  res.checks = checks;
  res.ok = checks.every((c) => c.ok);
  await finish(outPath, res);
}

/** Only the Julia checks (node test/integration/run.mjs --suite jlcheck), for development. */
async function runJlOnly(api: VarPaneApi, outPath: string): Promise<void> {
  const res: Record<string, unknown> = { vscode: vscode.version, platform: process.platform, startedAt: new Date().toISOString() };
  const checks: { name: string; ok: boolean; detail?: unknown }[] = [];
  const check = (name: string, ok: boolean, detail?: unknown) => {
    checks.push({ name, ok, detail });
    api.log.info(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  };
  try {
    await runJuliaChecks(api, res, check, REPO);
  } catch (e) {
    check('no exception', false, (e as Error).stack ?? String(e));
  }
  res.checks = checks;
  res.ok = checks.every((c) => c.ok);
  await finish(outPath, res);
}

/**
 * The notebook suite (npm run integration -- --suite nb): notebooks through the copied Jupyter and Python
 * extensions, the Interactive Window, a Julia REPL, a Python terminal, and an IJulia kernel that the suite operates directly.
 */
async function runNbSuite(api: VarPaneApi, outPath: string): Promise<void> {
  const res: Record<string, unknown> = { vscode: vscode.version, platform: process.platform, electronNode: process.versions.node, startedAt: new Date().toISOString() };
  const checks: { name: string; ok: boolean; detail?: unknown }[] = [];
  const check = (name: string, ok: boolean, detail?: unknown) => {
    checks.push({ name, ok, ...(detail !== undefined ? { detail } : {}) });
    api.log.info(`integration (nb): ${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ` ${JSON.stringify(detail)}` : ''}`);
  };
  try {
    await runNotebookChecks(api, res, check, REPO);
  } catch (e) {
    check('no exception', false, (e as Error).stack ?? String(e));
  }
  res.checks = checks;
  res.ok = checks.length > 0 && checks.every((c) => c.ok);
  await finish(outPath, res);
}

/** npm run bench:grid: the full benchmark on the two reference tables. */
async function runGridSuite(api: VarPaneApi, outPath: string): Promise<void> {
  const res: Record<string, unknown> = { vscode: vscode.version, platform: process.platform, startedAt: new Date().toISOString() };
  try {
    const soakMs = Number(process.env.VARPANE_SOAK_MS ?? 300000);
    res.soakMs = soakMs;
    res.tables = await runFullGridBench(deps(api), soakMs);
    res.ok = true;
  } catch (e) {
    res.ok = false;
    res.error = (e as Error).stack ?? String(e);
    api.log.error(`grid benchmark failed: ${res.error as string}`);
  }
  await finish(outPath, res);
}
