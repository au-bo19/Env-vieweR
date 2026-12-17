/**
 * The extension part of the Variables pane, without vscode: the session that the pane shows, the
 * registry changes as pane messages, get_children requests, and the search. Node tests examine it against
 * the mock agent and with fake editor links.
 *
 * The session that the pane shows:
 * 1. Pinned: the pinned session, until the user removes the pin or the session goes away. A selection in the header pins a session.
 * 2. The active editor changes to an editor with a linked live session: show that session.
 * 3. An idle event (a session completed code): show that session. Exception: while the active
 *    editor is a notebook or an Interactive Window whose kernel has a live session, an idle event from
 *    a different kernel does not change the pane. Terminals, REPLs and the Native REPL always change it.
 * 4. The session on the screen goes away: show the linked session of the active editor, else the session that
 *    most recently completed code. A kernel that disconnects stays on the screen (in gray), because its restart
 *    replaces it without a flicker. This occurs while the pane is pinned or while its notebook is the active
 *    editor, until it restarts or the registry removes it. In other cases, it stays for RESTART_WAIT_MS at most.
 *    During this time, idle events from other sessions change the pane.
 *
 * Variables: on `ready`, the webview gets the full cached list of the session. After that, it gets the
 * differences of each list in the same order as the registry applied them. Thus the two stay the same.
 */
import type { VarInfo } from '../../protocol/types.ts';
import { RequestError } from '../ipc/connection.ts';
import type { Logger } from '../log.ts';
import type { Session, SessionChange, SessionRegistry } from '../sessions/registry.ts';
import { searchSessions } from '../sessions/search.ts';
import type { Disposable } from '../util/emitter.ts';
import { CHILDREN_PAGE, type FromPane, type PaneSnapshot, type SessionSummary, type ToPane } from '../../webview/shared/varsMessages.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type PaneOutgoing = DistributiveOmit<ToPane, 'epoch'>;

/** The links of the active editor (src/sessions/linksVscode.ts. Tests give a fake). */
export interface EditorLinks {
  /** The live session that the active editor links to, if there is one. */
  linkedSession(): string | undefined;
  /** The live kernel session of the active editor, when it is a notebook or the Interactive Window. */
  activeKernelSession(): string | undefined;
  /** The link ID of the active editor when it is a notebook or the Interactive Window. */
  activeLinkId(): string | undefined;
  /** The active editor changed, or its link can have changed. */
  onDidChange(listener: () => void): Disposable;
}

export interface PaneDeps {
  registry: SessionRegistry;
  post(msg: ToPane): void;
  /** Opens the table viewer (TableViews.open). */
  open(session: Session, info: VarInfo): void;
  copy?(text: string): void;
  /** The "Attach…" link of the empty state. */
  attach?(): void;
  /** The user clicked an error row that points to the logs. */
  showLogs?(): void;
  links?: EditorLinks;
  logger: Logger;
  /** Tests: how long a disconnected kernel waits for its restart (default RESTART_WAIT_MS). */
  restartWaitMs?: number;
}

export type SwitchReason = 'idle' | 'editor' | 'pick' | 'reveal' | 'restart' | 'fallback';

export interface SwitchRecord {
  /** The `sessions` message that carried the change. */
  seq: number;
  from: string | null;
  to: string | null;
  reason: SwitchReason;
  /** For idle changes: the time when the idle event reached the extension (performance.timeOrigin + now()). */
  idleAt?: number;
}

const nowMs = () => performance.timeOrigin + performance.now();

/** How long a disconnected kernel stays on the screen while it waits for its restart (a Python restart takes approximately 1 s, IJulia more). */
export const RESTART_WAIT_MS = 10_000;

export class VariablesModel {
  /** The epoch of the loaded webview document, or null before its first `ready`. */
  epoch: number | null = null;
  current: string | null = null;
  /** The pin: the pane stays on `current` (a selection in the header pins a session). */
  pinned = false;
  /** A line for the empty state (for example: Jupyter kernel access denied). */
  notice: string | undefined;
  /** All changes of the session on the screen, newest last (500 at most. For tests and measurements). */
  readonly switches: SwitchRecord[] = [];
  private seq = 0;
  private search: { req: number; query: string } | null = null;
  private searchTimer: ReturnType<typeof setTimeout> | undefined;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly d: PaneDeps;
  private readonly subs: Disposable[];
  private nextProbe = 1;
  private readonly probes = new Map<number, (s: PaneSnapshot) => void>();
  private disposed = false;

