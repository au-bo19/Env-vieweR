/**
 * Connects one table viewer webview to its agent view. This module does not import vscode, so Node tests cover it
 * against the mock agent.
 *
 * It owns the agent view: it sends open_view at the start and close_view at dispose, through closeViews.ts. It also
 * owns one AbortController for each request in progress (an abort sends `cancel` to the agent), the current webview
 * epoch, and the session state that the tab shows. It holds no rows: it sends the pages on in the buffer of the frame.
 * The webview owns the dictionaries. `dictsKnown` goes through without changes.
 *
 * It sends set_sort, set_filter and column_profile to the agent, and the agent's progress events back to the webview.
 * It keeps the sort and the filter of the agent view (`applied`) and their times. So it can apply them again after the
 * data changes, after a Reopen and after a restart.
 *
 * A preview of a lazy query (`preview`) runs the user's query. So it never opens again without the user, and a closed
 * tab cancels it. After it opens, the relay asks for the size of the full result (estimate_collect).
 */
import type { ColumnInfo, ErrorCode, ErrorDetail, Filter, OpenViewResult, ParamsOf, Path, SortKey, ViewChangeResult } from '../../protocol/types.ts';
import { RequestError, type AgentConnection } from '../ipc/connection.ts';
import type { Logger } from '../log.ts';
import {
  MAX_CELL_FETCH_BYTES, REAPPLY_REQ,
  type AppliedView, type FromWebview, type GridSessionState, type InitMsg, type PreviewSize, type SearchSpec, type StaleReason, type ToWebview,
} from '../../webview/shared/messages.ts';
import { closeView } from './closeViews.ts';

/** Applies Omit to each member of a union, and keeps the fields of each member. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** An outgoing message before the relay adds the epoch. */
export type Outgoing = DistributiveOmit<ToWebview, 'epoch'>;

/** After a data change, apply the sort and filter again without a question when they took less than this time together. */
export const AUTO_REAPPLY_MS = 500;

export interface RelayOptions {
  /** The agent connection. On Reopen after a restart, the connection of the restarted session replaces it. */
  conn: AgentConnection;
  path: Path;
  title: string;
  sessionLabel: string;
  session: GridSessionState;
  /** Open a preview of a lazy query. */
  preview?: boolean;
  /** Sends a message to the webview. */
  post(msg: ToWebview): void;
  /** Writes text to the clipboard. */
  copy?(text: string): void;
  /** "Show Agent Logs" from an error sentence. */
  showLogs?(): void;
  logger: Logger;
}

export interface RelayStats {
  pagesRequested: number;
  pagesDelivered: number;
  cancelled: number;
  errors: number;
  staleDropped: number;
  /** The automatic re-applies after a data change, and the re-applies that the user asked for. */
  autoReapplies: number;
  reapplies: number;
}

/** A set_sort or set_filter in progress. */
interface ViewJob {
  /** The webview req, or null when the document that sent it is gone (the tab was hidden). The job continues. */
  req: number | null;
  ac: AbortController;
  /** The agent showed the first screen of the new order. */
  firstScreen: boolean;
}

const errorOf = (e: unknown): { code: ErrorCode; message: string; detail?: ErrorDetail } => {
  if (e instanceof RequestError) {
    // The agent's sentence, without the method prefix that RequestError adds for the logs.
    const message = e.header && typeof (e.header.error as { message?: unknown })?.message === 'string' ? (e.header.error as { message: string }).message : e.message;
    return e.detail ? { code: e.code, message, detail: e.detail } : { code: e.code, message };
  }
  return { code: 'INTERNAL', message: (e as Error)?.message ?? String(e) };
};

const emptyApplied = (version: number, nrows: number): AppliedView => ({ keys: [], filters: [], version, nrowsVisible: nrows });
const hasSortOrFilter = (a: AppliedView) => a.keys.length > 0 || a.filters.length > 0 || !!a.search?.text;
const sameColumns = (a: readonly ColumnInfo[], b: readonly ColumnInfo[]) =>
  a.length === b.length && a.every((c, i) => c.name === b[i]!.name && c.logical_type === b[i]!.logical_type);

