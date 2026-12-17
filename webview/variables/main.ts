/**
 * The Variables pane webview (side bar): the session header (picker, pin), the search field, the column
 * headers, and a virtual list. esbuild bundles it to dist/webview/variables.js. Plain TypeScript, no framework.
 *
 * The virtual list keeps a pool of row elements with absolute positions: one for each visible row, and some
 * more above and below. The list writes a row element again only when the row that it shows (key) or the
 * content of that row (version) changed. Thus the differences after a command touch only the changed rows.
 *
 * Search: while the field contains text, the results replace the tree. Down moves into the results, Up from
 * the first result goes back, Enter shows that session and the variable, and Escape clears the field.
 * Ctrl+F puts the focus on the field.
 */
import type { Path, VarInfo } from '../../protocol/types.ts';
import type { FromPane, PaneSessionState, PaneSnapshot, SearchHit, SessionSummary, ToPane } from '../shared/varsMessages.ts';
import { CHILDREN_NO_ANSWER, errorText } from '../shared/errorText.ts';
import { columnLayout, formatAgo, formatSize, groupOf, pathKey, VarTree, type ColumnLayout, type GroupId, type Row } from './rows.ts';

type Unstamped = FromPane extends infer T ? (T extends unknown ? Omit<T, 'epoch'> : never) : never;

const vscode = acquireVsCodeApi();
const epoch = 1 + Math.floor(Math.random() * 0x7ffffffe);
const send = (m: Unstamped) => vscode.postMessage({ ...m, epoch });
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const log = (text: string, level: 'debug' | 'info' | 'warn' | 'error' = 'info') => send({ kind: 'log', level, text });

const ROW_H = 22;
const OVERSCAN = 8;

interface Saved {
  sessionId: string | null;
  expanded: string[];
  collapsed: GroupId[];
  scrollTop: number;
  widths: [number, number, number];
  selected: string | null;
}

const saved = (vscode.getState() as Saved | undefined) ?? null;

// ---- state ------------------------------------------------------------------------------------------

let tree = new VarTree();
let sessions: SessionSummary[] = [];
let current: string | null = null;
let selected: string | null = saved?.selected ?? null;
let widths: [number, number, number] = saved?.widths ?? [150, 110, 70];
let pendingRestore: Saved | null = saved;
let nextReq = 1;
const pending = new Map<number, { key: string; offset: number; at: number }>();
let lastRenderMs = 0;
let lastUpdatedRows = 0;
/** The row elements that the draw for the last `vars` message wrote again. */
let lastVarsUpdatedRows = -1;
let varsPending = false;
let pinned = false;
let notice = '';
let sessionsSeq = 0;
let sessionsAppliedAt = 0;
const sessionsApplied: [number, number][] = [];
/** Search: the query of the field, the latest request, and the results on the screen. */
let searchReq = 0;
let searchQuery = '';
let hits: SearchHit[] = [];
let hitsTotal = 0;
let hitIndex = -1;
/** A variable to select when the list of the current session contains it (Enter on a search result). */
let pendingReveal: { sessionId: string; name: string } | null = null;

if (saved) {
  for (const g of ['data', 'values', 'collections', 'functions'] as GroupId[]) {
    if (saved.collapsed.includes(g) !== tree.collapsedGroups.has(g)) tree.toggleGroup(g);
  }
}

// ---- elements ---------------------------------------------------------------------------------------

const root = $('root');
const picker = $<HTMLSelectElement>('session');
const dot = $('state-dot');
const ago = $('ago');
const empty = $('empty');
const emptyText = $('empty-text');
const attachLink = $('attach');
const noticeEl = $('notice');
const list = $('list');
const spacer = $('spacer');
const header = $('colhead');
const pinBtn = $<HTMLButtonElement>('pin');
const searchBox = $<HTMLInputElement>('search');
const hitsEl = $('hits');

/** The current column layout (a narrow pane hides Size and Type. Refer to columnLayout). */
let layout: ColumnLayout = columnLayout(0, widths);

