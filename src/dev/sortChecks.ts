/**
 * Integration checks of the grid against the mock agent with 30M rows. They cover a header sort with its first screen,
 * the progress and Cancel, a filter and a narrower filter, and the search. They also cover TOO_LARGE and TOO_SLOW as
 * sentences, the scroll of a sorted view with the frame checks, and the re-apply after a data change. The user actions
 * go through the webview's code paths (the `act` of the probe).
 */
import { AGENT_ERRORS } from '../../agents/mock/agentErrors.ts';
import { errorText } from '../../webview/shared/errorText.ts';
import type { GridAction, GridSnapshot } from '../../webview/shared/messages.ts';
import { openMockTable, runPlan, waitForSnapshot, type GridBenchDeps, type OpenedTable } from './gridBench.ts';

type Check = (name: string, ok: boolean, detail?: unknown) => void;
type PhaseResult = Record<string, number | null | undefined>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Does `act`, then waits for a snapshot for which `pred` is true. */
async function actAndWait(t: OpenedTable, act: GridAction | null, pred: (s: GridSnapshot) => boolean, timeoutMs: number) {
  if (act) await t.panel.probe(5000, undefined, act);
  return waitForSnapshot(t.panel, pred, timeoutMs);
}

const keysOf = (s: GridSnapshot | undefined) => JSON.stringify((s?.sortKeys ?? []).map((k) => [k.col, k.desc]));

