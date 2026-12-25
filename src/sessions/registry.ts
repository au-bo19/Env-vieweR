/**
 * The session registry: one record for each connected agent, with the state, the generation and the cached variable list.
 *
 * States
 * - idle: the agent replies. The registry can get its variables.
 * - busy: user code runs. The state starts with a `busy` event, a BUSY error or a list with busy=true. It also starts
 *   when the agent sends nothing for busyTimeoutMs after a request. The last snapshot stays visible. After a timeout,
 *   the state from before it comes back when the agent sends frames again: an idle event comes only after user code.
 * - disconnected: the socket closed. The record stays (in gray) for graceMs. Then the registry removes it.
 *
 * Links and restarts
 * - The agent of a kernel sends back the link ID of the Jupyter bridge (the URI of the notebook) in hello.link_id.
 *   The session keeps it as `linkId`, which follows a notebook that gets a new name (`relink`).
 * - A new session counts as the restart of an old one when they have the same link. The old session must be
 *   disconnected (in its grace period), or the registry removed it less than restartWindowMs ago. The new session gets
 *   the old label, the registry removes the old record immediately, and it fires `restarted` (session: the new one,
 *   from: the old one) instead of `added` and `removed`.
 *
 * This module does not import vscode.
 */
import type { EventMsg, Hello, VarInfo } from '../../protocol/types.ts';
import { RequestError, type AgentConnection } from '../ipc/connection.ts';
import type { Logger } from '../log.ts';
import { Emitter, type Disposable } from '../util/emitter.ts';

/**
 * The new link of a notebook after a rename of `oldUri` to `newUri` (the notebook itself, or a folder that contains it).
 * Undefined when the rename does not concern this link.
 */
