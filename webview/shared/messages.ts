/**
 * The message contract between the extension (src/views/) and the table viewer webview (webview/grid/).
 * Types only, and some constants. No DOM, Node or VS Code imports, so that the two sides can import this file.
 *
 * Each message carries `epoch`: a random number that the webview selects each time its document loads.
 * The extension adds the epoch of the latest `ready` to its replies, and each side discards messages of a
 * different epoch. Thus a reloaded webview never gets replies to requests that it did not send.
 */
import type { ColumnInfo, ErrorCode, ErrorDetail, Filter, LevelsProfile, PageHeader, RangeProfile, SortKey, ViewChangeResult } from '../../protocol/types.ts';

export type GridSessionState = 'idle' | 'busy' | 'disconnected';

/** The maximum size of get_cell, in bytes. */
export const MAX_CELL_FETCH_BYTES = 1024 * 1024;
/** The grid refuses copies of more cells than this number. */
export const MAX_COPY_CELLS = 100_000;

// ---------------------------------------------------------------------------------------------
// Webview → extension
// ---------------------------------------------------------------------------------------------

/** The document of the webview loaded (the first load, after it was hidden, or after a reload). */
export interface ReadyMsg { kind: 'ready'; epoch: number }

export interface GetPageMsg {
  kind: 'getPage';
  epoch: number;
  req: number;
  rowStart: number;
  rowCount: number;
  columns: number[];
  /** The dictionary versions that the webview holds, by column index. The relay sends them to the agent without changes. */
  dictsKnown: { [col: string]: number };
}

export interface CancelMsg { kind: 'cancel'; epoch: number; req: number }

export interface GetCellMsg { kind: 'getCell'; epoch: number; req: number; row: number; col: number }

export interface CopyMsg { kind: 'copy'; epoch: number; text: string }

export interface LogMsg { kind: 'log'; epoch: number; level: 'debug' | 'info' | 'warn' | 'error'; text: string }

/** For benchmarks only: asks the extension to operate the agent (for example `run 2000`). */
export interface BenchControlMsg { kind: 'benchControl'; epoch: number; command: string }

export interface BenchResultMsg { kind: 'benchResult'; epoch: number; result: unknown }

export interface ProbeResultMsg { kind: 'probeResult'; epoch: number; probe: number; snapshot: GridSnapshot }

/** The user pushed Reopen after the data changed: close the agent view and open the path again. */
export interface ReopenMsg { kind: 'reopen'; epoch: number }

/** Global search (`search` of set_filter). */
export interface SearchSpec { text: string; case_sensitive?: boolean }

/** Sort the view (set_sort). Empty keys: back to the order of the table. The reply is viewChanged or viewError. */
export interface SetSortMsg { kind: 'setSort'; epoch: number; req: number; keys: SortKey[] }

/** Filter and search the view (set_filter). The set replaces the previous set. */
export interface SetFilterMsg { kind: 'setFilter'; epoch: number; req: number; filters: Filter[]; search?: SearchSpec }

/** A column profile for a filter widget (column_profile). The reply is profile or profileError. */
export interface GetProfileMsg { kind: 'getProfile'; epoch: number; req: number; col: number; profile: 'range' | 'levels' }

/** "Data changed — Reapply": open the view again and apply the sort and filter again. */
export interface ReapplyMsg { kind: 'reapply'; epoch: number }

/** "Show Agent Logs", which the grid offers with an error sentence that points to the logs (errorText.ts). */
export interface ShowLogsMsg { kind: 'showLogs'; epoch: number }

/** The user asked for the size of the full result of a preview: run the full query and count its rows. */
export interface CountRowsMsg { kind: 'countRows'; epoch: number }
/** Stop that count. */
export interface StopCountMsg { kind: 'stopCount'; epoch: number }

export type FromWebview =
  | ReadyMsg | GetPageMsg | CancelMsg | GetCellMsg | CopyMsg | LogMsg | BenchControlMsg | BenchResultMsg | ProbeResultMsg | ReopenMsg
  | SetSortMsg | SetFilterMsg | GetProfileMsg | ReapplyMsg | ShowLogsMsg | CountRowsMsg | StopCountMsg;

// ---------------------------------------------------------------------------------------------
// Extension → webview
// ---------------------------------------------------------------------------------------------

export interface InitMsg {
  kind: 'init';
  epoch: number;
  /** Identifies the view, to restore the saved scroll state: the same key means the same table. */
  viewKey: string;
  title: string;
  sessionLabel: string;
  nrows: number;
  columns: ColumnInfo[];
  session: GridSessionState;
  /** The optional functions of the agent (hello.capabilities): "filter.regex" shows the regex mode. */
  capabilities: string[];
  /** The sort and filter of the agent view (after a hide and show, a Reopen or a re-apply). */
  applied: AppliedView;
  /** The view has only the first rows of a lazy query. `complete`: the query has no more rows. */
  preview?: { complete: boolean };
}

