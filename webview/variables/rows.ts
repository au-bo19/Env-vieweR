/**
 * The model of the Variables pane, without DOM: the variables of the session in four groups, the expanded
 * nodes with their loaded children, and the flat row list that the virtual list draws.
 *
 * The differences update the maps and increase a version for each changed key. Thus the list draws again only
 * the rows whose content changed. The model calculates the row order again only when names are added or removed,
 * or when a node is expanded or collapsed. Node tests examine it (test/variables/rows.test.ts).
 */
import type { Path, VarInfo } from '../../protocol/types.ts';

export type GroupId = 'data' | 'values' | 'collections' | 'functions';
export const GROUPS: { id: GroupId; label: string }[] = [
  { id: 'data', label: 'Data' },
  { id: 'values', label: 'Values' },
  { id: 'collections', label: 'Collections' },
  { id: 'functions', label: 'Functions and Modules' },
];

/** Data: tables, arrays with 2 or more dimensions, lazy frames. Values: scalars, strings, 1-D arrays. */
export function groupOf(v: VarInfo): GroupId {
  switch (v.kind) {
    case 'table':
    case 'lazy':
      return 'data';
    case 'array':
      return (v.shape?.length ?? 1) >= 2 ? 'data' : 'values';
    case 'scalar':
    case 'string':
      return 'values';
    case 'function':
    case 'module':
      return 'functions';
    default:
      return 'collections';
  }
}

export const pathKey = (p: Path): string => JSON.stringify(p);

/** The minimum width of the Value column. The pane hides Size, then Type, to make space for it. */
export const MIN_VALUE_W = 80;
/** The minimum width of Name. */
export const MIN_NAME_W = 60;
/** The horizontal padding of the row (8 + 4) and the column of the table button (20). */
export const FIXED_W = 32;

/** The widths of the columns in a pane of `width` px. `null` marks a hidden column. */
export interface ColumnLayout {
  name: number;
  type: number | null;
  size: number | null;
}

/**
 * Fits the column widths of the user (Name, Type, Size) into the pane, so that Value stays visible. When
 * they do not fit, the function hides Size first, then Type. A narrow pane shows Name and Value, as the
 * list view of RStudio does. If Name alone is still too wide, it becomes narrower (down to MIN_NAME_W, and never
 * wider than the width that the user set). The widths that the user set stay, and they come back when the pane
 * becomes wider. `width` 0 (no layout yet) changes nothing.
 */
export function columnLayout(width: number, widths: readonly [number, number, number]): ColumnLayout {
  const [name, type, size] = widths;
  if (!(width > 0)) return { name, type, size };
  const room = width - FIXED_W - MIN_VALUE_W;
  const showSize = name + type + size <= room;
  const showType = name + type + (showSize ? size : 0) <= room;
  return {
    name: Math.min(name, Math.max(MIN_NAME_W, room)),
    type: showType ? type : null,
    size: showSize ? size : null,
  };
}

export type RowType = 'group' | 'var' | 'more' | 'loading' | 'error' | 'empty';

export interface Row {
  /** A stable identity: the group ID, a path key, or a path key and a suffix for more rows. */
  key: string;
  type: RowType;
  depth: number;
  /** Increases when the content of this row changes. */
  version: number;
  group?: GroupId;
  info?: VarInfo;
  expanded?: boolean;
  /** group: the number of variables. more: the number of children loaded at this time. */
  count?: number;
  text?: string;
  /** more, loading, error: the path key of the parent. */
  parent?: string;
  /** error: a defect in Env vieweR. A click on the row shows the agent logs. */
  logs?: boolean;
}

