/**
 * Env vieweR wire protocol, version 1. This file is the primary definition of the protocol.
 * `npm run schema` makes the JSON Schema in protocol/schema/ from this file.
 * All agents must pass the cases in protocol/conformance/.
 *
 * Frame layout (little-endian), refer to protocol/README.md:
 *   u32 frame_len | u32 header_len | header (UTF-8 JSON object) | payload (bytes)
 *
 * Conventions
 * - All integers in a header are below 2^53, so that JavaScript reads them exactly.
 *   64-bit values that can be larger (filter bounds, profile minimum and maximum) go as decimal strings.
 * - Row and column numbers start at 0 in all languages.
 * - Binary data is only in the payload. Headers point into it with BufRef.
 * - Only the extension sends requests. Only agents send events.
 */

// ---------------------------------------------------------------------------------------------
// Constants (not part of the schema)
// ---------------------------------------------------------------------------------------------

export const PROTOCOL_VERSION = 1;
/** The oldest protocol version that the extension accepts. */
export const PROTOCOL_MIN_VERSION = 1;
/** The largest frame_len that a receiver accepts after the handshake. */
export const MAX_FRAME_LEN = 64 * 1024 * 1024;
/** The largest frame_len that a receiver accepts before the handshake is complete. */
export const MAX_HANDSHAKE_FRAME_LEN = 64 * 1024;
/** An agent must send hello within this time after it connects. */
export const HANDSHAKE_TIMEOUT_MS = 5000;
/** Payload offsets (BufRef.offset) and the payload start are multiples of this value. */
export const PAYLOAD_ALIGN = 8;
/** A page cuts string cells at this number of UTF-8 bytes and sets their bit in `truncated`. */
export const MAX_CELL_BYTES = 512;
/** The largest categorical dictionary that goes as dict32. Larger dictionaries go as plain utf8. */
export const MAX_DICT_LEVELS = 10000;
/** The maximum number of children in one list. */
export const MAX_CHILDREN = 100;
/** The maximum number of characters in VarInfo.summary. */
export const MAX_SUMMARY_CHARS = 200;

// ---------------------------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------------------------

/**
 * A non-negative integer below 2^53.
 * @asType integer
 * @minimum 0
 * @maximum 9007199254740991
 */
export type Count = number;

/**
 * A request ID: a positive integer below 2^31, unique for each connection.
 * @asType integer
 * @minimum 1
 * @maximum 2147483647
 */
export type ReqId = number;

// ---------------------------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------------------------

/** Any frame header. */
export type Header = Hello | Welcome | Reject | Request | Response | EventMsg;

/** How the session that holds the agent runs. */
export type SessionKind =
  /** A REPL in a terminal: the Python terminal REPL, the REPL of the Julia extension, plain `julia`. */
  | 'repl'
  /** The Native REPL of the Python extension (`python_server.py`, a child process of the extension host). */
  | 'native_repl'
  /** A Jupyter kernel: a notebook or the Interactive Window. */
  | 'kernel';

/** The first frame from the agent. */
export interface Hello {
  type: 'hello';
  /** The protocol version that the agent uses. */
  protocol: Count;
  /** The value of VARPANE_TOKEN. */
  token: string;
  /** "python", "julia". Any string is permitted, so that a new language needs no change to the extension. */
  language: string;
  /** For example "3.14.0" or "1.13.3". */
  language_version: string;
  agent_version: string;
  kind: SessionKind;
  /** Free text for logs and labels: "pyrepl", "basic", "python_server", "vscode-julia", "ipykernel", "ijulia". */
  frontend?: string;
  /** The label that the agent suggests. The extension can replace it. */
  label: string;
  pid: Count;
  /** The parent process ID. It links a session to its terminal. */
  ppid?: Count;
  /** A copy of VARPANE_LINK_ID, which the Jupyter bridge sets in its injection snippet. */
  link_id?: string;
  cwd: string;
  /** Optional features, for example "sort.multi", "filter.regex". */
  capabilities: string[];
}

/** The reply of the extension to a valid hello. */
export interface Welcome {
  type: 'welcome';
  /** The protocol version of this connection. */
  protocol: Count;
  session_id: string;
  extension_version: string;
}

/** The extension sends this frame instead of welcome when the token is correct but the protocol version is not supported. Then the socket closes. */
export interface Reject {
  type: 'reject';
  code: 'UNSUPPORTED';
  message: string;
  /** Supported protocol versions, inclusive: [min, max]. */
  supported: [Count, Count];
}

