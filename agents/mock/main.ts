/**
 * The mock agent (Node). It connects to VARPANE_IPC with VARPANE_TOKEN and serves a deterministic
 * table of 30M rows and some other variables, with sorts, filters, search and profiles.
 *
 *   node dist/mock-agent.js [--rows N] [--cols N] [--label TEXT] [--kind repl|native_repl|kernel] [--protocol N]
 *                           [--link LINK_ID] [--language NAME]
 * (--link: hello.link_id, as the agent of a kernel sends the link of the Jupyter bridge. For tests.)
 *
 * Control commands on stdin, one on each line, to simulate a session:
 *   run <ms>        user code runs for <ms> and does not yield: the mock sends busy and blocks the event loop
 *                   (no replies, as a Julia agent that user code stops), then changes variables and sends idle
 *   runasync <ms>   user code runs for <ms>, but the agent continues to reply and sends BUSY (as the frame
 *                   check of the Python agent does). Running jobs stop during this time
 *   silent <ms> [busy]  the agent sends nothing for <ms>, and no idle event comes after that (the agent itself is slow).
 *                   With busy: a busy event goes out first (user code runs)
 *   dirty           the variables change without a command (vars_dirty)
 *   jobdelay <ms>   each sort and filter job takes <ms> more (after the first screen of a sort), with progress. 0 ends it
 *   toolarge [off]  the next set_sort or set_filter replies with TOO_LARGE. `toolarge off` removes a pending one (the soak test)
 *   fail <CODE> [method]  the next request (of that method, if given. Never `cancel`) fails with CODE and the
 *                   message that a real agent sends for it (to show each error code on each surface).
 *                   `fail off` removes a pending one (the soak test)
 *   tooslow <ms>    the estimate of each set_sort and set_filter is <ms>, and the reply is TOO_SLOW, unless it repeats
 *                   the request that was refused last on that view within 60 s (the confirmation). `tooslow 0` ends it
 *   querydelay <ms> a preview query and a full row count of a lazy variable take <ms>. 0 ends it
 *   stale data|shape|removed   sends view_stale for each open view. After shape or removed, pages fail with STALE
 *   drop            close the socket without bye
 *   quit            send bye, close, exit
 * The agent writes one JSON line to stdout for each lifecycle step ({"event":"welcome",...}), for test drivers.
 */
import net from 'node:net';
import readline from 'node:readline';
import { FrameDecoder, FramingError, encodeFrame, type Frame } from '../../protocol/framing.ts';
import { cutUtf8 } from '../../protocol/page.ts';
import { AGENT_ERRORS } from './agentErrors.ts';
import {
  MAX_CHILDREN, MAX_FRAME_LEN, PROTOCOL_VERSION,
  type ErrorCode, type ErrorDetail, type EventMsg, type Filter, type Hello, type LevelsProfile, type ListVariablesResult, type Method, type Path,
  type RangeProfile, type SessionKind, type SortKey, type VarInfo, type ViewChangeResult,
} from '../../protocol/types.ts';
import { checkSortKeys, compileRowFilter, RefError, type RefTable, type SearchSpec } from '../../protocol/conformance/session/reference-engine.ts';
import { applyMask, Cancelled, evalMask, KeyCache, profile, sortAll, topK, type JobCtx } from './engine.ts';
import { buildPage, cellText, columnInfos, refTableOf, type MockTableSpec } from './table.ts';
import { MockVars, toVarInfo } from './vars.ts';