function applyWidths(): void {
  layout = columnLayout(root.clientWidth, widths);
  const cols = [`${layout.name}px`];
  if (layout.type !== null) cols.push(`${layout.type}px`);
  if (layout.size !== null) cols.push(`${layout.size}px`);
  cols.push('minmax(0, 1fr)', '20px');
  root.style.setProperty('--cols', cols.join(' '));
  root.classList.toggle('no-type', layout.type === null);
  root.classList.toggle('no-size', layout.size === null);
}
applyWidths();
new ResizeObserver(() => applyWidths()).observe(root);

// Column widths: drag the handle at the right edge of Name, Type and Size.
for (const [i, h] of [...header.querySelectorAll<HTMLElement>('.rz')].entries()) {
  h.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const start = e.clientX;
    const w0 = widths[i]!;
    h.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      widths[i] = Math.max(40, Math.min(600, w0 + ev.clientX - start));
      applyWidths();
    };
    const up = () => {
      h.removeEventListener('pointermove', move);
      h.removeEventListener('pointerup', up);
      persist();
    };
    h.addEventListener('pointermove', move);
    h.addEventListener('pointerup', up);
  });
}

// ---- virtual list -----------------------------------------------------------------------------------

interface Slot {
  el: HTMLDivElement;
  key: string;
  version: number;
  index: number;
}
const pool: Slot[] = [];

function makeSlot(): Slot {
  const el = document.createElement('div');
  el.className = 'row';
  el.setAttribute('role', 'treeitem');
  el.innerHTML = '<span class="c name"><span class="tw"></span><span class="nm"></span></span><span class="c type"></span><span class="c size"></span><span class="c val"></span><button class="open" title="Open in table viewer" tabindex="-1">⊞</button>';
  list.appendChild(el);
  return { el, key: '', version: -1, index: -1 };
}

function fill(slot: Slot, row: Row, index: number): void {
  const el = slot.el;
  const [nameCell, typeCell, sizeCell, valCell] = [...el.children] as HTMLElement[];
  const tw = nameCell!.firstElementChild as HTMLElement;
  const nm = nameCell!.lastElementChild as HTMLElement;
  el.className = `row ${row.type}`;
  el.style.setProperty('--depth', String(row.depth));
  el.setAttribute('aria-level', String(row.depth + 1));
  el.dataset.key = row.key;
  tw.textContent = '';
  typeCell!.textContent = '';
  sizeCell!.textContent = '';
  valCell!.textContent = '';
  el.title = '';
  el.removeAttribute('aria-expanded');
  if (row.type === 'group') {
    tw.textContent = row.expanded ? '▾' : '▸';
    nm.textContent = `${row.text} (${row.count})`;
    el.setAttribute('aria-expanded', String(!!row.expanded));
  } else if (row.type === 'var') {
    const v = row.info!;
    if (v.has_children) {
      tw.textContent = row.expanded ? '▾' : '▸';
      el.setAttribute('aria-expanded', String(!!row.expanded));
    }
    nm.textContent = v.name;
    typeCell!.textContent = v.type_name;
    const size = formatSize(v);
    sizeCell!.textContent = size;
    valCell!.textContent = v.summary;
    // The tooltip also contains Type and Size, which a narrow pane hides.
    el.title = `${v.name}: ${v.type_name}${v.shape ? ` [${v.shape.join(' × ')}]` : ''}${size ? ` · ${size}` : ''}\n${v.summary}`;
    if (v.viewable) el.classList.add('viewable');
    if (v.kind === 'lazy') el.classList.add('lazy');
  } else {
    nm.textContent = row.text ?? '';
    if (row.logs) {
      el.classList.add('logs');
      el.title = 'Click to show the agent logs';
    }
  }
  if (row.key === selected) el.classList.add('selected');
  slot.key = row.key;
  slot.version = row.version;
  slot.index = index;
}

let frame = 0;
function scheduleRender(): void {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    render();
  });
}

