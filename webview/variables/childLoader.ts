/**
 * Gets the children of the expanded nodes, without DOM: what to get, in which order, and when to put it in the
 * tree. Node tests examine it (test/variables/childLoader.test.ts).
 *
 * The extension sends a `vars` message after each command, also when no variable changed: the agent compares only
 * the type, summary, shape and size of a variable, so it does not see `obj.n = 2`. Thus each `vars` message makes
 * all expanded nodes stale, and the loader gets the nodes that the tree shows again:
 * - One request at a time (the agent does one at a time too). A click of the user goes before the refresh.
 * - Parents before their children. Thus a node that does not exist any more is not requested.
 * - The new children replace the old ones when all loaded pages are there, so the rows do not flicker.
 * - A `vars` message during a request makes its reply old: the loader discards the reply and starts again.
 * - After BUSY or no reply, the refresh stops until the next `vars` message, which comes when the command ends.
 * - Nodes in a collapsed parent or group stay stale. The loader gets them when they show again.
 */
import type { ErrorCode, Path, VarInfo } from '../../protocol/types.ts';
import { CHILDREN_NO_ANSWER, errorText } from '../shared/errorText.ts';
import { CHILDREN_PAGE } from '../shared/varsMessages.ts';
import type { VarTree } from './rows.ts';

/** A children request without a reply after this time failed. */
export const CHILDREN_TIMEOUT_MS = 10_000;

export interface ChildLoaderDeps {
  /** The tree on the screen (a different session has a different tree). */
  tree(): VarTree;
  /** False while the pane does not show the tree (no session, or search results). */
  shown(): boolean;
  send(req: number, path: Path, offset: number): void;
  /** Rows changed: draw. */
  draw(): void;
  now(): number;
  log(text: string, level: 'debug' | 'warn'): void;
}

interface Job {
  req: number;
  key: string;
  /** The children until now. They go into the tree when all pages are there. */
  items: VarInfo[];
  /** When the request for the current page went out. */
  at: number;
  /** A `vars` message came after the request. */
  outdated: boolean;
}

export class ChildLoader {
  private readonly d: ChildLoaderDeps;
  private nextReq = 1;
  private job: Job | null = null;
  /** The expanded nodes whose children can be old. */
  private stale = new Set<string>();
  /** The stale nodes of variables that did change: their old children must not stay on the screen as current. */
  private changed = new Set<string>();
  /** The nodes that the user expanded, or whose next page the user wants. */
  private readonly clicked = new Set<string>();
  /** The number of children that the user wants, for a node with a "more" request. */
  private readonly wanted = new Map<string, number>();
  private paused = false;

  constructor(d: ChildLoaderDeps) {
    this.d = d;
  }

  /** A different session is on the screen. */
  reset(): void {
    this.job = null;
    this.stale.clear();
    this.changed.clear();
    this.clicked.clear();
    this.wanted.clear();
    this.paused = false;
  }

  /** The user expanded the node. */
  expand(key: string): void {
    this.stale.add(key);
    this.clicked.add(key);
    this.pump();
  }

  /** The user wants the next page of the node. */
  more(key: string): void {
    const c = this.d.tree().children.get(key);
    if (!c || c.loading) return;
    this.d.tree().setChildrenLoading(key);
    this.wanted.set(key, c.items.length + CHILDREN_PAGE);
    this.clicked.add(key);
    this.pump();
  }

  /** The tree applied a `vars` message. Returns true when expanded nodes of changed variables wait for their children. */
  refresh(changedNames: string[]): boolean {
    const names = new Set(changedNames);
    this.stale = new Set(this.d.tree().expandedToRefresh());
    this.changed = new Set([...this.stale].filter((key) => {
      const root = (JSON.parse(key) as Path)[0]!;
      return this.changed.has(key) || ('name' in root && names.has(root.name));
    }));
    if (this.job) this.job.outdated = true;
    this.paused = false;
    this.pump();
    return this.changed.size > 0;
  }

