// Runs src/integration.ts in a real VS Code window without a person, with a temporary profile:
//   npm run integration                       the self-check, the mock and Python sessions (a few minutes)
//   npm run bench:grid [-- --soak-ms N]       the full grid benchmark (about 15 minutes; keep the window visible)
//   npm run bench:py                          the time from open to the first paint of 30M-row pandas and polars tables
//   npm run integration -- --suite settings   the envViewer.* settings of the profile apply (a few seconds)
//   npm run integration -- --suite soak [--minutes N] [--seed N] [--sessions mock,py,jl,native,nb,ijulia] [--rows N]
//                                             the soak test. Keep the window visible. The test takes the focus once,
//                                             for the access dialog of Jupyter.
// The script uses a new temporary --user-data-dir and --extensions-dir, so it does not change the settings and
// extensions of the user. The window closes automatically. The results go to bench/results/ (the file name starts with
// the suite: integration-, grid-, open-py-, and so on). The Python checks use .venvs/py314-new (or bench/.venv, or
// VARPANE_INT_PYTHON).
// Environment variables: VARPANE_INT_CODE (another VS Code), VARPANE_INT_EXTENSIONS (the folder with the installed
// Python, Jupyter and Julia extensions, default ~/.vscode/extensions). On Linux, the nb and soak suites need xdotool.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const suite = opt('suite') ?? 'check';
const soakMs = opt('soak-ms');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'varpane-int-'));
const udd = path.join(tmp, 'user-data');
const exts = path.join(tmp, 'extensions');
fs.mkdirSync(path.join(udd, 'User'), { recursive: true });
fs.mkdirSync(exts);
fs.writeFileSync(path.join(udd, 'User', 'settings.json'), JSON.stringify({
  'extensions.autoUpdate': false,
  'extensions.autoCheckUpdates': false,
  'update.mode': 'none',
  'telemetry.telemetryLevel': 'off',
  'workbench.startupEditor': 'none',
  'security.workspace.trust.enabled': false,
  'terminal.integrated.confirmOnExit': 'never',
  'terminal.integrated.confirmOnKill': 'never',
  'envViewer.disconnectedGraceSeconds': 1,
  ...(suite === 'settings' ? {
    'envViewer.nativeRepl.injectProcessEnv': false, 'envViewer.disconnectedGraceSeconds': 7,
    'envViewer.memoryReserveMB': 4096, 'envViewer.slowOperationSeconds': 90,
  } : {}),
}, null, 1));
// The settings suite opens a folder whose settings try to change two settings of the user. Only the second can change.
const settingsWs = suite === 'settings' ? path.join(tmp, 'workspace') : undefined;
if (settingsWs) {
  fs.mkdirSync(path.join(settingsWs, '.vscode'), { recursive: true });
  fs.writeFileSync(path.join(settingsWs, '.vscode', 'settings.json'), JSON.stringify({
    'envViewer.nativeRepl.injectProcessEnv': true, 'envViewer.jupyter.autoAttach': false,
  }, null, 1));
}
const out = path.join(tmp, 'result.json');
const results = path.join(repo, 'bench', 'results');
fs.mkdirSync(results, { recursive: true });

// The Python for the table checks: a scratch venv with pandas, polars, numpy and pyarrow.
const exe = process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python'];
const python = process.env.VARPANE_INT_PYTHON
  ?? [path.join(repo, '.venvs', 'py314-new'), path.join(repo, 'bench', '.venv')].map((v) => path.join(v, ...exe)).find((p) => fs.existsSync(p));
if (!python) console.warn('no Python venv found for the Python checks: run node scripts/py-venvs.mjs');

// VARPANE_INT_CODE: the command line of another VS Code (for the oldest supported version:
// .cache/vscode-1.95/VSCode-1.95.3/bin/code.cmd).
const codeExe = process.env.VARPANE_INT_CODE ?? 'code';
/**
 * The spawn arguments that start VS Code. On Windows, `code` is a .cmd script, so it needs a shell: give it one command
 * line with quotes. Other systems get the list of arguments, without a shell.
 */
const codeSpawn = (list, opts) => (process.platform === 'win32'
  ? [[codeExe, ...list].map((a) => (/^(--|code$)/.test(a) ? a : `"${a}"`)).join(' '), [], { ...opts, shell: true }]
  : [codeExe, list, opts]);