class Fail extends Error {
  readonly code: ErrorCode;
  readonly detail: ErrorDetail | undefined;
  constructor(code: ErrorCode, message: string, detail?: ErrorDetail) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const ipc = process.env.VARPANE_IPC;
const token = process.env.VARPANE_TOKEN;
if (!ipc || !token) {
  process.stderr.write('mock agent: VARPANE_IPC and VARPANE_TOKEN must be set\n');
  process.exit(2);
}

// ---------------------------------------------------------------------------------------------
// Views and jobs
// ---------------------------------------------------------------------------------------------

/** A running sort or filter job. One for each view at most. */
interface Job {
  id: number;
  kind: 'sort' | 'filter';
  ctx: JobCtx & { cancelled: boolean };
  /** The first rows of the new order, while the full sort runs. */
  firstScreen: Int32Array | null;
  /** The requests that wait for the job (pages and cells after the first screen). */
  waiting: Map<number, () => void>;
  progress: { done: number; total: number; phase: string } | null;
  done: boolean;
}

interface View {
  id: string;
  table: MockTableSpec;
  ref: RefTable;
  tableKey: string;
  version: number;
  keys: SortKey[];
  perm: Int32Array | null;
  filters: Filter[];
  search: SearchSpec | undefined;
  mask: Uint8Array | null;
  maskCount: number;
  idx: Int32Array | null;
  job: Job | null;
  /** The last request that was refused with TOO_SLOW, for the repeat-to-confirm rule. */
  refused: { key: string; at: number } | null;
  stale: 'data_changed' | 'shape_changed' | 'removed' | null;
  profiles: Map<string, RangeProfile | LevelsProfile>;
  /** Only for a preview of a lazy query. */
  lazy: { rows: number; bytes: number; slow: boolean } | null;
}

const visibleRows = (v: View): Int32Array | undefined => v.idx ?? v.perm ?? undefined;
const nvisible = (v: View): number => (v.idx ? v.idx.length : v.table.nrows);
const changeResult = (v: View): ViewChangeResult => ({ view_version: v.version, nrows_visible: nvisible(v), nrows_total: v.table.nrows });

const vars = new MockVars(Number(arg('rows') ?? 30_000_000), Number(arg('cols') ?? 30));
const views = new Map<string, View>();
const keyCache = new KeyCache();
/** The requests that get their reply later (jobs, waiting pages, profiles), by request ID, with their cancel. */
const deferred = new Map<number, () => void>();
let nextView = 1;
let busyUntil = 0; // runasync: reply with BUSY until this time
let jobDelayMs = 0;
let slowMs = 0;
let queryDelayMs = 0;
/** The rows of a preview. */
const PREVIEW_ROWS = 1000;
let failNextTooLarge = false;
let failNext: { code: ErrorCode; method: string | undefined } | null = null;

let lastSent: { generation: number; vars: Map<string, string> } | null = null;

const out = (o: object) => process.stdout.write(JSON.stringify(o) + '\n');
const log = (m: string) => process.stderr.write(`mock agent: ${m}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const sock = net.connect(ipc);
const decoder = new FrameDecoder(MAX_FRAME_LEN);
let welcomed = false;

function send(header: object, parts?: Uint8Array[], written?: () => void): void {
  if (!sock.destroyed) sock.write(encodeFrame(header, parts), written);
}
function sendEvent(e: EventMsg, written?: () => void): void {
  send(e, undefined, written);
}
function respond(id: number, r: { result: object; parts?: Uint8Array[] }): void {
  send({ type: 'response', id, result: r.result }, r.parts);
}
function respondError(id: number, e: unknown): void {
  const code: ErrorCode = e instanceof Fail || e instanceof RefError ? e.code : e instanceof Cancelled ? 'CANCELLED' : 'INTERNAL';
  const error: { code: ErrorCode; message: string; detail?: ErrorDetail } = { code, message: (e as Error).message };
  if (e instanceof Fail && e.detail) error.detail = e.detail;
  send({ type: 'response', id, error });
}

sock.on('connect', () => {
  const hello: Hello = {
    type: 'hello',
    protocol: Number(arg('protocol') ?? PROTOCOL_VERSION),
    token: arg('token') ?? token,
    language: arg('language') ?? 'mock',
    language_version: process.versions.node,
    agent_version: '0.0.1',
    kind: (arg('kind') as SessionKind | undefined) ?? 'repl',
    frontend: 'mock',
    label: arg('label') ?? 'Mock agent',
    pid: process.pid,
    ppid: process.ppid,
    cwd: process.cwd(),
    capabilities: ['filter.regex'],
  };
  const link = arg('link');
  if (link) hello.link_id = link;
  send(hello);
});

sock.on('data', (chunk: Buffer) => {
  let frames: Frame[];
  try {
    frames = decoder.push(chunk);
  } catch (e) {
    log(`framing error: ${(e as FramingError).message}`);
    sock.destroy();
    return;
  }
  for (const f of frames) onFrame(f);
});
sock.on('close', () => {
  out({ event: 'closed' });
  process.exit(0);
});
sock.on('error', (e) => {
  log(`socket error: ${e.message}`);
  out({ event: 'error', message: e.message });
});

const DEFER = Symbol('defer');

function onFrame(f: Frame): void {
  const h = f.header;
  if (!welcomed) {
    if (h.type === 'welcome') {
      welcomed = true;
      out({ event: 'welcome', session_id: h.session_id, protocol: h.protocol });
    } else if (h.type === 'reject') {
      out({ event: 'reject', message: h.message, supported: h.supported });
    }
    return;
  }
  if (h.type !== 'request') return;
  const id = h.id as number;
  try {
    const r = handle(id, h.method as Method, (h.params ?? {}) as Record<string, unknown>);
    if (r !== DEFER) respond(id, r);
  } catch (e) {
    respondError(id, e);
  }
}

// ---------------------------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------------------------

const isInt = (x: unknown, min = 0) => Number.isSafeInteger(x) && (x as number) >= min;
function need(cond: unknown, what: string): asserts cond {
  if (!cond) throw new Fail('BAD_REQUEST', `Invalid params: ${what}.`);
}
function view(p: Record<string, unknown>): View {
  need(typeof p.view_id === 'string', 'view_id must be a string');
  const v = views.get(p.view_id);
  if (!v) throw new Fail('NOT_FOUND', `No view ${p.view_id}.`);
  return v;
}
function node(p: Record<string, unknown>) {
  need(Array.isArray(p.path), 'path must be an array');
  const n = vars.resolve(p.path as Path);
  if (!n) throw new Fail('NOT_FOUND', 'That variable no longer exists.');
  return n;
}

type Answer = { result: object; parts?: Uint8Array[] } | typeof DEFER;

function handle(id: number, method: Method, p: Record<string, unknown>): Answer {
  if (Date.now() < busyUntil && method !== 'cancel') throw new Fail('BUSY', 'The session is running code.');
  if (failNext && method !== 'cancel' && (failNext.method === undefined || failNext.method === method)) {
    const { code } = failNext;
    failNext = null;
    const e = AGENT_ERRORS[code] ?? { message: `Failed with ${code}.` };
    throw new Fail(code, e.message, e.detail);
  }
  switch (method) {
    case 'list_variables': {
      const since = p.since_generation;
      need(since === undefined || isInt(since), 'since_generation must be a non-negative integer');
      const current = new Map(vars.roots().map((n) => [n.name, toVarInfo(n, [])]));
      const json = new Map([...current].map(([k, v]) => [k, JSON.stringify(v)]));
      let result: ListVariablesResult;
      if (lastSent && since === lastSent.generation) {
        const changed: VarInfo[] = [];
        for (const [k, s] of json) if (lastSent.vars.get(k) !== s) changed.push(current.get(k)!);
        const removed = [...lastSent.vars.keys()].filter((k) => !json.has(k));
        result = { generation: vars.generation, busy: false, full: false, vars: changed, removed };
      } else {
        result = { generation: vars.generation, busy: false, full: true, vars: [...current.values()], removed: [] };
      }
      lastSent = { generation: vars.generation, vars: json };
      return { result };
    }
    case 'get_children': {
      need(isInt(p.offset), 'offset must be a non-negative integer');
      need(isInt(p.limit) && (p.limit as number) <= MAX_CHILDREN, `limit must be an integer from 0 to ${MAX_CHILDREN}`);
      const n = node(p);
      const kids = n.children?.() ?? [];
      const off = p.offset as number;
      const items = kids.slice(off, off + (p.limit as number)).map((k) => toVarInfo(k, p.path as Path));
      return { result: { items, total: kids.length } };
    }
    case 'get_value_preview': {
      need(isInt(p.max_chars, 1), 'max_chars must be a positive integer');
      const text = node(p).preview ?? node(p).summary;
      const max = p.max_chars as number;
      return { result: { text: text.slice(0, max), truncated: text.length > max } };
    }
    case 'open_view': {
      const n = node(p);
      need(p.preview === undefined || typeof p.preview === 'boolean', 'preview must be true or false');
      const open = (table: MockTableSpec, lazy: View['lazy']) => {
        const vid = `v${nextView++}`;
        views.set(vid, {
          id: vid, table, ref: refTableOf(table), tableKey: lazy ? vid : n.name, version: 1,
          keys: [], perm: null, filters: [], search: undefined, mask: null, maskCount: table.nrows, idx: null,
          job: null, refused: null, stale: null, profiles: new Map(), lazy,
        });
        const columns = columnInfos(table);
        const result = { view_id: vid, view_version: 1, nrows: table.nrows, ncols: columns.length, columns };
        return { result: lazy ? { ...result, preview: { complete: lazy.rows < PREVIEW_ROWS, collect_call: 'collect()' } } : result };
      };
      if (p.preview) {
        const q = n.lazy;
        if (!q) throw new Fail('UNSUPPORTED', `A ${n.type_name} has no preview.`);
        const full = q.table.nrows;
        return runQuery(id, 'query', () => 0, () => open({ ...q.table, nrows: Math.min(full, PREVIEW_ROWS) }, { rows: full, bytes: full * q.table.kinds.length * 8, slow: q.slow }));
      }
      if (!n.table) throw new Fail('UNSUPPORTED', `A ${n.type_name} cannot be shown as a table.`);
      return open(n.table, null);
    }
    case 'get_page': {
      const v = view(p);
      need(isInt(p.row_start), 'row_start must be a non-negative integer');
      need(isInt(p.row_count) && (p.row_count as number) <= 10000, 'row_count must be an integer from 0 to 10000');
      need(Array.isArray(p.columns) && p.columns.every((c) => isInt(c) && (c as number) < v.table.kinds.length), 'columns must be valid column indices');
      need(p.dicts_known === undefined || (typeof p.dicts_known === 'object' && p.dicts_known !== null), 'dicts_known must be an object');
      const start = p.row_start as number, count = p.row_count as number;
      const page = () => {
        if (v.stale === 'shape_changed' || v.stale === 'removed') throw new Fail('STALE', 'The table changed. Reopen it.');
        const fs = v.job?.firstScreen;
        const rows = fs ?? visibleRows(v);
        const b = buildPage(v.table, v.id, v.version, start, count, p.columns as number[], (p.dicts_known ?? {}) as Record<string, number>, rows, nvisible(v));
        return { result: b.header, parts: b.parts };
      };
      return whenReady(v, id, (fs) => start + count <= fs.length || fs.length === nvisible(v), page);
    }
    case 'get_cell': {
      const v = view(p);
      need(isInt(p.row), 'row must be a non-negative integer');
      need(isInt(p.col) && (p.col as number) < v.table.kinds.length, 'col out of range');
      need(isInt(p.max_bytes, 1), 'max_bytes must be a positive integer');
      const row = p.row as number;
      const get = () => {
        need(row < nvisible(v), 'row out of range');
        const rows = v.job?.firstScreen ?? visibleRows(v);
        const full = new TextEncoder().encode(cellText(v.table, rows ? rows[row]! : row, p.col as number));
        const cut = cutUtf8(full, p.max_bytes as number);
        return { result: { text: new TextDecoder().decode(cut), truncated: cut.length < full.length } };
      };
      return whenReady(v, id, (fs) => row < fs.length, get);
    }
    case 'close_view': {
      const v = view(p);
      v.job?.ctx && (v.job.ctx.cancelled = true);
      views.delete(v.id);
      return { result: {} };
    }
    case 'cancel': {
      need(isInt(p.id, 1), 'id must be a positive integer');
      deferred.get(p.id as number)?.();
      return { result: {} };
    }
    case 'set_sort': {
      const v = view(p);
      try {
        checkSortKeys(v.ref, p.keys);
      } catch (e) {
        throw e instanceof RefError ? new Fail(e.code, e.message) : e;
      }
      const keys = (p.keys as SortKey[]).map((k) => ({ col: k.col, desc: k.desc, nulls_last: k.nulls_last }));
      gate(v, JSON.stringify({ m: 'sort', keys }));
      startJob(v, id, 'sort', (job) => runSort(v, job, keys));
      return DEFER;
    }
    case 'set_filter': {
      const v = view(p);
      const filters = p.filters as Filter[];
      const search = p.search as SearchSpec | undefined;
      let pred: ((r: number) => boolean) | null;
      try {
        pred = compileRowFilter(v.ref, filters, search);
      } catch (e) {
        throw e instanceof RefError ? new Fail(e.code, e.message) : e;
      }
      gate(v, JSON.stringify({ m: 'filter', filters, search: search ?? null }));
      const phase = filters.length === 0 && search?.text ? 'search' : 'filter';
      startJob(v, id, 'filter', (job) => runFilter(v, job, filters, search && search.text !== '' ? search : undefined, pred, phase));
      return DEFER;
    }
    case 'column_profile': {
      const v = view(p);
      need(isInt(p.col) && (p.col as number) < v.table.kinds.length, 'col out of range');
      need(p.kind === 'range' || p.kind === 'levels', 'kind must be "range" or "levels"');
      const col = p.col as number, kind = p.kind as 'range' | 'levels';
      const info = v.ref.columns[col]!.info;
      if (!info.filterable) throw new Fail('UNSUPPORTED', `This column can't be profiled: ${info.name} holds mixed values.`);
      const lt = info.logical_type;
      const rangeable = !['string', 'categorical', 'bool', 'object', 'decimal'].includes(lt);
      if (kind === 'range' ? !rangeable : !['string', 'categorical', 'bool'].includes(lt)) {
        throw new Fail('BAD_REQUEST', `Invalid params: a ${kind} profile does not apply to ${info.name} (${lt}).`);
      }
      const ck = `${col}|${kind}`;
      const hit = v.profiles.get(ck);
      if (hit) return { result: hit };
      const ctx = makeCtx(null);
      deferred.set(id, () => { ctx.cancelled = true; });
      profile(ctx, v.ref, col, kind).then((r) => {
        v.profiles.set(ck, r);
        respond(id, { result: r });
      }, (e) => respondError(id, e)).finally(() => deferred.delete(id));
      return DEFER;
    }
    case 'estimate_collect': {
      const q = view(p).lazy;
      need(p.full === undefined || typeof p.full === 'boolean', 'full must be true or false');
      if (!q) throw new Fail('UNSUPPORTED', 'This view is not a preview.');
      const answer = { result: { complete: true, nrows: q.rows, bytes: q.bytes } };
      if (!p.full) return q.slow ? { result: { complete: false } } : answer;
      return runQuery(id, 'count', (part) => Math.floor(q.rows * part), () => answer);
    }
    case 'estimate_size': {
      const n = node(p);
      return { result: { bytes: n.table ? n.table.nrows * n.table.kinds.length * 8 : n.size_bytes ?? 64, is_lower_bound: true } };
    }
    default:
      throw new Fail('UNSUPPORTED', `Unknown method ${String(method)}.`);
  }
}