/** The size of the full result of a preview (estimate_collect), after init and at each change. */
export interface PreviewSizeMsg { kind: 'previewSize'; epoch: number; size: PreviewSize }
export type PreviewSize =
  /** `full`: the count that the user asked for. `nrows`: the rows until now. */
  | { state: 'running'; full: boolean; nrows?: number }
  /** An exact row count, with an estimate of the bytes. */
  | { state: 'done'; nrows: number; bytes?: number }
  /** The count stopped early: minimum values. */
  | { state: 'partial'; nrows: number; bytes?: number }
  /** Only the full query can tell. */
  | { state: 'unknown' }
  | { state: 'failed'; code: ErrorCode; message: string };

/** The content of the agent view, as the relay last saw it with a successful result. */
export interface AppliedView {
  keys: SortKey[];
  filters: Filter[];
  search?: SearchSpec;
  /** The view_version of the last result, and its visible rows. */
  version: number;
  nrowsVisible: number;
}

/** open_view failed. The tab shows the message. */
export interface InitErrorMsg { kind: 'initError'; epoch: number; code: ErrorCode; message: string }

export interface PageMsg {
  kind: 'page';
  epoch: number;
  req: number;
  header: PageHeader;
  /** The buffer of the response frame, sent without changes. */
  buffer: ArrayBuffer;
  payloadOffset: number;
  payloadLength: number;
}

export interface PageErrorMsg { kind: 'pageError'; epoch: number; req: number; code: ErrorCode; message: string }

export interface CellMsg { kind: 'cell'; epoch: number; req: number; text: string; truncated: boolean }

export interface CellErrorMsg { kind: 'cellError'; epoch: number; req: number; code: ErrorCode; message: string }

export interface SessionMsg { kind: 'session'; epoch: number; state: GridSessionState }

/**
 * The agent sent view_stale: the status bar shows "Data changed · Reopen" (or "Variable removed").
 * - data_changed: the name or the entry of a container now holds a different object. Pages come from the old
 *   object while it is alive, then they fail with STALE.
 * - shape_changed: the same object, with new rows or columns. Pages fail with STALE.
 * - removed: the object is gone. Pages fail with STALE.
 * - restarted: the session restarted (a kernel restart: the same notebook, a new process). The
 *   status bar shows "Session restarted". Reopen opens the same path in the new session, in the same tab.
 */
export interface StaleMsg {
  kind: 'stale';
  epoch: number;
  reason: StaleReason;
  /**
   * The view was sorted or filtered, and the re-apply took too much time to do it without a question
   * (or it failed): the status bar shows "Data changed — Reapply" instead of "Data changed · Reopen".
   */
  reapply?: boolean;
}
export type StaleReason = 'data_changed' | 'shape_changed' | 'removed' | 'restarted';

/** For benchmarks only: run the scripted benchmark and reply with benchResult. */
export interface BenchMsg { kind: 'bench'; epoch: number; plan: BenchPlan }

/**
 * For tests only: reply with probeResult. With `selectCell`, first select that cell, draw it as the grid with
 * (or without) focus would, and measure its pixels (`GridSnapshot.selectionPixels`).
 */
export interface ProbeMsg { kind: 'probe'; epoch: number; probe: number; selectCell?: { r: number; c: number; focused: boolean }; act?: GridAction }

/** For tests only: a user action, done through the same code as the real control, before the snapshot. */
export type GridAction =
  | { kind: 'clickHeader'; col: number; shift?: boolean }
  | { kind: 'search'; text: string }
  | {
    kind: 'filter'; col: number; text?: string; mode?: 'contains' | 'starts_with' | 'equals' | 'regex'; min?: string; max?: string;
    /** For the soak test: the checked values of a levels widget, the missing-values menu, or clear the widget of the column. */
    values?: (string | number | boolean | null)[]; missing?: 'hide' | 'only'; clear?: boolean;
  }
  /** Enter in the first box of the filter widget of the column (the filter row must be open). */
  | { kind: 'filterEnter'; col: number }
  | { kind: 'toggleFilters' }
  | { kind: 'cancelJob' }
  | { kind: 'confirm' }
  | { kind: 'reapply' }
  | { kind: 'goToRow'; row: number }
  /** The button of the preview banner (count the rows, or stop the count). */
  | { kind: 'previewButton' }
  /** For the soak test: select a range and copy it (Ctrl+C). Open the full text of a cell, and close it. */
  | { kind: 'copy'; r0: number; c0: number; r1: number; c1: number }
  | { kind: 'popover'; r: number; c: number }
  | { kind: 'closePopover' };

/** A setSort or setFilter was successful. */
export interface ViewChangedMsg { kind: 'viewChanged'; epoch: number; req: number; result: ViewChangeResult }