function render(): void {
  const t0 = performance.now();
  const rows = tree.rows();
  tree.takeChanged(); // the row versions carry the same information
  spacer.style.height = `${rows.length * ROW_H}px`;
  const viewH = list.clientHeight || 400;
  const first = Math.max(0, Math.floor(list.scrollTop / ROW_H) - OVERSCAN);
  const last = Math.min(rows.length, Math.ceil((list.scrollTop + viewH) / ROW_H) + OVERSCAN);
  const need = last - first;
  while (pool.length < need) pool.push(makeSlot());
  // Use again the slot that already shows a key when possible, so that the list does not write unchanged rows again.
  const byKey = new Map<string, Slot>();
  for (const s of pool) if (s.key) byKey.set(s.key, s);
  const used = new Set<Slot>();
  const assign: (Slot | null)[] = new Array(need).fill(null);
  for (let i = 0; i < need; i++) {
    const s = byKey.get(rows[first + i]!.key);
    if (s && !used.has(s)) {
      assign[i] = s;
      used.add(s);
    }
  }
  const free = pool.filter((s) => !used.has(s));
  let updated = 0;
  for (let i = 0; i < need; i++) {
    const row = rows[first + i]!;
    let s = assign[i];
    if (!s) {
      s = free.pop()!;
      fill(s, row, first + i);
      updated++;
    } else if (s.version !== row.version) {
      fill(s, row, first + i);
      updated++;
    }
    s.index = first + i;
    s.el.style.transform = `translateY(${(first + i) * ROW_H}px)`;
    s.el.style.display = '';
    s.el.classList.toggle('selected', row.key === selected);
  }
  for (const s of free) {
    s.el.style.display = 'none';
    s.key = '';
    s.version = -1;
  }
  empty.classList.toggle('show', rows.length === 0 && !searching());
  lastUpdatedRows = updated;
  if (varsPending) {
    lastVarsUpdatedRows = updated;
    varsPending = false;
  }
  lastRenderMs = performance.now() - t0;
}

list.addEventListener('scroll', () => {
  scheduleRender();
  persistSoon();
});
new ResizeObserver(() => scheduleRender()).observe(list);

// ---- interaction -------------------------------------------------------------------------------------

function rowAt(target: EventTarget | null): Row | undefined {
  const el = (target as HTMLElement | null)?.closest?.('.row') as HTMLElement | null;
  if (!el?.dataset.key) return undefined;
  return tree.rows().find((r) => r.key === el.dataset.key);
}

function toggle(row: Row): void {
  if (row.type === 'group') {
    tree.toggleGroup(row.group!);
  } else if (row.type === 'var' && row.info!.has_children) {
    if (tree.toggle(row.key)) fetchChildren(row.key, row.info!.path, 0);
  }
  persist();
  scheduleRender();
}

function open(row: Row): void {
  if (row.type === 'var' && row.info!.viewable && current) send({ kind: 'open', sessionId: current, info: row.info! });
}

function select(key: string | null): void {
  selected = key;
  scheduleRender();
  persistSoon();
}