/** A query that takes `queryDelayMs`, with progress (`done` gives the rows for a part from 0 to 1) and cancel. */
function runQuery(id: number, phase: string, done: (part: number) => number, answer: () => { result: object }): Answer {
  const t0 = Date.now();
  const end = () => {
    clearInterval(timer);
    deferred.delete(id);
  };
  const timer = setInterval(() => {
    const part = queryDelayMs > 0 ? (Date.now() - t0) / queryDelayMs : 1;
    if (part < 1) {
      sendEvent({ type: 'event', method: 'progress', params: { id, done: done(part), total: 0, phase } });
      return;
    }
    end();
    respond(id, answer());
  }, queryDelayMs > 0 ? 50 : 0);
  deferred.set(id, () => {
    end();
    respondError(id, new Cancelled());
  });
  return DEFER;
}

/**
 * Replies now, unless a sort job showed its first screen and the request is after it (`within`). Then
 * the request waits for the job, and the reply comes from the state of the view when the job ends.
 */
function whenReady(v: View, id: number, within: (fs: Int32Array) => boolean, answer: () => { result: object; parts?: Uint8Array[] }): Answer {
  const job = v.job;
  if (!job || !job.firstScreen || job.done || within(job.firstScreen)) return answer();
  job.waiting.set(id, () => {
    deferred.delete(id);
    try {
      respond(id, answer());
    } catch (e) {
      respondError(id, e);
    }
  });
  deferred.set(id, () => {
    if (job.waiting.delete(id)) respondError(id, new Cancelled());
    deferred.delete(id);
  });
  return DEFER;
}