export class PageRelay {
  readonly stats: RelayStats = { pagesRequested: 0, pagesDelivered: 0, cancelled: 0, errors: 0, staleDropped: 0, autoReapplies: 0, reapplies: 0 };
  /** Set when open_view was successful. */
  view: OpenViewResult | undefined;
  /** Set when open_view failed. */
  openError: { code: ErrorCode; message: string } | undefined;
  /** The epoch of the webview document that is loaded now, or null before its first `ready`. */
  epoch: number | null = null;
  opened: Promise<void>;
  /** Set by view_stale until the user opens the view again. */
  stale: StaleReason | undefined;
  /** The sort and the filter of the agent view. */
  applied: AppliedView = emptyApplied(1, 0);
  /** The time of the last set_sort and set_filter (ms), for the automatic re-apply. */
  readonly timing = { sortMs: 0, filterMs: 0 };
  /**
   * Measurements for the integration suite: the times of the last set_sort, on the clock of the extension host
   * (performance.now). They are the send, the agent's first_screen event, the reply, and the first pages that the
   * webview requested after the send (request time, reply time).
   */
  readonly sortTrace = { sentAt: 0, firstScreenAt: 0, replyAt: 0, pages: [] as { reqAt: number; replyAt: number; rows: number }[] };
  /** After a restart: the connection of the new session. The next reopen uses it. */
  private next: { conn: AgentConnection; sessionLabel: string; session: GridSessionState } | undefined;
  /** Called before a Reopen that the webview asked for (the panel moves to a restarted session). */
  beforeReopen: (() => void) | undefined;
  /** Reloads the webview document after a Reopen or a re-apply. The document then sends `ready` and gets a new init. */
  onReload: (() => void) | undefined;

  private session: GridSessionState;
  private readonly inflight = new Map<number, AbortController>();
  /** The agent request ID → the running sort or filter, for progress events and Cancel. */
  private readonly jobs = new Map<number, ViewJob>();
  /** A job of an earlier document changed the view: the document that is loaded now does not show `applied`. */
  private behind = false;
  /** The number of open_view calls. Only the view of the last one is used. */
  private openings = 0;
  private reopening: Promise<void> | undefined;
  private eventSub: { dispose(): void } | undefined;
  private disposed = false;
  /** The size of the full result of a preview, and its running request. */
  private size: PreviewSize | undefined;
  private sizing: { ac: AbortController; id: number } | undefined;
  /** The open_view request of a preview that runs now. */
  private openingId: { conn: AgentConnection; id: number } | undefined;
  private readonly o: RelayOptions;
  private readonly log: Logger;
  /** Benchmark and test hooks for the messages that the relay does not handle. */
  onOther: ((msg: FromWebview) => void) | undefined;

  constructor(o: RelayOptions) {
    this.o = o;
    this.log = o.logger;
    this.session = o.session;
    this.listen();
    this.opened = this.open();
  }

  get inflightCount(): number {
    return this.inflight.size;
  }

  get sessionState(): GridSessionState {
    return this.session;
  }

  /** Sends the agent's progress events for the requests of this relay. */
  private listen(): void {
    this.eventSub?.dispose();
    if (this.o.conn.isClosed) return;
    this.eventSub = this.o.conn.onEvent((e) => {
      if (e.method !== 'progress') return;
      if (this.sizing && this.sizing.id === e.params.id && this.size?.state === 'running') {
        if (e.params.done > 0) this.setSize({ ...this.size, nrows: e.params.done });
        return;
      }
      const job = this.jobs.get(e.params.id);
      if (!job) return;
      if (e.params.phase === 'first_screen') job.firstScreen = true;
      if (e.params.phase === 'first_screen' && this.sortTrace.firstScreenAt === 0) this.sortTrace.firstScreenAt = performance.now();
      if (job.req === null) return; // the document that is loaded now does not know this job
      const msg: Outgoing = { kind: 'progress', req: job.req, done: e.params.done, total: e.params.total };
      if (e.params.phase !== undefined) msg.phase = e.params.phase;
      this.send(msg);
    });
  }

