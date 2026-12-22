/**
 * The sort and filter requests of the grid. Pure functions, no DOM: the DOM part (grid.ts, filters.ts) calls
 * it and draws its state, and the Node tests operate it with a fake API.
 *
 * - One job at a time is in progress, because the agent runs one job for each view and a new job cancels the
 *   running job. A request of the same kind replaces the running job (the agent cancels it). A request of
 *   the other kind waits for it.
 * - `applied` is the state of the agent view. `keys` is what the header shows (the request in progress, if any).
 *   The controller calculates `keys` and the requested filter from the jobs and `applied`, and never stores them:
 *   thus they cannot disagree with the agent after a Cancel or a failure.
 * - TOO_SLOW asks: "Sorting would take about 45 seconds. Sort anyway?" Sort anyway sends the same
 *   request again, which the agent accepts as the confirmation (protocol/README.md).
 * - A failed request keeps the previous state. The header goes back to it.
 */
import type { ErrorCode, ErrorDetail, Filter, SortKey, ViewChangeResult } from '../../../protocol/types.ts';
import type { AppliedView, SearchSpec } from '../../shared/messages.ts';
import { errorText } from '../../shared/errorText.ts';

export interface ViewApi {
  sort(keys: SortKey[]): { req: number; promise: Promise<ViewChangeResult> };
  filter(filters: Filter[], search: SearchSpec | undefined): { req: number; promise: Promise<ViewChangeResult> };
  cancel(req: number): void;
}

export interface ViewError extends Error {
  code: ErrorCode;
  detail?: ErrorDetail;
}

type JobKind = 'sort' | 'filter' | 'search';

interface Job {
  req: number;
  kind: JobKind;
  keys?: SortKey[];
  filters?: Filter[];
  search?: SearchSpec | undefined;
  startedAt: number;
  progress: { done: number; total: number; phase?: string } | null;
  firstScreen: boolean;
  /** The user asked for Cancel. The reply of the agent has not come yet. */
  cancelling?: boolean;
}

export interface Question {
  kind: JobKind;
  text: string;
  confirm: string;
  /** Sends the refused request again. */
  retry: () => void;
}

export interface ViewCallbacks {
  /** A result arrived: the view now shows these rows (a new version, possibly a new row count). */
  onResult(result: ViewChangeResult): void;
  /** The first screen of a sort is ready: get the rows on the screen again. */
  onFirstScreen(): void;
  /** A job that showed its first screen failed or was cancelled: the old rows come back. Get them again. */
  onRevert(): void;
  /** The header marks, the status text or the widget states changed. */
  onChange(): void;
  /** A filter request failed with BAD_REQUEST (an incorrect regular expression): the widgets mark it. */
  onFilterError?(message: string, filters: Filter[]): void;
  /** The user cancelled a filter or a search: the widgets go back to these filters of the view. */
  onFilterReverted?(filters: Filter[], search: SearchSpec | undefined): void;
  now?(): number;
}

/** The time that the status bar shows an error. */
export const ERROR_SHOW_MS = 10_000;
/** Before this time, a busy note. After it, a progress bar with Cancel. */
export const PROGRESS_AFTER_MS = 1000;

const verbing = (k: JobKind) => (k === 'sort' ? 'Sorting' : k === 'search' ? 'Searching' : 'Filtering');

/** The sentence of the status bar for a failed sort, filter or search (webview/shared/errorText.ts). */
export function errorSentence(kind: JobKind, code: ErrorCode, message: string, detail?: ErrorDetail): string {
  return errorText(kind, code, message, detail).text;
}

export class ViewController {
  applied: AppliedView;
  /** The visible rows and the total rows of the applied state. */
  nrowsVisible: number;
  readonly nrowsTotal: number;
  job: Job | null = null;
  question: Question | null = null;
  /** The sentence of the last failure, shown until `until`. `logs`: a defect in Env vieweR, the status bar offers Show Agent Logs. */
  error: { text: string; until: number; logs: boolean } | null = null;
  private pendingSort: SortKey[] | null = null;
  private pendingFilter: { filters: Filter[]; search: SearchSpec | undefined } | null = null;
  private readonly api: ViewApi;
  private readonly cb: ViewCallbacks;
  private readonly now: () => number;