/** The control commands and the TOO_SLOW confirmation (protocol/README.md "Repeat to confirm"). */
function gate(v: View, key: string): void {
  if (failNextTooLarge) {
    failNextTooLarge = false;
    throw new Fail('TOO_LARGE', 'Not enough memory: this needs about 480 MB, but only 300 MB is available.', { needed_bytes: 480_000_000, available_bytes: 300_000_000 });
  }
  if (slowMs > 0) {
    const now = Date.now();
    if (v.refused && v.refused.key === key && now - v.refused.at < 60_000) {
      v.refused = null;
      return;
    }
    v.refused = { key, at: now };
    throw new Fail('TOO_SLOW', `This would take about ${Math.round(slowMs / 1000)} seconds.`, { estimated_ms: slowMs });
  }
}

function makeCtx(job: Job | null): JobCtx & { cancelled: boolean } {
  let lastYield = performance.now();
  const ctx = {
    cancelled: false,
    async tick(done: number, total: number, phase: string): Promise<void> {
      if (job) job.progress = { done, total, phase };
      if (ctx.cancelled) throw new Cancelled();
      // Jobs stop while user code runs, and continue at the idle event.
      while (Date.now() < busyUntil) {
        await sleep(20);
        if (ctx.cancelled) throw new Cancelled();
      }
      if (performance.now() - lastYield > 15) {
        await new Promise((r) => setImmediate(r));
        lastYield = performance.now();
        if (ctx.cancelled) throw new Cancelled();
      }
    },
  };
  return ctx;
}

