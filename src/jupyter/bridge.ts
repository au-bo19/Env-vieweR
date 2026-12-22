/**
 * The Jupyter bridge: starts the agent in notebook and Interactive Window kernels through `executeCode`
 * of the Jupyter extension. This module does not import vscode: the vscode part
 * (src/jupyter/bridgeVscode.ts) gives it the cell executions and the Jupyter API. Tests operate it
 * with a fake kernel API.
 *
 * When it injects. VS Code cannot tell Env vieweR that a kernel started. It can tell that a cell
 * completed. For each completed cell in a notebook or the Interactive Window, `ensureAgent(doc)` does this:
 * 1. If a live session already has link_id = the URI of the document, it does nothing (also after a window reload).
 * 2. If getKernel(uri) returns nothing, the user has not run code there. It stops.
 * 3. When it sees a kernel object for the first time, it watches onDidChangeStatus. `restarting` marks the
 *    document for a new injection. The injection occurs after the kernel stays idle for 300 ms (the
 *    start-up code of the Jupyter extension runs first), or at the next cell, whichever comes first.
 *    `dead` or `terminating` removes the state.
 * 4. For a Julia kernel, it first makes sure that the agent is precompiled (prepareJulia).
 * 5. It injects the snippet of the language (src/jupyter/snippets.ts): one call at a time for each document,
 *    cancelled after 30 s. If no agent connects after an injection (VARPANE_* is not in the kernel: a remote
 *    kernel, or injectProcessEnv is off), the bridge does not try again until the kernel restarts or the user runs Attach.
 *
 * Access denied (or an untrusted workspace): executeCode throws apiAccessRevoked. The bridge then stops
 * for the remaining part of the session and writes one log entry, and the pane shows a notice.
 */
import type { Logger } from '../log.ts';
import type { Disposable } from '../util/emitter.ts';
import { isAccessDenied, type CancellationTokenLike, type JupyterExports, type JupyterKernel, type KernelStatus } from './jupyterApi.ts';
import { snippetFor } from './snippets.ts';

/** A notebook document as the bridge sees it: its URI object (for getKernel) and its string form (the link ID). */
export interface BridgeDoc {
  uri: unknown;
  linkId: string;
}

export interface CancelSource {
  token: CancellationTokenLike;
  cancel(): void;
  dispose(): void;
}

export interface BridgeDeps {
  /** The API of the Jupyter extension. Activates the extension if necessary. Undefined when it is not installed. */
  jupyter(): Promise<JupyterExports | undefined>;
  /** True when a live session already holds this link. */
  hasSession(linkId: string): boolean;
  /** envViewer.jupyter.autoAttach. */
  autoAttach(): boolean;
  newCancelSource(): CancelSource;
  logger: Logger;
  /**
   * Before the snippet goes into a Julia kernel: precompiles the agent when it is necessary (kernel.jl loads only a
   * precompiled agent). This can take a minute. Cells that run in that time do not start a second injection.
   */
  prepareJulia?(): Promise<unknown>;
  /** Access was denied: the pane shows its notice. */
  onAccessDenied?(): void;
  /** An injection waited `ms` (tests: the runner of the nb suite replies to the access prompt). */
  onSlowInject?(linkId: string, ms: number): void;
  /** Times (for tests and measurements). */
  onInjected?(r: InjectRecord): void;
  /** A kernel started a restart (measurements: from the restart to the first list). */
  onRestarting?(linkId: string, at: number): void;
}

export interface InjectRecord {
  linkId: string;
  language: string;
  reason: InjectReason;
  ms: number;
  ok: boolean;
  error?: string;
  at: number;
}

export type InjectReason = 'cell' | 'restart' | 'activation' | 'attach';

interface DocState {
  doc: BridgeDoc;
  kernel?: JupyterKernel;
  statusSub?: Disposable;
  inflight?: Promise<boolean>;
  /** Increases when the kernel process changes. An injection that started in an earlier epoch says nothing about the new process. */
  epoch: number;
  restarting: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
  /** The bridge injected into this kernel instance. It waits for the agent, or the agent never came (dormant). */
  injectedAt?: number;
  dormant: boolean;
  dormantTimer?: ReturnType<typeof setTimeout>;
  /** The kernel states after the last `restarting`, with the ms since then (logged with the new injection). */
  trail: string[];
  restartAt: number;
  /** The number of restart timer passes that found the kernel not idle (the second check), for the log. */
  rechecks: number;
}