// --vsix <file>: install the extension from a package (scripts/package.mjs --test) into the temporary profile,
// instead of a run from this folder. The installed package must pass npm run integration.
const vsix = opt('vsix') ? path.resolve(opt('vsix')) : undefined;
if (vsix) {
  const r = spawnSync(...codeSpawn(['--user-data-dir', udd, '--extensions-dir', exts, '--install-extension', vsix], { stdio: 'inherit' }));
  if (r.status !== 0) {
    console.error(`FAIL: could not install ${vsix}`);
    process.exit(1);
  }
}
const args = ['--wait', '--new-window', '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust',
  '--user-data-dir', udd, '--extensions-dir', exts, ...(vsix ? [] : ['--extensionDevelopmentPath', repo]),
  ...(settingsWs ? [settingsWs] : [])];

// ---- --suite nb: notebooks through copies of the installed Jupyter and Python extensions ------------------
// ---- --suite soak: all types of session at the same time, with the same copies, for --minutes N -----------
if (suite === 'nb' || suite === 'soak') {
  const soak = suite === 'soak';
  const minutes = Number(opt('minutes') ?? 10);
  const { spawn } = await import('node:child_process');
  if (process.platform === 'linux' && spawnSync('xdotool', ['version']).status !== 0) {
    console.error('FAIL: xdotool is necessary to answer the Jupyter access dialog (sudo apt install xdotool)');
    process.exit(1);
  }
  const installed = process.env.VARPANE_INT_EXTENSIONS ?? path.join(os.homedir(), '.vscode', 'extensions');
  // Copies only: the script reads the extensions folder of the user and does not write to it.
  for (const prefix of ['ms-toolsai.jupyter-2', 'ms-toolsai.jupyter-renderers-', 'ms-python.python-', 'ms-python.vscode-python-envs-']) {
    const dir = fs.readdirSync(installed).filter((d) => d.startsWith(prefix)).sort().pop();
    if (!dir) {
      console.error(`FAIL: not installed: ${prefix}*`);
      process.exit(1);
    }
    fs.cpSync(path.join(installed, dir), path.join(exts, dir), { recursive: true });
    console.log(`copied ${dir}`);
  }
  const kpy = path.join(repo, '.venvs', 'py314-kernel', ...exe);
  if (!fs.existsSync(kpy)) {
    console.error('FAIL: no .venvs/py314-kernel (node scripts/py-venvs.mjs py314-kernel)');
    process.exit(1);
  }
  // All Jupyter directories are under .cache/jupyter-vscode. The script does not write to %APPDATA%\jupyter of the user.
  const jv = path.join(repo, '.cache', 'jupyter-vscode');
  const jenv = { JUPYTER_DATA_DIR: path.join(jv, 'data'), JUPYTER_PATH: path.join(jv, 'data'), JUPYTER_CONFIG_DIR: path.join(jv, 'config'), JUPYTER_RUNTIME_DIR: path.join(jv, 'runtime'), IPYTHONDIR: path.join(jv, 'ipython') };
  for (const d of Object.values(jenv)) fs.mkdirSync(d, { recursive: true });
  const ws = path.join(repo, '.cache', soak ? 'soak-ws' : 'nb-ws');
  fs.rmSync(ws, { recursive: true, force: true });
  fs.mkdirSync(ws, { recursive: true });
  const mark = path.join(tmp, 'mark');
  fs.mkdirSync(mark);
  fs.writeFileSync(path.join(udd, 'User', 'settings.json'), JSON.stringify({
    ...JSON.parse(fs.readFileSync(path.join(udd, 'User', 'settings.json'), 'utf8')),
    'envViewer.disconnectedGraceSeconds': 5,
    'files.hotExit': 'onExitAndWindowClose', 'window.dialogStyle': 'custom', 'python.defaultInterpreterPath': kpy,
    'jupyter.askForKernelRestart': false, 'python.REPL.sendToNativeREPL': false, 'python.terminal.activateEnvironment': false,
    'notebook.output.textLineLimit': 30,
  }, null, 1));
  if (soak) console.log(`the soak test: ${minutes} minutes of actions after the sessions start (a few minutes more); keep the window visible.`);
  console.log(`starting VS Code for the ${suite} suite; keep its window visible. When the Jupyter access dialog is expected,`);
  console.log('this script brings the window to the front and presses Enter (Allow): the window takes the focus for a moment.');
  const t0 = Date.now();
  const child = spawn(...codeSpawn([...args, ws], {
    env: {
      ...process.env, ...jenv, VARPANE_INTEGRATION_OUT: out, VARPANE_INTEGRATION_CLOSE: '1', VARPANE_INTEGRATION_SUITE: suite,
      ...(soak ? {
        VARPANE_SOAK_MINUTES: String(minutes),
        ...(opt('seed') ? { VARPANE_SOAK_SEED: opt('seed') } : {}),
        ...(opt('sessions') ? { VARPANE_SOAK_SESSIONS: opt('sessions') } : {}),
        ...(opt('rows') ? { VARPANE_SOAK_ROWS: opt('rows') } : {}),
      } : {}),
      VARPANE_NB_WS: ws, VARPANE_NB_PYTHON: kpy, VARPANE_NB_MARKER: mark,
      ...(python ? { VARPANE_INT_PYTHON: python } : {}),
      ...(process.env.VARPANE_INT_JULIA ? { VARPANE_INT_JULIA: process.env.VARPANE_INT_JULIA } : {}),
    },
    stdio: 'inherit',
  }));
  const pressEnter = () => (process.platform === 'linux'
    ? spawnSync('xdotool', ['search', '--onlyvisible', '--name', path.basename(ws), 'windowactivate', '--sync', 'sleep', '0.4', 'key', 'Return'], { stdio: 'inherit' })
    : spawnSync('powershell.exe', ['-NoProfile', '-Command',
    `Add-Type -AssemblyName System.Windows.Forms; $w = New-Object -ComObject WScript.Shell; $null = $w.AppActivate('${path.basename(ws)}'); Start-Sleep -Milliseconds 400; [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')`]));
  const poll = setInterval(() => {
    for (const f of fs.readdirSync(mark)) {
      console.log(`Jupyter access prompt expected (${fs.readFileSync(path.join(mark, f), 'utf8')}): pressing Enter`);
      fs.rmSync(path.join(mark, f));
      pressEnter();
    }
  }, 300);
  const killer = setTimeout(() => { console.error('timed out'); child.kill(); }, (soak ? minutes + 60 : 30) * 60 * 1000);
  const code = await new Promise((r) => child.on('exit', r));
  clearInterval(poll);
  clearTimeout(killer);
  console.log(`VS Code exited (${code}) after ${Math.round((Date.now() - t0) / 1000)} s`);
  if (!fs.existsSync(out)) {
    console.error('FAIL: no result file was written');
    process.exit(1);
  }
  const res = JSON.parse(fs.readFileSync(out, 'utf8'));
  if (soak) {
    printSoak(res);
    // Each run on the same day (for example, a new run from a seed that failed) keeps its own file: -2, -3, …
    const base = path.join(results, `soak-${res.startedAt.slice(0, 10)}-${minutes}min`);
    let keepSoak = `${base}.json`;
    for (let n = 2; fs.existsSync(keepSoak); n++) keepSoak = `${base}-${n}.json`;
    fs.writeFileSync(keepSoak, JSON.stringify(res, null, 1) + '\n');
    console.log(`wrote ${path.relative(repo, keepSoak)}`);
    copyVarPaneLog(path.join(repo, '.cache', 'soak-varpane.log'));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* VS Code can still hold files */ }
    process.exit(res.ok ? 0 : 1);
  }
  for (const c of res.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'} ${c.name}${c.detail !== undefined ? ` ${JSON.stringify(c.detail)}` : ''}`);
  const nb = res.nb ?? {};
  if (nb.followLatencyMs) console.log(`follow-mode switch latency: p50 ${nb.followLatencyMs.p50} ms, max ${nb.followLatencyMs.max} ms over ${nb.followLatencyMs.n} switches`);
  if (nb.searchHost) console.log(`search in the extension host, 4 × 1,000 variables: p50 ${nb.searchHost.p50} ms, max ${nb.searchHost.max} ms`);
  const keep = path.join(results, `integration-nb-${res.startedAt.slice(0, 10)}.json`);
  fs.writeFileSync(keep, JSON.stringify(res, null, 1) + '\n');
  console.log(`wrote ${path.relative(repo, keep)}`);
  // Keep the log of Env vieweR (the restart records of the bridge) before the script deletes the profile.
  copyVarPaneLog(path.join(repo, '.cache', 'nb-varpane.log'));
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* VS Code can still hold files */ }
  process.exit(res.ok ? 0 : 1);
}
console.log(suite === 'grid'
  ? 'starting VS Code for the grid benchmark. Keep its window visible (requestAnimationFrame stops when it is covered)...'
  : 'starting VS Code. The window closes when the check finishes...');
