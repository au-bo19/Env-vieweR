/**
 * The canvas grid: the draw operations, the input, the tile cache and the fetch, the selection, the copy,
 * the full text and the status bar. One instance for each webview document.
 *
 * - One canvas with the size of the viewport × devicePixelRatio. The grid draws again on
 *   requestAnimationFrame, only when something changed. The grid draws only the visible rows and columns.
 * - The vertical position is a fractional row index (logical scroll). Refer to core/scroll.ts.
 * - The grid gets tiles (256 rows × 32 columns) through Rpc. core/tiles.ts plans them. The grid never
 *   waits for them: tiles that are not there show as placeholders.
 */
import type { ColumnInfo, ErrorCode, SortKey, ViewChangeResult } from '../../protocol/types.ts';
import { decodePage, type DictCache } from '../../protocol/page.ts';
import type { GridCounters, GridSessionState, GridSnapshot, InitMsg, PageMsg, SelectionPixels } from '../shared/messages.ts';
import type { ColFilter } from './core/filterModel.ts';
import { clickSort, sortDescription, sortMark } from './core/sortState.ts';
import { SessionView } from './core/sessionView.ts';
import { ViewController, type ViewCallbacks } from './core/viewctl.ts';
import { contrastRatio } from './core/color.ts';
import { CellFormatter, K_MISSING, K_NAN, K_TEXT, fmtCount, isRightAligned, typicalChars } from './core/format.ts';
import { ColumnLayout, MAX_AUTO_COL_W, MIN_COL_W } from './core/layout.ts';
import { clamp, maxTop, thumb, posFromThumb, rowFromThumb, topToCenter, topToReveal, visibleRows, wheelPixels } from './core/scroll.ts';
import { Selection, addCopyRows, copyRefusal, fullCellText, rowChunks, toTsv, type Cell } from './core/selection.ts';
import { TileData } from './core/tiledata.ts';
import {
  GROUP_COLS, TILE_ROWS, TileCache, planFetch, tileKey, tileSpan, type TileGrid, type Viewport,
} from './core/tiles.ts';
import { Rpc, RpcError } from './rpc.ts';
import { readTheme, type Theme } from './theme.ts';
import { errorText, type ErrorText } from '../shared/errorText.ts';

/** The scroll bar thickness, the minimum thumb, the cell padding, and the width kept for the truncation mark. */
const SB = 12;
const MIN_THUMB = 24;
const PAD = 6;
const MARK_W = 10;
/** The rows in each get_page during a copy. */
const COPY_CHUNK = 4096;
/** The rows that the grid measures to size a column group from its first tile. */
const AUTOFIT_ROWS = 64;

export interface FrameInfo {
  ts: number;
  drew: boolean;
  blank: boolean;
  drawMs: number;
  fast: boolean;
  thumbDrag: boolean;
}

export interface SavedState {
  viewKey: string;
  top: number;
  scrollX: number;
  widths: Record<string, number>;
  anchor: Cell;
  active: Cell;
  /** The filter row and the contents and modes of the widgets. The search box. */
  filterRow?: boolean;
  colFilters?: [number, ColFilter][];
  search?: { text: string; caseSensitive: boolean };
}

/** The parts of the saved state that the filter row and the search box own (filters.ts). */
export type ViewUiState = Pick<SavedState, 'filterRow' | 'colFilters' | 'search'>;

export interface GridElements {
  wrap: HTMLElement;
  canvas: HTMLCanvasElement;
  stSize: HTMLElement;
  stSel: HTMLElement;
  stMsg: HTMLElement;
  gotoBox: HTMLElement;
  gotoInput: HTMLInputElement;
  /** The note, bar and buttons of the running job. */
  stJob: HTMLElement;
  jobText: HTMLElement;
  jobBar: HTMLElement;
  jobFill: HTMLElement;
  jobConfirm: HTMLButtonElement;
  jobCancel: HTMLButtonElement;
  popover: HTMLElement;
  popTitle: HTMLElement;
  popNote: HTMLElement;
  popText: HTMLTextAreaElement;
  popCopy: HTMLButtonElement;
  popClose: HTMLButtonElement;
  /** "Show Agent Logs", next to an error sentence that points to the logs (errorText.ts). */
  stLogs: HTMLElement;
  popLogs: HTMLElement;
}

type Drag =
  | { kind: 'v'; grab: number }
  | { kind: 'h'; grab: number }
  | { kind: 'col'; col: number; startX: number; startW: number }
  | { kind: 'select' }
  | { kind: 'rows'; anchor: number }
  | { kind: 'header'; col: number; x: number; shift: boolean };

interface Blocked { code: ErrorCode }

// Font slots for the text-width caches.
const F_TEXT = 0, F_MONO = 1, F_ITALIC = 2, F_MONO_ITALIC = 3, F_BOLD = 4, F_SMALL = 5;

export class Grid {
  // ---- table ----
  initialized = false;
  private initError: ErrorText | null = null;
  private viewKey = '';
  /** The visible rows (nrows_visible): all rows, or the rows that a filter lets through. */
  nrows = 0;
  /** The rows of the table. */
  totalRows = 0;
  /** The highest view_version in a result or a page. The grid discards tiles of lower versions. */
  viewVersion = 1;
  /** Sort and filter requests. Set at init. */
  ctl: ViewController | null = null;
  capabilities: string[] = [];
  columns: ColumnInfo[] = [];
  private rightAlign = new Uint8Array(0);
  private layout = new ColumnLayout([]);
  private grid: TileGrid = { nrows: 0, ncols: 0 };
  private sizedGroups = new Set<number>();

  // ---- view ----
  top = 0;
  scrollX = 0;
  private W = 0;
  private H = 0;
  private dpr = 1;
  private rownumW = 60;
  private th: Theme;
  readonly sel = new Selection();
  private readonly sessionView = new SessionView();
  /** The session restarted. The tab waits for Reopen. */
  restarted = false;

  // ---- data ----
  private readonly cache = new TileCache<TileData>();
  private readonly inflight = new Map<number, number>(); // tile key → request ID
  private readonly blocked = new Map<number, Blocked>();
  private protect = new Set<number>();
  private readonly dicts: DictCache = new Map();
  private readonly fmt = new CellFormatter();
  private hasRowIds = false;
  private loadError: ErrorText | null = null;
  private busyRetry: ReturnType<typeof setTimeout> | undefined;

  // ---- frame loop ----
  private dirty = false;
  private raf = 0;
  private lastFrameTop = 0;
  fast = false;
  lastBlank = false;
  lastDrawMs = 0;
  /** For tests only: draw as if the grid had (or had not) the focus. */
  private forceFocus: boolean | null = null;
  /** Continue to request frames (benchmark). */
  continuous = false;
  beforeFrame: ((ts: number) => void) | undefined;
  afterFrame: ((f: FrameInfo) => void) | undefined;
  /** A page failed with STALE. */
  onStale: (() => void) | undefined;
  /** The view moved or columns changed their width (the filter row follows), and the controller changed. */
  onViewMoved: (() => void) | undefined;
  onViewState: (() => void) | undefined;
  /** A filter request failed with BAD_REQUEST (filters.ts marks the widget). */
  onFilterError: ((message: string, filters: import('../../protocol/types.ts').Filter[]) => void) | undefined;
  /** The user cancelled a filter (filters.ts puts the widgets back to the filters of the view). */
  onFilterReverted: ViewCallbacks['onFilterReverted'];
  /** Ctrl+F and Ctrl+Shift+F in the grid. */
  onFind: (() => void) | undefined;
  onToggleFilters: (() => void) | undefined;
  /** The saved state of the filter row and the search box (filters.ts fills it in). */
  uiState: (() => ViewUiState) | undefined;
  private lastMoveKey = '';
  readonly counters: GridCounters = { pagesRequested: 0, pagesReceived: 0, cancelsSent: 0, pageErrors: 0, framesDrawn: 0, blankFrames: 0 };

  // ---- input ----
  drag: Drag | null = null;
  private hoverThumb: 'v' | 'h' | null = null;

  // ---- status ----
  private transient: { text: string; until: number; error: boolean; logs: boolean } | null = null;
  private copying: { reqs: Set<number>; cancelled: boolean } | null = null;
  private statusShown = '';
  private popReq: number | null = null;
  private stateDirty = false;
  /** Date.now() of the first frame after init with all visible cells drawn. */
  private firstPaintAt: number | null = null;

  // ---- text measurement ----
  private readonly widthCache: Map<string, number>[] = [new Map(), new Map(), new Map(), new Map(), new Map(), new Map()];
  private readonly fitCache = new Map<string, string>();
  private curFont = '';

  private readonly ctx: CanvasRenderingContext2D;
  private readonly el: GridElements;
  private readonly rpc: Rpc;
  private readonly save: (s: SavedState) => void;
  private readonly restore: SavedState | undefined;

  constructor(el: GridElements, rpc: Rpc, save: (s: SavedState) => void, restore: SavedState | undefined) {
    this.el = el;
    this.rpc = rpc;
    this.save = save;
    this.restore = restore;
    this.ctx = el.canvas.getContext('2d', { alpha: false })!;
    this.th = readTheme();
    this.attachInput();
    this.watchSize();
    el.jobCancel.addEventListener('click', () => {
      this.ctl?.cancel();
      this.el.canvas.focus();
    });
    el.jobConfirm.addEventListener('click', () => {
      this.ctl?.question?.retry();
      this.el.canvas.focus();
    });
    this.updateStatus();
  }

  // =============================================================================================
  // Setup
  // =============================================================================================