/** From the extension to the agent. `id` is a positive integer below 2^31, unique for each connection. */
export type Request = {
  [M in Method]: { type: 'request'; id: ReqId; method: M; params: RequestMap[M]['params'] };
}[Method];

/** From the agent to the extension: exactly one of `result` and `error`. */
export type Response = ResponseOk | ResponseErr;

export interface ResponseOk {
  type: 'response';
  id: ReqId;
  result: Result;
}

export interface ResponseErr {
  type: 'response';
  id: ReqId;
  error: ProtoError;
}

/** From the agent to the extension, without a request. */
export type EventMsg = {
  [E in EventName]: { type: 'event'; method: E; params: EventMap[E] };
}[EventName];

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

export type ErrorCode =
  /** Not sufficient memory for the operation. detail: needed_bytes, available_bytes. */
  | 'TOO_LARGE'
  /** The operation would take too much time. detail: estimated_ms. */
  | 'TOO_SLOW'
  /** User code runs. Try again when the session is idle. */
  | 'BUSY'
  /** A `cancel` request stopped the operation. */
  | 'CANCELLED'
  /** The object or the view changed after the extension opened it or got it in a list. */
  | 'STALE'
  /** The path or view does not exist. */
  | 'NOT_FOUND'
  /** An unknown method, or a function that this agent does not have. */
  | 'UNSUPPORTED'
  /** Incorrect params. */
  | 'BAD_REQUEST'
  /** A lazy query of the user failed (a preview or its row count). The message tells the reason. */
  | 'QUERY_FAILED'
  /** A defect in the agent. */
  | 'INTERNAL'
  /** Not sent through the socket. The extension uses it to fail the pending requests when a socket closes. */
  | 'DISCONNECTED';

export interface ProtoError {
  code: ErrorCode;
  /** One plain sentence. */
  message: string;
  detail?: ErrorDetail;
}