  /** Resolved by the next idle event of the session (setSessionState), or by the timer. */
  private idleWaiters: (() => void)[] = [];

  private untilIdle(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.idleWaiters.push(done);
    });
  }

  /**
   * open_view, sent again while the agent replies with BUSY. The Python agent refuses all requests while user code
   * runs, including open_view. The tab then shows "the session is busy" and opens at the next idle event, or after one
   * second (the basic Python REPL has no busy event to wait for).
   *
   * An abort does not go to the agent, because the agent may already have opened the view, and then nobody would know
   * its ID. So the relay waits for the reply. If the tab does not need the view any more, it closes the view and fails.
   */
  private async openView(signal?: AbortSignal): Promise<OpenViewResult> {
    const conn = this.o.conn;
    const n = ++this.openings;
    const unwanted = () => this.disposed || n !== this.openings || !!signal?.aborted;
    let saidBusy = false;
    for (;;) {
      try {
        const { result } = await (this.o.preview
          ? conn.request('open_view', { path: this.o.path, preview: true }, { onId: (id) => { this.openingId = { conn, id }; } })
          : conn.request('open_view', { path: this.o.path }));
        if (unwanted()) {
          closeView(conn, result.view_id, this.log);
          throw new RequestError('open_view', { code: 'CANCELLED', message: 'Cancelled.' });
        }
        if (saidBusy && this.session === 'busy') {
          this.session = 'idle'; // it replied, so it is idle now. The next event from the registry corrects it.
          this.send({ kind: 'session', state: 'idle' });
        }
        return result;
      } catch (e) {
        if (!(e instanceof RequestError && e.code === 'BUSY') || unwanted()) throw e;
        if (this.session === 'idle') {
          this.session = 'busy';
          saidBusy = true;
          this.send({ kind: 'session', state: 'busy' });
        }
        await this.untilIdle(1000);
        if (unwanted()) throw e;
      }
    }
  }

  /** Tells the agent that nobody needs the preview that it makes. openView gets the reply, and closes a view that came. */
  private cancelOpening(): void {
    const o = this.openingId;
    this.openingId = undefined;
    if (o && !this.view) o.conn.request('cancel', { id: o.id }).catch(() => { /* the session is gone */ });
  }

  private setSize(size: PreviewSize): void {
    this.size = size;
    this.send({ kind: 'previewSize', size });
  }

  /** Asks for the size of the full result of a preview. `full`: the user agreed to run the full query. */
  private estimate(full: boolean): void {
    const v = this.view;
    if (!this.o.preview || !v?.preview || v.preview.complete) return;
    this.stopEstimate();
    const run = { ac: new AbortController(), id: 0 };
    this.sizing = run;
    this.setSize({ state: 'running', full });
    this.o.conn.request('estimate_collect', full ? { view_id: v.view_id, full } : { view_id: v.view_id }, { signal: run.ac.signal, onId: (id) => { run.id = id; } }).then(({ result: r }) => {
      if (this.sizing !== run) return;
      this.sizing = undefined;
      const size = { nrows: r.nrows ?? 0, ...(r.bytes === undefined ? {} : { bytes: r.bytes }) };
      this.setSize(r.complete ? { state: 'done', ...size } : r.nrows ? { state: 'partial', ...size } : { state: 'unknown' });
    }, (e: unknown) => {
      if (this.sizing !== run) return;
      this.sizing = undefined;
      const { code, message } = this.failed('estimate_collect', e);
      // The user did not ask for the quick estimate, so its failure is not an error for the user.
      this.setSize(full ? { state: 'failed', code, message } : { state: 'unknown' });
    });
  }

  private stopEstimate(): void {
    const run = this.sizing;
    this.sizing = undefined;
    run?.ac.abort();
  }

  /**
   * An agent error for the webview. For a defect in Env vieweR (INTERNAL, or a BAD_REQUEST that is not about a regular
   * expression), the webview shows a general sentence (webview/shared/errorText.ts). So the details go to the log.
   */
  private failed(method: string, e: unknown): { code: ErrorCode; message: string; detail?: ErrorDetail } {
    const err = errorOf(e);
    if (err.code === 'INTERNAL' || (err.code === 'BAD_REQUEST' && !err.message.startsWith('Invalid regular expression'))) {
      this.log.warn(`table ${this.o.title}: ${method} failed: ${err.code}: ${err.message}`);
    }
    return err;
  }

  private async open(): Promise<void> {
    try {
      const result = await this.openView();
      this.view = result;
      this.applied = emptyApplied(result.view_version, result.nrows);
      this.log.info(`table ${this.o.title}: opened view ${result.view_id}, ${result.nrows} × ${result.ncols}`);
      if (this.epoch !== null) this.sendInit();
      this.estimate(false);
      return;
    } catch (e) {
      if (this.disposed || this.openings > 1) return; // the tab closed, or a Reopen opens the view now
      this.openError = this.failed('open_view', e);
      this.log.warn(`table ${this.o.title}: open_view failed: ${this.openError.message}`);
    }
    if (this.epoch !== null) this.sendInit();
  }

  private send(msg: Outgoing): void {
    if (this.disposed || this.epoch === null) return;
    this.o.post({ ...msg, epoch: this.epoch } as ToWebview);
  }

  private sendInit(): void {
    if (this.view) {
      this.behind = false;
      const init: Omit<InitMsg, 'epoch'> = {
        kind: 'init',
        viewKey: `${this.o.title}|${this.view.nrows}|${this.view.ncols}`,
        title: this.o.title,
        sessionLabel: this.o.sessionLabel,
        nrows: this.view.nrows,
        columns: this.view.columns,
        session: this.session,
        capabilities: this.o.conn.hello?.capabilities ?? [],
        applied: this.applied,
      };
      if (this.view.preview) init.preview = this.view.preview;
      this.send(init);
      if (this.size) this.send({ kind: 'previewSize', size: this.size });
      if (this.stale) this.send(this.staleMsg(this.stale));
    } else if (this.openError) {
      this.send({ kind: 'initError', ...this.openError });
    } else {
      this.send({ kind: 'session', state: this.session }); // the view is not open yet
    }
  }

  private staleMsg(reason: StaleReason): Outgoing {
    const reapply = (reason === 'data_changed' || reason === 'shape_changed') && hasSortOrFilter(this.applied);
    return reapply ? { kind: 'stale', reason, reapply } : { kind: 'stale', reason };
  }

  /**
   * The session restarted: the tab shows "Session restarted", and Reopen opens the same path
   * on the connection of the new session.
   */
  setRestarted(conn: AgentConnection, sessionLabel: string, session: GridSessionState): void {
    this.next = { conn, sessionLabel, session };
    this.stale = undefined;
    this.setStale('restarted');
  }

  /**
   * The agent sent view_stale for this view. If the last sort and filter of a sorted or filtered view took
   * less than 500 ms, the relay applies them again immediately. If not, the tab shows the note.
   */
  setStale(reason: StaleReason): void {
    if (this.stale === reason) return;
    if (this.stale === 'restarted') return; // only Reopen removes this state
    // After pages fail (shape_changed, removed), a later data_changed does not make them work again.
    if (this.stale && this.stale !== 'data_changed' && reason === 'data_changed') return;
    this.stale = reason;
    this.log.info(`table ${this.o.title}: view ${this.view?.view_id} is stale (${reason})`);
    if (!this.o.preview && (reason === 'data_changed' || reason === 'shape_changed') && hasSortOrFilter(this.applied)
      && this.timing.sortMs + this.timing.filterMs < AUTO_REAPPLY_MS && !this.reopening) {
      this.stats.autoReapplies++;
      void this.reopen();
      return;
    }
    this.send(this.staleMsg(reason));
  }

  /**
   * Closes the agent view and opens the path again. Then it sends the sort and filter of the old view again
   * when the new object has the same columns (Reopen, Reapply, and the automatic re-apply). During this time,
   * the old document stays and gets the progress (req REAPPLY_REQ). At the end, the webview document reloads
   * (`onReload`), sends `ready` with a new epoch, and gets a new init.
   */
  reopen(): Promise<void> {
    if (this.reopening) return this.reopening;
    this.reopening = this.doReopen().finally(() => { this.reopening = undefined; });
    this.opened = this.reopening;
    return this.reopening;
  }

  private async doReopen(): Promise<void> {
    this.abortAll();
    this.stopEstimate();
    this.cancelOpening();
    this.size = undefined;
    const old = this.view;
    const want = { keys: this.applied.keys, filters: this.applied.filters, search: this.applied.search };
    const oldConn = this.o.conn;
    const next = this.next;
    if (next) {
      // After a restart: the same path, in the new session.
      this.next = undefined;
      this.o.conn = next.conn;
      this.o.sessionLabel = next.sessionLabel;
      this.session = next.session;
      this.listen();
    }
    if (old) closeView(oldConn, old.view_id, this.log);
    this.view = undefined;
    this.openError = undefined;
    this.stale = undefined;
    const ac = new AbortController();
    this.inflight.set(REAPPLY_REQ, ac);
    const job = (): ViewJob => ({ req: REAPPLY_REQ, ac, firstScreen: false });
    const steps = 1 + (want.filters.length > 0 || want.search?.text ? 1 : 0) + (want.keys.length > 0 ? 1 : 0);
    let step = 0;
    const tell = (phase: string) => this.send({ kind: 'progress', req: REAPPLY_REQ, done: step, total: steps, phase });
    try {
      if (steps > 1) tell('reopen');
      const v = await this.openView(ac.signal);
      this.view = v;
      this.applied = emptyApplied(v.view_version, v.nrows);
      this.log.info(`table ${this.o.title}: reopened as view ${v.view_id}, ${v.nrows} × ${v.ncols}`);
      if (steps > 1 && old && !sameColumns(old.columns, v.columns)) {
        this.log.info(`table ${this.o.title}: the columns changed, so the sort and filter are not applied again`);
      } else if (steps > 1) {
        this.stats.reapplies++;
        if (want.filters.length > 0 || want.search?.text) {
          step++;
          tell('filter');
          await this.runFilter(job(), want.filters, want.search);
        }
        if (want.keys.length > 0) {
          step++;
          tell('sort');
          await this.runSort(job(), want.keys);
        }
      }
    } catch (e) {
      const err = errorOf(e);
      if (!this.view) this.openError = err;
      else this.log.warn(`table ${this.o.title}: re-applying the sort and filter failed: ${err.message}`);
    } finally {
      if (this.inflight.get(REAPPLY_REQ) === ac) this.inflight.delete(REAPPLY_REQ);
    }
    if (this.disposed) return;
    this.reload();
    this.estimate(false);
  }

  /** Reloads the document. It then gets a new init. */
  private reload(): void {
    if (this.onReload) {
      this.epoch = null;
      this.onReload();
    } else if (this.epoch !== null) {
      this.sendInit(); // tests: there is no document to reload
    }
  }

  /**
   * After a job of an earlier document: when no job runs, reload the document, so that it shows the new sort or filter.
   * The webview has no message for a result that it did not ask for.
   */
  private catchUp(): void {
    if (this.behind && this.jobs.size === 0 && this.epoch !== null && !this.reopening && !this.disposed) this.reload();
  }

  /** True when the next reopen moves to a restarted session. */
  get restartPending(): boolean {
    return this.next !== undefined;
  }

  /** The session's state changed (from the registry). */
  setSessionState(state: GridSessionState): void {
    if (state !== 'busy') for (const wake of this.idleWaiters.splice(0)) wake(); // an open that waits for the idle state tries again
    if (this.session === state || this.session === 'disconnected') return;
    this.session = state;
    this.send({ kind: 'session', state });
  }

  /** Handles one message from the webview. */
  handle(msg: FromWebview): void {
    if (this.disposed || !msg || typeof msg !== 'object') return;
    if (msg.kind === 'ready') {
      if (this.epoch !== msg.epoch) this.newDocument();
      this.epoch = msg.epoch;
      if (!this.reopening) this.sendInit();
      return;
    }
    if (msg.epoch !== this.epoch) {
      this.stats.staleDropped++;
      return;
    }
    switch (msg.kind) {
      case 'getPage': return this.getPage(msg.req, msg.rowStart, msg.rowCount, msg.columns, msg.dictsKnown);
      case 'getCell': return this.getCell(msg.req, msg.row, msg.col);
      case 'setSort': return this.setSort(msg.req, msg.keys);
      case 'setFilter': return this.setFilter(msg.req, msg.filters, msg.search);
      case 'getProfile': return this.getProfile(msg.req, msg.col, msg.profile);
      case 'cancel': {
        // A running sort or filter: ask the agent, and send its answer on when it comes (the agent reverts first).
        const agentId = [...this.jobs].find(([, j]) => j.req === msg.req)?.[0];
        if (agentId !== undefined && msg.req !== REAPPLY_REQ) {
          this.stats.cancelled++;
          this.o.conn.request('cancel', { id: agentId }).catch(() => { /* the request is complete, or the session is gone */ });
          return;
        }
        const ac = this.inflight.get(msg.req);
        if (ac) {
          this.inflight.delete(msg.req);
          this.stats.cancelled++;
          ac.abort();
        }
        return;
      }
      case 'copy':
        this.o.copy?.(msg.text);
        return;
      case 'log':
        this.log[msg.level](`table ${this.o.title}: ${msg.text}`);
        return;
      case 'showLogs':
        this.o.showLogs?.();
        return;
      case 'countRows':
        if (!this.reopening) this.estimate(true);
        return;
      case 'stopCount': {
        const nrows = this.size?.state === 'running' ? this.size.nrows : undefined;
        if (!this.sizing) return;
        this.stopEstimate();
        this.setSize(nrows ? { state: 'partial', nrows } : { state: 'unknown' });
        return;
      }
      case 'reopen':
      case 'reapply':
        this.beforeReopen?.();
        void this.reopen();
        return;
      default:
        this.onOther?.(msg);
    }
  }

  /** Sends a message that does not come from the relay (benchmark and probe requests). */
  postRaw(msg: Outgoing): void {
    this.send(msg);
  }

  private track(req: number): AbortSignal {
    this.inflight.get(req)?.abort();
    const ac = new AbortController();
    this.inflight.set(req, ac);
    return ac.signal;
  }

  /** True when the relay must discard the reply to `req`: it was cancelled, or it is from an older epoch. */
  private settle(req: number, signal: AbortSignal, epoch: number | null): boolean {
    if (this.inflight.get(req)?.signal === signal) this.inflight.delete(req);
    if (signal.aborted || epoch !== this.epoch || this.disposed) {
      this.stats.staleDropped++;
      return true;
    }
    return false;
  }

  private getPage(req: number, rowStart: number, rowCount: number, columns: number[], dictsKnown: { [col: string]: number }): void {
    const epoch = this.epoch;
    if (this.reopening) return; // the document reloads when the reopen is complete
    if (!this.view) {
      this.send({ kind: 'pageError', req, code: 'NOT_FOUND', message: 'The table is not open.' });
      return;
    }
    const signal = this.track(req);
    this.stats.pagesRequested++;
    let trace: { reqAt: number; replyAt: number; rows: number } | undefined;
    if (this.sortTrace.sentAt > 0 && this.sortTrace.pages.length < 4) {
      trace = { reqAt: performance.now(), replyAt: 0, rows: rowCount };
      this.sortTrace.pages.push(trace);
    }
    this.o.conn.request('get_page', {
      view_id: this.view.view_id, row_start: rowStart, row_count: rowCount, columns, dicts_known: dictsKnown,
    }, { signal }).then(({ result, frame }) => {
      if (trace) trace.replyAt = performance.now();
      if (this.settle(req, signal, epoch)) return;
      this.stats.pagesDelivered++;
      this.send({ kind: 'page', req, header: result, buffer: frame.buffer, payloadOffset: frame.payloadOffset, payloadLength: frame.payloadLength });
    }, (e: unknown) => {
      if (this.settle(req, signal, epoch)) return;
      this.stats.errors++;
      this.send({ kind: 'pageError', req, ...this.failed('get_page', e) });
    });
  }

  private getCell(req: number, row: number, col: number): void {
    const epoch = this.epoch;
    if (this.reopening) return;
    if (!this.view) {
      this.send({ kind: 'cellError', req, code: 'NOT_FOUND', message: 'The table is not open.' });
      return;
    }
    const signal = this.track(req);
    this.o.conn.request('get_cell', { view_id: this.view.view_id, row, col, max_bytes: MAX_CELL_FETCH_BYTES }, { signal }).then(({ result }) => {
      if (this.settle(req, signal, epoch)) return;
      this.send({ kind: 'cell', req, text: result.text, truncated: result.truncated });
    }, (e: unknown) => {
      if (this.settle(req, signal, epoch)) return;
      this.send({ kind: 'cellError', req, ...this.failed('get_cell', e) });
    });
  }

  /** Sends a set_sort or set_filter, and keeps its job while it runs. */
  private async runJob<M extends 'set_sort' | 'set_filter'>(job: ViewJob, method: M, params: ParamsOf<M>): Promise<ViewChangeResult> {
    let id: number | undefined;
    try {
      const { result } = await this.o.conn.request(method, params, { signal: job.ac.signal, onId: (i) => this.jobs.set(id = i, job) });
      return result as ViewChangeResult;
    } finally {
      if (id !== undefined && this.jobs.get(id) === job) this.jobs.delete(id);
    }
  }

  /** set_sort. If it is successful, the relay keeps the applied sort and its time. Undefined: the view was replaced. */
  private async runSort(job: ViewJob, keys: SortKey[]): Promise<ViewChangeResult | undefined> {
    const v = this.view!;
    const t0 = performance.now();
    Object.assign(this.sortTrace, { sentAt: t0, firstScreenAt: 0, replyAt: 0, pages: [] });
    const result = await this.runJob(job, 'set_sort', { view_id: v.view_id, keys });
    this.sortTrace.replyAt = performance.now();
    if (this.view !== v) return undefined;
    this.applied = { ...this.applied, keys, version: result.view_version, nrowsVisible: result.nrows_visible };
    this.timing.sortMs = keys.length > 0 ? performance.now() - t0 : 0;
    return result;
  }

  /** set_filter. If it is successful, the relay keeps the applied filters and their time. */
  private async runFilter(job: ViewJob, filters: Filter[], search: SearchSpec | undefined): Promise<ViewChangeResult | undefined> {
    const v = this.view!;
    const t0 = performance.now();
    const params = search?.text ? { view_id: v.view_id, filters, search } : { view_id: v.view_id, filters };
    const result = await this.runJob(job, 'set_filter', params);
    if (this.view !== v) return undefined;
    const applied: AppliedView = { keys: this.applied.keys, filters, version: result.view_version, nrowsVisible: result.nrows_visible };
    if (search?.text) applied.search = search;
    this.applied = applied;
    this.timing.filterMs = filters.length > 0 || search?.text ? performance.now() - t0 : 0;
    return result;
  }

  private viewRequest(req: number, run: (job: ViewJob) => Promise<ViewChangeResult | undefined>): void {
    const epoch = this.epoch;
    if (this.reopening) return;
    if (!this.view) {
      this.send({ kind: 'viewError', req, code: 'NOT_FOUND', message: 'The table is not open.' });
      return;
    }
    const signal = this.track(req);
    const job: ViewJob = { req, ac: this.inflight.get(req)!, firstScreen: false };
    run(job).then((result) => {
      if (this.inflight.get(req)?.signal === signal) this.inflight.delete(req);
      if (result && job.req === null) this.behind = true;
      else if (result) this.send({ kind: 'viewChanged', req, result });
      this.catchUp();
    }, (e: unknown) => {
      if (job.req !== null) {
        if (!this.settle(req, signal, epoch)) this.send({ kind: 'viewError', req, ...this.failed('set_sort or set_filter', e) });
      } else if (!signal.aborted) {
        const err = this.failed('set_sort or set_filter', e);
        this.log.info(`table ${this.o.title}: the sort or filter from before the tab was hidden failed: ${err.code}`);
        // The rows of its first screen went away. The result of a newer job tells the webview the same.
        if (job.firstScreen && this.jobs.size === 0 && err.code !== 'DISCONNECTED') this.behind = true;
      }
      this.catchUp();
    });
  }

  private setSort(req: number, keys: SortKey[]): void {
    this.viewRequest(req, (job) => this.runSort(job, keys));
  }

  private setFilter(req: number, filters: Filter[], search: SearchSpec | undefined): void {
    this.viewRequest(req, (job) => this.runFilter(job, filters, search));
  }

  private getProfile(req: number, col: number, kind: 'range' | 'levels'): void {
    const epoch = this.epoch;
    if (this.reopening) return;
    if (!this.view) {
      this.send({ kind: 'profileError', req, code: 'NOT_FOUND', message: 'The table is not open.' });
      return;
    }
    const signal = this.track(req);
    this.o.conn.request('column_profile', { view_id: this.view.view_id, col, kind }, { signal }).then(({ result }) => {
      if (this.settle(req, signal, epoch)) return;
      this.send({ kind: 'profile', req, result });
    }, (e: unknown) => {
      if (this.settle(req, signal, epoch)) return;
      const { code, message } = this.failed('column_profile', e);
      this.send({ kind: 'profileError', req, code, message });
    });
  }

  private abortAll(): void {
    const all = new Set([...this.inflight.values(), ...[...this.jobs.values()].map((j) => j.ac)]);
    for (const ac of all) ac.abort();
    this.stats.cancelled += all.size;
    this.inflight.clear();
    this.jobs.clear();
  }

  /**
   * A new document loaded (the tab was hidden and shown): nobody needs the pages, cells and profiles of the old one.
   * A sort, a filter or a re-apply continues. The new document uses the same req numbers again, so a job loses its req.
   */
  private newDocument(): void {
    const jobs = new Set([...this.jobs.values()].map((j) => j.ac));
    for (const [req, ac] of this.inflight) {
      if (req === REAPPLY_REQ) continue;
      this.inflight.delete(req);
      if (jobs.has(ac)) continue;
      this.stats.cancelled++;
      ac.abort();
    }
    for (const j of this.jobs.values()) if (j.req !== REAPPLY_REQ) j.req = null;
  }

  /** The tab closed: cancel all requests and close the agent view. */
  dispose(): void {
    if (this.disposed) return;
    this.abortAll();
    this.stopEstimate();
    this.cancelOpening();
    this.disposed = true;
    for (const wake of this.idleWaiters.splice(0)) wake();
    this.eventSub?.dispose();
    if (this.view) closeView(this.o.conn, this.view.view_id, this.log);
  }
}