export const RESTART_IDLE_MS = 300;
/** How long the bridge looks for a stable kernel after the first idle state of a restart. */
export const RESTART_SETTLE_MS = 10_000;
export const INJECT_TIMEOUT_MS = 30_000;
/** The maximum time for the agent of an injected kernel to connect. After this time, the agent is missing (dormant). */
export const AGENT_WAIT_MS = 15_000;
/** When an injection still waits after this time, the access prompt probably shows. */
export const SLOW_INJECT_MS = 1500;

export class JupyterBridge {
  private readonly docs = new Map<string, DocState>();
  private readonly d: BridgeDeps;
  /** Access denied: no more injections in this session. */
  denied = false;
  /** The Jupyter extension is not installed (logged one time). */
  private missingLogged = false;
  private disposed = false;
  readonly injections: InjectRecord[] = [];

  constructor(d: BridgeDeps) {
    this.d = d;
  }

  private state(doc: BridgeDoc): DocState {
    let st = this.docs.get(doc.linkId);
    if (!st) {
      st = { doc, epoch: 0, restarting: false, dormant: false, trail: [], restartAt: 0, rechecks: 0 };
      this.docs.set(doc.linkId, st);
    } else st.doc = doc;
    return st;
  }

  /** A cell completed in a notebook or the Interactive Window. */
  onCellExecuted(doc: BridgeDoc): void {
    const st = this.state(doc);
    if (st.restarting) {
      // A cell ran before the kernel became stable: inject now.
      st.restarting = false;
      clearTimeout(st.idleTimer);
      void this.ensureAgent(doc, 'restart');
      return;
    }
    void this.ensureAgent(doc, 'cell');
  }

  /**
   * Makes sure that the kernel of the document has an agent. Resolves true when an injection ran successfully.
   * `attach` (the Attach command) injects also when autoAttach is off or when the kernel seemed dormant.
   */
  async ensureAgent(doc: BridgeDoc, reason: InjectReason): Promise<boolean> {
    if (this.disposed) return false;
    if (this.denied) {
      if (reason === 'attach') this.d.logger.warn('Jupyter: Env vieweR was not given access to Jupyter kernels (Jupyter: Manage Access To Jupyter Kernels).');
      return false;
    }
    if (reason !== 'attach' && !this.d.autoAttach()) return false;
    const st = this.state(doc);
    if (this.d.hasSession(doc.linkId)) return false;
    if (st.inflight) return st.inflight;
    const api = await this.d.jupyter();
    if (!api) {
      if (!this.missingLogged) {
        this.missingLogged = true;
        this.d.logger.info('Jupyter: the Jupyter extension is not installed; notebook variables are off until it is');
      }
      return false;
    }
    let kernel: JupyterKernel | undefined;
    try {
      kernel = await api.kernels.getKernel(doc.uri);
    } catch (e) {
      this.d.logger.debug(`Jupyter: getKernel(${doc.linkId}) failed: ${(e as Error).message}`);
      return false;
    }
    if (!kernel) return false; // no code ran there yet
    if (this.disposed || this.docs.get(st.doc.linkId) !== st) return false; // the document closed in the meantime
    if (st.kernel !== kernel) this.watch(st, kernel);
    if (this.d.hasSession(doc.linkId) || st.inflight) return st.inflight ?? false;
    if (reason !== 'attach') {
      if (st.dormant) return false;
      if (st.injectedAt !== undefined) return false; // waiting for the agent of the last injection
    }
    const code = snippetFor(kernel.language, doc.linkId);
    if (!code) {
      if (!st.dormant) this.d.logger.info(`Jupyter: no Env vieweR agent for ${kernel.language} kernels (${doc.linkId})`);
      st.dormant = true;
      return false;
    }
    const p = this.prepareAndInject(st, kernel, code, reason).finally(() => {
      if (st.inflight === p) delete st.inflight;
    });
    st.inflight = p;
    return p;
  }