export interface ErrorDetail {
  needed_bytes?: Count;
  available_bytes?: Count;
  estimated_ms?: Count;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------------------------
// Paths and variables
// ---------------------------------------------------------------------------------------------

/** One step of a path. Agents make paths. The extension only sends them back. A path is not code. */
export type PathElem = NameElem | AttrElem | IndexElem | KeyElem | EntryElem;
/** A top-level variable. */
export interface NameElem { name: string }
/** A Python attribute or a Julia field. */
export interface AttrElem { attr: string }
/** A position in a sequence, 0-based. */
export interface IndexElem { index: Count }
/** A dict key that is a JSON scalar. */
export interface KeyElem { key: string | number | boolean | null }
/** The n-th entry (from 0) in iteration order, for keys that are not JSON scalars. */
export interface EntryElem { entry: Count }
export type Path = PathElem[];

export type VarKind = 'table' | 'array' | 'scalar' | 'string' | 'collection' | 'function' | 'module' | 'lazy' | 'other';

export interface VarInfo {
  /** Display name: "df", "'a'", "[3]", ".x". */
  name: string;
  path: Path;
  type_name: string;
  kind: VarKind;
  /** One line, 200 characters at most. */
  summary: string;
  shape?: Count[];
  /** Only byte counts that are fast to get. */
  size_bytes?: Count;
  /** `size_bytes` is a minimum value. If absent, false. */
  size_is_lower_bound?: boolean;
  has_children: boolean;
  /** The table viewer can open this value. */
  viewable: boolean;
  /** A lazy query: the table viewer can show its first rows (open_view with `preview`), which runs the query, or it tells why there is no preview. If absent, false. */
  previewable?: boolean;
}

// ---------------------------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------------------------

export type LogicalType =
  | 'int8' | 'int16' | 'int32' | 'int64'
  | 'uint8' | 'uint16' | 'uint32' | 'uint64'
  | 'float32' | 'float64'
  | 'bool' | 'string' | 'categorical'
  | 'date' | 'datetime' | 'duration' | 'time'
  | 'decimal' | 'object';

export type TimeUnit = 's' | 'ms' | 'us' | 'ns';

export interface ColumnInfo {
  /** For display only. The protocol always identifies a column by its index (from 0). */
  name: string;
  logical_type: LogicalType;
  /** The native type, for the tooltip of the header: "Int64", "category", "String". */
  type_name: string;
  /** For datetime, duration and time. */
  unit?: TimeUnit;
  /** For datetime: an IANA zone name. Absent for datetimes without a zone. */
  tz?: string;
  /** For categorical. */
  ordered?: boolean;
  /** "index": a pandas index level, sent as a leading column. */
  role?: 'index';
  nullable: boolean;
  sortable: boolean;
  filterable: boolean;
}

/** A byte range in the frame payload. `offset` is a multiple of 8. */
export interface BufRef {
  offset: Count;
  length: Count;
}

/**
 * How the values of a page column are stored.
 * - Numbers: raw little-endian values of that width.
 * - "bool": one byte for each row, 0 or 1.
 * - "utf8": `values` contains row_count + 1 int32 offsets into `data`.
 * - "dict32": int32 codes into the dictionary of the column.
 */
export type Encoding =
  | 'i8' | 'i16' | 'i32' | 'i64'
  | 'u8' | 'u16' | 'u32' | 'u64'
  | 'f32' | 'f64'
  | 'bool' | 'utf8' | 'dict32';

export interface PageDict {
  version: Count;
  /** The number of levels. */
  count: Count;
  /** count + 1 int32 offsets into `data`. */
  offsets: BufRef;
  data: BufRef;
}

export interface PageColumn {
  col: Count;
  encoding: Encoding;
  values: BufRef;
  /** Only for utf8: the UTF-8 bytes. */
  data?: BufRef;
  /** One bit for each row, least significant bit first, 1 = present. Absent when no value is missing. */
  validity?: BufRef;
  /** Only for utf8: one bit for each row, 1 = cut at 512 bytes. Absent when no cell was cut. */
  truncated?: BufRef;
  /** Only for dict32: the dictionary version of the codes. */
  dict_version?: Count;
  /** Only for dict32: present when the dicts_known of the request did not have this version. */
  dict?: PageDict;
}

/** The `result` of get_page. The cells are in the frame payload. */
export interface PageHeader {
  view_id: string;
  view_version: Count;
  row_start: Count;
  row_count: Count;
  nrows_visible: Count;
  /** The original row numbers. Present for sorted or filtered views. */
  row_ids?: { encoding: 'i32' | 'i64'; values: BufRef };
  columns: PageColumn[];
}

/** A scalar that is safe in JSON, for filters and profiles. 64-bit values above 2^53 are decimal strings. */
export type Scalar = string | number | boolean | null;

export type Filter = RangeFilter | InFilter | TextFilter | MissingFilter | BoolFilter;

/** Numbers, dates and datetimes (in the unit of the column). The bounds are inclusive. */
export interface RangeFilter {
  col: Count;
  op: 'range';
  min?: number | string;
  max?: number | string;
  include_missing?: boolean;
}

/** One value of a set: for categoricals and for strings with few distinct values. */
export interface InFilter {
  col: Count;
  op: 'in';
  values: Scalar[];
}

export interface TextFilter {
  col: Count;
  op: 'contains' | 'starts_with' | 'equals' | 'regex';
  text: string;
  case_sensitive?: boolean;
}

export interface MissingFilter {
  col: Count;
  op: 'is_missing' | 'not_missing';
}

export interface BoolFilter {
  col: Count;
  op: 'is_true' | 'is_false';
}

export interface SortKey {
  col: Count;
  desc: boolean;
  nulls_last: boolean;
}

export interface RangeProfile {
  kind: 'range';
  min: number | string | null;
  max: number | string | null;
  missing: Count;
  nan?: Count;
}

export interface LevelsProfile {
  kind: 'levels';
  levels: { value: Scalar; count?: Count }[];
  /** False when the agent stopped the count of distinct values (at 1,000). */
  complete: boolean;
  missing: Count;
}

// ---------------------------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------------------------

export interface ListVariablesParams {
  /** The generation of the snapshot that the extension holds. The agent then sends only the changes. */
  since_generation?: Count;
}
export interface ListVariablesResult {
  generation: Count;
  busy: boolean;
  /** True: `vars` is the full list and `removed` is empty. False: the differences from `since_generation`. */
  full: boolean;
  vars: VarInfo[];
  removed: string[];
}

export interface GetChildrenParams {
  path: Path;
  offset: Count;
  /** 100 at most. */
  limit: Count;
}
export interface GetChildrenResult {
  items: VarInfo[];
  /** Null when the total is unknown or slow to calculate. */
  total: Count | null;
}

export interface GetValuePreviewParams {
  path: Path;
  max_chars: Count;
}
export interface TextResult {
  text: string;
  truncated: boolean;
}

export interface OpenViewParams {
  path: Path;
  /**
   * Run a lazy query and open a view of its first rows. The agent does this only for a `previewable` value and only
   * when the user asks for it. The request is a job: it replies when the query is complete, and `cancel` stops it.
   */
  preview?: boolean;
}
export interface OpenViewResult {
  view_id: string;
  view_version: Count;
  nrows: Count;
  ncols: Count;
  columns: ColumnInfo[];
  /** Only for a preview. */
  preview?: PreviewInfo;
}
export interface PreviewInfo {
  /** The query has no more rows than the preview. */
  complete: boolean;
  /** The method that gives the user all rows as a table, for example "collect()". Text for the user, never a command to run. */
  collect_call?: string;
}

export interface GetPageParams {
  view_id: string;
  row_start: Count;
  row_count: Count;
  /** The column indices, in the order that the client wants. */
  columns: Count[];
  /** The dictionary versions that the client already has, with the column index (as a string) as the key. */
  dicts_known?: { [col: string]: Count };
}

export interface SetSortParams {
  view_id: string;
  /** Empty: go back to the original order. */
  keys: SortKey[];
}
export interface ViewChangeResult {
  view_version: Count;
  nrows_visible: Count;
  nrows_total: Count;
}

export interface SetFilterParams {
  view_id: string;
  filters: Filter[];
  search?: { text: string; case_sensitive?: boolean };
}

export interface ColumnProfileParams {
  view_id: string;
  col: Count;
  kind: 'range' | 'levels';
}

export interface GetCellParams {
  view_id: string;
  /** The row in the current (visible) order of the view. */
  row: Count;
  col: Count;
  max_bytes: Count;
}

export interface EstimateSizeParams {
  path: Path;
}
export interface EstimateSizeResult {
  bytes: Count;
  is_lower_bound: boolean;
}

/** The size that the full result of a previewed query would have. */
export interface EstimateCollectParams {
  /** A view that open_view made with `preview`. */
  view_id: string;
  /** Run the full query to count its rows, without a time limit. If absent, the agent does only quick work. */
  full?: boolean;
}
export interface EstimateCollectResult {
  /**
   * True: `nrows` is the exact row count and `bytes` is an estimate. False: they are minimum values from a count that
   * stopped early, or they are absent when only the full query can tell.
   */
  complete: boolean;
  nrows?: Count;
  /** In the unit of `VarInfo.size_bytes` of the collected table. */
  bytes?: Count;
}

export interface CloseViewParams {
  view_id: string;
}

export interface CancelParams {
  /** The ID of the request to cancel. That request then fails with CANCELLED. */
  id: ReqId;
}

/** An empty object. */
export interface Empty {}

export interface RequestMap {
  list_variables: { params: ListVariablesParams; result: ListVariablesResult };
  get_children: { params: GetChildrenParams; result: GetChildrenResult };
  get_value_preview: { params: GetValuePreviewParams; result: TextResult };
  open_view: { params: OpenViewParams; result: OpenViewResult };
  get_page: { params: GetPageParams; result: PageHeader };
  set_sort: { params: SetSortParams; result: ViewChangeResult };
  set_filter: { params: SetFilterParams; result: ViewChangeResult };
  column_profile: { params: ColumnProfileParams; result: RangeProfile | LevelsProfile };
  get_cell: { params: GetCellParams; result: TextResult };
  estimate_size: { params: EstimateSizeParams; result: EstimateSizeResult };
  estimate_collect: { params: EstimateCollectParams; result: EstimateCollectResult };
  close_view: { params: CloseViewParams; result: Empty };
  cancel: { params: CancelParams; result: Empty };
}

export type Method = keyof RequestMap;
export type ParamsOf<M extends Method> = RequestMap[M]['params'];
export type ResultOf<M extends Method> = RequestMap[M]['result'];
/** Any request result. */
export type Result = RequestMap[Method]['result'];

// ---------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------

export interface BusyEvent {
  exec_count?: Count;
}
export interface IdleEvent {
  /** Increases by one for each completed user command. */
  generation: Count;
  exec_count?: Count;
}
export interface VarsDirtyEvent {
  generation: Count;
}
export interface ViewStaleEvent {
  view_id: string;
  reason: 'data_changed' | 'shape_changed' | 'removed';
}
export interface ProgressEvent {
  /** The request that this progress is for. */
  id: ReqId;
  done: Count;
  total: Count;
  phase?: string;
}
export interface ByeEvent {
  reason?: string;
}

export interface EventMap {
  busy: BusyEvent;
  idle: IdleEvent;
  vars_dirty: VarsDirtyEvent;
  view_stale: ViewStaleEvent;
  progress: ProgressEvent;
  bye: ByeEvent;
}

export type EventName = keyof EventMap;
