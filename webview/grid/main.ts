/**
 * The entry point of the table viewer webview: it connects the DOM, the message channel, the saved state and
 * the grid. esbuild bundles it to dist/webview/grid.js (browser, IIFE). It does not depend on a language: all
 * that it knows about the table comes through the protocol types.
 */
import { REAPPLY_REQ, type FromWebview, type StaleReason, type ToWebview } from '../shared/messages.ts';
import { runBench } from './bench.ts';
import { countTitle, PREVIEW_FAILED, previewSizeText, previewText, previewTitle } from '../shared/previewText.ts';
import { FilterBar } from './filters.ts';
import { Grid, type SavedState } from './grid.ts';
import { Rpc } from './rpc.ts';
import { watchTheme } from './theme.ts';

const vscode = acquireVsCodeApi();
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const rpc = new Rpc((m: FromWebview) => vscode.postMessage(m));
const saved = vscode.getState() as SavedState | undefined;
const grid = new Grid({
  wrap: $('wrap'),
  canvas: $<HTMLCanvasElement>('grid'),
  stSize: $('st-size'),
  stSel: $('st-sel'),
  stMsg: $('st-msg'),
  gotoBox: $('st-goto'),
  gotoInput: $<HTMLInputElement>('goto'),
  stJob: $('st-job'),
  jobText: $('job-text'),
  jobBar: $('job-bar'),
  jobFill: $('job-fill'),
  jobConfirm: $<HTMLButtonElement>('job-confirm'),
  jobCancel: $<HTMLButtonElement>('job-cancel'),
  popover: $('popover'),
  popTitle: $('pop-title'),
  popNote: $('pop-note'),
  popText: $<HTMLTextAreaElement>('pop-text'),
  popCopy: $<HTMLButtonElement>('pop-copy'),
  popClose: $<HTMLButtonElement>('pop-close'),
  stLogs: $('st-logs'),
  popLogs: $('pop-logs'),
}, rpc, (s) => vscode.setState(s), saved);

watchTheme(() => grid.themeChanged());

// view_stale: a status bar note with a Reopen button. Reopen reloads this document.
// A sorted or filtered view shows "Data changed — Reapply" instead. Reapply opens the variable again
// and applies the sort and filter again, with progress, then reloads this document.
let stale: StaleReason | null = null;
let reapply = false;
const staleBox = $('st-stale');
const reopenBtn = $<HTMLButtonElement>('stale-reopen');
function showStale(reason: StaleReason, canReapply = false): void {
  if (stale === reason || stale === 'restarted' || (stale && stale !== 'data_changed' && reason === 'data_changed')) return;
  stale = reason;
  reapply = canReapply && reason !== 'removed' && reason !== 'restarted';
  // After a restart, the status of the grid shows "Session restarted". The note contains the Reopen button.
  if (reason === 'restarted') grid.setRestarted();
  $('stale-text').textContent = reason === 'removed' ? 'Variable removed' : reason === 'restarted' ? '' : reapply ? 'Data changed —' : 'Data changed';
  reopenBtn.textContent = reapply ? 'Reapply' : 'Reopen';
  reopenBtn.title = reapply ? 'Open the variable again and apply the sort and filter again' : 'Open the variable again';
  staleBox.title = reason === 'data_changed'
    ? 'The variable now holds a different object; this tab shows the old one.'
    : reason === 'removed' ? 'The variable no longer exists in the session.'
      : reason === 'restarted' ? 'The session restarted. Reopen opens this variable in the new session.'
        : 'The table changed shape; reopen it to see the new rows.';
  staleBox.classList.add('show');
}
// A page replied with STALE: the pages fail, so the note is at least "shape changed", but it never replaces
// the more precise reason of the agent. (The grid replaced "Variable removed" when the pending tiles of a
// sorted view failed after the view_stale event.)
grid.onStale = () => {
  if (stale === null || stale === 'data_changed') showStale('shape_changed', !!grid.ctl && (grid.ctl.applied.keys.length > 0 || grid.ctl.filtered));
};
reopenBtn.addEventListener('click', () => {
  grid.saveNow();
  rpc.send({ kind: reapply ? 'reapply' : 'reopen' });
  reopenBtn.disabled = true;
  $('stale-text').textContent = reapply ? 'Reapplying…' : 'Reopening…';
});
// The re-apply of the relay reports its steps (req REAPPLY_REQ).
rpc.onProgress = (req, done, total, phase) => {
  if (req === REAPPLY_REQ) {
    if (stale) $('stale-text').textContent = `${phase === 'sort' ? 'Sorting' : phase === 'filter' ? 'Filtering' : 'Reopening'}… (${done + 1} of ${total})`;
    return;
  }
  grid.ctl?.progress(req, done, total, phase);
};
// The banner of a preview. The HTML of the tab has it only for a preview, so it shows before the query is complete.
const banner = document.getElementById('preview');
const pvButton = $<HTMLButtonElement>('pv-button');
let counting = false;
let collectCall: string | undefined;
if (banner) {
  grid.setPreview();
  pvButton.title = countTitle();
  pvButton.addEventListener('click', () => rpc.send({ kind: counting ? 'stopCount' : 'countRows' }));
}
let filterBar: FilterBar | null = null;
window.addEventListener('pagehide', () => grid.saveNow());
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') grid.saveNow(); });

