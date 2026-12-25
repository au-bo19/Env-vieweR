/**
 * Integration checks of the previews of lazy queries, with real polars and DuckDB in a terminal. They check that the
 * pane offers the preview, that the tab shows the banner and the size of the full result, and that a costly query waits
 * for the user. They also check the messages for a failed query and for a changed variable.
 */
import type { VarPaneApi } from '../extension.ts';
import { waitForSnapshot } from './gridBench.ts';
import { pythonForChecks, startTerminalRepl, waitForVars } from './pythonChecks.ts';

type Check = (name: string, ok: boolean, detail?: unknown) => void;

export async function runPreviewChecks(api: VarPaneApi, res: Record<string, unknown>, check: Check): Promise<void> {
  const py = pythonForChecks();
  if (!py) {
    check('preview checks: a Python with polars and DuckDB 2 (VARPANE_INT_PYTHON)', false, 'not found: run node scripts/py-venvs.mjs');
    return;
  }
  const demand = api.registry.demandListing();
  const { term, s } = await startTerminalRepl(api, py, 'Env vieweR Python (previews)');
  try {
    term.sendText("import polars as pl; lq = pl.LazyFrame({'a': range(500_000), 't': ['text'] * 500_000}).filter(pl.col('a') >= 10); lg = lq.group_by('a').agg(pl.len()); lbad = lq.select('nope')");
    const listed = await waitForVars(api, s, ['lq', 'lg', 'lbad'], 60000);
    const lq = s.vars.get('lq');
    check('the pane offers a preview of a LazyFrame, and does not open it as a table', listed && lq?.kind === 'lazy' && !lq.viewable && lq.previewable === true, lq);

    const t = api.tables.open(s, s.vars.get('lq')!);
    const a = await waitForSnapshot(t, (x) => x.initialized && !x.blank && !!x.preview?.size.includes('499,990'), 20000);
    res.quick = a.snap?.preview;
    check('the tab shows 1,000 rows, the preview banner, and the size of the full result', a.ok && a.snap!.nrows === 1000 && t.panel.title === 'lq (preview)'
      && a.snap!.preview!.text.startsWith('Only showing a preview') && /^Estimated size when collected: [\d.]+ MB \(499,990 rows\)$/.test(a.snap!.preview!.size)
      && a.snap!.preview!.button === null && a.snap!.sample[0]?.[0] === '10', { title: t.panel.title, ...a.snap?.preview, sample: a.snap?.sample[0] });

    const g = api.tables.open(s, s.vars.get('lg')!);
    const b = await waitForSnapshot(g, (x) => x.initialized && x.preview?.button === 'Run query to estimate', 20000);
    await g.probe(5000, undefined, { kind: 'previewButton' });
    const c = await waitForSnapshot(g, (x) => !!x.preview?.size.includes('499,990'), 20000);
    check('a query with a group-by counts its rows only after a click, and says what the click costs', b.ok && c.ok
      && b.snap!.preview!.note === 'Runs the full query, like collect()' && c.snap!.preview!.note === '', { before: b.snap?.preview, after: c.snap?.preview });
    g.dispose();

    const e = api.tables.open(s, s.vars.get('lbad')!);
    const d = await waitForSnapshot(e, (x) => /failed/.test(x.statusText), 20000);
    check('a failed query shows the message of polars', d.ok && d.snap!.statusText.startsWith('The query failed: ColumnNotFoundError') && !d.snap!.logsLink, { status: d.snap?.statusText, preview: d.snap?.preview });
    e.dispose();

    term.sendText("lq = lq.filter(pl.col('a') < 100)");
    const f = await waitForSnapshot(t, (x) => x.stale === 'data_changed', 20000);
    const same = await t.probe();
    await t.probe(5000, undefined, { kind: 'reapply' }); // the button of the note: Reopen
    const h = await waitForSnapshot(t, (x) => x.initialized && x.nrows === 90, 20000);
    check('a changed query shows a note and runs again only after Reopen', f.ok && same.nrows === 1000 && h.ok
      && h.snap!.preview!.button === null && h.snap!.preview!.text === 'Showing a preview of this lazy object (all 90 rows).', { after: h.snap?.preview, nrows: h.snap?.nrows });
    t.dispose();

    term.sendText("import duckdb; dc = duckdb.connect(); dq = dc.sql(\"SELECT range a, 'text' t FROM range(500000) WHERE range >= 10\"); dslow = dc.sql('SELECT sum(x.range * y.range) s FROM range(60000) x, range(4000000) y')");
    const duck = await waitForVars(api, s, ['dq', 'dslow'], 60000);
    check('the pane offers a preview of a DuckDB relation', duck && s.vars.get('dq')?.previewable === true && s.vars.get('dq')?.summary === 'DuckDBPyRelation (not evaluated)', s.vars.get('dq'));
    const q = api.tables.open(s, s.vars.get('dq')!);
    const i = await waitForSnapshot(q, (x) => x.initialized && !x.blank && !!x.preview?.size.includes('499,990'), 20000);
    check('a DuckDB relation shows 1,000 rows and the size of the full result', i.ok && i.snap!.nrows === 1000 && i.snap!.sample[0]?.[0] === '10'
      && /^Estimated size when collected: [\d.]+ MB \(499,990 rows\)$/.test(i.snap!.preview!.size), { ...i.snap?.preview, sample: i.snap?.sample[0] });
    q.dispose();

    term.sendText("dgroup = dq.group_by('t')");
    const grouped = await waitForVars(api, s, ['dgroup'], 10000);
    const n = api.tables.open(s, s.vars.get('dgroup')!);
    const k = await waitForSnapshot(n, (x) => /no rows/.test(x.statusText), 20000);
    check('a DuckDB object without a preview tells the reason', grouped && k.ok && k.snap!.statusText.startsWith('A grouped relation has no rows.')
      && k.snap!.preview!.text === 'No preview to show.' && !k.snap!.logsLink, { status: k.snap?.statusText, preview: k.snap?.preview });
    n.dispose();

    const slow = api.tables.open(s, s.vars.get('dslow')!);
    await new Promise((r) => setTimeout(r, 1000));
    const before = Date.now();
    term.sendText("answer = dc.execute('SELECT 42').fetchall()");
    const answered = await waitForVars(api, s, ['answer'], 10000);
    check('a command on the connection of a slow DuckDB preview runs immediately', answered && s.vars.get('answer')?.summary === '[(42,)]' && Date.now() - before < 5000,
      { answer: s.vars.get('answer')?.summary, ms: Date.now() - before });
    slow.dispose();
  } finally {
    demand.dispose();
    term.sendText('exit()');
  }
}