list.addEventListener('click', (e) => {
  const row = rowAt(e.target);
  if (!row) return;
  select(row.key);
  const t = e.target as HTMLElement;
  if (t.classList.contains('open')) open(row);
  else if (row.type === 'error' && row.logs) send({ kind: 'showLogs' });
  else if (t.classList.contains('tw') || row.type === 'group' || row.type === 'more') {
    if (row.type === 'more') loadMore(row);
    else toggle(row);
  }
});
list.addEventListener('dblclick', (e) => {
  const row = rowAt(e.target);
  if (!row || row.type !== 'var') return;
  if (row.info!.viewable) open(row);
  else if (row.info!.has_children) toggle(row);
});
list.addEventListener('keydown', (e) => {
  const rows = tree.rows();
  let i = rows.findIndex((r) => r.key === selected);
  const row = rows[i];
  switch (e.key) {
    case 'ArrowDown': i = Math.min(rows.length - 1, i + 1); break;
    case 'ArrowUp': i = Math.max(0, i - 1); break;
    case 'Home': i = 0; break;
    case 'End': i = rows.length - 1; break;
    case 'ArrowRight': if (row && !row.expanded && (row.type === 'group' || row.info?.has_children)) toggle(row); e.preventDefault(); return;
    case 'ArrowLeft': if (row?.expanded) toggle(row); e.preventDefault(); return;
    case 'Enter': if (row) (row.type === 'more' ? loadMore(row) : row.info?.viewable ? open(row) : toggle(row)); e.preventDefault(); return;
    case 'c':
      if ((e.ctrlKey || e.metaKey) && row?.info) {
        send({ kind: 'copy', text: row.info.name });
        e.preventDefault();
      }
      return;
    default: return;
  }
  e.preventDefault();
  const r = rows[i];
  if (!r) return;
  select(r.key);
  const top = i * ROW_H;
  if (top < list.scrollTop) list.scrollTop = top;
  else if (top + ROW_H > list.scrollTop + list.clientHeight) list.scrollTop = top + ROW_H - list.clientHeight;
});

picker.addEventListener('change', () => {
  // A selection of a session pins it.
  if (picker.value && picker.value !== current) send({ kind: 'selectSession', sessionId: picker.value });
});

pinBtn.addEventListener('click', () => send({ kind: 'pin', pinned: !pinned }));
attachLink.addEventListener('click', (e) => {
  e.preventDefault();
  send({ kind: 'attach' });
});

// ---- search -------------------------------------------------------------------------------------------

const searching = () => searchQuery.trim().length > 0;
let searchTimer = 0;

function setSearchMode(): void {
  const on = searching();
  root.classList.toggle('searching', on);
  if (!on) {
    hits = [];
    hitsTotal = 0;
    hitIndex = -1;
    hitsEl.textContent = '';
  }
  scheduleRender();
}

function sendSearch(): void {
  searchReq++;
  send({ kind: 'search', req: searchReq, query: searchQuery });
}

searchBox.addEventListener('input', () => {
  searchQuery = searchBox.value;
  setSearchMode();
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => {
    searchTimer = 0;
    sendSearch();
  }, 40);
});
searchBox.addEventListener('focus', () => send({ kind: 'searchFocus' }));
searchBox.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    clearSearch();
    list.focus();
    e.preventDefault();
  } else if (e.key === 'ArrowDown' && hits.length) {
    selectHit(0);
    hitsEl.focus();
    e.preventDefault();
  } else if (e.key === 'Enter' && hits.length) {
    reveal(hits[Math.max(0, hitIndex)]!);
    e.preventDefault();
  }
});

function clearSearch(): void {
  if (!searching() && !searchBox.value) return;
  searchBox.value = '';
  searchQuery = '';
  setSearchMode();
  sendSearch();
}

function selectHit(i: number): void {
  hitIndex = i;
  for (const [j, el] of [...hitsEl.children].entries()) el.classList.toggle('selected', j === i);
  (hitsEl.children[i] as HTMLElement | undefined)?.scrollIntoView({ block: 'nearest' });
}

function reveal(h: SearchHit): void {
  send({ kind: 'reveal', sessionId: h.sessionId, name: h.info.name });
}

hitsEl.addEventListener('keydown', (e) => {
  switch (e.key) {
    case 'ArrowDown':
      if (hitIndex < hits.length - 1) selectHit(hitIndex + 1);
      break;
    case 'ArrowUp':
      if (hitIndex <= 0) {
        hitIndex = -1;
        selectHit(-1);
        searchBox.focus();
      } else selectHit(hitIndex - 1);
      break;
    case 'Enter':
      if (hits[hitIndex]) reveal(hits[hitIndex]!);
      break;
    case 'Escape':
      clearSearch();
      list.focus();
      break;
    default:
      return;
  }
  e.preventDefault();
});
hitsEl.addEventListener('click', (e) => {
  const el = (e.target as HTMLElement).closest?.('.hit') as HTMLElement | null;
  const i = el?.dataset.i ? Number(el.dataset.i) : -1;
  if (hits[i]) selectHit(i);
});
hitsEl.addEventListener('dblclick', (e) => {
  const el = (e.target as HTMLElement).closest?.('.hit') as HTMLElement | null;
  const i = el?.dataset.i ? Number(el.dataset.i) : -1;
  if (hits[i]) reveal(hits[i]!);
});