const log = (text: string, level: 'debug' | 'info' | 'warn' | 'error' = 'info') => rpc.send({ kind: 'log', level, text });
let benchRunning = false;

window.addEventListener('message', (ev: MessageEvent<ToWebview>) => {
  const m = ev.data;
  if (!m || typeof m !== 'object' || m.epoch !== rpc.epoch) return;
  if (rpc.onMessage(m)) return;
  switch (m.kind) {
    case 'init':
      grid.init(m);
      if (banner && m.preview) {
        collectCall = m.preview.collect_call;
        banner.title = previewTitle(collectCall);
        pvButton.title = countTitle(collectCall);
        $('pv-text').textContent = previewText(m.nrows, m.preview.complete);
      }
      if (!filterBar && grid.initialized) {
        filterBar = new FilterBar({
          filterBtn: $<HTMLButtonElement>('tb-filter'),
          search: $<HTMLInputElement>('search'),
          searchCase: $<HTMLButtonElement>('search-case'),
          row: $('filter-row'),
          pop: $('fpop'),
        }, grid, rpc);
        grid.onFilterError = (msg, filters) => filterBar?.markError(msg, filters);
        $('toolbar').classList.add('ready');
      }
      break;
    case 'initError':
      grid.failInit(m.code, m.message);
      if (banner) $('pv-text').textContent = PREVIEW_FAILED;
      break;
    case 'session':
      grid.setSession(m.state);
      if (m.state === 'disconnected' && stale !== 'restarted') staleBox.classList.remove('show'); // there is no session to reopen from
      break;
    case 'previewSize':
      if (banner) {
        const t = previewSizeText(m.size, collectCall);
        counting = m.size.state === 'running';
        $('pv-size').textContent = t.text;
        $('pv-size').classList.toggle('error', !!t.error);
        pvButton.textContent = t.button ?? '';
        pvButton.classList.toggle('show', !!t.button);
        $('pv-note').textContent = t.note ?? '';
      }
      break;
    case 'stale':
      showStale(m.reason, !!m.reapply);
      break;
    case 'probe':
      {
        const a = m.act;
        if (a) {
          switch (a.kind) {
            case 'clickHeader': grid.headerClick(a.col, !!a.shift); break;
            case 'search': filterBar?.searchForTest(a.text); break;
            case 'filter': {
              if (a.clear) {
                filterBar?.clearForTest(a.col);
                break;
              }
              const f: Record<string, unknown> = {};
              for (const k of ['text', 'mode', 'min', 'max', 'values', 'missing'] as const) if (a[k] !== undefined) f[k] = a[k];
              filterBar?.setForTest(a.col, f);
              break;
            }
            case 'filterEnter': filterBar?.enterForTest(a.col); break;
            case 'copy': grid.copyRangeForTest(a.r0, a.c0, a.r1, a.c1); break;
            case 'popover': void grid.openFullText(a.r, a.c); break;
            case 'closePopover': grid.closePopover(); break;
            case 'toggleFilters': filterBar?.toggle(); break;
            case 'cancelJob': grid.ctl?.cancel(); break;
            case 'confirm': grid.ctl?.question?.retry(); break;
            case 'reapply': reopenBtn.click(); break;
            case 'goToRow': grid.goToRow(a.row); break;
            case 'previewButton': pvButton.click(); break;
          }
        }
        const selectionPixels = m.selectCell ? grid.probeSelection(m.selectCell.r, m.selectCell.c, m.selectCell.focused) : undefined;
        const inputs = filterBar?.open ? [...document.querySelectorAll<HTMLElement>('#filter-row .fw input')].map((e) => e.getBoundingClientRect().width).filter((w) => w > 0) : [];
        const filterInputMinW = filterBar?.open ? (inputs.length ? Math.round(Math.min(...inputs)) : null) : null;
        rpc.send({ kind: 'probeResult', probe: m.probe, snapshot: { ...grid.snapshot(), stale, reapply, preview: banner ? { text: $('pv-text').textContent ?? '', size: $('pv-size').textContent ?? '', note: $('pv-note').textContent ?? '', button: pvButton.offsetParent === null ? null : pvButton.textContent } : null, filterRow: filterBar?.open ?? false, filterInputMinW, ...(selectionPixels ? { selectionPixels } : {}) } });
      }
      break;
    case 'bench':
      if (benchRunning) return;
      benchRunning = true;
      void runBench(grid, m.plan, (command) => rpc.send({ kind: 'benchControl', command }), (t) => log(t)).then((result) => {
        benchRunning = false;
        rpc.send({ kind: 'benchResult', result });
      });
      break;
    default:
      break;
  }
});

window.addEventListener('error', (e) => log(`webview error: ${e.message} at ${e.filename}:${e.lineno}`, 'error'));
window.addEventListener('unhandledrejection', (e) => log(`webview unhandled rejection: ${String((e as PromiseRejectionEvent).reason)}`, 'error'));

rpc.send({ kind: 'ready' });