  init(m: InitMsg): void {
    if (this.initialized) return;
    this.initialized = true;
    this.viewKey = m.viewKey;
    this.totalRows = m.nrows;
    this.nrows = m.applied.nrowsVisible;
    this.viewVersion = m.applied.version;
    this.capabilities = m.capabilities;
    this.columns = m.columns;
    this.sessionView.report(m.session);
    this.grid = { nrows: this.nrows, ncols: m.columns.length };
    this.ctl = new ViewController(this.rpc, {
      onResult: (r) => {
        this.sortScrollTop(false);
        this.viewResult(r);
      },
      onFirstScreen: () => {
        this.sortScrollTop(true);
        this.dropTiles();
      },
      onRevert: () => {
        // The first screen of a sort can change the row count. With 0 rows, no page would bring the old count back.
        this.setRows(this.ctl!.nrowsVisible);
        this.dropTiles();
      },
      onChange: () => {
        this.updateStatus();
        this.updateSizeText();
        this.invalidate();
        this.onViewState?.();
      },
      onFilterError: (msg, filters) => this.onFilterError?.(msg, filters),
      onFilterReverted: (filters, search) => this.onFilterReverted?.(filters, search),
    }, m.applied, m.nrows);
    this.rightAlign = Uint8Array.from(m.columns, (c) => (isRightAligned(c) ? 1 : 0));
    this.layout = new ColumnLayout(this.initialWidths());
    if (this.floors) this.layout.setFloors(this.floors);
    this.measureRownum();
    const r = this.restore;
    if (r && r.viewKey === m.viewKey) {
      for (const [c, w] of Object.entries(r.widths ?? {})) {
        const ci = Number(c);
        if (ci >= 0 && ci < this.columns.length) this.layout.setWidth(ci, w, true);
      }
      this.sel.anchor = { ...r.anchor };
      this.sel.active = { ...r.active };
      this.top = r.top;
      this.scrollX = r.scrollX;
      this.clampView();
    }
    this.updateSizeText();
    this.el.stSize.title = `${m.title} · ${m.sessionLabel}`;
    this.el.canvas.focus();
    this.invalidate();
  }

  /** The tab shows a preview of a lazy query (before init). */
  private isPreview = false;
  setPreview(): void {
    this.isPreview = true;
    this.updateStatus();
  }

  failInit(code: ErrorCode, message: string): void {
    this.initError = errorText(this.isPreview ? 'preview' : 'open', code, message);
    this.updateStatus();
    this.invalidate();
  }

  /** The session restarted: the status tells this. main.ts owns the Reopen note. */
  setRestarted(): void {
    this.restarted = true;
    this.updateStatus();
  }

  /** The session state that the grid shows. */
  get session(): GridSessionState {
    return this.sessionView.state;
  }

  setSession(state: GridSessionState): void {
    if (!this.sessionView.report(state)) return;
    if (state === 'idle') this.unblockBusy();
    if (state === 'disconnected') {
      for (const req of this.inflight.values()) this.rpc.cancel(req);
      this.inflight.clear();
    }
    this.updateStatus();
    this.invalidate();
  }

  /** Reads the theme again and draws again. */
  themeChanged(): void {
    this.th = readTheme();
    for (const m of this.widthCache) m.clear();
    this.fitCache.clear();
    this.curFont = '';
    if (this.initialized) this.measureRownum();
    this.invalidate();
  }

  private initialWidths(): number[] {
    const ctx = this.ctx;
    ctx.font = this.th.mono;
    const charW = ctx.measureText('0').width;
    ctx.font = this.th.bold;
    this.curFont = this.th.bold;
    return this.columns.map((c) => {
      const nameW = ctx.measureText(c.name).width + 2 * PAD + 4;
      return Math.min(MAX_AUTO_COL_W, Math.max(MIN_COL_W, nameW, typicalChars(c) * charW + 2 * PAD));
    });
  }

  private measureRownum(): void {
    this.ctx.font = this.th.mono;
    this.curFont = this.th.mono;
    this.rownumW = Math.ceil(this.ctx.measureText(fmtCount(Math.max(this.totalRows, this.nrows, 1))).width) + 2 * PAD + 6;
  }

  // =============================================================================================
  // Sort and filter
  // =============================================================================================

  /** "3,201,554 of 30,000,000 rows · sorted by price ↓, name ↑ · 12 columns". */
  private updateSizeText(): void {
    if (!this.initialized) return;
    const ctl = this.ctl;
    const total = `${fmtCount(this.totalRows)} ${this.isPreview ? 'preview ' : ''}rows`;
    const rows = ctl?.filtered ? `${fmtCount(this.nrows)} of ${total}` : total;
    const keys = ctl?.applied.keys ?? [];
    const sorted = keys.length > 0 ? ` · sorted by ${sortDescription(keys, this.columns)}` : '';
    const n = this.columns.length;
    const text = `${rows}${sorted} · ${fmtCount(n)} column${n === 1 ? '' : 's'}`;
    if (this.el.stSize.textContent !== text) this.el.stSize.textContent = text;
  }

  /** Removes all tiles and requests: the rows that they show belong to an older version of the view. */
  dropTiles(): void {
    for (const req of this.inflight.values()) this.rpc.cancel(req);
    this.inflight.clear();
    this.cache.clear();
    for (const [k, b] of this.blocked) if (b.code !== 'BUSY') this.blocked.delete(k);
    this.loadError = null;
    this.invalidate();
  }

  /** The visible row count changed (a filter): the scroll range, the selection and the tiles follow. */
  private setRows(n: number): void {
    if (n === this.nrows) return;
    this.nrows = n;
    this.grid = { nrows: n, ncols: this.columns.length };
    this.clampView();
    const a = this.sel.active, b = this.sel.anchor;
    const r = (x: number) => Math.max(0, Math.min(x, Math.max(0, n - 1)));
    this.sel.anchor = { r: r(b.r), c: b.c };
    this.sel.active = { r: r(a.r), c: a.c };
    this.updateSizeText();
  }

  private viewResult(res: ViewChangeResult): void {
    this.pageAnswered(); // a sort or filter result is also an answer (with no visible rows, no page comes after it)
    if (res.view_version > this.viewVersion) {
      this.viewVersion = res.view_version;
      this.dropTiles();
    }
    if (res.nrows_visible !== this.nrows) {
      this.setRows(res.nrows_visible);
      this.dropTiles();
    }
    this.updateSizeText();
    this.updateStatus();
  }

  /** The sort keys that the header shows. */
  get sortKeys(): SortKey[] {
    return this.ctl?.keys ?? [];
  }

  /** A header click (also the clickHeader action of the tests). */
  headerClick(col: number, shift: boolean): void {
    const info = this.columns[col];
    if (!info || !this.ctl) return;
    if (!info.sortable) {
      this.flash(`This column can't be sorted: ${info.name} holds mixed values.`, 5000);
      return;
    }
    this.sortTiming = { clickAt: Date.now(), version: this.viewVersion, paintedAt: null };
    const keys = clickSort(this.ctl.keys, col, shift);
    this.sortScroll = { top: this.top, keys: JSON.stringify(keys.map((k) => [k.col, k.desc])) };
    this.ctl.sort(keys);
  }

  /**
   * A header sort goes to the top, where the sorted rows start, when the new order arrives (its first
   * screen, or the result of a quick sort), not at the click. Thus a refused sort ("Sort anyway?", too
   * little memory) does not move the view. If the user scrolled in the meantime, the view stays. (Without
   * this, a grid that was far down waited for the full sort and then showed rows from the middle.)
   */
  private sortScroll: { top: number; keys: string } | null = null;

  private sortScrollTop(firstScreen: boolean): void {
    const s = this.sortScroll;
    if (!s) return;
    // a result belongs to the clicked sort only when the applied keys are the clicked keys (not the result of a filter)
    if (!firstScreen && JSON.stringify((this.ctl?.applied.keys ?? []).map((k) => [k.col, k.desc])) !== s.keys) return;
    this.sortScroll = null;
    if (Math.abs(this.top - s.top) > 0.5) return;
    this.top = 0;
    this.scheduleSave();
    this.invalidate();
  }

  /** From a header click to the first complete frame of a newer version (the end-to-end sort benchmark). */
  private sortTiming: { clickAt: number; version: number; paintedAt: number | null } | null = null;

  /** The columns on the screen with their left edge (in CSS px from the left of the grid) and width, for the filter row. */
  columnRects(): { col: number; x: number; w: number }[] {
    if (!this.initialized) return [];
    const [c0, c1] = this.layout.visibleRange(this.scrollX, this.bodyW);
    const out: { col: number; x: number; w: number }[] = [];
    for (let c = c0; c <= c1 && c < this.ncols; c++) out.push({ col: c, x: this.rownumW + this.layout.left(c) - this.scrollX, w: this.layout.width(c) });
    return out;
  }

  get rowNumberWidth(): number { return this.rownumW; }
  get bodyWidth(): number { return this.bodyW; }

  /** The minimum column widths of the filter row while it is open (null: none). */
  private floors: number[] | null = null;

  /** Draws columns at least this wide (the filter row, filters.ts). Keeps the first visible column in its position. */
  setColumnFloors(floors: number[] | null): void {
    this.floors = floors;
    if (!this.initialized) return;
    const [c0] = this.layout.visibleRange(this.scrollX, this.bodyW);
    const offset = this.scrollX - this.layout.left(c0);
    if (!this.layout.setFloors(floors)) return;
    this.scrollX = clamp(this.layout.left(c0) + Math.min(offset, this.layout.width(c0)), 0, this.maxScrollX);
    this.invalidate();
    this.onViewMoved?.();
  }