function renderHits(): void {
  const frag = document.createDocumentFragment();
  for (const [i, h] of hits.entries()) {
    const el = document.createElement('div');
    el.className = `hit${i === hitIndex ? ' selected' : ''}`;
    el.setAttribute('role', 'option');
    el.dataset.i = String(i);
    const v = h.info;
    const shape = v.shape ? v.shape.map((n) => n.toLocaleString('en-US')).join(' × ') : v.summary;
    const note = h.note === 'running' ? ' · running…' : h.note === 'updating' ? ' · updating…' : '';
    for (const [cls, text] of [['nm', v.name], ['ty', v.type_name], ['sh', shape], ['ses', h.sessionLabel + note]] as const) {
      const s = document.createElement('span');
      s.className = cls;
      s.textContent = text;
      el.appendChild(s);
    }
    el.title = `${v.name}: ${v.type_name} — ${h.sessionLabel}${note}\n${v.summary}`;
    frag.appendChild(el);
  }
  if (hitsTotal > hits.length) {
    const more = document.createElement('div');
    more.className = 'hit more';
    more.textContent = `${(hitsTotal - hits.length).toLocaleString('en-US')} more`;
    frag.appendChild(more);
  }
  if (hits.length === 0) {
    const none = document.createElement('div');
    none.className = 'hit none';
    none.textContent = 'No variable matches.';
    frag.appendChild(none);
  }
  hitsEl.replaceChildren(frag);
}

/** Selects the row of the variable in the tree (with its group expanded) and scrolls to it. False if the list does not contain it yet. */
function tryReveal(): boolean {
  const r = pendingReveal;
  if (!r || r.sessionId !== current) return false;
  const info = tree.vars.get(r.name);
  if (!info) return false;
  pendingReveal = null;
  const g = groupOf(info);
  if (tree.collapsedGroups.has(g)) tree.toggleGroup(g);
  const key = pathKey(info.path);
  selected = key;
  const i = tree.rows().findIndex((x) => x.key === key);
  if (i >= 0) {
    const top = i * ROW_H;
    if (top < list.scrollTop || top + ROW_H > list.scrollTop + list.clientHeight) list.scrollTop = Math.max(0, top - ROW_H * 2);
  }
  render();
  list.focus();
  persistSoon();
  return true;
}

window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f') {
    searchBox.focus();
    searchBox.select();
    e.preventDefault();
  }
});

// ---- children ---------------------------------------------------------------------------------------

const MAX_INFLIGHT = 4;
/**
 * A children request without a reply after this time becomes an error row and frees its slot. (A check by
 * hand found that an expanded tuple kept its old children after it got a new value. Nobody could cause this
 * again, so the pane now shows the failure.)
 */
const CHILDREN_TIMEOUT_MS = 10_000;
const queue: { key: string; path: Path; offset: number }[] = [];

function fetchChildren(key: string, path: Path, offset: number): void {
  queue.push({ key, path, offset });
  pump();
}

function pump(): void {
  while (pending.size < MAX_INFLIGHT && queue.length && current) {
    const q = queue.shift()!;
    const req = nextReq++;
    pending.set(req, { key: q.key, offset: q.offset, at: performance.now() });
    send({ kind: 'getChildren', req, sessionId: current, path: q.path, offset: q.offset });
    log(`getChildren ${req} ${q.key} offset ${q.offset}`, 'debug');
  }
}