const t = Date.now();
const r = spawnSync(...codeSpawn(args, {
  env: {
    ...process.env, VARPANE_INTEGRATION_OUT: out, VARPANE_INTEGRATION_CLOSE: '1',
    ...(vsix ? { VARPANE_INT_REPO: repo } : {}),
    ...(suite !== 'check' ? { VARPANE_INTEGRATION_SUITE: suite } : {}),
    ...(soakMs ? { VARPANE_SOAK_MS: soakMs } : {}),
    ...(python ? { VARPANE_INT_PYTHON: python } : {}),
    ...(process.env.VARPANE_INT_JULIA ? { VARPANE_INT_JULIA: process.env.VARPANE_INT_JULIA } : {}),
  },
  stdio: 'inherit',
  timeout: (suite === 'grid' || suite === 'sort' ? 40 : suite === 'py' || suite === 'jl' ? 25 : 20) * 60 * 1000,
}));
console.log(`VS Code exited (${r.status ?? r.error}) after ${Math.round((Date.now() - t) / 1000)} s`);
if (!fs.existsSync(out)) {
  console.error('FAIL: no result file was written');
  process.exit(1);
}
const res = JSON.parse(fs.readFileSync(out, 'utf8'));
if (suite === 'py') {
  if (!res.ok) console.error(`FAIL: ${res.error}`);
  for (const name of ['ref_pandas', 'ref_polars']) {
    const r = res.result?.[name];
    if (r) console.log(`${name}: open to first paint ${r.openToFirstPaintMs.join(', ')} ms (p50 ${r.p50}, max ${r.max}; target ${r.target})`);
  }
  const keepPy = path.join(results, `open-py-${res.startedAt.slice(0, 10)}.json`);
  fs.writeFileSync(keepPy, JSON.stringify(res, null, 1) + '\n');
  console.log(`wrote ${path.relative(repo, keepPy)}`);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* VS Code can still hold files */ }
  process.exit(res.ok ? 0 : 1);
}
if (suite === 'jl') {
  if (!res.ok) console.error(`FAIL: ${res.error}`);
  const r = res.result?.ref_df;
  if (r) console.log(`ref_df: open to first paint ${r.openToFirstPaintMs.join(', ')} ms (p50 ${r.p50}, max ${r.max}; target ${r.target})`);
  const keepJl = path.join(results, `open-jl-${res.startedAt.slice(0, 10)}.json`);
  fs.writeFileSync(keepJl, JSON.stringify(res, null, 1) + '\n');
  console.log(`wrote ${path.relative(repo, keepJl)}`);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* VS Code can still hold files */ }
  process.exit(res.ok ? 0 : 1);
}
if (suite === 'sort') {
  if (!res.ok) console.error(`FAIL: ${res.error}`);
  const tables = { ...(res.python ?? {}), ...(res.julia ?? {}) };
  for (const name of ['ref_pandas', 'ref_polars', 'ref_pandas_obj', 'ref_df']) {
    const r = tables[name];
    if (!r) continue;
    for (const kind of ['numeric', 'string']) {
      const m = r[kind];
      console.log(`${name} ${kind} (col ${m.col}): click to sorted first screen ${m.clickToPaintMs.join(', ')} ms (p50 ${m.clickToPaintP50}, max ${m.clickToPaintMax}; target ${res.targetClickToPaintMs}); full sort ${m.fullSortMs.join(', ')} ms${m.failures.length ? `; FAILURES ${m.failures.join('; ')}` : ''}`);
    }
  }
  const keepSort = path.join(results, `sort-${res.startedAt.slice(0, 10)}.json`);
  fs.writeFileSync(keepSort, JSON.stringify(res, null, 1) + '\n');
  console.log(`wrote ${path.relative(repo, keepSort)}`);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* VS Code can still hold files */ }
  process.exit(res.ok ? 0 : 1);
}
if (suite === 'grid') {
  if (!res.ok) console.error(`FAIL: ${res.error}`);
  for (const t of res.tables ?? []) {
    console.log(`\n${t.table}: open to first paint ${t.openToFirstPaintMs} ms; heap ${t.result.heapMB} MB, cache ${t.result.cacheMB} MB`);
    for (const [name, p] of Object.entries(t.result.phases)) {
      console.log(`  ${name.padEnd(12)} frames ${String(p.frames).padStart(6)}  interval p50/p95/max ${p.intervalP50}/${p.intervalP95}/${p.intervalMax} ms  dropped ${p.dropped}  missed60 ${p.missed60}  draw p95/max ${p.drawP95}/${p.drawMax} ms  placeholders ${p.blankFrames} (allowed ${p.allowedBlank}, violations ${p.violations})${p.fillP50 != null ? `  fill p50/p95 ${p.fillP50}/${p.fillP95} ms` : ''}`);
    }
  }
  const keepGrid = path.join(results, `grid-${res.startedAt.slice(0, 10)}.json`);
  fs.writeFileSync(keepGrid, JSON.stringify(res, null, 1) + '\n');
  console.log(`wrote ${path.relative(repo, keepGrid)}`);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* VS Code can still hold files */ }
  process.exit(res.ok ? 0 : 1);
}
for (const c of res.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'} ${c.name}${c.detail !== undefined ? ` ${JSON.stringify(c.detail)}` : ''}`);
const rt = res.rtt?.roundTripMs;
if (rt) console.log(`extension-host round trip, 100 × 30: p50 ${rt.p50} ms, p95 ${rt.p95} ms, p99 ${rt.p99} ms over ${rt.n} pages`);
console.log(`activation ${res.activationMs} ms; VS Code ${res.vscode}, Electron Node ${res.electronNode}`);
// The results of the check suite go to integration-<date>.json. A run of another VS Code (VARPANE_INT_CODE) adds its
// version to the name, so it does not replace the file of the main run.
const kind = suite === 'jlcheck' || suite === 'sortmock' || suite === 'settings' ? suite : `integration${vsix ? '-vsix' : ''}${process.env.VARPANE_INT_CODE ? `-vscode${res.vscode}` : ''}`;
const keep = path.join(results, `${kind}-${res.startedAt.slice(0, 10)}.json`);
fs.writeFileSync(keep, JSON.stringify(res, null, 1) + '\n');
console.log(`wrote ${path.relative(repo, keep)}`);
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* VS Code can still hold files */ }
process.exit(res.ok ? 0 : 1);