  constructor(api: ViewApi, cb: ViewCallbacks, applied: AppliedView, nrowsTotal: number) {
    this.api = api;
    this.cb = cb;
    this.now = cb.now ?? (() => Date.now());
    this.applied = applied;
    this.nrowsVisible = applied.nrowsVisible;
    this.nrowsTotal = nrowsTotal;
  }

  /** What the header shows: the waiting or running sort, else the applied sort. */
  get keys(): SortKey[] {
    if (this.pendingSort) return this.pendingSort;
    const job = this.job;
    return job?.kind === 'sort' && !job.cancelling ? job.keys! : this.applied.keys;
  }

  /** The key of the waiting or running filter, else of the applied filter, to skip requests that are the same. */
  private get requestedFilterKey(): string {
    const job = this.job;
    const f = this.pendingFilter ?? (job && job.kind !== 'sort' && !job.cancelling ? job : this.applied);
    return filterKey(f.filters!, f.search);
  }

  get filtered(): boolean {
    return this.applied.filters.length > 0 || !!this.applied.search?.text;
  }

  /** Sort by these keys (a header click). */
  sort(keys: SortKey[]): void {
    const refusedFilter = this.question !== null && this.question.kind !== 'sort';
    this.question = null;
    this.error = null;
    if (refusedFilter) this.revertFilter(); // the question about a filter goes away: the same as Cancel
    if (this.job && this.job.kind !== 'sort') {
      this.pendingSort = keys;
      this.cb.onChange();
      return;
    }
    if (this.job) this.api.cancel(this.job.req); // replaced. The agent also cancels it
    this.start({ kind: 'sort', keys });
  }

  /**
   * Filter and search (after the 150 ms delay of the widgets). Sets that are the same do not go out again.
   * With `again` (the Enter key), the applied set does: the table can change in place, and only the agent knows it.
   * A set that runs or waits, and an empty set, still do not go out again.
   */
  filter(filters: Filter[], search: SearchSpec | undefined, again = false): void {
    const active = this.pendingFilter !== null || (this.job !== null && this.job.kind !== 'sort' && !this.job.cancelling);
    const repeat = again && !active && (filters.length > 0 || !!search?.text);
    if (!repeat && filterKey(filters, search) === this.requestedFilterKey) {
      if (this.question && this.question.kind !== 'sort') {
        this.question = null; // the widgets went back to the filter of the view: the question has no subject
        this.cb.onChange();
      }
      return;
    }
    this.question = null;
    this.error = null;
    if (this.job && this.job.kind === 'sort') {
      this.pendingFilter = { filters, search };
      this.cb.onChange();
      return;
    }
    if (this.job) this.api.cancel(this.job.req);
    this.start({ kind: filters.length === 0 && search?.text ? 'search' : 'filter', filters, search });
  }

  /** The Cancel button: stops the running job and removes the waiting jobs. */
  cancel(): void {
    const filterGone = this.pendingFilter !== null || (this.question !== null && this.question.kind !== 'sort');
    this.question = null;
    this.pendingSort = null;
    this.pendingFilter = null;
    if (this.job) {
      this.job.cancelling = true;
      this.api.cancel(this.job.req); // the promise rejects with the CANCELLED of the agent (after a revert, if there is one)
    }
    if (filterGone) this.revertFilter();
    this.cb.onChange();
  }

  /** A progress message for a request. Returns false when the request is not from this controller. */
  progress(req: number, done: number, total: number, phase?: string): boolean {
    const job = this.job;
    if (!job || job.req !== req) return false;
    job.progress = phase === undefined ? { done, total } : { done, total, phase };
    if (phase === 'first_screen' && !job.firstScreen) {
      job.firstScreen = true;
      this.cb.onFirstScreen();
    }
    this.cb.onChange();
    return true;
  }

  private start(j: { kind: JobKind; keys?: SortKey[]; filters?: Filter[]; search?: SearchSpec | undefined }): void {
    const { req, promise } = j.kind === 'sort' ? this.api.sort(j.keys!) : this.api.filter(j.filters!, j.search);
    const job: Job = { ...j, req, startedAt: this.now(), progress: null, firstScreen: false };
    this.job = job;
    this.cb.onChange();
    promise.then((result) => this.done(job, result), (e: ViewError) => this.failed(job, e));
  }