setInterval(() => {
  const now = performance.now();
  let expired = false;
  for (const [req, p] of pending) {
    if (now - p.at < CHILDREN_TIMEOUT_MS) continue;
    pending.delete(req);
    tree.setChildrenError(p.key, CHILDREN_NO_ANSWER);
    log(`getChildren ${req} ${p.key}: no answer after ${CHILDREN_TIMEOUT_MS} ms`, 'warn');
    expired = true;
  }
  if (expired) {
    pump();
    scheduleRender();
  }
}, 1000);

function loadMore(row: Row): void {
  const parent = row.parent!;
  const c = tree.children.get(parent);
  if (!c || c.loading) return;
  tree.setChildrenLoading(parent);
  fetchChildren(parent, JSON.parse(parent) as Path, c.items.length);
  scheduleRender();
}

/**
 * After a new list, the pane gets the children of the expanded nodes again (the newest request has priority).
 * The nodes below a variable that changed show as loading until their new children arrive. They never show the
 * children of the old value as current (the reply usually comes before the next frame, so nothing flickers).
 */
function refreshExpanded(changedNames: string[]): void {
  const changed = new Set(changedNames);
  for (const key of tree.expandedToRefresh()) {
    const root = (JSON.parse(key) as Path)[0];
    if (root && 'name' in root && changed.has(root.name)) tree.setChildrenLoading(key);
    // discard an older request for the same node: its reply is about the old value
    for (const [req, p] of pending) if (p.key === key && p.offset === 0) pending.delete(req);
    if (queue.some((q) => q.key === key)) continue;
    fetchChildren(key, JSON.parse(key) as Path, 0);
  }
  if (changed.size) log(`vars changed ${[...changed].slice(0, 5).join(', ')}: refetching ${tree.expandedToRefresh().length} expanded`, 'debug');
}

// ---- header -----------------------------------------------------------------------------------------

function renderHeader(): void {
  const opts = sessions.map((s) => `<option value="${esc(s.id)}"${s.id === current ? ' selected' : ''}>${esc(s.label)}${s.state === 'disconnected' ? ' (disconnected)' : ''}</option>`);
  picker.innerHTML = opts.length ? opts.join('') : '<option value="">No session</option>';
  picker.disabled = sessions.length === 0;
  const s = sessions.find((x) => x.id === current);
  const state: PaneSessionState | 'none' = s ? s.state : 'none';
  dot.className = `dot ${state}`;
  dot.title = state === 'busy' ? 'Running…' : state === 'idle' ? 'Idle' : state === 'disconnected' ? 'Disconnected' : '';
  root.classList.toggle('busy', state === 'busy');
  root.classList.toggle('disconnected', state === 'disconnected');
  ago.textContent = state === 'busy' ? 'running…' : formatAgo(s?.lastExecAt, Date.now());
  pinBtn.classList.toggle('on', pinned);
  pinBtn.setAttribute('aria-pressed', String(pinned));
  pinBtn.title = pinned ? 'Unpin (follow the session that ran code last)' : 'Pin this session (stop following)';
  pinBtn.disabled = !s;
  const none = sessions.length === 0;
  emptyText.textContent = none
    ? 'No Python or Julia session is connected. Start Python or Julia in a VS Code terminal, run a notebook cell, or'
    : 'No variables yet.';
  attachLink.style.display = none ? '' : 'none';
  noticeEl.textContent = notice;
  noticeEl.style.display = notice ? '' : 'none';
}
setInterval(() => renderHeader(), 15000);

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

// ---- state saving -------------------------------------------------------------------------------------

function persist(): void {
  const s: Saved = {
    sessionId: current,
    expanded: [...tree.expanded],
    collapsed: [...tree.collapsedGroups],
    scrollTop: list.scrollTop,
    widths,
    selected,
  };
  vscode.setState(s);
}
let persistTimer = 0;
function persistSoon(): void {
  if (persistTimer) return;
  persistTimer = window.setTimeout(() => {
    persistTimer = 0;
    persist();
  }, 200);
}

