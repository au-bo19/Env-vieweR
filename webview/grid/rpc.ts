/**
 * Requests and replies over postMessage for the webview. Each message carries the epoch of this document.
 * The webview ignores replies of a different epoch. A cancel rejects the local promise immediately and
 * tells the extension, which aborts the agent request.
 */
import type { ErrorCode, ErrorDetail, Filter, LevelsProfile, RangeProfile, SortKey, ViewChangeResult } from '../../protocol/types.ts';
import type { CellMsg, FromWebview, PageMsg, SearchSpec, ToWebview } from '../shared/messages.ts';

export class RpcError extends Error {
  readonly code: ErrorCode;
  readonly detail: ErrorDetail | undefined;
  constructor(code: ErrorCode, message: string, detail?: ErrorDetail) {
    super(message);
    this.code = code;
    this.detail = detail;
    this.name = 'RpcError';
  }
}

type Profile = RangeProfile | LevelsProfile;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type Unstamped = DistributiveOmit<FromWebview, 'epoch'>;

interface Pending {
  kind: 'page' | 'cell' | 'view' | 'profile';
  resolve: (m: never) => void;
  reject: (e: RpcError) => void;
}

export class Rpc {
  readonly epoch = 1 + Math.floor(Math.random() * 0x7ffffffe);
  private next = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly postFn: (m: FromWebview) => void;
  cancelsSent = 0;

  constructor(post: (m: FromWebview) => void) {
    this.postFn = post;
  }

  send(m: Unstamped): void {
    this.postFn({ ...m, epoch: this.epoch } as FromWebview);
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  private call<T>(kind: Pending['kind'], send: (req: number) => void): { req: number; promise: Promise<T> } {
    const req = this.next++;
    const promise = new Promise<T>((resolve, reject) => {
      this.pending.set(req, { kind, resolve: resolve as (m: never) => void, reject });
    });
    send(req);
    return { req, promise };
  }

  page(rowStart: number, rowCount: number, columns: number[], dictsKnown: { [col: string]: number }): { req: number; promise: Promise<PageMsg> } {
    return this.call('page', (req) => this.send({ kind: 'getPage', req, rowStart, rowCount, columns, dictsKnown }));
  }

  cell(row: number, col: number): { req: number; promise: Promise<CellMsg> } {
    return this.call('cell', (req) => this.send({ kind: 'getCell', req, row, col }));
  }

  /** set_sort through the extension. */
  sort(keys: SortKey[]): { req: number; promise: Promise<ViewChangeResult> } {
    return this.call('view', (req) => this.send({ kind: 'setSort', req, keys }));
  }

  /** set_filter through the extension. */
  filter(filters: Filter[], search: SearchSpec | undefined): { req: number; promise: Promise<ViewChangeResult> } {
    return this.call('view', (req) => this.send(search?.text ? { kind: 'setFilter', req, filters, search } : { kind: 'setFilter', req, filters }));
  }

  /** column_profile through the extension. */
  profile(col: number, profile: 'range' | 'levels'): { req: number; promise: Promise<Profile> } {
    return this.call('profile', (req) => this.send({ kind: 'getProfile', req, col, profile }));
  }

  /** The progress messages, for all requests (the view controller of the grid and the re-apply). */
  onProgress: ((req: number, done: number, total: number, phase?: string) => void) | undefined;

  /**
   * Cancels a request. Pages, cells and profiles fail with CANCELLED immediately. A sort or filter waits for the
   * agent's reply (CANCELLED, or its result if it was already complete). A sort that showed a first screen reverts in
   * the agent first, and the pages that come after that reply show the reverted rows.
   */
  cancel(req: number): void {
    const p = this.pending.get(req);
    if (!p) return;
    this.cancelsSent++;
    this.send({ kind: 'cancel', req });
    if (p.kind === 'view') return;
    this.pending.delete(req);
    p.reject(new RpcError('CANCELLED', 'Cancelled.'));
  }

  /** Completes a pending request from a reply. Returns false for other messages. */
  onMessage(m: ToWebview): boolean {
    if (m.kind === 'progress') {
      if (m.epoch === this.epoch) this.onProgress?.(m.req, m.done, m.total, m.phase);
      return true;
    }
    if (m.kind !== 'page' && m.kind !== 'pageError' && m.kind !== 'cell' && m.kind !== 'cellError'
      && m.kind !== 'viewChanged' && m.kind !== 'viewError' && m.kind !== 'profile' && m.kind !== 'profileError') return false;
    if (m.epoch !== this.epoch) return true;
    const p = this.pending.get(m.req);
    if (!p) return true; // already cancelled
    this.pending.delete(m.req);
    switch (m.kind) {
      case 'page': case 'cell': (p.resolve as (x: unknown) => void)(m); break;
      case 'viewChanged': (p.resolve as (x: unknown) => void)(m.result); break;
      case 'profile': (p.resolve as (x: unknown) => void)(m.result); break;
      case 'viewError': p.reject(new RpcError(m.code, m.message, m.detail)); break;
      default: p.reject(new RpcError(m.code, m.message));
    }
    return true;
  }
}