  constructor(d: PaneDeps) {
    this.d = d;
    this.subs = [
      d.registry.onDidChange((c) => this.onChange(c)),
      d.registry.onEvent(({ session, event }) => {
        if (event.method === 'idle') this.onIdleEdge(session, nowMs());
      }),
    ];
    if (d.links) this.subs.push(d.links.onDidChange(() => this.onEditor()));
    this.fallback(null);
  }

  /** For older callers: the user selected (pinned) the session on the screen. */
  get userPicked(): boolean {
    return this.pinned;
  }

  // ---- outgoing ---------------------------------------------------------------------------------

  private send(m: PaneOutgoing): void {
    if (this.disposed || this.epoch === null) return;
    this.d.post({ ...m, epoch: this.epoch } as ToPane);
  }

  private summaries(): SessionSummary[] {
    return this.d.registry.all().map((s) => {
      const o: SessionSummary = { id: s.id, label: s.label, language: s.hello.language, kind: s.hello.kind, state: s.state };
      if (s.lastExecAt !== undefined) o.lastExecAt = s.lastExecAt;
      return o;
    });
  }

  private sendSessions(extra: { restart?: boolean } = {}): number {
    const seq = ++this.seq;
    const m: PaneOutgoing = { kind: 'sessions', list: this.summaries(), current: this.current, pinned: this.pinned, seq, ...extra };
    if (this.notice) (m as { notice?: string }).notice = this.notice;
    this.send(m);
    return seq;
  }

  private sendFullVars(): void {
    const s = this.current ? this.d.registry.get(this.current) : undefined;
    if (!s) return;
    this.send({ kind: 'vars', sessionId: s.id, generation: s.varsGeneration ?? 0, full: true, changed: [...s.vars.values()], removed: [] });
    if (s.varsDirty && s.state === 'idle' && this.d.registry.autoRefresh) void this.d.registry.refreshVariables(s.id);
  }

  /** Shows session `id` (or nothing), records the reason, and sends the pane the data that it needs. */
  private switchTo(id: string | null, reason: SwitchReason, idleAt?: number, extra: { restart?: boolean } = {}): void {
    const from = this.current;
    this.current = id;
    const seq = this.sendSessions(extra);
    const rec: SwitchRecord = { seq, from, to: id, reason };
    if (idleAt !== undefined) rec.idleAt = idleAt;
    this.switches.push(rec);
    if (this.switches.length > 500) this.switches.splice(0, this.switches.length - 500);
    if (from !== id || extra.restart) this.d.logger.debug(`variables pane: ${reason} -> ${id ? this.d.registry.get(id)?.label ?? id : 'none'}`);
    this.sendFullVars();
    this.scheduleSearch();
  }

  /** Sets the notice line of the empty state (Jupyter access denied, …). */
  setNotice(text: string | undefined): void {
    if (this.notice === text) return;
    this.notice = text;
    this.sendSessions();
  }

  // ---- session choice -----------------------------------------------------------------------------

  private live(id: string | null | undefined): Session | undefined {
    const s = id ? this.d.registry.get(id) : undefined;
    return s && s.state !== 'disconnected' ? s : undefined;
  }

  /** Rule 4: the linked session of the active editor, else the session that most recently ran code. */
  private fallback(reason: SwitchReason | null): void {
    const linked = this.live(this.d.links?.linkedSession());
    let next: Session | undefined = linked;
    if (!next) {
      const live = this.d.registry.all().filter((s) => s.state !== 'disconnected');
      next = [...live].sort((a, b) => (b.lastExecAt ?? 0) - (a.lastExecAt ?? 0) || b.connectedAt - a.connectedAt)[0];
    }
    // There is no other session to show: keep a disconnected session (in gray) until the registry removes it.
    const id = next ? next.id : this.current && this.d.registry.get(this.current) ? this.current : null;
    if (reason === null) {
      this.current = id; // in the constructor: there is no document yet
      return;
    }
    this.switchTo(id, reason);
  }