  private async prepareAndInject(st: DocState, kernel: JupyterKernel, code: string, reason: InjectReason): Promise<boolean> {
    const epoch = st.epoch;
    if (this.d.prepareJulia && kernel.language.toLowerCase() === 'julia') {
      try {
        await this.d.prepareJulia();
      } catch (e) {
        this.d.logger.warn(`Jupyter: preparing the Julia agent failed: ${(e as Error).message}`);
      }
      // In the meantime, the document closed, its kernel changed or restarted, or an agent connected (Attach).
      if (this.disposed || st.epoch !== epoch || this.d.hasSession(st.doc.linkId)) return false;
    }
    return this.inject(st, kernel, code, reason);
  }

  /** The kernel process of the document changed or ended: a running injection does not count any more. */
  private newEpoch(st: DocState): void {
    st.epoch++;
    delete st.inflight;
  }

  private watch(st: DocState, kernel: JupyterKernel): void {
    this.newEpoch(st);
    st.statusSub?.dispose();
    st.kernel = kernel;
    st.injectedAt = undefined;
    st.dormant = false;
    st.statusSub = kernel.onDidChangeStatus((s) => this.onStatus(st, s));
  }

  private onStatus(st: DocState, s: KernelStatus): void {
    if (this.disposed || this.docs.get(st.doc.linkId) !== st) return;
    if (s === 'restarting' || s === 'autorestarting') {
      st.restartAt = Date.now();
      st.trail = [];
      st.rechecks = 0;
    }
    if ((st.restarting || s === 'restarting' || s === 'autorestarting') && st.trail.length < 40) st.trail.push(`${s}@${Date.now() - st.restartAt}`);
    switch (s) {
      case 'restarting':
      case 'autorestarting':
        // A new process: the bridge must inject its agent again.
        this.newEpoch(st);
        st.restarting = true;
        st.injectedAt = undefined;
        st.dormant = false;
        clearTimeout(st.dormantTimer);
        clearTimeout(st.idleTimer);
        this.d.onRestarting?.(st.doc.linkId, Date.now());
        this.d.logger.info(`Jupyter: kernel restarting (${st.doc.linkId})`);
        // A watchdog for the log only: no idle state at all after the restart.
        clearTimeout(st.dormantTimer);
        st.dormantTimer = setTimeout(() => {
          if (st.restarting && !this.disposed) this.d.logger.info(`Jupyter: no idle state ${RESTART_SETTLE_MS / 1000 + 5} s after the restart (${st.kernel?.status}; ${st.trail.join(' ')}); the agent is injected at the next cell (${st.doc.linkId})`);
        }, RESTART_SETTLE_MS + 5000);
        return;
      case 'idle':
        if (!st.restarting) return;
        this.armRestartTimer(st, 0);
        return;
      case 'busy':
        clearTimeout(st.idleTimer); // the start-up code of the Jupyter extension: wait for the next idle state
        return;
      case 'dead':
      case 'terminating':
        this.forget(st.doc.linkId);
        return;
      default:
        return;
    }
  }

  /**
   * After a restart: inject when the kernel stayed idle for RESTART_IDLE_MS. When the timer finds the
   * kernel not idle (its own start-up code), it looks again and does not wait for a different status event,
   * for up to RESTART_SETTLE_MS. A cell that runs during this time injects immediately.
   */
  private armRestartTimer(st: DocState, tries: number): void {
    clearTimeout(st.idleTimer);
    st.idleTimer = setTimeout(() => {
      if (this.disposed || !st.restarting) return;
      if (st.kernel?.status !== 'idle') {
        st.rechecks++;
        if ((tries + 1) * RESTART_IDLE_MS < RESTART_SETTLE_MS) this.armRestartTimer(st, tries + 1);
        else this.d.logger.info(`Jupyter: the kernel did not settle after its restart (${st.kernel?.status}; ${st.trail.join(' ')}); the agent is injected at the next cell (${st.doc.linkId})`);
        return;
      }
      st.restarting = false;
      void this.ensureAgent(st.doc, 'restart');
    }, RESTART_IDLE_MS);
  }