// ---- messages ---------------------------------------------------------------------------------------

window.addEventListener('message', (ev: MessageEvent<ToPane>) => {
  const m = ev.data;
  if (!m || typeof m !== 'object' || m.epoch !== epoch) return;
  switch (m.kind) {
    case 'sessions': {
      sessions = m.list;
      pinned = m.pinned;
      notice = m.notice ?? '';
      if (m.current !== current) {
        if (m.restart && m.current) {
          // The session on the screen restarted: expanded rows come back by path when the same names come back.
          pendingRestore = { sessionId: m.current, expanded: [...tree.expanded], collapsed: [...tree.collapsedGroups], scrollTop: list.scrollTop, widths, selected };
        }
        if (pendingReveal && pendingReveal.sessionId !== m.current) pendingReveal = null;
        current = m.current;
        tree = rebuildTree(tree);
        pending.clear();
        queue.length = 0;
      }
      renderHeader();
      render();
      sessionsSeq = m.seq;
      sessionsAppliedAt = performance.timeOrigin + performance.now();
      sessionsApplied.push([sessionsSeq, sessionsAppliedAt]);
      if (sessionsApplied.length > 100) sessionsApplied.shift();
      break;
    }
    case 'searchResult': {
      if (m.req !== searchReq || !searching()) return;
      const keep = hits[hitIndex];
      hits = m.hits;
      hitsTotal = m.total;
      hitIndex = keep ? hits.findIndex((h) => h.sessionId === keep.sessionId && h.info.name === keep.info.name) : -1;
      renderHits();
      break;
    }
    case 'revealVar': {
      pendingReveal = { sessionId: m.sessionId, name: m.name };
      clearSearch();
      tryReveal();
      break;
    }
    case 'vars': {
      if (m.sessionId !== current) return;
      const names = tree.applyVars(m.full, m.changed, m.removed);
      varsPending = true;
      if (pendingReveal) queueMicrotask(() => tryReveal());
      if (pendingRestore && pendingRestore.sessionId === current) {
        // The expanded nodes that were saved before the document reloaded.
        for (const k of pendingRestore.expanded) {
          if (!tree.expanded.has(k) && tree.toggle(k)) fetchChildren(k, JSON.parse(k) as Path, 0);
        }
        const top = pendingRestore.scrollTop;
        requestAnimationFrame(() => { list.scrollTop = top; });
        pendingRestore = null;
      } else if (names.length) {
        refreshExpanded(names);
      }
      scheduleRender();
      break;
    }
    case 'state': {
      const s = sessions.find((x) => x.id === m.sessionId);
      if (s) {
        s.state = m.state;
        if (m.lastExecAt) s.lastExecAt = m.lastExecAt;
      }
      if (m.sessionId === current) renderHeader();
      break;
    }
    case 'children':
    case 'childrenError': {
      const p = pending.get(m.req);
      log(`${m.kind} ${m.req}${p ? ` ${p.key}` : ' (dropped: not pending)'}${m.kind === 'children' ? `, ${m.items.length} items` : ''}`, 'debug');
      if (!p) return;
      pending.delete(m.req);
      if (m.kind === 'children') tree.setChildren(p.key, p.offset, m.items, m.total);
      else {
        const t = errorText('children', m.code, m.message);
        tree.setChildrenError(p.key, t.text, t.logs);
      }
      pump();
      scheduleRender();
      break;
    }
    case 'probe': {
      if (m.type !== undefined) {
        // As if typed: the text of the field, then the same path as the input event (the search goes out immediately).
        searchBox.value = m.type;
        searchQuery = m.type;
        setSearchMode();
        sendSearch();
      }
      if (m.enterHit !== undefined && hits[m.enterHit]) {
        selectHit(m.enterHit);
        reveal(hits[m.enterHit]!);
      }
      if (m.expand !== undefined) {
        const row = tree.rows().find((r) => r.type === 'var' && r.depth === 0 && r.info!.name === m.expand);
        if (row) toggle(row);
      }
      const snap: PaneSnapshot = snapshot();
      if (m.bench) snap.bench = bench(m.bench);
      send({ kind: 'probeResult', probe: m.probe, snapshot: snap });
      break;
    }
    default:
      break;
  }
});