  private watchSize(): void {
    const apply = () => {
      const r = this.el.wrap.getBoundingClientRect();
      this.W = Math.max(0, Math.floor(r.width));
      this.H = Math.max(0, Math.floor(r.height));
      this.dpr = window.devicePixelRatio || 1;
      this.el.canvas.width = Math.round(this.W * this.dpr);
      this.el.canvas.height = Math.round(this.H * this.dpr);
      this.el.canvas.style.width = `${this.W}px`;
      this.el.canvas.style.height = `${this.H}px`;
      this.curFont = '';
      this.clampView();
      this.invalidate();
    };
    new ResizeObserver(apply).observe(this.el.wrap);
    // devicePixelRatio changes (a move to a different monitor, zoom): a media query that matches only the current ratio.
    const watchDpr = () => {
      const mq = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      mq.addEventListener('change', () => {
        apply();
        watchDpr();
      }, { once: true });
    };
    watchDpr();
    apply();
  }

  // =============================================================================================
  // Geometry
  // =============================================================================================

  get bodyW(): number { return Math.max(0, this.W - this.rownumW - SB); }
  get bodyH(): number { return Math.max(0, this.H - this.th.headerH - SB); }
  get visRows(): number { return visibleRows(this.bodyH, this.th.rowH); }
  get maxTop(): number { return maxTop(this.nrows, this.visRows); }
  get maxScrollX(): number { return Math.max(0, this.layout.total - this.bodyW); }
  get ncols(): number { return this.columns.length; }

  private vThumb() {
    const t = thumb(this.bodyH, this.visRows, this.nrows, this.top, this.maxTop, MIN_THUMB);
    return { y: this.th.headerH + t.start, h: t.len };
  }

  private hThumb() {
    const t = thumb(this.bodyW, this.bodyW, this.layout.total, this.scrollX, this.maxScrollX, MIN_THUMB);
    return { x: this.rownumW + t.start, w: t.len };
  }

  setTop(t: number): void {
    const v = clamp(t, 0, this.maxTop);
    if (v !== this.top) {
      this.top = v;
      this.invalidate();
      this.scheduleSave();
    }
  }

  setScrollX(x: number): void {
    const v = clamp(x, 0, this.maxScrollX);
    if (v !== this.scrollX) {
      this.scrollX = v;
      this.invalidate();
      this.scheduleSave();
    }
  }

  private clampView(): void {
    this.top = clamp(this.top, 0, this.maxTop);
    this.scrollX = clamp(this.scrollX, 0, this.maxScrollX);
  }

  viewport(): Viewport {
    const first = Math.floor(this.top);
    const [c0, c1] = this.layout.visibleRange(this.scrollX, this.bodyW);
    return { r0: first, r1: Math.min(this.nrows - 1, first + this.visRows), c0, c1 };
  }

  /** The cell below canvas point (x, y), or null. */
  private cellAt(x: number, y: number): Cell | null {
    if (x < this.rownumW || x >= this.rownumW + this.bodyW || y < this.th.headerH || y >= this.th.headerH + this.bodyH) return null;
    const r = Math.floor(this.top + (y - this.th.headerH) / this.th.rowH);
    const c = this.layout.colAt(x - this.rownumW + this.scrollX);
    if (r < 0 || r >= this.nrows || c < 0) return null;
    return { r, c };
  }

  /** Scrolls so that cell (r, c) is fully visible. */
  reveal(r: number, c: number): void {
    // A first row that is partly visible counts as hidden, so a fractional top is rounded up.
    this.setTop(topToReveal(r, Math.ceil(this.top - 1e-9), this.visRows, this.nrows));
    if (c >= 0 && c < this.ncols) {
      const l = this.layout.left(c), rt = this.layout.right(c);
      if (l < this.scrollX) this.setScrollX(l);
      else if (rt > this.scrollX + this.bodyW) this.setScrollX(Math.min(l, rt - this.bodyW));
    }
  }

  /** Jumps so that the row is in the center (Go to row, benchmark jumps). */
  goToRow(row: number): void {
    this.setTop(topToCenter(row, this.visRows, this.nrows));
  }

  // =============================================================================================
  // Frame loop
  // =============================================================================================

  invalidate(): void {
    this.dirty = true;
    if (!this.raf) this.raf = requestAnimationFrame((ts) => this.frame(ts));
  }