  /** Rule 3, with the notebook priority. */
  private onIdleEdge(s: Session, at: number): void {
    if (this.disposed || this.pinned || s.state === 'disconnected') return;
    if (s.id === this.current) return;
    const ak = this.d.links?.activeKernelSession();
    if (ak && ak !== s.id && s.hello.kind === 'kernel') return; // a notebook in the background does not take the pane
    this.switchTo(s.id, 'idle', at);
  }

  /** Rule 2. */
  private onEditor(): void {
    if (this.disposed || this.pinned) return;
    const id = this.live(this.d.links?.linkedSession())?.id;
    if (id && id !== this.current) this.switchTo(id, 'editor');
  }

  /** A disconnected kernel stays on the screen while the pane is pinned or while its notebook is the active editor. */
  private keepWhileDisconnected(s: Session): boolean {
    if (!s.linkId) return false;
    return this.pinned || this.d.links?.activeLinkId() === s.linkId;
  }

  private onChange({ session: s, kind, diff, from }: SessionChange): void {
    switch (kind) {
      case 'added': {
        const cur = this.current ? this.d.registry.get(this.current) : undefined;
        const waitingForRestart = !!cur?.linkId && this.restartTimer !== undefined;
        if (!cur || (cur.state === 'disconnected' && !this.keepWhileDisconnected(cur) && !waitingForRestart)) {
          this.pinned = false;
          this.fallback('fallback');
        } else if (!this.pinned && this.d.links?.linkedSession() === s.id) {
          this.switchTo(s.id, 'editor'); // the kernel of the active notebook connected now
        } else this.sendSessions();
        this.scheduleSearch();
        return;
      }
      case 'removed':
        if (s.id === this.current) {
          this.pinned = false;
          this.fallback('fallback');
        } else this.sendSessions();
        this.scheduleSearch();
        return;
      case 'restarted':
        if (from && from.id === this.current) {
          clearTimeout(this.restartTimer);
          this.restartTimer = undefined;
          this.switchTo(s.id, 'restart', undefined, { restart: true });
        }
        else if (!this.pinned && this.d.links?.linkedSession() === s.id) this.switchTo(s.id, 'editor');
        else this.sendSessions();
        return;
      case 'label':
        this.sendSessions();
        this.scheduleSearch();
        return;
      case 'state': {
        if (s.id === this.current && s.state === 'disconnected' && !this.keepWhileDisconnected(s)) {
          const others = this.d.registry.all().some((x) => x.state !== 'disconnected');
          if (others && s.linkId) {
            // A kernel: wait a short time for its restart, which takes its place (`restarted`).
            clearTimeout(this.restartTimer);
            this.restartTimer = setTimeout(() => {
              this.restartTimer = undefined;
              const cur = this.current ? this.d.registry.get(this.current) : undefined;
              if (this.disposed || this.current !== s.id || (cur && cur.state !== 'disconnected') || (cur && this.keepWhileDisconnected(cur))) return;
              this.pinned = false;
              this.fallback('fallback');
            }, this.d.restartWaitMs ?? RESTART_WAIT_MS);
          } else if (others) {
            this.pinned = false;
            this.fallback('fallback');
            return;
          }
        }
        const st: PaneOutgoing = { kind: 'state', sessionId: s.id, state: s.state };
        if (s.lastExecAt !== undefined) (st as { lastExecAt?: number }).lastExecAt = s.lastExecAt;
        this.send(st);
        this.scheduleSearch();
        return;
      }
      case 'vars':
        this.scheduleSearch();
        if (s.id !== this.current || !diff) return;
        this.send({ kind: 'vars', sessionId: s.id, generation: diff.generation, full: diff.full, changed: diff.changed, removed: diff.removed });
        return;
    }
  }

  // ---- search ---------------------------------------------------------------------------------------

  private scheduleSearch(): void {
    if (!this.search || this.searchTimer) return;
    this.searchTimer = setTimeout(() => {
      this.searchTimer = undefined;
      this.runSearch();
    }, 30);
  }

  private runSearch(): void {
    const q = this.search;
    if (!q || this.disposed) return;
    const r = searchSessions(this.d.registry.all(), q.query, this.current, { updating: (id) => this.d.registry.isListing(id) });
    this.send({ kind: 'searchResult', req: q.req, query: q.query, hits: r.hits, total: r.total });
  }

  // ---- incoming -------------------------------------------------------------------------------------