/** The control command `jobdelay`: more time, with progress. */
async function delay(ctx: JobCtx, phase: string): Promise<void> {
  const total = jobDelayMs;
  const t0 = Date.now();
  while (Date.now() - t0 < total) {
    await sleep(Math.min(20, total));
    await ctx.tick(Math.min(total, Date.now() - t0), total, phase);
  }
}

/** Starts the job of a view. A running job on the view is cancelled first (one job for each view). */
function startJob(v: View, id: number, kind: Job['kind'], run: (job: Job) => Promise<void>): void {
  const old = v.job;
  if (old) {
    old.ctx.cancelled = true;
    // Its first screen goes away now, at a new version: the old job can end after the new job.
    if (old.firstScreen) v.version++;
    old.firstScreen = null;
  }
  const job: Job = { id, kind, ctx: null as unknown as Job['ctx'], firstScreen: null, waiting: new Map(), progress: null, done: false };
  job.ctx = makeCtx(job);
  v.job = job;
  deferred.set(id, () => { job.ctx.cancelled = true; });
  // progress every 250 ms, from 250 ms after the start
  const timer = setInterval(() => {
    if (job.progress) sendEvent({ type: 'event', method: 'progress', params: { id, ...job.progress } });
  }, 250);
  const finish = () => {
    clearInterval(timer);
    job.done = true;
    if (v.job === job) v.job = null;
    deferred.delete(id);
    for (const w of [...job.waiting.values()]) w();
    job.waiting.clear();
  };
  run(job).then(() => {
    finish();
    respond(id, { result: changeResult(v) });
  }, (e: unknown) => {
    // A failed or cancelled job keeps the old state. After a first screen, that is a new version (a revert).
    if (job.firstScreen) v.version++;
    job.firstScreen = null;
    finish();
    if (!(e instanceof Cancelled) && !(e instanceof Fail)) log(`job ${id} failed: ${(e as Error).stack ?? String(e)}`);
    respondError(id, e);
  });
}