/** A setSort or setFilter failed (TOO_LARGE, TOO_SLOW, CANCELLED, …). The view keeps its previous state. */
export interface ViewErrorMsg { kind: 'viewError'; epoch: number; req: number; code: ErrorCode; message: string; detail?: ErrorDetail }

/**
 * The progress of a running setSort or setFilter (the progress events of the agent). Phase "first_screen": the
 * grid can get the first rows of the new order now. `req` is REAPPLY_REQ for the re-apply of the relay.
 */
export interface ProgressMsg { kind: 'progress'; epoch: number; req: number; done: number; total: number; phase?: string }

export interface ProfileMsg { kind: 'profile'; epoch: number; req: number; result: RangeProfile | LevelsProfile }

export interface ProfileErrorMsg { kind: 'profileError'; epoch: number; req: number; code: ErrorCode; message: string }

/** The `req` of the progress messages for the re-apply of the relay (ReapplyMsg). */
export const REAPPLY_REQ = -1;

export type ToWebview =
  | InitMsg | InitErrorMsg | PageMsg | PageErrorMsg | CellMsg | CellErrorMsg | SessionMsg | StaleMsg | BenchMsg | ProbeMsg
  | ViewChangedMsg | ViewErrorMsg | ProgressMsg | ProfileMsg | ProfileErrorMsg | PreviewSizeMsg;

// ---------------------------------------------------------------------------------------------
// Benchmark and probe payloads
// ---------------------------------------------------------------------------------------------

export type BenchPhaseName = 'baseline' | 'wheel' | 'wheel-cold' | 'thumb-sweep' | 'jumps' | 'busy' | 'hscroll' | 'soak';

export interface BenchPlan {
  phases: BenchPhaseName[];
  /** The length of the soak part. */
  soakMs: number;
  /** The wheel speed in CSS pixels per second (6,000 is a hard fling on a trackpad). */
  wheelPxPerS: number;
  seed: number;
}

/** The current content of the grid, for tests. */
export interface GridSnapshot {
  initialized: boolean;
  nrows: number;
  ncols: number;
  top: number;
  scrollX: number;
  session: GridSessionState;
  statusText: string;
  /** "Show Agent Logs" shows next to the status text. */
  logsLink: boolean;
  /** The last frame drew placeholders. */
  blank: boolean;
  /** The text of the visible cells, row by row, over the first visible rows and columns. */
  sample: string[][];
  firstRow: number;
  firstCol: number;
  cacheBytes: number;
  tiles: number;
  inflight: number;
  counters: GridCounters;
  heapMB: number | null;
  /** Date.now() in the webview when all visible cells were first drawn, or null. */
  firstPaintAt: number | null;
  /** The stale reason in the status bar, or null. */
  stale?: StaleReason | null;
  /** The stale note offers Reapply. */
  reapply?: boolean;
  /** The sort keys and filters of the view as the grid shows them, the search text, and the highest view_version that the grid saw. */
  sortKeys?: SortKey[];
  filters?: Filter[];
  search?: string;
  viewVersion?: number;
  /** The progress text of the running job ("Sorting… 45%"), or null. The last error sentence, or null. */
  jobText?: string | null;
  errorText?: string | null;
  /** The preview banner: its text, the text about the full result, its button (null when hidden), and the note about the cost of the button. Null for a normal table. */
  preview?: { text: string; size: string; note: string; button: string | null } | null;
  /** The filter row is open. */
  filterRow?: boolean;
  /** The original row numbers (row_ids + 1, as shown) of the first visible rows, when they are loaded. */
  rowNumbers?: number[];
  /** The time from the last header click to the first frame that draws the new order completely (ms), or null. */
  sortClickToPaintMs?: number | null;
  /** Only for a probe with `selectCell`. */
  selectionPixels?: SelectionPixels;
  /**
   * The visible columns (automatic width, below the width limit) whose loaded values on the screen are wider than
   * the column. Empty when all values fit.
   */
  clippedCols?: number[];
  /** The narrowest input of the filter row on the screen (CSS px), or null when the row is closed. */
  filterInputMinW?: number | null;
}

/** The pixels of a selected cell, inside its border: the fill, and the pixel that is most different from it (the text). */
export interface SelectionPixels {
  focused: boolean;
  text: string;
  /** RGBA, 0 to 255. */
  fill: number[];
  ink: number[];
  /** The WCAG contrast ratio between the ink and the fill (1 to 21). */
  contrast: number;
  /** The theme colors that the grid used. */
  themeFill: string;
  themeText: string;
}

export interface GridCounters {
  pagesRequested: number;
  pagesReceived: number;
  cancelsSent: number;
  pageErrors: number;
  framesDrawn: number;
  blankFrames: number;
}