  private done(job: Job, result: ViewChangeResult): void {
    // A result of a replaced job also counts: the job was complete before the agent got the cancel.
    if (this.job === job) this.job = null;
    else if (result.view_version < this.applied.version) return;
    const a: AppliedView = { ...this.applied, version: result.view_version, nrowsVisible: result.nrows_visible };
    if (job.kind === 'sort') a.keys = job.keys!;
    else {
      a.filters = job.filters!;
      if (job.search?.text) a.search = job.search;
      else delete a.search;
    }
    this.applied = a;
    this.nrowsVisible = result.nrows_visible;
    this.cb.onResult(result);
    if (this.job) return; // the newer job continues
    if (job.cancelling && job.kind !== 'sort') this.revertFilter();
    this.next();
  }

  private failed(job: Job, e: ViewError): void {
    if (this.job !== job) {
      // A newer request replaced this one: the rows of its first screen are also gone in the agent.
      if (job.firstScreen) this.cb.onRevert();
      return;
    }
    this.job = null;
    if (job.firstScreen) this.cb.onRevert();
    const code = job.cancelling ? 'CANCELLED' : e.code ?? 'INTERNAL'; // after Cancel, no question and no error
    if (code === 'TOO_SLOW') {
      // The same path as a new request: it waits if a job of the other kind runs. The refused filter can be the applied one.
      const retry = () => (job.kind === 'sort' ? this.sort(job.keys!) : this.filter(job.filters!, job.search, true));
      this.question = { kind: job.kind, text: `${errorSentence(job.kind, code, e.message, e.detail)} ${job.kind === 'sort' ? 'Sort' : job.kind === 'search' ? 'Search' : 'Filter'} anyway?`, confirm: `${job.kind === 'sort' ? 'Sort' : job.kind === 'search' ? 'Search' : 'Filter'} anyway`, retry };
    } else if (code !== 'CANCELLED') {
      const t = errorText(job.kind, code, e.message, e.detail);
      this.error = { text: t.text, until: this.now() + ERROR_SHOW_MS, logs: t.logs };
      if (code === 'BAD_REQUEST' && job.kind !== 'sort') this.cb.onFilterError?.(this.error.text, job.filters ?? []);
    }
    if (job.cancelling && job.kind !== 'sort') this.revertFilter();
    this.next();
  }

  private next(): void {
    if (this.pendingFilter) {
      const p = this.pendingFilter;
      this.pendingFilter = null;
      this.start({ kind: p.filters.length === 0 && p.search?.text ? 'search' : 'filter', filters: p.filters, search: p.search });
    } else if (this.pendingSort) {
      const k = this.pendingSort;
      this.pendingSort = null;
      this.start({ kind: 'sort', keys: k });
    } else {
      this.cb.onChange();
    }
  }

  private revertFilter(): void {
    this.cb.onFilterReverted?.(this.applied.filters, this.applied.search);
  }

  /** The running job as the status bar shows it: a note, then (after 1 s) a percentage and a bar. */
  jobStatus(): { text: string; fraction: number | null; showBar: boolean } | null {
    const job = this.job;
    if (!job) return this.pendingSort || this.pendingFilter ? { text: 'Waiting…', fraction: null, showBar: false } : null;
    const p = job.progress;
    const phase = p?.phase;
    if (job.cancelling) return { text: 'Cancelling…', fraction: null, showBar: false };
    const what = phase === 'snapshot' ? 'Preparing' : phase === 'search' ? 'Searching' : phase === 'filter' ? 'Filtering' : verbing(job.kind);
    const fraction = p && p.total > 0 && phase !== 'first_screen' ? Math.min(1, p.done / p.total) : null;
    const showBar = this.now() - job.startedAt >= PROGRESS_AFTER_MS;
    return { text: showBar && fraction !== null ? `${what}… ${Math.floor(fraction * 100)}%` : `${what}…`, fraction, showBar };
  }

  /** The error sentence while it shows. */
  errorText(): string | null {
    if (this.error && this.now() < this.error.until) return this.error.text;
    this.error = null;
    return null;
  }
}

/** A stable key for a filter set, to compare requests. */
export function filterKey(filters: readonly Filter[], search: SearchSpec | undefined): string {
  return JSON.stringify({ f: filters, s: search?.text ? { t: search.text, c: !!search.case_sensitive } : null });
}
