/**
 * Integration checks on real sessions (a Python REPL with pandas and polars, a Julia REPL with a DataFrame). This
 * module is the equivalent of sortChecks.ts on the mock. It checks a header sort with its first screen, a filter from
 * the filter row, the search, and TOO_LARGE as a sentence (the session's memory reader is patched to report little
 * memory). It also checks the re-apply after the variable gets a new value: automatic after a quick sort, or the
 * Reapply note after a slow sort. The user actions go through the webview's code paths (the `act` of the probe).
 */
import type { GridAction, GridSnapshot } from '../../webview/shared/messages.ts';
import { waitForSnapshot, type OpenedTable } from './gridBench.ts';

type Check = (name: string, ok: boolean, detail?: unknown) => void;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const keysOf = (s: GridSnapshot | undefined) => JSON.stringify((s?.sortKeys ?? []).map((k) => [k.col, k.desc]));

async function actAndWait(t: OpenedTable, act: GridAction | null, pred: (s: GridSnapshot) => boolean, timeoutMs: number) {
  if (act) await t.panel.probe(5000, undefined, act);
  return waitForSnapshot(t.panel, pred, timeoutMs);
}

/**
 * The relay's data about the last sort, in ms from the time when set_sort went out. It has the agent's first_screen
 * event, its reply, and the first pages that the grid asked for after that (request, reply).
 */
export function sortTraceMs(t: OpenedTable): Record<string, unknown> {
  const s = t.panel.relay.sortTrace;
  const r = (x: number) => (x > 0 ? Math.round((x - s.sentAt) * 10) / 10 : null);
  return { firstScreen: r(s.firstScreenAt), reply: r(s.replyAt), pages: s.pages.map((p) => ({ asked: r(p.reqAt), answered: r(p.replyAt), rows: p.rows })) };
}

/**
 * npm run bench:sort: header clicks on `col`, end to end. Each round clicks three times (ascending, descending, then no
 * sort). For both sorts, it records the time from the click to the first complete frame of the new version
 * (sortClickToPaintMs of the grid). It also records the request-to-response time of the full sort in the relay.
 */
export async function measureHeaderSorts(t: OpenedTable, col: number, rounds: number): Promise<Record<string, unknown>> {
  const clickToPaint: number[] = [];
  const fullSort: number[] = [];
  const failures: string[] = [];
  for (let i = 0; i < rounds; i++) {
    for (const desc of [false, true]) {
      const want = `[[${col},${desc}]]`;
      const fs = await actAndWait(t, { kind: 'clickHeader', col },
        (s) => keysOf(s) === want && s.sortClickToPaintMs != null && !s.blank, 120000);
      const done = await waitForSnapshot(t.panel, (s) => keysOf(s) === want && !s.jobText, 120000);
      if (!fs.ok || !done.ok) failures.push(`round ${i} ${desc ? 'desc' : 'asc'}: ${JSON.stringify({ fs: fs.ok, done: done.ok, err: done.snap?.errorText })}`);
      else {
        clickToPaint.push(fs.snap!.sortClickToPaintMs!);
        fullSort.push(Math.round(t.panel.relay.timing.sortMs));
      }
    }
    const off = await actAndWait(t, { kind: 'clickHeader', col }, (s) => keysOf(s) === '[]' && !s.jobText && !s.blank, 120000);
    if (!off.ok) failures.push(`round ${i}: the third click did not clear the sort`);
    await sleep(300);
  }
  const p50 = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)] : null);
  return { col, clickToPaintMs: clickToPaint, clickToPaintP50: p50(clickToPaint), clickToPaintMax: clickToPaint.length ? Math.max(...clickToPaint) : null,
    fullSortMs: fullSort, fullSortP50: p50(fullSort), failures };
}