async function runSort(v: View, job: Job, keys: SortKey[]): Promise<void> {
  const ctx = job.ctx;
  let perm: Int32Array | null = null;
  if (keys.length > 0) {
    const cols = [];
    for (const k of keys) cols.push(await keyCache.get(ctx, v.table, v.ref, k.col, v.tableKey));
    const fs = await topK(ctx, v.ref, keys, cols, v.mask);
    if (ctx.cancelled) throw new Cancelled();
    if (fs) {
      job.firstScreen = fs;
      v.version++;
      sendEvent({ type: 'event', method: 'progress', params: { id: job.id, done: fs.length, total: nvisible(v), phase: 'first_screen' } });
    }
    perm = await sortAll(ctx, v.ref, keys, cols);
  }
  await delay(ctx, 'sort');
  if (ctx.cancelled) throw new Cancelled();
  v.keys = keys;
  v.perm = perm;
  v.idx = v.mask ? applyMask(v.table.nrows, perm, v.mask, v.maskCount) : null;
  if (!job.firstScreen) v.version++;
  job.firstScreen = null;
}

async function runFilter(v: View, job: Job, filters: Filter[], search: SearchSpec | undefined, pred: ((r: number) => boolean) | null, phase: string): Promise<void> {
  const ctx = job.ctx;
  let mask: Uint8Array | null = null;
  let count = v.table.nrows;
  if (pred) [mask, count] = await evalMask(ctx, v.table.nrows, pred, phase);
  await delay(ctx, phase);
  if (ctx.cancelled) throw new Cancelled();
  v.filters = filters;
  v.search = search;
  v.mask = mask;
  v.maskCount = count;
  v.idx = mask ? applyMask(v.table.nrows, v.perm, mask, count) : null;
  v.version++;
}