  /** The refresh takes a noticeable time: the nodes of changed variables show as loading. */
  showLoading(): void {
    const tree = this.d.tree();
    let any = false;
    for (const key of this.changed) {
      if (!tree.expanded.has(key) || tree.children.get(key)?.loading) continue;
      tree.setChildrenLoading(key);
      any = true;
    }
    if (any) this.d.draw();
  }

  /** Sends the next request, if there is one. Call it also when more of the tree shows. */
  pump(): void {
    if (this.job || (!this.clicked.size && (this.paused || !this.stale.size)) || !this.d.shown()) return;
    const tree = this.d.tree();
    const visible = tree.shownExpanded();
    for (const key of this.clicked) if (!visible.has(key)) this.clicked.delete(key); // collapsed again: it stays stale
    let key: string | undefined = [...this.clicked][0];
    if (key === undefined && !this.paused) key = [...visible].find((k) => this.stale.has(k));
    if (key === undefined) return;
    // A "more" request for a node that is not stale continues after the loaded children.
    const items = this.stale.has(key) ? [] : [...(tree.children.get(key)?.items ?? [])];
    this.job = { req: 0, key, items, at: 0, outdated: false };
    this.request(this.job);
  }

  private request(job: Job): void {
    job.req = this.nextReq++;
    job.at = this.d.now();
    this.d.log(`getChildren ${job.req} ${job.key} offset ${job.items.length}`, 'debug');
    this.d.send(job.req, JSON.parse(job.key) as Path, job.items.length);
  }

  children(req: number, items: VarInfo[], total: number | null): void {
    const job = this.take(req);
    if (!job) return;
    job.items.push(...items);
    const tree = this.d.tree();
    const need = Math.max(this.wanted.get(job.key) ?? 0, tree.children.get(job.key)?.items.length ?? 0);
    if (items.length > 0 && job.items.length < need && (total === null || job.items.length < total)) {
      this.job = job;
      this.request(job);
      return;
    }
    this.done(job.key);
    if (tree.setChildren(job.key, 0, job.items, total)) this.d.draw();
    this.pump();
  }

  error(req: number, code: ErrorCode, message: string): void {
    const job = this.take(req);
    if (!job) return;
    const t = errorText('children', code, message);
    if (code === 'BUSY') this.stop(job.key, t.text, this.clicked.has(job.key));
    else if (code === 'DISCONNECTED') this.stopAll(t.text);
    else {
      this.done(job.key);
      this.d.tree().setChildrenError(job.key, t.text, t.logs);
      this.d.draw();
    }
    this.pump();
  }

  /** Call it at intervals: a request without a reply must not block the next requests. */
  expire(): void {
    const job = this.job;
    if (!job || this.d.now() - job.at < CHILDREN_TIMEOUT_MS) return;
    this.d.log(`getChildren ${job.req} ${job.key}: no answer after ${CHILDREN_TIMEOUT_MS} ms`, 'warn');
    if (this.take(job.req)) this.stopAll(CHILDREN_NO_ANSWER);
  }

  /** The job of this reply, or undefined for a reply that does not count. The next request can then go out. */
  private take(req: number): Job | undefined {
    const job = this.job;
    if (!job || job.req !== req) return undefined;
    this.job = null;
    if (!job.outdated) return job;
    this.pump();
    return undefined;
  }

  private done(key: string): void {
    this.stale.delete(key);
    this.changed.delete(key);
    this.clicked.delete(key);
    this.wanted.delete(key);
  }

  /**
   * The session runs code: the node stays stale until the next `vars` message, which comes when the code ends.
   * A click shows the reason. Without a click, the node keeps its old children, or shows as loading.
   */
  private stop(key: string, text: string, show: boolean): void {
    this.clicked.delete(key);
    this.wanted.delete(key);
    this.stale.add(key);
    this.paused = true;
    if (!show) return;
    this.changed.delete(key);
    this.d.tree().setChildrenError(key, text);
    this.d.draw();
  }

  /** The session does not answer: each node that waits for children shows the reason (the others keep their children). */
  private stopAll(text: string): void {
    const children = this.d.tree().children;
    for (const key of new Set([...this.clicked, ...this.stale])) {
      this.stop(key, text, this.clicked.has(key) || this.changed.has(key) || !!children.get(key)?.loading);
    }
  }
}