  private frame(ts: number): void {
    this.raf = 0;
    this.beforeFrame?.(ts);
    const vis = this.visRows;
    const moved = Math.abs(this.top - this.lastFrameTop);
    this.lastFrameTop = this.top;
    const wasFast = this.fast;
    this.fast = moved > 3 * vis || (this.drag?.kind === 'v' && moved > vis);
    let drew = false;
    let blank = false;
    let drawMs = 0;
    if (this.dirty) {
      this.dirty = false;
      const t0 = performance.now();
      blank = this.draw();
      drawMs = performance.now() - t0;
      drew = true;
      this.lastBlank = blank;
      this.lastDrawMs = drawMs;
      this.counters.framesDrawn++;
      if (blank) this.counters.blankFrames++;
    }
    if (drew && !blank && this.initialized && this.firstPaintAt === null) this.firstPaintAt = Date.now();
    const st = this.sortTiming;
    if (drew && !blank && st && st.paintedAt === null && this.viewVersion > st.version) st.paintedAt = Date.now();
    this.pump();
    this.updateStatus();
    if (this.onViewMoved && this.initialized) {
      const key = `${this.scrollX}|${this.layout.total}|${this.W}|${this.rownumW}`;
      if (key !== this.lastMoveKey) {
        this.lastMoveKey = key;
        this.onViewMoved();
      }
    }
    if (this.stateDirty) this.saveNow();
    this.afterFrame?.({ ts, drew, blank, drawMs, fast: this.fast, thumbDrag: this.drag?.kind === 'v' });
    // Plan again after a fast movement stops, so that the prefetch starts again. Continue for the benchmark.
    if ((this.fast || wasFast || this.continuous) && !this.raf) this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  // =============================================================================================
  // Fetching
  // =============================================================================================

  private isBlocked = (k: number) => this.blocked.has(k);
  private isCached = (k: number) => this.cache.has(k);

  /** Requests and cancels tiles for the current viewport. */
  private pump(): void {
    if (!this.initialized || this.session === 'disconnected' || this.nrows === 0 || this.ncols === 0) return;
    const plan = planFetch({
      grid: this.grid, vp: this.viewport(), fast: this.fast,
      isCached: this.isCached, inflight: this.inflight.keys(), isBlocked: this.isBlocked,
    });
    for (const k of plan.cancel) {
      const req = this.inflight.get(k);
      this.inflight.delete(k);
      if (req !== undefined) {
        this.rpc.cancel(req);
        this.counters.cancelsSent++;
      }
    }
    for (const k of plan.request) this.requestTile(k);
    // The refused pages scrolled away and all other pages are there: no page waits for the session now.
    if (this.inflight.size === 0 && !this.busyRetry) this.pageAnswered();
    this.protect = new Set(plan.visible);
  }

  private dictsKnown(cols: readonly number[]): { [col: string]: number } {
    const out: { [col: string]: number } = {};
    for (const c of cols) {
      const d = this.dicts.get(c);
      if (d) out[c] = d.version;
    }
    return out;
  }

  private requestTile(key: number): void {
    const span = tileSpan(this.grid, key);
    const { req, promise } = this.rpc.page(span.rowStart, span.rowCount, span.cols, this.dictsKnown(span.cols));
    this.inflight.set(key, req);
    this.counters.pagesRequested++;
    promise.then((m) => {
      if (this.inflight.get(key) === req) this.inflight.delete(key);
      this.pageAnswered();
      this.onTile(key, span.cols, m);
    }, (e: RpcError) => {
      if (this.inflight.get(key) === req) this.inflight.delete(key);
      this.onTileError(key, e);
    });
  }

  private onTile(key: number, cols: number[], m: PageMsg): void {
    // The highest version has priority (protocol/README.md). The grid discards older tiles and gets them again.
    const ver = m.header.view_version;
    if (ver < this.viewVersion) {
      this.invalidate();
      return;
    }
    if (ver > this.viewVersion) {
      this.viewVersion = ver;
      this.dropTiles();
      if (m.header.nrows_visible !== this.nrows) this.setRows(m.header.nrows_visible);
      if (m.header.row_start >= this.nrows) return;
      // The view has more rows than at the request, and the page ends too early: get it again.
      if (m.header.row_count < tileSpan(this.grid, key).rowCount) return;
    }
    let tile: TileData;
    try {
      const page = decodePage(m.header, m.buffer, m.payloadOffset, m.payloadLength, this.dicts);
      tile = new TileData(page, m.buffer.byteLength, cols[0] ?? 0, cols.length, this.columns, this.fmt);
    } catch (e) {
      this.blocked.set(key, { code: 'INTERNAL' });
      // A page that the agent encoded incorrectly is a defect: a general sentence, and the message of the decoder in the log.
      this.loadError = errorText('rows', 'INTERNAL', '');
      this.rpc.send({ kind: 'log', level: 'error', text: `A page could not be read: ${(e as Error).message}` });
      this.invalidate();
      return;
    }
    if (tile.page.rowIds) this.hasRowIds = true;
    this.counters.pagesReceived++;
    this.cache.set(key, tile, tile.bytes);
    const group = Math.floor((cols[0] ?? 0) / GROUP_COLS);
    if (!this.sizedGroups.has(group)) {
      this.sizedGroups.add(group);
      this.autofitGroup(tile, cols);
    } else this.autofitGroup(tile, cols, true);
    this.cache.evict((k) => this.protect.has(k));
    this.invalidate();
  }

  /** The agent answers again: remove a "busy" that came only from a refused page. */
  private pageAnswered(): void {
    if (this.sessionView.pageAnswered()) this.updateStatus();
  }

  private onTileError(key: number, e: RpcError): void {
    if (e.code !== 'BUSY' && e.code !== 'CANCELLED' && e.code !== 'DISCONNECTED') this.pageAnswered();
    switch (e.code) {
      case 'CANCELLED':
        return;
      case 'DISCONNECTED':
        this.setSession('disconnected');
        return;
      case 'STALE':
        // The table changed below the view: the status bar offers Reopen (main.ts).
        this.blocked.set(key, { code: 'STALE' });
        this.onStale?.();
        this.invalidate();
        return;
      case 'BUSY':
        // Agents like the Python agent refuse requests while user code runs: try again when idle, or after one second.
        this.blocked.set(key, { code: 'BUSY' });
        if (this.sessionView.pageRefused()) this.updateStatus();
        if (!this.busyRetry) this.busyRetry = setTimeout(() => this.unblockBusy(), 1000);
        return;
      default:
        this.counters.pageErrors++;
        this.blocked.set(key, { code: e.code });
        this.loadError = errorText('rows', e.code, e.message, e.detail);
        this.invalidate();
    }
  }

  private unblockBusy(): void {
    clearTimeout(this.busyRetry);
    this.busyRetry = undefined;
    for (const [k, b] of this.blocked) if (b.code === 'BUSY') this.blocked.delete(k);
    this.invalidate();
  }

  // =============================================================================================
  // Column widths
  // =============================================================================================

  private fontFor(kind: number, c: number): number {
    if (kind === K_TEXT) return F_TEXT;
    if (kind === K_MISSING) return this.rightAlign[c] ? F_MONO_ITALIC : F_ITALIC;
    return F_MONO;
  }

  private fontString(slot: number): string {
    switch (slot) {
      case F_TEXT: return this.th.text;
      case F_MONO: return this.th.mono;
      case F_ITALIC: return this.th.textItalic;
      case F_MONO_ITALIC: return this.th.monoItalic;
      case F_BOLD: return this.th.bold;
      default: return this.th.small;
    }
  }

  private setFont(slot: number): void {
    const f = this.fontString(slot);
    if (f !== this.curFont) {
      this.ctx.font = f;
      this.curFont = f;
    }
  }

  private textW(s: string, slot: number): number {
    const m = this.widthCache[slot]!;
    let w = m.get(s);
    if (w === undefined) {
      this.setFont(slot);
      w = this.ctx.measureText(s).width;
      if (m.size > 50000) m.clear();
      m.set(s, w);
    }
    return w;
  }

  /** `s`, cut with an ellipsis to fit `maxW` pixels. */
  private fit(s: string, maxW: number, slot: number): string {
    if (maxW <= 0) return '';
    if (this.textW(s, slot) <= maxW) return s;
    const key = `${slot}|${Math.round(maxW)}|${s}`;
    const hit = this.fitCache.get(key);
    if (hit !== undefined) return hit;
    this.setFont(slot);
    // The agent cuts strings at 512 bytes. A measurement of a prefix also keeps the search short.
    let lo = 0, hi = Math.min(s.length, Math.ceil(maxW / 3) + 1);
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.ctx.measureText(s.slice(0, mid) + '…').width <= maxW) lo = mid;
      else hi = mid - 1;
    }
    const out = lo > 0 ? s.slice(0, lo) + '…' : '…';
    if (this.fitCache.size > 20000) this.fitCache.clear();
    this.fitCache.set(key, out);
    return out;
  }

  /** The width that fits the header and the measured cells of column c in `tile`. */
  private fitWidth(c: number, tiles: TileData[], rows: number): number {
    const info = this.columns[c];
    // the name, with space for a sort mark ("▼2"), so that a sort does not cut the name
    let w = this.textW(info?.name ?? '', F_BOLD) + this.textW('▼2', F_SMALL) + 4 + 2 * PAD + 4;
    w = Math.max(w, this.textW(info?.type_name ?? '', F_SMALL) + 2 * PAD);
    for (const t of tiles) {
      if (!t.hasCol(c)) continue;
      // `rows` rows spread over the tile (all rows when it has fewer), and its last row
      const measure = (i: number) => {
        const extra = t.truncated(c, i) ? MARK_W : 0;
        w = Math.max(w, this.textW(t.cell(c, i), this.fontFor(t.kind, c)) + 2 * PAD + extra + 2);
      };
      const step = Math.max(1, Math.ceil(t.rowCount / rows));
      for (let i = 0; i < t.rowCount; i += step) measure(i);
      if (t.rowCount > 0 && (t.rowCount - 1) % step !== 0) measure(t.rowCount - 1);
    }
    return Math.min(MAX_AUTO_COL_W, Math.max(MIN_COL_W, Math.ceil(w)));
  }

  /**
   * Sizes the columns of a group from its first tile, and keeps the view anchored on its first visible column.
   * With `growOnly`, each later tile makes a column wider when its values are wider than the column (a sort
   * brings 999,999 to the top of a column sized for 0-63). It never makes a column narrower, and it stops at
   * MAX_AUTO_COL_W. It does not change columns that the user resized.
   */
  private autofitGroup(tile: TileData, cols: number[], growOnly = false): void {
    const [c0] = this.layout.visibleRange(this.scrollX, this.bodyW);
    const offset = this.scrollX - this.layout.left(c0);
    const updates: [number, number][] = [];
    for (const c of cols) {
      if (this.layout.userSized.has(c)) continue;
      const w = this.fitWidth(c, [tile], AUTOFIT_ROWS);
      if (!growOnly || w > this.layout.ownWidth(c) + 1) updates.push([c, w]);
    }
    if (updates.length === 0) return;
    if (this.layout.setWidths(updates)) {
      this.scrollX = clamp(this.layout.left(c0) + offset, 0, this.maxScrollX);
    }
  }

  /** A double-click on a header edge: fits the column to the cached rows on the screen. */
  private autofitColumn(c: number): void {
    const vp = this.viewport();
    const tiles: TileData[] = [];
    const g = Math.floor(c / GROUP_COLS);
    for (let b = Math.floor(vp.r0 / TILE_ROWS); b <= Math.floor(Math.max(vp.r0, vp.r1) / TILE_ROWS); b++) {
      const t = this.cache.peek(tileKey(this.grid, b, g));
      if (t) tiles.push(t);
    }
    if (tiles.length === 0) return;
    this.layout.setWidth(c, this.fitWidth(c, tiles, TILE_ROWS), true);
    this.clampView();
    this.scheduleSave();
    this.invalidate();
  }

  // =============================================================================================
  // Drawing
  // =============================================================================================

  /** Draws the full canvas. Returns true when a visible cell had no data (a placeholder). */
  private draw(): boolean {
    const ctx = this.ctx;
    const th = this.th;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = th.bg;
    ctx.fillRect(0, 0, this.W, this.H);
    if (this.W === 0 || this.H === 0) return false;
    if (!this.initialized) {
      this.setFont(F_TEXT);
      ctx.fillStyle = this.initError ? th.nan : th.dim;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(this.initError?.text ?? (this.session === 'busy' ? 'Opening… the session is busy' : 'Opening…'), this.W / 2, this.H / 3);
      return false;
    }
    const rowH = th.rowH, headerH = th.headerH, rownumW = this.rownumW;
    const bodyW = this.bodyW, bodyH = this.bodyH;
    const vp = this.viewport();
    const first = vp.r0, last = vp.r1;
    const yOff = (this.top - first) * rowH;
    const c0 = vp.c0, c1 = vp.c1;
    const g0 = Math.floor(c0 / GROUP_COLS), g1 = Math.floor(Math.max(c0, c1) / GROUP_COLS);
    const sel = this.sel.range();
    // The list selection pair: active while the grid has the focus (the lists of VS Code do the same).
    const focused = this.forceFocus ?? (document.activeElement === this.el.canvas && document.hasFocus());
    const selBg = focused ? th.selection : th.selectionInactive;
    const selFg = focused ? th.selectionFg : th.selectionInactiveFg;
    let blank = false;

    // ---- body ----
    ctx.save();
    ctx.beginPath();
    ctx.rect(rownumW, headerH, bodyW, bodyH);
    ctx.clip();
    ctx.textBaseline = 'middle';
    const rowTiles: (TileData | undefined)[] = [];
    let curBlock = -1;
    for (let r = first; r <= last; r++) {
      const y = headerH + (r - first) * rowH - yOff;
      if ((r & 1) === 1) {
        ctx.fillStyle = th.stripe;
        ctx.fillRect(rownumW, y, bodyW, rowH);
      }
      const b = Math.floor(r / TILE_ROWS);
      if (b !== curBlock) {
        curBlock = b;
        for (let g = g0; g <= g1; g++) rowTiles[g - g0] = this.cache.get(tileKey(this.grid, b, g));
      }
      // the selection background
      const rowSel = r >= sel.r0 && r <= sel.r1;
      if (rowSel && sel.c1 >= c0 && sel.c0 <= c1) {
        const xa = rownumW + this.layout.left(Math.max(sel.c0, c0)) - this.scrollX;
        const xb = rownumW + this.layout.right(Math.min(sel.c1, c1)) - this.scrollX;
        ctx.fillStyle = selBg;
        ctx.fillRect(xa, y, xb - xa, rowH);
      }
      for (let c = c0; c <= c1; c++) {
        const tile = rowTiles[Math.floor(c / GROUP_COLS) - g0];
        const x = rownumW + this.layout.left(c) - this.scrollX;
        const w = this.layout.width(c);
        if (!tile) {
          blank = true;
          ctx.fillStyle = th.placeholder;
          const pw = Math.min(w - 2 * PAD, 24 + ((r * 7 + c * 13) % 48));
          ctx.fillRect(this.rightAlign[c] ? x + w - PAD - pw : x + PAD, y + rowH * 0.35, Math.max(0, pw), rowH * 0.3);
          continue;
        }
        const i = r - tile.rowStart;
        const s = tile.cell(c, i);
        const kind = tile.kind;
        const cut = tile.truncated(c, i);
        const slot = this.fontFor(kind, c);
        const maxW = w - 2 * PAD - (cut ? MARK_W : 0);
        const t = this.fit(s, maxW, slot);
        this.setFont(slot);
        // The text of a selected cell uses the foreground of the selection pair, also for missing values and NaN (they
        // keep their italic font, so that they stay different).
        const inSel = rowSel && c >= sel.c0 && c <= sel.c1;
        ctx.fillStyle = inSel ? selFg : kind === K_MISSING ? th.missing : kind === K_NAN ? th.nan : th.fg;
        if (this.rightAlign[c]) {
          ctx.textAlign = 'right';
          ctx.fillText(t, x + w - PAD - (cut ? MARK_W : 0), y + rowH / 2);
        } else {
          ctx.textAlign = 'left';
          ctx.fillText(t, x + PAD, y + rowH / 2);
        }
        if (cut) {
          // A small triangle: the agent cut this cell at 512 bytes. Click it for the full text.
          const mx = x + w - PAD - MARK_W + 3, my = y + rowH / 2;
          ctx.fillStyle = inSel ? selFg : th.link;
          ctx.beginPath();
          ctx.moveTo(mx, my - 4);
          ctx.lineTo(mx + 5, my);
          ctx.lineTo(mx, my + 4);
          ctx.closePath();
          ctx.fill();
        }
      }
    }
    // the column lines
    ctx.fillStyle = th.grid;
    for (let c = c0; c <= c1; c++) {
      const x = Math.round(rownumW + this.layout.right(c) - this.scrollX) - 1;
      ctx.fillRect(x, headerH, 1, bodyH);
    }
    // the active cell
    const a = this.sel.active;
    if (a.r >= first && a.r <= last && a.c >= c0 && a.c <= c1) {
      const x = rownumW + this.layout.left(a.c) - this.scrollX;
      const y = headerH + (a.r - first) * rowH - yOff;
      ctx.strokeStyle = th.focus;
      ctx.lineWidth = focused ? 2 : 1;
      ctx.strokeRect(x + 1, y + 1, this.layout.width(a.c) - 3, rowH - 2);
    }
    ctx.restore();

    // ---- header ----
    ctx.save();
    ctx.beginPath();
    ctx.rect(rownumW, 0, bodyW, headerH);
    ctx.clip();
    ctx.fillStyle = th.headerBg;
    ctx.fillRect(rownumW, 0, bodyW, headerH);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    const keys = this.sortKeys;
    for (let c = c0; c <= c1; c++) {
      const x = rownumW + this.layout.left(c) - this.scrollX;
      const w = this.layout.width(c);
      const info = this.columns[c]!;
      if (c >= sel.c0 && c <= sel.c1) {
        ctx.fillStyle = th.selectionHeader;
        ctx.fillRect(x, 0, w, headerH);
      }
      // The sort mark (▲ or ▼, with the number of the key when there is more than one), aligned to the right.
      const mark = keys.length > 0 ? sortMark(keys, c) : null;
      let markW = 0;
      if (mark) {
        markW = this.textW(mark, F_SMALL) + 4;
        this.setFont(F_SMALL);
        ctx.fillStyle = th.link;
        ctx.textAlign = 'right';
        ctx.fillText(mark, x + w - PAD, headerH * 0.36);
        ctx.textAlign = 'left';
      }
      const name = this.fit(info.name, w - 2 * PAD - markW, F_BOLD);
      this.setFont(F_BOLD);
      ctx.fillStyle = th.headerFg;
      ctx.fillText(name, x + PAD, headerH * 0.36);
      const typeName = this.fit(info.type_name, w - 2 * PAD, F_SMALL);
      this.setFont(F_SMALL);
      ctx.fillStyle = th.dim;
      ctx.fillText(typeName, x + PAD, headerH * 0.74);
      ctx.fillStyle = th.grid;
      ctx.fillRect(Math.round(x + w) - 1, 0, 1, headerH);
    }
    ctx.restore();

    // ---- row numbers ----
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, headerH, rownumW, bodyH);
    ctx.clip();
    ctx.fillStyle = th.headerBg;
    ctx.fillRect(0, headerH, rownumW, bodyH);
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    curBlock = -1;
    let idTile: TileData | undefined;
    for (let r = first; r <= last; r++) {
      const y = headerH + (r - first) * rowH - yOff;
      const b = Math.floor(r / TILE_ROWS);
      if (b !== curBlock) {
        curBlock = b;
        idTile = undefined;
        // Each loaded tile of this block has the row IDs. Look at the visible groups.
        for (let g = g0; g <= g1 && !idTile; g++) idTile = this.cache.peek(tileKey(this.grid, b, g));
      }
      if (r >= sel.r0 && r <= sel.r1) {
        ctx.fillStyle = th.selectionHeader;
        ctx.fillRect(0, y, rownumW, rowH);
      }
      let label: string | null;
      const id = idTile?.rowId(r - idTile.rowStart);
      if (id !== undefined) label = fmtCount(id + 1);
      else label = this.hasRowIds && !idTile ? null : fmtCount(r + 1);
      if (label === null) continue;
      this.setFont(F_MONO);
      ctx.fillStyle = th.lineNo;
      ctx.fillText(label, rownumW - PAD - 2, y + rowH / 2);
    }
    ctx.restore();

    // ---- frame lines, corner, scroll bars ----
    ctx.fillStyle = th.headerBg;
    ctx.fillRect(0, 0, rownumW, headerH);
    ctx.fillStyle = th.grid;
    ctx.fillRect(0, headerH - 1, this.W - SB, 1);
    ctx.fillRect(rownumW - 1, 0, 1, headerH + bodyH);
    ctx.fillStyle = th.bg;
    ctx.fillRect(this.W - SB, 0, SB, this.H);
    ctx.fillRect(0, this.H - SB, this.W, SB);
    const vt = this.vThumb(), ht = this.hThumb();
    ctx.fillStyle = this.drag?.kind === 'v' ? th.thumbActive : this.hoverThumb === 'v' ? th.thumbHover : th.thumb;
    ctx.fillRect(this.W - SB + 2, vt.y, SB - 4, vt.h);
    if (this.maxScrollX > 0) {
      ctx.fillStyle = this.drag?.kind === 'h' ? th.thumbActive : this.hoverThumb === 'h' ? th.thumbHover : th.thumb;
      ctx.fillRect(ht.x, this.H - SB + 2, ht.w, SB - 4);
    }
    if (this.nrows === 0) {
      this.setFont(F_TEXT);
      ctx.fillStyle = th.dim;
      ctx.textAlign = 'left';
      ctx.fillText('No rows', rownumW + PAD, headerH + rowH / 2);
    }

    // Count the memoized strings against the cache budget.
    for (let b = Math.floor(first / TILE_ROWS); b <= Math.floor(Math.max(first, last) / TILE_ROWS); b++) {
      for (let g = g0; g <= g1; g++) {
        const k = tileKey(this.grid, b, g);
        const t = this.cache.peek(k);
        if (t && t.grew) {
          this.cache.grow(k, t.grew);
          t.grew = 0;
        }
      }
    }
    return blank && this.nrows > 0;
  }

  // =============================================================================================
  // Input
  // =============================================================================================

  private pos(ev: MouseEvent): { x: number; y: number } {
    const r = this.el.canvas.getBoundingClientRect();
    return { x: ev.clientX - r.left, y: ev.clientY - r.top };
  }

  private attachInput(): void {
    const cv = this.el.canvas;
    cv.addEventListener('wheel', (ev) => this.onWheel(ev), { passive: false });
    cv.addEventListener('mousedown', (ev) => this.onMouseDown(ev));
    cv.addEventListener('dblclick', (ev) => this.onDoubleClick(ev));
    window.addEventListener('mousemove', (ev) => this.onMouseMove(ev));
    window.addEventListener('mouseup', (ev) => this.onMouseUp(ev));
    cv.addEventListener('keydown', (ev) => this.onKey(ev));
    cv.addEventListener('focus', () => this.invalidate());
    cv.addEventListener('blur', () => this.invalidate());
    // VS Code can send Copy through the document (Edit > Copy, macOS menus).
    document.addEventListener('copy', (ev) => {
      if (document.activeElement !== cv) return;
      ev.preventDefault();
      if (performance.now() - this.lastCopyKey > 100) void this.copySelection(false);
    });
    this.el.gotoInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        const n = Number(this.el.gotoInput.value.replace(/[,_\s]/g, ''));
        if (Number.isFinite(n) && n >= 1) {
          const row = Math.min(this.nrows, Math.round(n)) - 1;
          this.sel.moveTo(row, this.sel.active.c, false, this.nrows, this.ncols);
          this.goToRow(row);
        }
        this.hideGoto();
        ev.preventDefault();
      } else if (ev.key === 'Escape') {
        this.hideGoto();
        ev.preventDefault();
      }
    });
    this.el.gotoInput.addEventListener('blur', () => this.el.gotoBox.classList.remove('show'));
    this.el.popClose.addEventListener('click', () => this.closePopover());
    for (const link of [this.el.stLogs, this.el.popLogs]) {
      link.addEventListener('click', (ev) => {
        ev.preventDefault();
        this.rpc.send({ kind: 'showLogs' });
      });
    }
    this.el.popCopy.addEventListener('click', () => {
      this.rpc.send({ kind: 'copy', text: this.el.popText.value });
      this.flash('Copied the cell text.');
    });
    this.el.popover.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        this.closePopover();
        ev.preventDefault();
      }
    });
  }

  private lastCopyKey = 0;

  private onWheel(ev: WheelEvent): void {
    ev.preventDefault();
    if (!this.initialized) return;
    let dx = wheelPixels(ev.deltaX, ev.deltaMode, this.th.rowH, this.bodyW);
    let dy = wheelPixels(ev.deltaY, ev.deltaMode, this.th.rowH, this.bodyH);
    if (ev.shiftKey && dx === 0) {
      dx = dy;
      dy = 0;
    }
    if (dy) this.setTop(this.top + dy / this.th.rowH);
    if (dx) this.setScrollX(this.scrollX + dx);
  }

  private onMouseDown(ev: MouseEvent): void {
    if (!this.initialized || ev.button !== 0) return;
    const { x, y } = this.pos(ev);
    const th = this.th;
    this.el.canvas.focus();
    ev.preventDefault();
    // the vertical scroll bar
    if (x >= this.W - SB && y >= th.headerH && y < th.headerH + this.bodyH) {
      const vt = this.vThumb();
      if (y >= vt.y && y < vt.y + vt.h) this.drag = { kind: 'v', grab: y - vt.y };
      else this.setTop(this.top + (y < vt.y ? -1 : 1) * this.visRows);
      this.invalidate();
      return;
    }
    // the horizontal scroll bar
    if (y >= this.H - SB && x >= this.rownumW && x < this.rownumW + this.bodyW) {
      const ht = this.hThumb();
      if (x >= ht.x && x < ht.x + ht.w) this.drag = { kind: 'h', grab: x - ht.x };
      else this.setScrollX(this.scrollX + (x < ht.x ? -1 : 1) * this.bodyW);
      this.invalidate();
      return;
    }
    // the header: resize handles, else a click sorts
    if (y < th.headerH && x >= this.rownumW && x < this.rownumW + this.bodyW) {
      const c = this.layout.edgeAt(x - this.rownumW + this.scrollX, 4);
      if (c >= 0) this.drag = { kind: 'col', col: c, startX: x, startW: this.layout.width(c) };
      else {
        const col = this.layout.colAt(x - this.rownumW + this.scrollX);
        if (col >= 0) this.drag = { kind: 'header', col, x, shift: ev.shiftKey };
      }
      return;
    }
    // the row numbers: select full rows
    if (x < this.rownumW && y >= th.headerH && y < th.headerH + this.bodyH) {
      const r = clamp(Math.floor(this.top + (y - th.headerH) / th.rowH), 0, this.nrows - 1);
      const anchor = ev.shiftKey ? this.sel.anchor.r : r;
      this.sel.selectRows(Math.min(anchor, r), Math.max(anchor, r), this.ncols);
      this.sel.anchor = { r: anchor, c: 0 };
      this.sel.active = { r, c: Math.max(0, this.ncols - 1) };
      this.drag = { kind: 'rows', anchor };
      this.selectionChanged();
      return;
    }
    const cell = this.cellAt(x, y);
    if (!cell) return;
    if (!ev.shiftKey && this.onTruncationMarker(cell, x)) {
      this.sel.moveTo(cell.r, cell.c, false, this.nrows, this.ncols);
      this.selectionChanged();
      void this.openFullText(cell.r, cell.c);
      return;
    }
    this.sel.moveTo(cell.r, cell.c, ev.shiftKey, this.nrows, this.ncols);
    this.drag = { kind: 'select' };
    this.selectionChanged();
  }

  private onTruncationMarker(cell: Cell, x: number): boolean {
    const tile = this.cache.peek(tileKey(this.grid, Math.floor(cell.r / TILE_ROWS), Math.floor(cell.c / GROUP_COLS)));
    if (!tile || !tile.truncated(cell.c, cell.r - tile.rowStart)) return false;
    const right = this.rownumW + this.layout.right(cell.c) - this.scrollX;
    return x >= right - PAD - MARK_W - 2;
  }

  private onDoubleClick(ev: MouseEvent): void {
    if (!this.initialized) return;
    const { x, y } = this.pos(ev);
    if (y < this.th.headerH && x >= this.rownumW) {
      const c = this.layout.edgeAt(x - this.rownumW + this.scrollX, 4);
      if (c >= 0) this.autofitColumn(c);
      return;
    }
    const cell = this.cellAt(x, y);
    if (cell) void this.openFullText(cell.r, cell.c);
  }

  private onMouseMove(ev: MouseEvent): void {
    if (!this.initialized) return;
    const { x, y } = this.pos(ev);
    const d = this.drag;
    if (!d) {
      const inHeader = y >= 0 && y < this.th.headerH && x >= this.rownumW && x < this.rownumW + this.bodyW;
      const onEdge = inHeader && this.layout.edgeAt(x - this.rownumW + this.scrollX, 4) >= 0;
      const hc = inHeader && !onEdge ? this.layout.colAt(x - this.rownumW + this.scrollX) : -1;
      const hinfo = hc >= 0 ? this.columns[hc] : undefined;
      this.el.canvas.style.cursor = onEdge ? 'col-resize' : hinfo?.sortable ? 'pointer' : 'default';
      // The tooltip of a header tells how it sorts, or why it does not sort.
      const tip = !hinfo ? '' : hinfo.sortable
        ? `${hinfo.name} (${hinfo.type_name}): click to sort, Shift+click to add a sort key`
        : `${hinfo.name} (${hinfo.type_name}): this column can't be sorted, it holds mixed values`;
      if (this.el.canvas.title !== tip) this.el.canvas.title = tip;
      const vt = this.vThumb(), ht = this.hThumb();
      const hover = x >= this.W - SB && y >= vt.y && y < vt.y + vt.h ? 'v' : y >= this.H - SB && x >= ht.x && x < ht.x + ht.w ? 'h' : null;
      if (hover !== this.hoverThumb) {
        this.hoverThumb = hover;
        this.invalidate();
      }
      return;
    }
    switch (d.kind) {
      case 'v': {
        const vt = this.vThumb();
        this.setTop(rowFromThumb(y - d.grab - this.th.headerH, this.bodyH, vt.h, this.nrows, this.visRows));
        break;
      }
      case 'h': {
        const ht = this.hThumb();
        this.setScrollX(posFromThumb(x - d.grab - this.rownumW, this.bodyW, ht.w, this.maxScrollX));
        break;
      }
      case 'col':
        if (this.layout.setWidth(d.col, d.startW + x - d.startX, true)) {
          this.clampView();
          this.scheduleSave();
          this.invalidate();
        }
        break;
      case 'select': {
        const cx = clamp(x, this.rownumW, this.rownumW + this.bodyW - 1);
        const cy = clamp(y, this.th.headerH, this.th.headerH + this.bodyH - 1);
        const cell = this.cellAt(cx, cy);
        if (cell && (cell.r !== this.sel.active.r || cell.c !== this.sel.active.c)) {
          this.sel.moveTo(cell.r, cell.c, true, this.nrows, this.ncols);
          this.selectionChanged();
        }
        break;
      }
      case 'header':
        break;
      case 'rows': {
        const r = clamp(Math.floor(this.top + (clamp(y, this.th.headerH, this.th.headerH + this.bodyH - 1) - this.th.headerH) / this.th.rowH), 0, this.nrows - 1);
        this.sel.selectRows(Math.min(d.anchor, r), Math.max(d.anchor, r), this.ncols);
        this.sel.anchor = { r: d.anchor, c: 0 };
        this.sel.active = { r, c: Math.max(0, this.ncols - 1) };
        this.selectionChanged();
        break;
      }
    }
  }

  private onMouseUp(ev?: MouseEvent): void {
    const d = this.drag;
    if (d) {
      this.drag = null;
      if (d.kind === 'header' && ev) {
        const { x } = this.pos(ev);
        if (Math.abs(x - d.x) < 5) this.headerClick(d.col, d.shift);
      }
      this.invalidate();
    }
  }

  private onKey(ev: KeyboardEvent): void {
    if (!this.initialized) return;
    const ctrl = ev.ctrlKey || ev.metaKey;
    const a = this.sel.active;
    const vis = this.visRows;
    const move = (r: number, c: number) => {
      this.sel.moveTo(r, c, ev.shiftKey, this.nrows, this.ncols);
      this.reveal(this.sel.active.r, this.sel.active.c);
      this.selectionChanged();
    };
    switch (ev.key) {
      case 'ArrowDown': move(ctrl ? this.nrows - 1 : a.r + 1, a.c); break;
      case 'ArrowUp': move(ctrl ? 0 : a.r - 1, a.c); break;
      case 'ArrowRight': move(a.r, ctrl ? this.ncols - 1 : a.c + 1); break;
      case 'ArrowLeft': move(a.r, ctrl ? 0 : a.c - 1); break;
      case 'Tab': move(a.r, a.c + (ev.shiftKey ? -1 : 1)); this.sel.anchor = { ...this.sel.active }; break;
      case 'PageDown':
        this.setTop(this.top + vis);
        move(a.r + vis, a.c);
        break;
      case 'PageUp':
        this.setTop(this.top - vis);
        move(a.r - vis, a.c);
        break;
      case 'Home': move(0, ctrl ? 0 : a.c); break;
      case 'End': move(this.nrows - 1, ctrl ? this.ncols - 1 : a.c); break;
      case 'Enter': void this.openFullText(a.r, a.c); break;
      case 'Escape':
        if (this.copying) this.cancelCopy();
        else {
          this.sel.moveTo(a.r, a.c, false, this.nrows, this.ncols);
          this.selectionChanged();
        }
        break;
      default:
        if (ctrl && (ev.key === 'c' || ev.key === 'C')) {
          this.lastCopyKey = performance.now();
          void this.copySelection(ev.shiftKey);
          break;
        }
        if (ctrl && (ev.key === 'a' || ev.key === 'A')) {
          this.sel.selectAll(this.nrows, this.ncols);
          this.selectionChanged();
          break;
        }
        if (ctrl && (ev.key === 'g' || ev.key === 'G')) {
          this.showGoto();
          break;
        }
        if (ctrl && ev.shiftKey && (ev.key === 'f' || ev.key === 'F')) {
          this.onToggleFilters?.();
          break;
        }
        if (ctrl && (ev.key === 'f' || ev.key === 'F')) {
          this.onFind?.();
          break;
        }
        return;
    }
    ev.preventDefault();
    ev.stopPropagation();
  }

  private selectionChanged(): void {
    const g = this.sel.range();
    const rows = g.r1 - g.r0 + 1, cols = g.c1 - g.c0 + 1;
    this.el.stSel.textContent = rows * cols > 1
      ? `${fmtCount(rows)} × ${fmtCount(cols)} selected`
      : this.ncols > 0 && this.nrows > 0 ? `row ${fmtCount(this.sel.active.r + 1)}, ${this.columns[this.sel.active.c]?.name ?? ''}` : '';
    this.scheduleSave();
    this.invalidate();
  }

  // =============================================================================================
  // Go to row, full text, copy
  // =============================================================================================

  showGoto(): void {
    this.el.gotoBox.classList.add('show');
    this.el.gotoInput.value = String(this.sel.active.r + 1);
    this.el.gotoInput.focus();
    this.el.gotoInput.select();
  }

  private hideGoto(): void {
    this.el.gotoBox.classList.remove('show');
    this.el.canvas.focus();
  }

  /** Shows the full text of a cell: from get_cell when the agent cut it, else from the cache. */
  async openFullText(r: number, c: number): Promise<void> {
    const tile = this.cache.peek(tileKey(this.grid, Math.floor(r / TILE_ROWS), Math.floor(c / GROUP_COLS)));
    const name = this.columns[c]?.name ?? '';
    this.el.popTitle.textContent = `Row ${fmtCount(r + 1)} · ${name}`;
    this.el.popNote.textContent = '';
    this.el.popLogs.classList.remove('show');
    this.el.popover.classList.add('show');
    if (this.popReq !== null) this.rpc.cancel(this.popReq);
    this.popReq = null;
    if (tile && !tile.truncated(c, r - tile.rowStart)) {
      this.el.popText.value = fullCellText(tile.page, this.columns, c, r - tile.rowStart);
      this.el.popText.focus();
      this.el.popText.select();
      return;
    }
    this.el.popText.value = '';
    this.el.popNote.textContent = this.session === 'busy' ? 'Waiting for the session…' : 'Loading…';
    const { req, promise } = this.rpc.cell(r, c);
    this.popReq = req;
    try {
      const m = await promise;
      if (this.popReq !== req) return;
      this.el.popText.value = m.text;
      this.el.popNote.textContent = m.truncated ? 'Showing the first 1 MB.' : '';
      this.el.popText.focus();
      this.el.popText.select();
    } catch (e) {
      const err = e as RpcError;
      if (this.popReq === req && err.code !== 'CANCELLED') {
        const t = errorText('cell', err.code, err.message, err.detail);
        this.el.popNote.textContent = t.text;
        this.el.popLogs.classList.toggle('show', t.logs);
      }
    } finally {
      if (this.popReq === req) this.popReq = null;
    }
  }

  /** For tests only (the soak test): selects rows r0..r1 and columns c0..c1 (limited to the table), then copies as Ctrl+C does. */
  copyRangeForTest(r0: number, c0: number, r1: number, c1: number): void {
    this.sel.moveTo(r0, c0, false, this.nrows, this.ncols);
    this.sel.moveTo(r1, c1, true, this.nrows, this.ncols);
    this.invalidate();
    void this.copySelection(false);
  }

  closePopover(): void {
    if (this.popReq !== null) this.rpc.cancel(this.popReq);
    this.popReq = null;
    this.el.popover.classList.remove('show');
    this.el.canvas.focus();
  }

  /** Copies the full values of the selection as TSV (with the column names when `withHeader` is true), 100,000 cells at most. */
  async copySelection(withHeader: boolean): Promise<void> {
    if (!this.initialized || this.copying || this.nrows === 0 || this.ncols === 0) return;
    const g = this.sel.range();
    const refusal = copyRefusal(g);
    if (refusal) {
      this.flash(refusal, 6000);
      return;
    }
    const cols: number[] = [];
    for (let c = g.c0; c <= g.c1; c++) cols.push(c);
    const rows: string[][] = [];
    if (withHeader) rows.push(cols.map((c) => this.columns[c]?.name ?? ''));
    const job = { reqs: new Set<number>(), cancelled: false };
    this.copying = job;
    this.updateStatus();
    let cut = 0;
    try {
      for (const [start, count] of rowChunks(g.r0, g.r1, COPY_CHUNK)) {
        const { req, promise } = this.rpc.page(start, count, cols, this.dictsKnown(cols));
        job.reqs.add(req);
        const m = await promise;
        job.reqs.delete(req);
        if (job.cancelled) return;
        const page = decodePage(m.header, m.buffer, m.payloadOffset, m.payloadLength, this.dicts);
        cut += addCopyRows(rows, page, this.columns, cols);
      }
      this.rpc.send({ kind: 'copy', text: toTsv(rows) });
      const n = (g.r1 - g.r0 + 1) * cols.length;
      this.flash(`Copied ${fmtCount(n)} cell${n === 1 ? '' : 's'}${cut ? `; ${fmtCount(cut)} cut at 512 bytes` : ''}.`);
    } catch (e) {
      const err = e as RpcError;
      if (err.code !== 'CANCELLED') {
        const t = errorText('copy', err.code, err.message, err.detail);
        this.flash(t.text, t.logs ? 10_000 : 6000, { error: true, logs: t.logs });
      }
    } finally {
      if (this.copying === job) this.copying = null;
      this.updateStatus();
    }
  }

  private cancelCopy(): void {
    const job = this.copying;
    if (!job) return;
    job.cancelled = true;
    for (const req of job.reqs) this.rpc.cancel(req);
    this.copying = null;
    this.flash('Copy cancelled.');
  }

  // =============================================================================================
  // Status bar and saved state
  // =============================================================================================

  /** A note in the status bar for `ms`. `error` gives it the error color. `logs` offers Show Agent Logs next to it. */
  flash(text: string, ms = 3000, opts: { error?: boolean; logs?: boolean } = {}): void {
    this.transient = { text, until: performance.now() + ms, error: !!opts.error, logs: !!opts.logs };
    this.updateStatus();
    setTimeout(() => this.updateStatus(), ms + 50);
  }

  /** The message of the status bar. `logs`: an error sentence that points to the logs (Show Agent Logs shows). */
  statusText(): { text: string; cls: string; logs?: boolean } {
    if (this.initError) return { text: this.initError.text, cls: 'error', logs: this.initError.logs };
    if (this.restarted) return { text: 'Session restarted', cls: 'busy' };
    if (this.session === 'disconnected') return { text: 'Session disconnected', cls: 'error' };
    if (this.transient && performance.now() < this.transient.until) {
      return { text: this.transient.text, cls: this.transient.error ? 'error' : '', logs: this.transient.logs };
    }
    this.transient = null;
    const err = this.ctl?.errorText();
    if (err) return { text: err, cls: 'error', logs: !!this.ctl?.error?.logs };
    if (this.copying) return { text: this.session === 'busy' ? 'Copying… waiting for the session (Esc cancels)' : 'Copying… (Esc cancels)', cls: 'busy' };
    if (this.session === 'busy') return { text: this.initialized ? 'Session busy · rows load when it finishes' : 'Opening… the session is busy', cls: 'busy' };
    if (!this.initialized) return this.isPreview ? { text: 'Running the query…', cls: 'busy' } : { text: 'Opening…', cls: '' };
    if (this.loadError) return { text: this.loadError.text, cls: 'error', logs: this.loadError.logs };
    if (this.lastBlank) return { text: 'Loading…', cls: '' };
    return { text: '', cls: '' };
  }

  private updateStatus(): void {
    this.updateJob();
    const s = this.statusText();
    const key = `${s.cls}|${s.logs ? 1 : 0}|${s.text}`;
    if (key === this.statusShown) return;
    this.statusShown = key;
    this.el.stMsg.textContent = s.text;
    this.el.stMsg.className = s.cls;
    this.el.stLogs.classList.toggle('show', !!s.logs);
  }

  private jobShown = '';
  private jobTimer: ReturnType<typeof setTimeout> | undefined;

  /** The note of the running job, then (after 1 s) its percentage, bar and Cancel. Or the TOO_SLOW question. */
  jobText(): string | null {
    const q = this.ctl?.question;
    if (q) return q.text;
    return this.ctl?.jobStatus()?.text ?? null;
  }

  private updateJob(): void {
    const ctl = this.ctl;
    const q = ctl?.question ?? null;
    const st = q ? null : ctl?.jobStatus() ?? null;
    const text = q ? q.text : st?.text ?? '';
    const bar = !!st?.showBar && st.fraction !== null;
    const key = `${text}|${bar ? Math.round((st?.fraction ?? 0) * 200) : -1}|${!!q}|${!!st?.showBar}`;
    if (st && !st.showBar && !this.jobTimer) {
      // Show the bar after one second, also without new progress.
      this.jobTimer = setTimeout(() => {
        this.jobTimer = undefined;
        this.updateStatus();
      }, 1050);
    }
    if (key === this.jobShown) return;
    this.jobShown = key;
    this.el.stJob.classList.toggle('show', !!q || !!st);
    this.el.stJob.classList.toggle('busy', !!st);
    this.el.jobText.textContent = text;
    this.el.jobBar.style.display = bar ? '' : 'none';
    if (bar) this.el.jobFill.style.width = `${Math.round((st!.fraction ?? 0) * 100)}%`;
    this.el.jobConfirm.style.display = q ? '' : 'none';
    if (q) this.el.jobConfirm.textContent = q.confirm;
    this.el.jobCancel.style.display = q || st?.showBar ? '' : 'none';
  }

  /**
   * Marks the view state to save at the end of the frame (one time in each frame at most). VS Code destroys
   * a hidden webview without a warning, so the state must already be saved when that occurs.
   */
  private scheduleSave(): void {
    if (!this.initialized) return;
    this.stateDirty = true;
    this.invalidate();
  }

  /** Saves the view state now (also called when the page is hidden). */
  saveNow(): void {
    if (!this.initialized) return;
    this.stateDirty = false;
    this.save({
      viewKey: this.viewKey, top: this.top, scrollX: this.scrollX, widths: this.layout.userWidths(),
      anchor: { ...this.sel.anchor }, active: { ...this.sel.active }, ...(this.uiState?.() ?? {}),
    });
  }

  /** The filter row or the search box changed. Save with the next frame. */
  uiChanged(): void {
    this.scheduleSave();
  }

  /** The saved state that this grid started with, when it is for the same table. */
  get restoredState(): SavedState | undefined {
    return this.restore && this.restore.viewKey === this.viewKey ? this.restore : undefined;
  }

  // =============================================================================================
  // Benchmark and test hooks
  // =============================================================================================

  get cacheBytes(): number { return this.cache.bytes; }
  get tileCount(): number { return this.cache.size; }
  get inflightCount(): number { return this.inflight.size; }
  get contentWidth(): number { return this.layout.total; }
  get viewWidth(): number { return this.bodyW; }
  get viewHeight(): number { return this.bodyH; }
  get canvas(): HTMLCanvasElement { return this.el.canvas; }
  get rowHeight(): number { return this.th.rowH; }

  /** Moves the vertical thumb as a drag would (benchmark thumb sweeps). null ends the drag. */
  dragThumbTo(fraction: number | null): void {
    if (fraction === null) {
      if (this.drag?.kind === 'v') this.drag = null;
      this.invalidate();
      return;
    }
    this.drag = { kind: 'v', grab: 0 };
    const vt = this.vThumb();
    this.setTop(rowFromThumb(clamp(fraction, 0, 1) * (this.bodyH - vt.h), this.bodyH, vt.h, this.nrows, this.visRows));
    this.invalidate();
  }

  /**
   * For tests only: selects cell (r, c), draws it as the grid with or without focus would, and reads its pixels
   * inside the border (without the active-cell outline and the column line). The fill is the most frequent
   * pixel. The ink is the pixel that is most different from it: the center of the glyphs of the text.
   */
  probeSelection(r: number, c: number, focused: boolean): SelectionPixels | undefined {
    if (!this.initialized || this.nrows === 0 || this.ncols === 0) return undefined;
    r = clamp(r, 0, this.nrows - 1);
    c = clamp(c, 0, this.ncols - 1);
    this.sel.moveTo(r, c, false, this.nrows, this.ncols);
    this.reveal(r, c);
    this.forceFocus = focused;
    try {
      this.draw();
    } finally {
      this.forceFocus = null;
    }
    this.invalidate(); // the next frame draws the real focus state again
    const vp = this.viewport();
    const th = this.th;
    const x = this.rownumW + this.layout.left(c) - this.scrollX;
    const y = th.headerH + (r - vp.r0) * th.rowH - (this.top - vp.r0) * th.rowH;
    const inset = 4;
    const px = Math.round((x + inset) * this.dpr), py = Math.round((y + inset) * this.dpr);
    const pw = Math.max(1, Math.round((this.layout.width(c) - 2 * inset) * this.dpr));
    const ph = Math.max(1, Math.round((th.rowH - 2 * inset) * this.dpr));
    const data = this.ctx.getImageData(px, py, pw, ph).data;
    const counts = new Map<number, number>();
    for (let i = 0; i < data.length; i += 4) {
      const k = ((data[i]! << 24) | (data[i + 1]! << 16) | (data[i + 2]! << 8) | data[i + 3]!) >>> 0;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    let fillKey = 0, best = -1;
    for (const [k, n] of counts) if (n > best) { best = n; fillKey = k; }
    const fill = [fillKey >>> 24, (fillKey >>> 16) & 255, (fillKey >>> 8) & 255, fillKey & 255];
    let ink = fill, far = -1;
    for (let i = 0; i < data.length; i += 4) {
      const d = Math.abs(data[i]! - fill[0]!) + Math.abs(data[i + 1]! - fill[1]!) + Math.abs(data[i + 2]! - fill[2]!);
      if (d > far) { far = d; ink = [data[i]!, data[i + 1]!, data[i + 2]!, data[i + 3]!]; }
    }
    const tile = this.cache.peek(tileKey(this.grid, Math.floor(r / TILE_ROWS), Math.floor(c / GROUP_COLS)));
    return {
      focused, text: tile ? tile.cell(c, r - tile.rowStart) : '', fill, ink, contrast: contrastRatio(fill, ink),
      themeFill: focused ? th.selection : th.selectionInactive, themeText: focused ? th.selectionFg : th.selectionInactiveFg,
    };
  }

  snapshot(): GridSnapshot {
    const vp = this.viewport();
    const sample: string[][] = [];
    for (let r = vp.r0; r <= Math.min(vp.r1, vp.r0 + 2); r++) {
      const row: string[] = [];
      for (let c = vp.c0; c <= Math.min(vp.c1, vp.c0 + 2); c++) {
        const t = this.cache.peek(tileKey(this.grid, Math.floor(r / TILE_ROWS), Math.floor(c / GROUP_COLS)));
        row.push(t ? t.cell(c, r - t.rowStart) : '');
      }
      sample.push(row);
    }
    const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
    const clippedCols: number[] = [];
    for (let c = vp.c0; c <= vp.c1 && c < this.ncols; c++) {
      if (this.layout.userSized.has(c) || this.layout.width(c) >= MAX_AUTO_COL_W) continue;
      const tiles: TileData[] = [];
      for (let b = Math.floor(vp.r0 / TILE_ROWS); b <= Math.floor(Math.max(vp.r0, vp.r1) / TILE_ROWS); b++) {
        const t = this.cache.peek(tileKey(this.grid, b, Math.floor(c / GROUP_COLS)));
        if (t) tiles.push(t);
      }
      if (tiles.length && this.fitWidth(c, tiles, AUTOFIT_ROWS) > this.layout.width(c) + 1) clippedCols.push(c);
    }
    const rowNumbers: number[] = [];
    for (let r = vp.r0; r <= Math.min(vp.r1, vp.r0 + 4); r++) {
      const t = this.cache.peek(tileKey(this.grid, Math.floor(r / TILE_ROWS), Math.floor(vp.c0 / GROUP_COLS)));
      if (!t) break;
      rowNumbers.push((t.rowId(r - t.rowStart) ?? r) + 1);
    }
    return {
      sortKeys: this.sortKeys, filters: this.ctl?.applied.filters ?? [], search: this.ctl?.applied.search?.text ?? '',
      viewVersion: this.viewVersion, jobText: this.jobText(), errorText: this.ctl?.errorText() ?? null, rowNumbers,
      sortClickToPaintMs: this.sortTiming?.paintedAt != null ? this.sortTiming.paintedAt - this.sortTiming.clickAt : null,
      initialized: this.initialized, nrows: this.nrows, ncols: this.ncols, top: this.top, scrollX: this.scrollX,
      session: this.session, statusText: this.statusText().text, logsLink: this.el.stLogs.classList.contains('show'), blank: this.lastBlank, sample,
      firstRow: vp.r0, firstCol: vp.c0, cacheBytes: this.cache.bytes, tiles: this.cache.size, inflight: this.inflight.size,
      counters: { ...this.counters },
      heapMB: mem ? +(mem.usedJSHeapSize / 1048576).toFixed(1) : null,
      firstPaintAt: this.firstPaintAt,
      clippedCols,
    };
  }
}