/** Copies the log of Env vieweR out of the temporary profile before the script deletes the profile. */
function copyVarPaneLog(dst) {
  const logs = fs.existsSync(path.join(udd, 'logs'))
    ? fs.readdirSync(path.join(udd, 'logs'), { recursive: true }).map(String)
      .filter((p) => p.replaceAll('\\', '/').endsWith('varpane-dev.env-viewer/Env vieweR.log'))
    : [];
  if (logs.length) {
    fs.writeFileSync(dst, logs.map((p) => fs.readFileSync(path.join(udd, 'logs', p), 'utf8')).join('\n'));
    console.log(`copied the Env vieweR log to ${path.relative(repo, dst)}`);
  } else console.warn('no Env vieweR log found under the profile');
}

/** The summary of the soak test: the pass criteria, the failures, and what the user saw. */
function printSoak(res) {
  const o = res.options ?? {};
  console.log(`soak: ${o.minutes} min, seed ${o.seed}, sessions ${(o.sessions ?? []).join(', ')}; ${res.actions?.total ?? 0} actions; checkpoints every ${o.checkpointMinutes} min`);
  for (const [name, c] of Object.entries(res.criteria ?? {})) {
    const { ok, ...rest } = c;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(rest)}`);
  }
  for (const f of (res.failures ?? []).slice(0, 30)) console.log(`  failure ${f.t} ${f.kind}${f.session ? ` (${f.session})` : ''} after action ${f.action}: ${JSON.stringify(f.detail).slice(0, 300)}`);
  if (res.anomalies?.counts && Object.keys(res.anomalies.counts).length) console.log(`anomalies (not failures): ${JSON.stringify(res.anomalies.counts)}`);
  const byName = res.actions?.byName ?? {};
  console.log(`actions: ${Object.entries(byName).map(([k, v]) => `${k} ${v.n}${v.failed ? ` (${v.failed} failed)` : ''}`).join(', ')}`);
  const errs = (res.errors ?? []).slice(0, 12).map((e) => `${e.code} ${e.method} ${e.count}${e.unexpected ? ` (${e.unexpected} unexpected)` : ''}`);
  if (errs.length) console.log(`error replies: ${errs.join(', ')}`);
  const u = res.user ?? {};
  if (u.scroll) console.log(`scrolling: ${u.scroll.phases} phases, ${u.scroll.frames} frames, ${u.scroll.over50} over 50 ms, ${u.scroll.missed60} over 25 ms, max ${Math.round(u.scroll.maxIntervalMs)} ms, ${u.scroll.timeouts} timeouts`);
  if (u.openToFirstPaintMs) console.log(`open to first paint: ${JSON.stringify(u.openToFirstPaintMs)}`);
  if (u.slowJobsCancelled) console.log(`jobs still running after 90 s, ended by Cancel: ${u.slowJobsCancelled}`);
  console.log(`notifications: ${(u.notifications ?? []).length}${u.notificationsObserved === false ? ' (not observable)' : ''}; Env vieweR log errors ${u.logErrors}, warnings ${u.logWarnings}`);
  console.log(res.ok ? 'soak: PASS' : `soak: FAIL. Replay: ${res.replay}`);
}