export function movedLink(linkId: string, oldUri: string, newUri: string): string | undefined {
  if (linkId === oldUri) return newUri;
  const from = oldUri.replace(/\/*$/, '/');
  return linkId.startsWith(from) ? newUri.replace(/\/*$/, '/') + linkId.slice(from.length) : undefined;
}

export type SessionState = 'idle' | 'busy' | 'disconnected';

export interface Session {
  readonly id: string;
  readonly hello: Hello;
  readonly conn: AgentConnection;
  /** The display label, unique among the live sessions ("Python terminal 2"). */
  label: string;
  /** The link of the Jupyter bridge (hello.link_id: the URI of the notebook). It follows a notebook that gets a new name. */
  linkId?: string;
  /** The ID of the session that this session restarted, when it is a restart. */
  restartOf?: string;
  state: SessionState;
  /** The reason for the busy state, for logs and tooltips. */
  busyReason?: 'event' | 'error' | 'listing' | 'unresponsive';
  connectedAt: number;
  disconnectedAt?: number;
  /** The time when the session last completed user code (Date.now()). */
  lastExecAt?: number;
  execCount?: number;
  /** The newest generation that the agent reported. */
  generation: number;
  /** The cached variables, by name. */
  vars: Map<string, VarInfo>;
  /** The generation of the cached list. Null before the first list. */
  varsGeneration: number | null;
  /** The cached list is known to be old. */
  varsDirty: boolean;
}

/**
 * - restarted: `session` replaces `from` (the same link, a new process). Fired instead of added and removed.
 * - label: the session's label changed (a notebook got a new name, or the newest file of the Interactive Window
 *   changed).
 */
export type ChangeKind = 'added' | 'state' | 'vars' | 'removed' | 'restarted' | 'label';

/** The changes of one list in `Session.vars` (kind 'vars'). */
export interface VarsDiff {
  generation: number;
  /** True: `changed` is the full list. */
  full: boolean;
  changed: VarInfo[];
  removed: string[];
}

export interface SessionChange {
  session: Session;
  kind: ChangeKind;
  /** Set for kind 'vars'. */
  diff?: VarsDiff;
  /** Set for kind 'restarted': the session that restarted. */
  from?: Session;
}

export interface RegistryOptions {
  logger: Logger;
  /** How long a disconnected session stays in the list. */
  graceMs: number;
  /**
   * True: always get the variables when a session connects and after each idle or vars_dirty event.
   * False: do this only while a demand for lists exists (`demandListing`): the Variables pane while it is visible.
   */
  autoRefresh: boolean;
  /** Makes the label of a session (src/sessions/labels.ts). The default is the agent's label. */
  labeler?: (hello: Hello, linkId: string | undefined) => string;
  /** A new session with the link of a session that the registry removed less than this time ago is its restart (default 60 s). */
  restartWindowMs?: number;
}

export class SessionRegistry {
  private readonly sessions = new Map<string, Session>();
  /** Recently removed sessions with a link, by link: a restart within restartWindowMs takes their place. */
  private readonly recentlyRemoved = new Map<string, { session: Session; at: number }>();
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The state before the agent became silent, for each session whose busyReason is "unresponsive". */
  private readonly beforeSilence = new Map<string, { state: SessionState; reason: Session['busyReason'] }>();
  private readonly subs = new Map<string, Disposable[]>();
  private readonly onDidChangeEmitter = new Emitter<SessionChange>();
  private readonly onEventEmitter = new Emitter<{ session: Session; event: EventMsg }>();
  readonly onDidChange = this.onDidChangeEmitter.event;
  /** All agent events, after the registry applied them (other modules handle progress and view_stale). */
  readonly onEvent = this.onEventEmitter.event;
  private readonly log: Logger;
  private readonly alwaysRefresh: boolean;
  private demand = 0;
  graceMs: number;
  restartWindowMs: number;
  labeler: (hello: Hello, linkId: string | undefined) => string;

  constructor(opts: RegistryOptions) {
    this.log = opts.logger;
    this.alwaysRefresh = opts.autoRefresh;
    this.graceMs = opts.graceMs;
    this.restartWindowMs = opts.restartWindowMs ?? 60_000;
    this.labeler = opts.labeler ?? ((h) => h.label || `${h.language} ${h.kind}`);
  }

  /** True when a list request for this session is in progress. */
  isListing(id: string): boolean {
    return this.inflight.has(id);
  }

  /** The newest live session with this link (the kernel of a notebook or an Interactive Window). */
  byLink(linkId: string): Session | undefined {
    let best: Session | undefined;
    for (const s of this.sessions.values()) {
      if (s.linkId === linkId && s.state !== 'disconnected' && (!best || s.connectedAt > best.connectedAt)) best = s;
    }
    return best;
  }

  /** Computes the label of a session again (its link moved, or the newest file of the Interactive Window changed). */
  relabel(id: string): void {
    const s = this.sessions.get(id);
    if (!s || s.state === 'disconnected') return;
    const label = this.uniqueLabel(this.labeler(s.hello, s.linkId), s);
    if (label === s.label) return;
    this.log.info(`session relabelled: ${s.label} -> ${label}`);
    s.label = label;
    this.fire(s, 'label');
  }

  /** A notebook, or a folder that contains notebooks, got a new name or moved: the sessions get the new link (and label). */
  relink(oldLinkId: string, newLinkId: string): void {
    for (const s of this.sessions.values()) {
      const to = s.linkId && movedLink(s.linkId, oldLinkId, newLinkId);
      if (!to) continue;
      s.linkId = to;
      this.relabel(s.id);
    }
    for (const [link, r] of [...this.recentlyRemoved]) {
      const to = movedLink(link, oldLinkId, newLinkId);
      if (!to) continue;
      this.recentlyRemoved.delete(link);
      this.recentlyRemoved.set(to, r);
    }
  }

  /** True when idle events start list requests now. When false, sessions only mark their list as old. */
  get autoRefresh(): boolean {
    return this.alwaysRefresh || this.demand > 0;
  }

  /**
   * Asks for automatic lists until the caller disposes the returned disposable (the Variables pane while it is
   * visible). When the demand starts, the registry gets the variables of each session with an old list once.
   */
  demandListing(): Disposable {
    this.demand++;
    if (this.demand === 1 && !this.alwaysRefresh) {
      for (const s of this.sessions.values()) if (s.varsDirty && s.state !== 'disconnected') void this.refreshVariables(s.id);
    }
    let done = false;
    return {
      dispose: () => {
        if (done) return;
        done = true;
        this.demand--;
      },
    };
  }

  /** Gets the variables of all live idle sessions and waits `ms` at most (for commands that need a new list). */
  async refreshAll(ms: number): Promise<void> {
    const work = Promise.all(this.all().filter((s) => s.state === 'idle').map((s) => this.refreshVariables(s.id)));
    await Promise.race([work, new Promise<void>((r) => setTimeout(r, ms))]);
  }

  all(): Session[] {
    return [...this.sessions.values()];
  }

  get(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  /** Adds a connection that completed the handshake. */
  add(conn: AgentConnection): Session {
    const hello = conn.hello!;
    const linkId = typeof hello.link_id === 'string' && hello.link_id ? hello.link_id : undefined;
    const from = linkId ? this.restartCandidate(linkId) : undefined;
    const s: Session = {
      id: conn.sessionId!,
      hello,
      conn,
      label: '',
      state: 'idle',
      connectedAt: Date.now(),
      generation: 0,
      vars: new Map(),
      varsGeneration: null,
      varsDirty: true,
    };
    if (linkId) s.linkId = linkId;
    if (from) {
      // The kernel of the same notebook, after a restart: the old record goes immediately, and the new record gets its label.
      s.restartOf = from.id;
      clearTimeout(this.timers.get(from.id));
      this.timers.delete(from.id);
      this.sessions.delete(from.id);
      this.recentlyRemoved.delete(linkId!);
      s.label = this.uniqueLabel(from.label);
    } else {
      s.label = this.uniqueLabel(this.labeler(hello, linkId));
    }
    this.sessions.set(s.id, s);
    this.subs.set(s.id, [
      conn.onEvent((e) => this.onAgentEvent(s, e)),
      conn.onUnresponsive(({ method, waitedMs }) => {
        this.log.debug(`${s.label}: no reply to ${method} in ${Math.round(waitedMs)} ms, treating as busy`);
        const before = this.beforeSilence.get(s.id) ?? { state: s.state, reason: s.busyReason };
        this.setState(s, 'busy', 'unresponsive');
        this.beforeSilence.set(s.id, before);
      }),
      conn.onResponsive(({ busy }) => {
        const before = this.beforeSilence.get(s.id);
        if (!before) return; // an event or a list gave the state
        if (busy) this.setState(s, 'busy', 'error'); // user code runs, and the idle event comes after it
        else this.setState(s, before.state, before.reason);
      }),
      conn.onClose(() => this.onDisconnect(s)),
    ]);
    if (from) {
      this.log.info(`session restarted: ${s.label} (${from.id} -> ${s.id})`);
      this.onDidChangeEmitter.fire({ session: s, kind: 'restarted', from });
    } else this.fire(s, 'added');
    if (this.autoRefresh) void this.refreshVariables(s.id);
    return s;
  }

  /** A disconnected session (in its grace period), or a recently removed session, with this link. */
  private restartCandidate(linkId: string): Session | undefined {
    let best: Session | undefined;
    for (const x of this.sessions.values()) {
      if (x.linkId === linkId && x.state === 'disconnected' && (!best || x.connectedAt > best.connectedAt)) best = x;
    }
    if (best) return best;
    const r = this.recentlyRemoved.get(linkId);
    if (r && Date.now() - r.at <= this.restartWindowMs) return r.session;
    return undefined;
  }

  /**
   * Gets the variables (the differences when the agent still has the last list of the registry). One list
   * request at a time for each session. A call during a request schedules exactly one more request.
   */
  refreshVariables(id: string): Promise<void> {
    const s = this.sessions.get(id);
    if (!s || s.state === 'disconnected') return Promise.resolve();
    const running = this.inflight.get(id);
    if (running) {
      this.again.add(id);
      return running;
    }
    const p = this.listOnce(s).finally(() => {
      this.inflight.delete(id);
      if (this.again.delete(id)) void this.refreshVariables(id);
    });
    this.inflight.set(id, p);
    return p;
  }

  private async listOnce(s: Session): Promise<void> {
    const since = s.varsGeneration;
    try {
      const { result: r } = await s.conn.request('list_variables', since === null ? {} : { since_generation: since });
      if (s.varsGeneration !== null && r.generation < s.varsGeneration) {
        this.log.debug(`${s.label}: ignored a listing for generation ${r.generation} older than ${s.varsGeneration}`);
        return;
      }
      let removed = r.removed;
      if (r.full) {
        // A full list replaces the cache: for the listeners, the names that are not there any more count as removed.
        const next = new Map(r.vars.map((v) => [v.name, v]));
        removed = [...s.vars.keys()].filter((k) => !next.has(k));
        s.vars = next;
      } else {
        if (since === null) this.log.warn(`${s.label}: the agent sent a diff without a baseline. The extension applies it anyway`);
        for (const name of r.removed) s.vars.delete(name);
        for (const v of r.vars) s.vars.set(v.name, v);
      }
      const diff: VarsDiff = { generation: r.generation, full: r.full, changed: r.vars, removed };
      s.varsGeneration = r.generation;
      // An event during the request can report a newer generation than this list: the list is then old already.
      s.varsDirty = r.generation < s.generation;
      s.generation = Math.max(s.generation, r.generation);
      this.setState(s, r.busy ? 'busy' : 'idle', 'listing');
      this.log.debug(`${s.label}: ${r.full ? 'full' : 'diff'} listing, generation ${r.generation}, ${r.vars.length} changed, ${r.removed.length} removed, ${s.vars.size} total`);
      this.onDidChangeEmitter.fire({ session: s, kind: 'vars', diff });
    } catch (e) {
      if (e instanceof RequestError) {
        if (e.code === 'BUSY') {
          s.varsDirty = true;
          this.setState(s, 'busy', 'error');
          return;
        }
        if (e.code === 'DISCONNECTED' || e.code === 'CANCELLED') return;
      }
      this.log.warn(`${s.label}: list_variables failed: ${(e as Error).message}`);
    }
  }

  private onAgentEvent(s: Session, e: EventMsg): void {
    switch (e.method) {
      case 'busy':
        if (e.params.exec_count !== undefined) s.execCount = e.params.exec_count;
        this.setState(s, 'busy', 'event');
        break;
      case 'idle':
        s.generation = Math.max(s.generation, e.params.generation);
        if (e.params.exec_count !== undefined) s.execCount = e.params.exec_count;
        s.lastExecAt = Date.now();
        s.varsDirty = true;
        this.setState(s, 'idle', 'event');
        if (this.autoRefresh) void this.refreshVariables(s.id);
        break;
      case 'vars_dirty':
        s.generation = Math.max(s.generation, e.params.generation);
        s.varsDirty = true;
        if (this.autoRefresh) void this.refreshVariables(s.id);
        break;
      case 'bye':
        this.log.info(`${s.label}: agent said bye${e.params.reason ? ` (${e.params.reason})` : ''}`);
        break;
      default:
        break;
    }
    this.onEventEmitter.fire({ session: s, event: e });
  }

  private setState(s: Session, state: SessionState, reason?: Session['busyReason']): void {
    if (s.state === 'disconnected') return;
    this.beforeSilence.delete(s.id);
    if (state === 'busy') s.busyReason = reason;
    else delete s.busyReason;
    if (s.state === state) return;
    this.log.debug(`${s.label}: ${s.state} -> ${state}${state === 'busy' && reason ? ` (${reason})` : ''}`);
    s.state = state;
    this.fire(s, 'state');
  }

  private onDisconnect(s: Session): void {
    this.beforeSilence.delete(s.id);
    s.state = 'disconnected';
    delete s.busyReason;
    s.disconnectedAt = Date.now();
    for (const d of this.subs.get(s.id) ?? []) d.dispose();
    this.subs.delete(s.id);
    this.fire(s, 'state');
    const t = setTimeout(() => this.remove(s.id), this.graceMs);
    t.unref?.();
    this.timers.set(s.id, t);
  }

  private remove(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    this.sessions.delete(id);
    if (s.linkId) {
      const now = Date.now();
      for (const [k, r] of this.recentlyRemoved) if (now - r.at > this.restartWindowMs) this.recentlyRemoved.delete(k);
      this.recentlyRemoved.set(s.linkId, { session: s, at: now });
    }
    this.fire(s, 'removed');
  }

  private uniqueLabel(base: string, except?: Session): string {
    const taken = new Set(this.all().filter((x) => x.state !== 'disconnected' && x !== except).map((x) => x.label));
    if (!taken.has(base)) return base;
    for (let n = 2; ; n++) if (!taken.has(`${base} ${n}`)) return `${base} ${n}`;
  }

  private fire(session: Session, kind: ChangeKind): void {
    this.onDidChangeEmitter.fire({ session, kind });
  }

  dispose(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    for (const ds of this.subs.values()) for (const d of ds) d.dispose();
    for (const s of this.sessions.values()) if (!s.conn.isClosed) s.conn.close('registry disposed');
    this.sessions.clear();
    this.onDidChangeEmitter.dispose();
    this.onEventEmitter.dispose();
  }
}