// ---------------------------------------------------------------------------------------------
// Control
// ---------------------------------------------------------------------------------------------

function finishRun(): void {
  vars.mutate();
  sendEvent({ type: 'event', method: 'idle', params: { generation: vars.generation, exec_count: vars.execCount } });
  out({ event: 'idle', generation: vars.generation });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const [cmd, a, b] = line.trim().split(/\s+/);
  const ms = Number(a ?? 0);
  switch (cmd) {
    case 'run': {
      // Block as user code that does not yield, after the busy event is written.
      sendEvent({ type: 'event', method: 'busy', params: { exec_count: vars.execCount + 1 } }, () => {
        out({ event: 'busy' });
        const end = Date.now() + ms;
        while (Date.now() < end) { /* busy loop */ }
        finishRun();
      });
      break;
    }
    case 'runasync':
      sendEvent({ type: 'event', method: 'busy', params: { exec_count: vars.execCount + 1 } });
      out({ event: 'busy' });
      busyUntil = Date.now() + ms;
      setTimeout(() => {
        busyUntil = 0;
        finishRun();
      }, ms);
      break;
    case 'silent': {
      // Block the event loop without an idle event after it (the agent itself is slow). `busy`: user code runs, so send busy first.
      const block = () => {
        out({ event: 'silent', ms });
        const end = Date.now() + ms;
        setImmediate(() => { while (Date.now() < end) { /* busy loop */ } });
      };
      if (b === 'busy') sendEvent({ type: 'event', method: 'busy', params: { exec_count: vars.execCount + 1 } }, block);
      else block();
      break;
    }
    case 'dirty':
      vars.mutate();
      sendEvent({ type: 'event', method: 'vars_dirty', params: { generation: vars.generation } });
      out({ event: 'vars_dirty', generation: vars.generation });
      break;
    case 'jobdelay':
      jobDelayMs = ms;
      out({ event: 'jobdelay', ms });
      break;
    case 'fail':
      failNext = a && a !== 'off' ? { code: a as ErrorCode, method: b } : null;
      out({ event: 'fail', code: a, method: b ?? null });
      break;
    case 'toolarge':
      failNextTooLarge = a !== 'off';
      out({ event: 'toolarge', on: failNextTooLarge });
      break;
    case 'tooslow':
      slowMs = ms;
      out({ event: 'tooslow', ms });
      break;
    case 'querydelay':
      queryDelayMs = ms;
      out({ event: 'querydelay', ms });
      break;
    case 'stale': {
      const reason = a === 'shape' ? 'shape_changed' : a === 'removed' ? 'removed' : 'data_changed';
      for (const v of views.values()) {
        v.stale = reason;
        v.profiles.clear();
        sendEvent({ type: 'event', method: 'view_stale', params: { view_id: v.id, reason } });
      }
      out({ event: 'stale', reason, views: views.size });
      break;
    }
    case 'drop':
      sock.destroy();
      break;
    case 'quit':
      sendEvent({ type: 'event', method: 'bye', params: { reason: 'quit' } });
      sock.end();
      break;
    default:
      if (cmd) log(`unknown command ${cmd}`);
  }
});