  handle(msg: FromPane): void {
    if (this.disposed || !msg || typeof msg !== 'object') return;
    if (msg.kind === 'ready') {
      this.epoch = msg.epoch;
      this.search = null; // a new document starts with an empty search field
      if (!this.current || !this.d.registry.get(this.current)) this.fallback(null);
      this.sendSessions();
      this.sendFullVars();
      return;
    }
    if (msg.epoch !== this.epoch) return;
    switch (msg.kind) {
      case 'selectSession': {
        const s = this.d.registry.get(msg.sessionId);
        if (!s) return;
        this.pinned = true; // a selection pins the session
        this.switchTo(s.id, 'pick');
        return;
      }
      case 'pin':
        if (this.pinned === !!msg.pinned) return;
        this.pinned = !!msg.pinned;
        this.sendSessions();
        return;
      case 'search':
        this.search = msg.query.trim() ? { req: msg.req, query: msg.query } : null;
        if (this.search) this.runSearch();
        else this.send({ kind: 'searchResult', req: msg.req, query: '', hits: [], total: 0 });
        return;
      case 'searchFocus':
        // Sessions that ran code while the pane was hidden have old lists: get the variables of each idle session one time.
        for (const s of this.d.registry.all()) if (s.varsDirty && s.state === 'idle') void this.d.registry.refreshVariables(s.id);
        return;
      case 'reveal': {
        const s = this.live(msg.sessionId);
        if (!s) return;
        if (s.id !== this.current) this.switchTo(s.id, 'reveal');
        this.send({ kind: 'revealVar', sessionId: s.id, name: msg.name });
        return;
      }
      case 'attach':
        this.d.attach?.();
        return;
      case 'showLogs':
        this.d.showLogs?.();
        return;
      case 'getChildren':
        this.getChildren(msg.req, msg.sessionId, msg.path, msg.offset);
        return;
      case 'open': {
        const s = this.d.registry.get(msg.sessionId);
        if (s && s.state !== 'disconnected') this.d.open(s, msg.info);
        return;
      }
      case 'copy':
        this.d.copy?.(msg.text);
        return;
      case 'log':
        this.d.logger[msg.level](`variables pane: ${msg.text}`);
        return;
      case 'probeResult':
        this.probes.get(msg.probe)?.(msg.snapshot);
        this.probes.delete(msg.probe);
        return;
    }
  }

  private getChildren(req: number, sessionId: string, path: unknown, offset: number): void {
    const epoch = this.epoch;
    const s = this.d.registry.get(sessionId);
    if (!s || s.state === 'disconnected') {
      this.send({ kind: 'childrenError', req, code: 'DISCONNECTED', message: 'The session is disconnected.' });
      return;
    }
    s.conn.request('get_children', { path: path as never, offset, limit: CHILDREN_PAGE }).then(({ result }) => {
      if (epoch === this.epoch) this.send({ kind: 'children', req, items: result.items, total: result.total });
    }, (e: unknown) => {
      if (epoch !== this.epoch) return;
      const code = e instanceof RequestError ? e.code : 'INTERNAL';
      const message = e instanceof RequestError ? e.agentMessage : String((e as Error)?.message ?? e);
      // For a defect in Env vieweR, the pane shows a general sentence (errorText.ts). The details go to the log.
      if (code === 'INTERNAL' || code === 'BAD_REQUEST') this.d.logger.warn(`variables pane: get_children failed: ${code}: ${message}`);
      this.send({ kind: 'childrenError', req, code, message });
    });
  }

  /**
   * Asks the webview for its state (tests). `bench` first draws that number of synthetic variables. `type` puts
   * text in the search field, as if the user typed it. `enterHit` pushes Enter on that search result.
   */
  probe(bench?: number, timeoutMs = 5000, ui: { type?: string; enterHit?: number; expand?: string } = {}): Promise<PaneSnapshot> {
    const probe = this.nextProbe++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.probes.delete(probe);
        reject(new Error('the Variables pane did not answer the probe'));
      }, timeoutMs);
      this.probes.set(probe, (s) => {
        clearTimeout(t);
        resolve(s);
      });
      this.send({ kind: 'probe', probe, ...(bench ? { bench } : {}), ...ui });
    });
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.searchTimer);
    clearTimeout(this.restartTimer);
    for (const s of this.subs) s.dispose();
  }
}
