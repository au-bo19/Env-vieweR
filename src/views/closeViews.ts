/**
 * Closes the agent views that the extension does not need any more: the tab closed, or a Reopen replaced the view.
 * A busy agent can refuse close_view with BUSY. The view (with its sort order and its copies of strings) would then
 * stay in the agent until the session ends. Thus each connection keeps a list of the views to close, which does not
 * depend on the tab. It sends close_view again at the next idle event. Some code runs without an idle event after it,
 * so there are also a small number of timed retries after each idle event. This module does not import vscode.
 */
import { RequestError, type AgentConnection } from '../ipc/connection.ts';
import type { Logger } from '../log.ts';
import type { Disposable } from '../util/emitter.ts';

/** The delays of the timed retries (ms). After the last one, only an idle event or a new view to close starts a retry. */
export const CLOSE_RETRY_MS: readonly number[] = [1000, 10_000, 60_000];

const closers = new WeakMap<AgentConnection, ViewCloser>();

/** Closes an agent view as soon as the session can do it. It never throws. When the connection closes, nothing stays. */
export function closeView(conn: AgentConnection, viewId: string, log: Logger): void {
  if (conn.isClosed) return; // the agent drops its views
  let c = closers.get(conn);
  if (!c) closers.set(conn, c = new ViewCloser(conn, log));
  c.add(viewId);
}

/** The number of views that wait for their close_view (tests). */
export function viewsToClose(conn: AgentConnection): number {
  return closers.get(conn)?.size ?? 0;
}

class ViewCloser {
  private readonly views = new Set<string>();
  /** The views whose close_view has no reply yet. */
  private readonly sent = new Set<string>();
  /** The idle events until now. */
  private idles = 0;
  private retries = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly subs: Disposable[];
  private readonly conn: AgentConnection;
  private readonly log: Logger;

  constructor(conn: AgentConnection, log: Logger) {
    this.conn = conn;
    this.log = log;
    this.subs = [
      conn.onEvent((e) => {
        if (e.method !== 'idle') return;
        this.idles++;
        this.restart();
      }),
      conn.onClose(() => this.stop()),
    ];
  }

  get size(): number {
    return this.views.size;
  }

  add(viewId: string): void {
    this.views.add(viewId);
    this.restart();
  }

  private restart(): void {
    this.retries = 0;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.sendAll();
  }

  private sendAll(): void {
    for (const v of [...this.views]) if (!this.sent.has(v)) this.send(v);
  }

  private send(viewId: string): void {
    const idles = this.idles;
    this.sent.add(viewId);
    this.conn.request('close_view', { view_id: viewId }).then(() => this.done(viewId), (e: unknown) => {
      this.sent.delete(viewId);
      if (this.conn.isClosed) return;
      const code = e instanceof RequestError ? e.code : 'INTERNAL';
      if (code !== 'BUSY') {
        // NOT_FOUND: the agent closed it, although it replied BUSY (user code started at the same time).
        if (code !== 'NOT_FOUND') this.log.warn(`close_view ${viewId} failed: ${(e as Error).message}`);
        this.done(viewId);
      } else if (idles !== this.idles) this.send(viewId); // the idle event came before this reply
      else this.retryLater();
    });
  }

  private retryLater(): void {
    if (this.timer || this.retries >= CLOSE_RETRY_MS.length) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.sendAll();
    }, CLOSE_RETRY_MS[this.retries++]);
    this.timer.unref?.();
  }

  private done(viewId: string): void {
    this.sent.delete(viewId);
    this.views.delete(viewId);
    if (this.views.size === 0) this.stop();
  }

  /** All views are closed, or the connection closed. */
  private stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.views.clear();
    for (const d of this.subs) d.dispose();
    if (closers.get(this.conn) === this) closers.delete(this.conn);
  }
}