/** A new tree for a different session. It keeps the collapse choices of the groups. */
function rebuildTree(old: VarTree): VarTree {
  const t = new VarTree();
  for (const g of ['data', 'values', 'collections', 'functions'] as GroupId[]) {
    if (old.collapsedGroups.has(g) !== t.collapsedGroups.has(g)) t.toggleGroup(g);
  }
  return t;
}

function heapMB(): number | null {
  const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  return mem ? +(mem.usedJSHeapSize / 1048576).toFixed(1) : null;
}

function snapshot(): PaneSnapshot {
  render();
  const rows = tree.rows();
  const first = Math.floor(list.scrollTop / ROW_H);
  const visible: [string, string, string, string][] = rows.slice(first, first + 30).map((r) =>
    r.type === 'var' ? [r.info!.name, r.info!.type_name, formatSize(r.info!), r.info!.summary] : [r.text ?? '', '', '', '']);
  return {
    current, sessions: sessions.length, rows: rows.length, visible, lastUpdatedRows, lastVarsUpdatedRows, lastRenderMs,
    pinned, sessionsSeq, sessionsAppliedAt, sessionsApplied: [...sessionsApplied], selected, searchQuery,
    searchHits: hits.map((h) => [h.info.name, h.sessionLabel, h.note ?? ''] as [string, string, string]), searchTotal: hitsTotal,
    emptyText: empty.classList.contains('show') ? (empty.textContent ?? '').trim() : '',
    layout: {
      width: root.clientWidth,
      columns: [...header.querySelectorAll<HTMLElement>('[role=columnheader]')].filter((h) => h.offsetParent !== null).map((h) => h.textContent ?? ''),
      valueWidth: Math.round([...header.children].at(-2)?.getBoundingClientRect().width ?? 0),
      rowsOverflowing: pool.filter((s) => s.el.style.display !== 'none' && s.el.scrollHeight > s.el.clientHeight + 1).length,
    },
    heapMB: heapMB(),
  };
}

/** Draws `count` synthetic variables, then the differences for one variable, and measures the two times (for tests only). */
function bench(count: number): NonNullable<PaneSnapshot['bench']> {
  const realTree = tree;
  const mk = (i: number, gen: number): VarInfo => ({
    name: `v${i}`, path: [{ name: `v${i}` }], type_name: i % 3 ? 'float' : 'DataFrame', kind: i % 3 ? 'scalar' : 'table',
    summary: i % 3 ? String(i * 1.5 + gen) : `${i} × 3 DataFrame`, has_children: i % 3 === 0, viewable: i % 3 === 0, size_bytes: 24 + i,
  });
  tree = new VarTree();
  const t0 = performance.now();
  tree.applyVars(true, Array.from({ length: count }, (_, i) => mk(i, 0)), []);
  render();
  const fullMs = performance.now() - t0;
  const t1 = performance.now();
  // Change a variable on the screen: the pane must write exactly its row (and the header of its group) again.
  const firstVisible = tree.rows().find((r) => r.type === 'var')!.info!;
  tree.applyVars(false, [{ ...firstVisible, summary: firstVisible.summary + '!' }], []);
  render();
  const diffMs = performance.now() - t1;
  const diffUpdatedRows = lastUpdatedRows;
  tree = realTree;
  pool.forEach((s) => { s.key = ''; s.version = -1; });
  render();
  return { count, fullMs, diffMs, diffUpdatedRows };
}

window.addEventListener('error', (e) => log(`variables webview error: ${e.message} at ${e.filename}:${e.lineno}`, 'error'));
window.addEventListener('pagehide', persist);
renderHeader();
// The extension keeps the session choice when this document reloads. It replies with sessions and vars.
send({ kind: 'ready' });