  private async inject(st: DocState, kernel: JupyterKernel, code: string, reason: InjectReason): Promise<boolean> {
    const linkId = st.doc.linkId;
    const epoch = st.epoch;
    const t0 = Date.now();
    const cts = this.d.newCancelSource();
    const kill = setTimeout(() => cts.cancel(), INJECT_TIMEOUT_MS);
    const slow = setTimeout(() => this.d.onSlowInject?.(linkId, SLOW_INJECT_MS), SLOW_INJECT_MS);
    let ok = true;
    let error: string | undefined;
    let outputs = 0;
    try {
      for await (const o of kernel.executeCode(code, cts.token)) {
        outputs += o.items?.length ?? 0;
        if (this.d.logger.debug) {
          for (const it of o.items ?? []) this.d.logger.debug(`Jupyter: injection output (${it.mime}): ${new TextDecoder().decode(it.data).slice(0, 300)}`);
        }
      }
    } catch (e) {
      ok = false;
      error = (e as Error)?.message ?? String(e);
      if (isAccessDenied(e)) {
        this.denied = true;
        this.d.logger.warn('Jupyter: Env vieweR was not given access to Jupyter kernels, so notebook variables are off. "Jupyter: Manage Access To Jupyter Kernels" changes that.');
        this.d.onAccessDenied?.();
      } else this.d.logger.warn(`Jupyter: injecting the agent into ${linkId} failed: ${error}`);
    } finally {
      clearTimeout(kill);
      clearTimeout(slow);
      cts.dispose();
    }
    const ms = Date.now() - t0;
    const rec: InjectRecord = { linkId, language: kernel.language, reason, ms, ok, at: t0 };
    if (error) rec.error = error;
    this.injections.push(rec);
    if (this.injections.length > 200) this.injections.shift();
    this.d.onInjected?.(rec);
    if (!ok) return false;
    this.d.logger.info(`Jupyter: injected the agent into ${linkId} (${kernel.language}, ${reason}, ${ms} ms${outputs ? `, ${outputs} outputs` : ''}${reason === 'restart' ? `; ${st.trail.join(' ')}; rechecks ${st.rechecks}` : ''})`);
    if (st.epoch !== epoch) return false; // the kernel restarted, changed or ended in the meantime
    st.injectedAt = Date.now();
    clearTimeout(st.dormantTimer);
    st.dormantTimer = setTimeout(() => {
      if (this.disposed || this.d.hasSession(st.doc.linkId) || st.injectedAt === undefined) return;
      st.dormant = true;
      const julia = kernel.language.toLowerCase() === 'julia' ? '; for Julia, also no precompiled agent for the Julia version of the kernel (see the agent log)' : '';
      this.d.logger.info(`Jupyter: no agent connected from ${linkId} after the injection (no VARPANE_* in the kernel: a remote kernel, or envViewer.nativeRepl.injectProcessEnv off${julia}); Attach retries`);
    }, AGENT_WAIT_MS);
    return true;
  }

  /** The document closed, or its kernel stopped. */
  forget(linkId: string): void {
    const st = this.docs.get(linkId);
    if (!st) return;
    this.newEpoch(st);
    st.statusSub?.dispose();
    clearTimeout(st.idleTimer);
    clearTimeout(st.dormantTimer);
    this.docs.delete(linkId);
  }

  /** The documents that the bridge knows. */
  linkIds(): string[] {
    return [...this.docs.keys()];
  }

  /** A notebook got a new name: its state moves to the new link. */
  rename(oldLinkId: string, doc: BridgeDoc): void {
    const st = this.docs.get(oldLinkId);
    if (!st) return;
    this.docs.delete(oldLinkId);
    st.doc = doc;
    this.docs.set(doc.linkId, st);
  }

  /** The state of a document in the bridge (for tests). */
  status(linkId: string): { watched: boolean; restarting: boolean; injected: boolean; dormant: boolean; inflight: boolean } | undefined {
    const st = this.docs.get(linkId);
    return st && { watched: !!st.kernel, restarting: st.restarting, injected: st.injectedAt !== undefined, dormant: st.dormant, inflight: !!st.inflight };
  }

  dispose(): void {
    this.disposed = true;
    for (const id of [...this.docs.keys()]) this.forget(id);
  }
}