export async function runMockSortChecks(d: GridBenchDeps, res: Record<string, unknown>, check: Check): Promise<void> {
  const t = await openMockTable(d, []);
  const out: Record<string, unknown> = {};
  res.sortChecks = out;
  try {
    // 1. A header click: the first screen shows while the full sort still runs.
    t.control('jobdelay 3000');
    await sleep(100);
    const v0 = (await t.panel.probe()).viewVersion ?? 1;
    const fs = await actAndWait(t, { kind: 'clickHeader', col: 1 },
      (s) => (s.viewVersion ?? 0) > v0 && !s.blank && s.firstPaintAt !== null && (s.rowNumbers?.length ?? 0) > 0 && s.sortClickToPaintMs != null, 20000);
    const during = fs.snap;
    out.firstScreen = { ms: fs.ms, clickToPaintMs: during?.sortClickToPaintMs, jobText: during?.jobText, rowNumbers: during?.rowNumbers, sample: during?.sample.slice(0, 3) };
    const ascending = (during?.sample ?? []).every((row, i, a) => i === 0 || Number(a[i - 1]![1]) <= Number(row[1]) || row[1] === 'NaN');
    check('a header click shows the sorted first screen while the full sort runs (row numbers are the original rows)',
      fs.ok && !!during?.jobText && keysOf(during) === '[[1,false]]' && during!.rowNumbers![0] !== 1 && ascending,
      out.firstScreen);
    const doneSort = await waitForSnapshot(t.panel, (s) => !s.jobText, 20000);
    check('the full sort ends and keeps the first screen\'s version', doneSort.ok && doneSort.snap?.viewVersion === during?.viewVersion,
      { version: doneSort.snap?.viewVersion, ms: doneSort.ms });

    // 2. Progress and Cancel: after 1 s, the status bar shows a percentage. Cancel goes back to the old order.
    t.control('jobdelay 6000');
    await sleep(100);
    const v1 = (await t.panel.probe()).viewVersion ?? 0;
    const prog = await actAndWait(t, { kind: 'clickHeader', col: 1 }, (s) => /\d+%$/.test(s.jobText ?? ''), 20000);
    out.progress = { ms: prog.ms, jobText: prog.snap?.jobText };
    const cancelled = await actAndWait(t, { kind: 'cancelJob' }, (s) => !s.jobText && keysOf(s) === '[[1,false]]' && (s.viewVersion ?? 0) > v1 + 1 && !s.blank, 15000);
    check('progress shows a percentage after a second; Cancel restores the previous sort under a new version',
      prog.ok && cancelled.ok, { progress: prog.snap?.jobText, keys: cancelled.snap?.sortKeys, version: cancelled.snap?.viewVersion, from: v1 });
    t.control('jobdelay 0');

    // 3. The scroll of the sorted view: the frame checks.
    const cold = await runPlan(t, { phases: ['baseline', 'wheel-cold'], soakMs: 0, wheelPxPerS: 6000, seed: 6 }, 90000);
    const wc = (cold.phases as Record<string, PhaseResult>)['wheel-cold']!;
    const after = await t.panel.probe();
    out.sortedScroll = wc;
    check('scrolling the sorted 30M-row view from row 12.3M: no placeholders at wheel speed, no missed 60 fps frames, original row numbers',
      wc.violations === 0 && wc.missed60 === 0 && after.firstRow > 12_000_000 && (after.rowNumbers?.[0] ?? 0) !== after.firstRow + 1,
      { violations: wc.violations, missed60: wc.missed60, drawP95: wc.drawP95, firstRow: after.firstRow, rowNumbers: after.rowNumbers?.slice(0, 2) });
    await t.panel.probe(5000, undefined, { kind: 'goToRow', row: 0 });

    // 4. A filter, then a narrower filter.
    await t.panel.probe(5000, undefined, { kind: 'toggleFilters' });
    const f1 = await actAndWait(t, { kind: 'filter', col: 9, text: 'a' }, (s) => s.nrows < 30_000_000 && !s.jobText && (s.filters?.length ?? 0) === 1, 30000);
    const n1 = f1.snap?.nrows ?? 0;
    const f2 = await actAndWait(t, { kind: 'filter', col: 9, text: 'al' }, (s) => s.nrows < n1 && !s.jobText, 30000);
    const n2 = f2.snap?.nrows ?? 0;
    out.filter = { n1, n2, ms1: f1.ms, ms2: f2.ms, filterRow: f2.snap?.filterRow };
    check('a text filter from the filter row, then narrowing it: fewer rows each time, still sorted',
      f1.ok && f2.ok && n2 > 0 && f2.snap?.filterRow === true && keysOf(f2.snap) === '[[1,false]]', out.filter);

    // 5. A search across the columns, with the filter.
    const sr = await actAndWait(t, { kind: 'search', text: 'alpha' }, (s) => s.search === 'alpha' && !s.jobText, 30000);
    out.search = { nrows: sr.snap?.nrows, ms: sr.ms };
    check('global search narrows the filtered rows', sr.ok && (sr.snap?.nrows ?? n2 + 1) <= n2, out.search);
    await actAndWait(t, { kind: 'search', text: '' }, (s) => s.search === '' && !s.jobText, 30000);
    const cleared = await actAndWait(t, { kind: 'filter', col: 9, text: '' }, (s) => s.nrows === 30_000_000 && !s.jobText, 30000);
    check('clearing the filter and the search shows every row again', cleared.ok, { nrows: cleared.snap?.nrows });

    // 6. TOO_LARGE and TOO_SLOW as sentences. Sort anyway.
    t.control('toolarge');
    await sleep(100);
    const tl = await actAndWait(t, { kind: 'clickHeader', col: 3 }, (s) => !!s.errorText, 10000);
    check('TOO_LARGE is shown as a sentence and the header goes back',
      tl.ok && tl.snap?.errorText === 'Sorting needs about 480 MB, but only 300 MB is available.' && keysOf(tl.snap) === '[[1,false]]', { error: tl.snap?.errorText, keys: tl.snap?.sortKeys });
    t.control('tooslow 45000');
    await sleep(100);
    const ts = await actAndWait(t, { kind: 'clickHeader', col: 3 }, (s) => s.jobText === 'Sorting would take about 45 seconds. Sort anyway?', 10000);
    const ok2 = await actAndWait(t, { kind: 'confirm' }, (s) => keysOf(s) === '[[3,false]]' && !s.jobText, 30000);
    check('TOO_SLOW asks "Sort anyway?"; Sort anyway repeats the request and sorts', ts.ok && ok2.ok, { asked: ts.snap?.jobText, keys: ok2.snap?.sortKeys });
    t.control('tooslow 0');

    // 7. Re-apply after a data change: automatic when the last sort took less than 500 ms, else the Reapply note.
    t.panel.relay.timing.sortMs = 100;
    t.panel.relay.timing.filterMs = 0;
    const auto0 = t.panel.relay.stats.autoReapplies;
    const e0 = t.panel.relay.epoch;
    t.control('stale data');
    // The relay sorts again, then reloads the document: wait for the new document.
    const auto = await waitForSnapshot(t.panel, (s) => t.panel.relay.stats.autoReapplies > auto0 && t.panel.relay.epoch !== e0 && s.initialized && !s.stale
      && keysOf(s) === '[[3,false]]' && s.firstPaintAt !== null, 30000);
    check('a quick sort is re-applied by itself after the data changes (no note)', auto.ok, { keys: auto.snap?.sortKeys, stale: auto.snap?.stale, ms: auto.ms });
    t.panel.relay.timing.sortMs = 900;
    t.control('stale data');
    const note = await waitForSnapshot(t.panel, (s) => s.stale === 'data_changed' && s.reapply === true, 10000);
    const e1 = t.panel.relay.epoch;
    const re = await actAndWait(t, { kind: 'reapply' }, (s) => t.panel.relay.epoch !== e1 && s.initialized && !s.stale && keysOf(s) === '[[3,false]]' && s.firstPaintAt !== null, 60000);
    check('a slower one shows "Data changed: Reapply"; Reapply opens the view again with its sort', note.ok && re.ok,
      { note: note.snap?.stale, reapply: note.snap?.reapply, keys: re.snap?.sortKeys, ms: re.ms });

    // 8. Each error code shows as a sentence in the real grid.
    // The mock fails the next request with the message that a real agent sends. The grid must show the
    // sentence of errorText for it, and "Show Agent Logs" exactly for defects in Env vieweR.
    const shown: Record<string, unknown> = {};
    out.errorSentences = shown;
    let allSort = true;
    for (const code of ['TOO_LARGE', 'BUSY', 'STALE', 'NOT_FOUND', 'UNSUPPORTED', 'BAD_REQUEST', 'INTERNAL'] as const) {
      const a = AGENT_ERRORS[code]!;
      const want = errorText('sort', code, a.message, a.detail);
      t.control(`fail ${code} set_sort`);
      await sleep(100);
      const r = await actAndWait(t, { kind: 'clickHeader', col: 5 }, (s) => s.errorText === want.text && s.logsLink === want.logs, 10000);
      shown[`sort ${code}`] = { text: r.snap?.errorText, logsLink: r.snap?.logsLink };
      if (!r.ok) allSort = false;
    }
    check('every error code of a sort shows its sentence in the status bar, with Show Agent Logs only for bugs', allSort, shown);
    // The BUSY reply marked the session as busy, and a real session would send its idle event next. The mock does the same.
    t.control('runasync 20');
    await waitForSnapshot(t.panel, (s) => s.session === 'idle', 10000);
    // Rows: a page that fails with INTERNAL.
    const rowsWant = errorText('rows', 'INTERNAL', AGENT_ERRORS.INTERNAL!.message);
    t.control('fail INTERNAL get_page');
    await sleep(100);
    const rows = await actAndWait(t, { kind: 'goToRow', row: 21_000_000 }, (s) => s.statusText === rowsWant.text && s.logsLink, 20000);
    shown.rows = { text: rows.snap?.statusText, logsLink: rows.snap?.logsLink };
    check('a page that fails inside the agent says so in a sentence, with Show Agent Logs', rows.ok, shown.rows);
    // Open: the agent cannot show the variable as a table (its own sentence is the content).
    const openWant = errorText('open', 'UNSUPPORTED', AGENT_ERRORS.UNSUPPORTED!.message);
    t.control('fail UNSUPPORTED open_view');
    await sleep(100);
    const e2 = t.panel.relay.epoch;
    void t.panel.relay.reopen();
    const opened = await waitForSnapshot(t.panel, (s) => t.panel.relay.epoch !== e2 && s.statusText === openWant.text && !s.logsLink, 20000);
    shown.open = { text: opened.snap?.statusText, logsLink: opened.snap?.logsLink };
    check('a table that cannot be opened shows the agent\'s sentence', opened.ok, shown.open);
  } finally {
    t.close();
  }
}
