/**
 * The message contract between the extension (src/views/variablesView.ts, variablesModel.ts) and
 * the Variables pane webview (webview/variables/). Types only. The two sides import this file.
 *
 * As in messages.ts, each message carries `epoch`, a random number that the webview selects each time its
 * document loads. Each side discards the messages of a different epoch.
 */
import type { ErrorCode, Path, VarInfo } from '../../protocol/types.ts';

export type PaneSessionState = 'idle' | 'busy' | 'disconnected';

export interface SessionSummary {
  id: string;
  label: string;
  language: string;
  kind: string;
  state: PaneSessionState;
  /** Date.now() when the session last completed code. */
  lastExecAt?: number;
}

/** The pane gets children in groups of this size (protocol MAX_CHILDREN). */
export const CHILDREN_PAGE = 100;

/** One search result: a top-level variable of a session. */
export interface SearchHit {
  sessionId: string;
  sessionLabel: string;
  /** 0 exact, 1 prefix, 2 substring. */
  rank: number;
  info: VarInfo;
  /** The session is busy (its last list), or a new list comes soon. */
  note?: 'running' | 'updating';
}

// ---- webview → extension ------------------------------------------------------------------------

export interface VReadyMsg { kind: 'ready'; epoch: number }
/** The user selected a session in the header. */
export interface VSelectMsg { kind: 'selectSession'; epoch: number; sessionId: string }
export interface VGetChildrenMsg { kind: 'getChildren'; epoch: number; req: number; sessionId: string; path: Path; offset: number }
/** Open in the table viewer (double-click or the table icon). */
export interface VOpenMsg { kind: 'open'; epoch: number; sessionId: string; info: VarInfo }
export interface VCopyMsg { kind: 'copy'; epoch: number; text: string }
export interface VLogMsg { kind: 'log'; epoch: number; level: 'debug' | 'info' | 'warn' | 'error'; text: string }
export interface VProbeResultMsg { kind: 'probeResult'; epoch: number; probe: number; snapshot: PaneSnapshot }
/** The pin button: stop the follow mode (pinned) or start it again. */
export interface VPinMsg { kind: 'pin'; epoch: number; pinned: boolean }
/** The text of the search field changed (empty: back to the tree). */
export interface VSearchMsg { kind: 'search'; epoch: number; req: number; query: string }
/** The search field got the focus: the extension gets the variables of each session with an old list, one time. */
export interface VSearchFocusMsg { kind: 'searchFocus'; epoch: number }
/** Enter on a result: show that session (without the pin) and show the variable. */
export interface VRevealMsg { kind: 'reveal'; epoch: number; sessionId: string; name: string }
/** The "Attach…" link in the empty state. */
export interface VAttachMsg { kind: 'attach'; epoch: number }

/** The user clicked an error row that points to the logs: Show Agent Logs. */
export interface VShowLogsMsg { kind: 'showLogs'; epoch: number }

export type FromPane = VReadyMsg | VSelectMsg | VGetChildrenMsg | VOpenMsg | VCopyMsg | VLogMsg | VProbeResultMsg
  | VPinMsg | VSearchMsg | VSearchFocusMsg | VRevealMsg | VAttachMsg | VShowLogsMsg;

// ---- extension → webview ------------------------------------------------------------------------

/**
 * The live sessions and the session on the screen. Sent each time a session is added, removed or gets a new
 * label, and at each change. `seq` increases with each message (tests record when the webview applied it: the
 * follow latency). `restart`: the restart of the session replaced the session on the screen. The webview keeps
 * the expanded rows by path. `notice`: a line for the empty state (for example, Jupyter access denied).
 */
export interface VSessionsMsg {
  kind: 'sessions'; epoch: number; list: SessionSummary[]; current: string | null; pinned: boolean; seq: number;
  restart?: boolean; notice?: string;
}
/**
 * The variables of the current session: a full list (`full`) or the differences, exactly as the registry
 * applied them. The webview never draws everything again for differences.
 */
export interface VVarsMsg { kind: 'vars'; epoch: number; sessionId: string; generation: number; full: boolean; changed: VarInfo[]; removed: string[] }
export interface VStateMsg { kind: 'state'; epoch: number; sessionId: string; state: PaneSessionState; lastExecAt?: number }
export interface VChildrenMsg { kind: 'children'; epoch: number; req: number; items: VarInfo[]; total: number | null }
export interface VChildrenErrorMsg { kind: 'childrenError'; epoch: number; req: number; code: ErrorCode; message: string }
/**
 * For tests only: reply with probeResult. With `bench`, first draw that number of synthetic variables. With
 * `type`, first put that text in the search field, as if the user typed it. With `enterHit`, push Enter on that result.
 * With `expand`, click the expand arrow of that top-level variable (it toggles).
 */
export interface VProbeMsg { kind: 'probe'; epoch: number; probe: number; bench?: number; type?: string; enterHit?: number; expand?: string }
/** The results for the query of search request `req` (sent again when lists arrive). */
export interface VSearchResultMsg { kind: 'searchResult'; epoch: number; req: number; query: string; hits: SearchHit[]; total: number }
/** After a `sessions` and a `vars` message for this session: select the row of the variable (with its group expanded). */
export interface VRevealVarMsg { kind: 'revealVar'; epoch: number; sessionId: string; name: string }

export type ToPane = VSessionsMsg | VVarsMsg | VStateMsg | VChildrenMsg | VChildrenErrorMsg | VProbeMsg | VSearchResultMsg | VRevealVarMsg;

// ---- tests ----------------------------------------------------------------------------------------

export interface PaneSnapshot {
  current: string | null;
  sessions: number;
  /** The rows in the flat list (groups, variables, children). */
  rows: number;
  /** The first rows on the screen: [name, type, size, value]. */
  visible: [string, string, string, string][];
  /** The row elements whose content the last draw wrote again. */
  lastUpdatedRows: number;
  /** The row elements that the draw for the last `vars` message wrote again (-1: none yet). */
  lastVarsUpdatedRows: number;
  /** The time of the last draw, in ms. */
  lastRenderMs: number;
  /** With a bench probe: a full draw of N rows, and the differences of one variable after it. */
  bench?: { count: number; fullMs: number; diffMs: number; diffUpdatedRows: number };
  pinned: boolean;
  /** The last applied `sessions` message, and the time (performance.timeOrigin + performance.now(), after the draw). */
  sessionsSeq: number;
  sessionsAppliedAt: number;
  /** The last 100 applied `sessions` messages: [seq, appliedAt]. */
  sessionsApplied: [number, number][];
  /** The key of the selected row (a path key for variables), or null. */
  selected: string | null;
  /** The text of the search field, and the results on the screen: [name, session label, note]. */
  searchQuery: string;
  searchHits: [string, string, string][];
  searchTotal: number;
  emptyText: string;
  /**
   * The column layout: the width of the pane, the column headers on the screen (a narrow pane hides Size, then
   * Type), the width of the Value column, and the row elements whose content is higher than 22 px (none expected).
   */
  layout: { width: number; columns: string[]; valueWidth: number; rowsOverflowing: number };
  /** For the soak test: the JS heap in use of the webview (MB), or null where the browser does not give it. */
  heapMB?: number | null;
}