export interface RealSortSpec {
  /** "pandas", "polars", "Julia": the prefix of the check names. */
  label: string;
  nrows: number;
  /** A float column to sort, and a string column to filter and search. */
  numCol: number;
  strCol: number;
  /** The filter text for strCol, a narrower filter text, and a search text, with the exact counts when they are known. */
  filterText: string;
  narrowText: string;
  searchText: string;
  counts?: { filter: number; narrow: number; search: number };
  /** Session code: make the memory reader report about 1 GB + 1 MB of 16 GB as available, and undo it. */
  tooLargeOn?: string;
  tooLargeOff?: string;
  /** Session code to send. */
  send: (code: string) => void;
  /** Re-apply: make a table `vp_r` with 1M rows, give the name a new value but keep the old one alive (data_changed), open it. */
  reapply?: {
    build: string; rebind: string; open: () => Promise<OpenedTable>;
    /** Changes vp_r in place: numCol becomes the row number plus `add`. */
    inPlace: (add: number) => string;
  };
}

export async function runRealSortChecks(t: OpenedTable, spec: RealSortSpec, out: Record<string, unknown>, check: Check): Promise<void> {
  const L = spec.label;
  const res: Record<string, unknown> = {};
  out.sortFilter = res;

  // 1. A header click: the sorted first screen, then the full sort.
  const p0 = await t.panel.probe();
  const v0 = p0.viewVersion ?? 1;
  const scrolledFrom = p0.firstRow;
  const fs = await actAndWait(t, { kind: 'clickHeader', col: spec.numCol },
    (s) => (s.viewVersion ?? 0) > v0 && !s.blank && s.firstPaintAt !== null && s.sortClickToPaintMs != null && keysOf(s) === `[[${spec.numCol},false]]`, 60000);
  const done = await waitForSnapshot(t.panel, (s) => !s.jobText, 60000);
  const sample = done.snap?.sample ?? [];
  const vals = sample.map((row) => Number(row[spec.numCol]));
  const ascending = vals.every((v, i) => i === 0 || Number.isNaN(v) || vals[i - 1]! <= v);
  const nums = done.snap?.rowNumbers ?? [];
  res.sort = { clickToPaintMs: fs.snap?.sortClickToPaintMs, waitMs: fs.ms + done.ms, rowNumbers: nums.slice(0, 4), values: vals.slice(0, 4),
    fromRow: scrolledFrom, firstRow: done.snap?.firstRow, hostTrace: sortTraceMs(t) };
  // The sort goes to the top, where its first screen is.
  check(`${L}: a header click scrolls to the top and paints the sorted first screen (${fs.snap?.sortClickToPaintMs ?? '?'} ms from the click), in order, with original row numbers`,
    fs.ok && done.ok && ascending && nums.length > 1 && nums.some((n, i) => i > 0 && n !== nums[i - 1]! + 1) && done.snap?.firstRow === 0, res.sort);

  // 1b. The same sort again after descending and no sort (the first sort compared with a later sort,
  // end to end). Measured, not checked. It ends ascending, as step 2 expects.
  const want = `[[${spec.numCol},false]]`;
  await actAndWait(t, { kind: 'clickHeader', col: spec.numCol }, (s) => keysOf(s) === `[[${spec.numCol},true]]` && !s.jobText && !s.blank, 60000);
  await actAndWait(t, { kind: 'clickHeader', col: spec.numCol }, (s) => keysOf(s) === '[]' && !s.jobText && !s.blank, 60000);
  await sleep(300);
  const again = await actAndWait(t, { kind: 'clickHeader', col: spec.numCol }, (s) => keysOf(s) === want && s.sortClickToPaintMs != null && !s.blank, 60000);
  await waitForSnapshot(t.panel, (s) => !s.jobText, 60000);
  res.sortAgain = { ok: again.ok, clickToPaintMs: again.snap?.sortClickToPaintMs, hostTrace: sortTraceMs(t) };

  // After a descending sort by the first column, its largest values come to the top. The columns become
  // wider to show the values on the screen (a 1M-row id column showed "99…").
  await actAndWait(t, { kind: 'clickHeader', col: 0 }, (s) => keysOf(s) === '[[0,false]]' && !s.jobText && !s.blank, 60000);
  const big = await actAndWait(t, { kind: 'clickHeader', col: 0 }, (s) => keysOf(s) === '[[0,true]]' && !s.jobText && !s.blank, 60000);
  await sleep(300);
  const fit = await t.panel.probe();
  res.widths = { clippedCols: fit.clippedCols, sample: fit.sample[0] };
  check(`${L}: sorted descending, every column on screen is wide enough for its values`, big.ok && (fit.clippedCols?.length ?? 1) === 0, res.widths);
  await actAndWait(t, { kind: 'clickHeader', col: spec.numCol }, (s) => keysOf(s) === want && !s.jobText && !s.blank, 60000);

  // 2. A filter from the filter row, then a narrower filter. The view is still sorted.
  await t.panel.probe(5000, undefined, { kind: 'toggleFilters' });
  await sleep(200);
  const fr = await t.panel.probe();
  res.filterRow = { open: fr.filterRow, inputMinW: fr.filterInputMinW };
  check(`${L}: the filter row's boxes are wide enough to type in (${fr.filterInputMinW ?? '?'} px at the narrowest)`,
    fr.filterRow === true && (fr.filterInputMinW ?? 0) >= 50, res.filterRow);
  const f1 =await actAndWait(t, { kind: 'filter', col: spec.strCol, text: spec.filterText },
    (s) => s.nrows < spec.nrows && !s.jobText && (s.filters?.length ?? 0) === 1, 60000);
  const n1 = f1.snap?.nrows ?? -1;
  const f2 = await actAndWait(t, { kind: 'filter', col: spec.strCol, text: spec.narrowText }, (s) => s.nrows < n1 && !s.jobText, 60000);
  const n2 = f2.snap?.nrows ?? -1;
  res.filter = { n1, n2, ms1: f1.ms, ms2: f2.ms };
  check(`${L}: a text filter, then a narrower one: ${n1} then ${n2} rows${spec.counts ? ' (exact)' : ''}, still sorted`,
    f1.ok && f2.ok && n2 > 0 && keysOf(f2.snap) === `[[${spec.numCol},false]]`
      && (!spec.counts || (n1 === spec.counts.filter && n2 === spec.counts.narrow)), res.filter);

  // 3. A search across the columns, with the filter.
  const sr = await actAndWait(t, { kind: 'search', text: spec.searchText }, (s) => s.search === spec.searchText && !s.jobText && s.nrows <= n2, 60000);
  res.search = { nrows: sr.snap?.nrows, ms: sr.ms };
  check(`${L}: search narrows the filtered rows (${sr.snap?.nrows ?? '?'})`, sr.ok && (!spec.counts || sr.snap?.nrows === spec.counts.search), res.search);
  await actAndWait(t, { kind: 'search', text: '' }, (s) => s.search === '' && !s.jobText, 60000);
  const cleared = await actAndWait(t, { kind: 'filter', col: spec.strCol, text: '' }, (s) => s.nrows === spec.nrows && !s.jobText, 60000);
  check(`${L}: clearing the filter and the search shows every row again`, cleared.ok, { nrows: cleared.snap?.nrows });

  // 4. TOO_LARGE as a sentence. The header goes back to the previous sort.
  if (spec.tooLargeOn && spec.tooLargeOff) {
    spec.send(spec.tooLargeOn);
    await sleep(1500);
    const tl = await actAndWait(t, { kind: 'clickHeader', col: 0 }, (s) => !!s.errorText, 20000);
    spec.send(spec.tooLargeOff);
    res.tooLarge = { error: tl.snap?.errorText, keys: tl.snap?.sortKeys };
    check(`${L}: TOO_LARGE is a sentence ("${tl.snap?.errorText ?? ''}") and the sort stays as it was`,
      tl.ok && /^Sorting needs about [\d.,]+ (MB|GB), but only [\d.,]+ (MB|GB) is available\.$/.test(tl.snap?.errorText ?? '') && keysOf(tl.snap) === `[[${spec.numCol},false]]`, res.tooLarge);
    await sleep(1500);
  }

  // 5. Re-apply after the variable gets a new value (data_changed): automatic after a quick sort, else the note.
  if (spec.reapply) {
    spec.send(spec.reapply.build);
    await sleep(500);
    const r = await spec.reapply.open();
    try {
      const s1 = await actAndWait(r, { kind: 'clickHeader', col: spec.numCol }, (s) => keysOf(s) === `[[${spec.numCol},false]]` && !s.jobText && !s.blank, 60000);
      const quickMs = r.panel.relay.timing.sortMs + r.panel.relay.timing.filterMs;
      const auto0 = r.panel.relay.stats.autoReapplies;
      const e0 = r.panel.relay.epoch;
      spec.send(spec.reapply.rebind);
      const auto = await waitForSnapshot(r.panel, (s) => r.panel.relay.stats.autoReapplies > auto0 && r.panel.relay.epoch !== e0 && s.initialized && !s.stale
        && keysOf(s) === `[[${spec.numCol},false]]` && s.firstPaintAt !== null, 60000);
      res.autoReapply = { sortMs: quickMs, ok: auto.ok, ms: auto.ms, stale: auto.snap?.stale };
      check(`${L}: a quick sort (${Math.round(quickMs)} ms) is re-applied by itself after the variable is rebound`,
        s1.ok && quickMs < 500 && auto.ok, res.autoReapply);
      // A slow sort (its recorded time is set above 500 ms): the bar shows "Data changed: Reapply".
      r.panel.relay.timing.sortMs = 900;
      spec.send(spec.reapply.rebind);
      const note = await waitForSnapshot(r.panel, (s) => s.stale === 'data_changed' && s.reapply === true, 30000);
      const e1 = r.panel.relay.epoch;
      const re = await actAndWait(r, { kind: 'reapply' }, (s) => r.panel.relay.epoch !== e1 && s.initialized && !s.stale
        && keysOf(s) === `[[${spec.numCol},false]]` && s.firstPaintAt !== null, 60000);
      res.noteReapply = { note: note.ok, reapply: re.ok, ms: re.ms };
      check(`${L}: after a slow sort the bar says "Data changed: Reapply", and Reapply sorts the new value`, note.ok && re.ok, res.noteReapply);

      // 6. A change in place gives no event. Enter applies the same filter again, and a sort applies it by itself.
      const change = async (add: number) => {
        spec.send(spec.reapply!.inPlace(add));
        await sleep(1500);
      };
      const has = (n: number) => (s: GridSnapshot) => s.nrows === n && !s.jobText && !s.blank;
      await change(0);
      await r.panel.probe(5000, undefined, { kind: 'toggleFilters' });
      await sleep(200);
      const first = await actAndWait(r, { kind: 'filter', col: spec.numCol, min: '999000' }, has(1000), 20000);
      await change(500_000);
      const old = await r.panel.probe();
      const enter = await actAndWait(r, { kind: 'filterEnter', col: spec.numCol }, has(501_000), 20000);
      await change(0);
      const sorted = await actAndWait(r, { kind: 'clickHeader', col: spec.numCol }, (s) => has(1000)(s) && keysOf(s) === `[[${spec.numCol},true]]`, 20000);
      const top = (sorted.snap?.sample ?? []).map((row) => Number(row[spec.numCol]));
      res.inPlace = { first: first.snap?.nrows, stale: old.stale, before: old.nrows, enter: enter.snap?.nrows, sorted: sorted.snap?.nrows, top: top.slice(0, 3), error: sorted.snap?.errorText };
      check(`${L}: after a change in place, Enter applies the same filter to the current data`, first.ok && old.nrows === 1000 && !old.stale && keysOf(old) === `[[${spec.numCol},false]]` && enter.ok, res.inPlace);
      check(`${L}: after a change in place, a sort applies the filter again`, sorted.ok && top[0] === 999_999 && top.every((v) => v >= 999_000), res.inPlace);
    } finally {
      r.panel.dispose();
    }
  }
}