export interface ChildrenState {
  items: VarInfo[];
  total: number | null;
  loading: boolean;
  error?: string;
  errorLogs?: boolean;
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export class VarTree {
  readonly vars = new Map<string, VarInfo>();
  readonly children = new Map<string, ChildrenState>();
  readonly expanded = new Set<string>();
  readonly collapsedGroups = new Set<GroupId>(['functions']);
  private readonly versions = new Map<string, number>();
  private cache: Row[] | null = null;
  /** The cached rows by key, so that a content change updates its row without a new row order. */
  private cacheByKey = new Map<string, Row>();
  /** The keys whose content changed after the last call to takeChanged(). */
  private changed = new Set<string>();

  private bump(key: string, info?: VarInfo): void {
    const v = (this.versions.get(key) ?? 0) + 1;
    this.versions.set(key, v);
    this.changed.add(key);
    const row = this.cache ? this.cacheByKey.get(key) : undefined;
    if (row) {
      row.version = v;
      if (info) row.info = info;
    }
  }

  private version(key: string): number {
    return this.versions.get(key) ?? 0;
  }

  /** The keys (rows) whose content changed, for a partial draw. Clears the set. */
  takeChanged(): Set<string> {
    const c = this.changed;
    this.changed = new Set();
    return c;
  }

  /** True when the row order must be made again (the structure changed). */
  get structureDirty(): boolean {
    return this.cache === null;
  }

  clear(): void {
    this.vars.clear();
    this.children.clear();
    this.cache = null;
  }

  /** Applies a list exactly as the registry did: a full list or the differences. Returns the changed names. */
  applyVars(full: boolean, changed: VarInfo[], removed: string[]): string[] {
    const out: string[] = [];
    let counts = false; // the count of a group changed: its header row must be drawn again
    if (full) {
      const next = new Set(changed.map((v) => v.name));
      for (const name of [...this.vars.keys()]) {
        if (!next.has(name)) {
          this.vars.delete(name);
          this.cache = null;
          counts = true;
          out.push(name);
        }
      }
    }
    for (const name of removed) {
      if (this.vars.delete(name)) {
        this.cache = null;
        counts = true;
        out.push(name);
      }
    }
    for (const v of changed) {
      const prev = this.vars.get(v.name);
      if (prev && sameInfo(prev, v)) continue;
      if (!prev || groupOf(prev) !== groupOf(v)) counts = true;
      if (!prev || groupOf(prev) !== groupOf(v) || prev.has_children !== v.has_children) this.cache = null;
      this.vars.set(v.name, v);
      this.bump(pathKey(v.path), v);
      out.push(v.name);
    }
    if (counts) for (const g of GROUPS) this.bump(g.id);
    // The model removes the expanded nodes whose root is gone.
    for (const k of [...this.expanded]) {
      const root = rootName(k);
      if (root !== null && !this.vars.has(root)) {
        this.expanded.delete(k);
        this.children.delete(k);
      }
    }
    return out;
  }

  toggleGroup(g: GroupId): void {
    if (this.collapsedGroups.has(g)) this.collapsedGroups.delete(g);
    else this.collapsedGroups.add(g);
    this.cache = null;
    this.bump(g);
  }

  /**
   * Expands or collapses a node. Returns true when the pane must get its children: at each expand. The pane
   * does not get the children of a collapsed node again when its value changes, so its old children can be out
   * of date. An error also gets a new try in this way. The old children stay on the screen, marked as loading,
   * until the reply comes.
   */
  toggle(key: string): boolean {
    this.cache = null;
    this.bump(key);
    if (this.expanded.has(key)) {
      this.expanded.delete(key);
      return false;
    }
    this.expanded.add(key);
    const c = this.children.get(key);
    if (!c) this.children.set(key, { items: [], total: null, loading: true });
    else {
      c.loading = true;
      delete c.error;
    }
    return true;
  }

  /**
   * A page of children arrived (offset 0 replaces the loaded children). Only the rows whose content changed get a
   * new version, and the row order stays when it is the same. Returns false when nothing changed.
   */
  setChildren(key: string, offset: number, items: VarInfo[], total: number | null): boolean {
    const c = this.children.get(key);
    const old = c?.items ?? [];
    const next = offset === 0 ? items : old.slice(0, offset).concat(items);
    const oldKeys = old.map((v) => pathKey(v.path));
    const gone = new Map(old.map((v, i) => [oldKeys[i]!, v]));
    const count = !c || c.total !== total || old.length !== next.length;
    let order = count || c.loading || c.error !== undefined;
    let content = false;
    for (const [i, v] of next.entries()) {
      const k = pathKey(v.path);
      const prev = gone.get(k);
      gone.delete(k);
      if (oldKeys[i] !== k) order = true;
      if (prev && prev.name === v.name && sameInfo(prev, v)) continue;
      if (!prev || prev.has_children !== v.has_children) order = true;
      this.bump(k, v);
      content = true;
    }
    if (gone.size) this.forget((JSON.parse(key) as Path).length + 1, gone);
    this.children.set(key, { items: next, total, loading: false });
    if (count) this.bump(key); // the text of the "more" row
    if (order) this.cache = null;
    return order || content;
  }

  /** Removes the expanded nodes at and below children that do not exist any more. `depth`: the path length of these children. */
  private forget(depth: number, gone: ReadonlyMap<string, unknown>): void {
    for (const k of new Set([...this.expanded, ...this.children.keys()])) {
      const path = JSON.parse(k) as Path;
      if (path.length < depth || !gone.has(pathKey(path.slice(0, depth)))) continue;
      this.expanded.delete(k);
      this.children.delete(k);
    }
  }

  setChildrenLoading(key: string): void {
    const c = this.children.get(key) ?? { items: [], total: null, loading: true };
    c.loading = true;
    this.children.set(key, c);
    this.cache = null;
  }

  /** `logs`: the sentence points to the logs (webview/shared/errorText.ts). */
  setChildrenError(key: string, message: string, logs = false): void {
    const c = this.children.get(key) ?? { items: [], total: null, loading: false };
    c.loading = false;
    if (c.error !== message) this.bump(key); // the error row has the version of its node
    c.error = message;
    c.errorLogs = logs;
    this.children.set(key, c);
    this.cache = null;
  }

  /** The expanded keys to get again after a new generation: the keys whose root still exists. */
  expandedToRefresh(): string[] {
    return [...this.expanded].filter((k) => {
      const root = rootName(k);
      return root !== null && this.vars.has(root);
    });
  }

  /** The keys of the expanded nodes that have rows (not in a collapsed parent or group), parents first. */
  shownExpanded(): Set<string> {
    return new Set(this.rows().filter((r) => r.type === 'var' && r.expanded).map((r) => r.key));
  }

  /** The flat rows (cached until the structure changes). */
  rows(): Row[] {
    if (this.cache) return this.cache;
    const out: Row[] = [];
    const byGroup = new Map<GroupId, VarInfo[]>(GROUPS.map((g) => [g.id, []]));
    for (const v of this.vars.values()) byGroup.get(groupOf(v))!.push(v);
    for (const g of GROUPS) {
      const list = byGroup.get(g.id)!;
      if (list.length === 0) continue;
      list.sort((a, b) => collator.compare(a.name, b.name));
      const collapsed = this.collapsedGroups.has(g.id);
      out.push({ key: g.id, type: 'group', depth: 0, version: this.version(g.id), group: g.id, expanded: !collapsed, count: list.length, text: g.label });
      if (collapsed) continue;
      for (const v of list) this.pushVar(out, v, 0);
    }
    this.cache = out;
    this.cacheByKey = new Map(out.map((r) => [r.key, r]));
    return out;
  }

  private pushVar(out: Row[], v: VarInfo, depth: number): void {
    const key = pathKey(v.path);
    const expanded = v.has_children && this.expanded.has(key);
    out.push({ key, type: 'var', depth, version: this.version(key), info: v, expanded });
    if (!expanded || depth > 30) return;
    const c = this.children.get(key);
    if (!c) return;
    for (const child of c.items) this.pushVar(out, child, depth + 1);
    if (c.loading) out.push({ key: key + '#loading', type: 'loading', depth: depth + 1, version: 0, parent: key, text: 'Loading…' });
    else if (c.error) out.push({ key: key + '#error', type: 'error', depth: depth + 1, version: this.version(key), parent: key, text: c.error, ...(c.errorLogs ? { logs: true } : {}) });
    else if (c.total !== null && c.items.length < c.total) {
      out.push({ key: key + '#more', type: 'more', depth: depth + 1, version: this.version(key), parent: key, count: c.items.length,
        text: `Show ${Math.min(100, c.total - c.items.length)} more (${c.items.length.toLocaleString('en-US')} of ${c.total.toLocaleString('en-US')})` });
    } else if (c.items.length === 0) out.push({ key: key + '#empty', type: 'empty', depth: depth + 1, version: 0, parent: key, text: 'Empty' });
  }
}

function rootName(key: string): string | null {
  try {
    const p = JSON.parse(key) as Path;
    const first = p[0];
    return first && 'name' in first ? first.name : null;
  } catch {
    return null;
  }
}

function sameInfo(a: VarInfo, b: VarInfo): boolean {
  return a.summary === b.summary && a.type_name === b.type_name && a.kind === b.kind && a.size_bytes === b.size_bytes
    && a.has_children === b.has_children && a.viewable === b.viewable && a.size_is_lower_bound === b.size_is_lower_bound
    && (a.shape ?? []).join() === (b.shape ?? []).join();
}

// ---- formatting ---------------------------------------------------------------------------------

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/** "512 B", "1.2 KB", "34 MB". "≥ " for minimum values. "" when the size is unknown. */
export function formatSize(v: VarInfo): string {
  if (v.size_bytes === undefined) return '';
  let n = v.size_bytes;
  let u = 0;
  while (n >= 1024 && u < UNITS.length - 1) {
    n /= 1024;
    u++;
  }
  const num = u === 0 ? String(n) : n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2);
  return `${v.size_is_lower_bound ? '≥ ' : ''}${num} ${UNITS[u]}`;
}

/** "ran 2 min ago", from Date.now() values. */
export function formatAgo(then: number | undefined, now: number): string {
  if (!then) return '';
  const s = Math.max(0, Math.round((now - then) / 1000));
  if (s < 10) return 'ran just now';
  if (s < 60) return `ran ${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `ran ${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `ran ${h} h ago`;
  return `ran ${Math.round(h / 24)} days ago`;
}
