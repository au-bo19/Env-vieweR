/**
 * The fuzz test of request parameters, from TypeScript against any connected agent: the mock, and the Python and
 * Julia agents in real REPLs with the standard-v1 fixture (big, small, sf, cfg, s, x, lz, f). One generator for
 * all agents, over the real protocol.
 *
 * Each request has a valid shape for its method (paths into the fixture, views that it opened, columns of those views,
 * all filter types), and then the test breaks most requests. It replaces a value with a hostile one, removes or adds a
 * key, sends params that are not an object, or names an unknown method. Some frames break the envelope itself (IDs that
 * are not positive integers, frames of the wrong type).
 *
 * A failure is: INTERNAL. An error code other than BAD_REQUEST, NOT_FOUND, UNSUPPORTED, STALE, CANCELLED, TOO_LARGE,
 * TOO_SLOW. A reply or event that does not match the JSON Schema. A page that does not decode. No reply within 20 s.
 * And, after the run, an agent that does not reply. The caller checks the output of the REPL (nothing can show there).
 */
import { RequestError, type AgentConnection } from '../../src/ipc/connection.ts';
import { decodePage } from '../../protocol/page.ts';
import type { EventMsg, PageHeader } from '../../protocol/types.ts';
import { schemaProblem, validator } from '../conformance/session-runner.ts';
import { Rng } from './rng.ts';

export interface ParamFinding {
  i: number;
  method: string;
  params: string;
  detail: string;
}

export interface ParamFuzzResult {
  requests: number;
  envelopes: number;
  /** The replies for each method: results and error codes. */
  replies: Record<string, Record<string, number>>;
  slowestMs: Record<string, number>;
  /** The requests that took more than 2 s (not failures: jobs can take this time. Kept for examination). */
  slow: { i: number; method: string; params: string; ms: number }[];
  findings: ParamFinding[];
}

const OK_CODES = new Set(['BAD_REQUEST', 'NOT_FOUND', 'UNSUPPORTED', 'STALE', 'CANCELLED', 'TOO_LARGE', 'TOO_SLOW']);
const REPLY_TIMEOUT_MS = 20_000;

const PATHS: unknown[][] = [
  [{ name: 'sf' }], [{ name: 'small' }], [{ name: 'big' }], [{ name: 'cfg' }], [{ name: 'cfg' }, { key: 'alpha' }], [{ name: 'cfg' }, { key: 2 }],
  [{ name: 'cfg' }, { key: true }], [{ name: 'cfg' }, { entry: 3 }], [{ name: 'cfg' }, { entry: 3 }, { index: 1 }], [{ name: 's' }], [{ name: 'x' }],
  [{ name: 'lz' }], [{ name: 'f' }], [{ name: 'nope' }], [{ name: 'sf' }, { index: 0 }], [{ name: 'small' }, { attr: 'shape' }], [{ name: 'cfg' }, { entry: 99 }],
];
const REGEXES = ['a', '^é', 'a|b', '(', '[', '(?P<x>a)', '\\', '.*', '(a|b)*c', '(?i)ÉCLAIR', '(a+)+$', 'x{2,1}', '\\p{L}+', '(?=a)', '(a)\\1'];
const TEXTS = ['', 'a', 'é', 'É', '漢', '😀', 'pear', 'Apple', '0', '1e6', '-3.5', '2024-03-01', ' ', 'x'.repeat(300), '\u0000', '%', '_'];
const UNKNOWN = ['eval', 'exec', '__init__', '', 'list_variables ', 'LIST_VARIABLES', 'm_list_variables', 'cancel_all', 'hello', '__class__', 'set_sort\u0000'];

interface ViewInfo { id: string; name: string; nrows: number; ncols: number; jobs: boolean }

function hostile(r: Rng, depth = 0): unknown {
  switch (r.int(depth > 1 ? 10 : 13)) {
    case 0: return null;
    case 1: return r.chance(0.5);
    case 2: return r.pick([0, -1, 1, -0, 0.5, 1e308, 2 ** 31, 2 ** 32, 2 ** 53, 9007199254740991, -9007199254740991, 1e-300, 30_000_000, 29_999_999]);
    case 3: return r.int(40);
    case 4: return '';
    case 5: return r.pick(TEXTS);
    case 6: return r.pick(['v1', 'v0', 'v-1', '1', 'sf', 'range', 'levels', 'asc', 'contains', 'regex', 'name', 'index', '__proto__']);
    case 7: return String(r.int(30_000_000));
    case 8: return [];
    case 9: return {};
    case 10: return Array.from({ length: r.size(5) }, () => hostile(r, depth + 1));
    case 11: return Object.fromEntries(Array.from({ length: r.size(4) }, () => [r.pick(['name', 'key', 'index', 'attr', 'entry', 'col', 'op', 'x']), hostile(r, depth + 1)]));
    default: return Array.from({ length: r.pick([65, 1000, 20000]) }, () => ({ name: 'cfg' })); // long arrays (paths deeper than the limit)
  }
}

function filterFor(r: Rng, v: ViewInfo): Record<string, unknown> {
  const col = r.int(v.ncols);
  switch (r.int(7)) {
    case 0: return { col, op: 'range', ...(r.chance(0.7) ? { min: r.pick([0, -1e9, 0.5, '-9223372036854775808', '12', '2024-01-01']) } : {}), ...(r.chance(0.7) ? { max: r.pick([100, 1e9, '9223372036854775807', 7.5]) } : {}), ...(r.chance(0.3) ? { include_missing: r.chance(0.5) } : {}) };
    case 1: return { col, op: 'in', values: Array.from({ length: r.size(6) }, () => r.pick<unknown>([null, 'pear', 'low', 1, 2.5, true, 'é', ''])) };
    case 2: return { col, op: r.pick(['contains', 'starts_with', 'equals']), text: r.pick(TEXTS), ...(r.chance(0.5) ? { case_sensitive: r.chance(0.5) } : {}) };
    case 3: return { col, op: 'regex', text: r.pick(REGEXES), ...(r.chance(0.5) ? { case_sensitive: r.chance(0.5) } : {}) };
    case 4: return { col, op: r.pick(['is_missing', 'not_missing']) };
    case 5: return { col, op: r.pick(['is_true', 'is_false']) };
    default: return { col, op: r.pick(['like', 'between', '']) };
  }
}

/** A request with a valid shape for `method`, for the views that are open now. */
function validParams(r: Rng, method: string, views: ViewInfo[], inflight: number[]): Record<string, unknown> {
  const any = r.pick(views.length ? views : [{ id: 'v1', name: 'x', nrows: 1, ncols: 1, jobs: false }]);
  const jobViews = views.filter((v) => v.jobs);
  const jv = jobViews.length ? r.pick(jobViews) : any;
  const path = r.pick(PATHS);
  switch (method) {
    case 'list_variables': return r.chance(0.5) ? {} : { since_generation: r.int(50) };
    case 'get_children': return { path, offset: r.size(200), limit: r.size(100) };
    case 'get_value_preview': return { path, max_chars: r.range(1, 5000) };
    case 'open_view': return { path: r.chance(0.8) ? r.pick([[{ name: 'sf' }], [{ name: 'small' }]]) : path, ...(r.chance(0.1) ? { preview: r.chance(0.8) } : {}) };
    case 'estimate_collect': return { view_id: any.id, ...(r.chance(0.5) ? { full: r.chance(0.5) } : {}) };
    case 'estimate_size': return { path };
    case 'get_page': {
      const cols = Array.from({ length: r.range(1, Math.min(6, any.ncols)) }, () => r.int(any.ncols));
      return { view_id: any.id, row_start: r.chance(0.8) ? r.int(Math.max(1, any.nrows)) : any.nrows + r.int(3), row_count: r.size(300), columns: cols, ...(r.chance(0.3) ? { dicts_known: { [String(cols[0])]: r.int(3) } } : {}) };
    }
    case 'get_cell': return { view_id: any.id, row: r.int(Math.max(1, any.nrows) + 2), col: r.int(any.ncols + 1), max_bytes: r.size(5000) };
    case 'set_sort': return { view_id: jv.id, keys: Array.from({ length: r.size(3) }, () => ({ col: r.int(jv.ncols), desc: r.chance(0.5), nulls_last: r.chance(0.5) })) };
    case 'set_filter': return { view_id: jv.id, filters: Array.from({ length: r.size(3) }, () => filterFor(r, jv)), ...(r.chance(0.4) ? { search: { text: r.pick(TEXTS), ...(r.chance(0.5) ? { case_sensitive: r.chance(0.5) } : {}) } } : {}) };
    case 'column_profile': return { view_id: jv.id, col: r.int(jv.ncols), kind: r.pick(['range', 'levels']) };
    case 'close_view': return { view_id: any.id };
    case 'cancel': return { id: inflight.length && r.chance(0.7) ? r.pick(inflight) : r.int(100000) };
    default: return {};
  }
}

/** The paths to values in `x`, to select one to break. */
function paths(x: unknown, at: (string | number)[] = [], out: (string | number)[][] = []): (string | number)[][] {
  out.push(at);
  if (x && typeof x === 'object' && at.length < 6) for (const [k, v] of Object.entries(x)) paths(v, [...at, Array.isArray(x) ? Number(k) : k], out);
  return out;
}

function breakParams(r: Rng, p: Record<string, unknown>): unknown {
  if (r.chance(0.05)) return r.pick<unknown>([null, [], 'params', 7, [{}]]);
  for (let m = r.range(1, 3); m > 0; m--) {
    const all = paths(p).filter((x) => x.length > 0);
    if (all.length === 0 || r.chance(0.15)) {
      p[r.pick(['extra', 'view_id', 'path', 'col', '__proto__', 'constructor'])] = hostile(r);
      continue;
    }
    const at = r.pick(all);
    let parent = p as Record<string | number, unknown>;
    for (const k of at.slice(0, -1)) parent = parent[k] as Record<string | number, unknown>;
    const last = at[at.length - 1]!;
    if (Array.isArray(parent) && typeof last !== 'number') continue;
    if (r.chance(0.2)) delete parent[last];
    else parent[last] = hostile(r);
  }
  return p;
}

const METHODS = ['list_variables', 'get_children', 'get_value_preview', 'open_view', 'estimate_size', 'get_page', 'get_cell', 'set_sort', 'set_filter',
  'column_profile', 'estimate_collect', 'close_view', 'cancel'];
const JOB_METHODS = new Set(['set_sort', 'set_filter', 'column_profile', 'estimate_size', 'estimate_collect']);

type Raw = { write(header: object): void };

/**
 * Sends `n` fuzzed requests to `conn` (up to 4 at a time). The test first opens views of `sf` and `small`.
 * `big` also gets one, for pages only (its 30M rows would make all sorts slow).
 */
export async function runParamFuzz(conn: AgentConnection, seed: number, n: number, concurrency = 4, envelopes = true, methods: readonly string[] = METHODS): Promise<ParamFuzzResult> {
  const res: ParamFuzzResult = { requests: 0, envelopes: 0, replies: {}, slowestMs: {}, slow: [], findings: [] };
  const isEvent = validator('EventMsg');
  const sub = conn.onEvent((e: EventMsg) => {
    if (!isEvent(e)) res.findings.push({ i: -1, method: `event ${(e as { method?: string }).method}`, params: JSON.stringify(e).slice(0, 500), detail: 'an event does not match the schema' });
  });
  const views: ViewInfo[] = [];
  const open = async (name: string, jobs: boolean) => {
    const { result } = await conn.request('open_view', { path: [{ name }] });
    views.push({ id: result.view_id, name, nrows: result.nrows, ncols: result.ncols, jobs });
  };
  await open('sf', true);
  await open('small', true);
  await open('big', false);
  const inflightIds: number[] = [];
  const running = new Set<Promise<void>>();
  // The last requests sent, kept for the report when the connection drops.
  const recent: string[] = [];
  let reportedClose = false;

  const one = async (i: number, r: Rng) => {
    let method = r.chance(0.03) && methods === METHODS ? r.pick(UNKNOWN) : r.pick(methods);
    // A copy: breakParams changes it in place, and PATHS must not change.
    let params: unknown = structuredClone(validParams(r, method, views, inflightIds));
    const broken = r.chance(0.6);
    if (broken) params = breakParams(r, params as Record<string, unknown>);
    if (method === 'open_view' && !broken && r.chance(0.5) && views.length > 12) method = 'close_view'; // keep the number of views small
    const text = JSON.stringify(params)?.slice(0, 800) ?? String(params);
    recent.push(`#${i} ${method} ${text}`);
    if (recent.length > 24) recent.shift();
    const tally = (k: string) => {
      const m = (res.replies[method] ??= {});
      m[k] = (m[k] ?? 0) + 1;
    };
    const t0 = performance.now();
    let agentId = -1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply = await Promise.race([
        conn.request(method as never, params as never, { onId: (id: number) => { agentId = id; inflightIds.push(id); } } as never),
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('no reply')), REPLY_TIMEOUT_MS); }),
      ]);
      const { result, frame } = reply as { result: unknown; frame: { header: unknown; buffer: ArrayBuffer; payloadOffset: number; payloadLength: number } };
      tally('result');
      const prob = schemaProblem(method, frame.header, result);
      if (prob) res.findings.push({ i, method, params: text, detail: prob });
      if (method === 'get_page' && !prob) {
        try {
          decodePage(result as PageHeader, frame.buffer, frame.payloadOffset, frame.payloadLength, new Map());
        } catch (e) {
          res.findings.push({ i, method, params: text, detail: `the page does not decode: ${(e as Error).message}` });
        }
      }
      if (method === 'open_view' && result && typeof result === 'object' && !prob) {
        const o = result as { view_id: string; nrows: number; ncols: number };
        if (o.nrows <= 100_000) views.push({ id: o.view_id, name: '?', nrows: o.nrows, ncols: o.ncols, jobs: true });
        else conn.request('close_view', { view_id: o.view_id }).catch(() => { /* the view is gone */ });
      }
      if (method === 'close_view' && !broken) {
        const k = views.findIndex((v) => v.id === (params as { view_id: string }).view_id);
        if (k >= 3) views.splice(k, 1);
        else if (k >= 0) {
          // sf, small and big stay open, so that later requests get past the view lookup.
          const v = views[k]!;
          try {
            v.id = (await conn.request('open_view', { path: [{ name: v.name }] })).result.view_id;
          } catch { /* the reply was an error: the next requests see NOT_FOUND */ }
        }
      }
    } catch (e) {
      if (e instanceof RequestError && e.header) {
        tally(e.code);
        const prob = schemaProblem(method, e.header);
        if (prob) res.findings.push({ i, method, params: text, detail: prob });
        if (!OK_CODES.has(e.code)) res.findings.push({ i, method, params: text, detail: `${e.code}: ${e.agentMessage}` });
      } else {
        tally('no reply');
        if (conn.isClosed) {
          // Report the drop once, with the requests sent right before it. The requests after it add nothing.
          if (!reportedClose) res.findings.push({ i, method, params: text, detail: `the connection closed; the last requests sent:\n${recent.join('\n')}` });
          reportedClose = true;
        } else res.findings.push({ i, method, params: text, detail: `${(e as Error).message} within ${REPLY_TIMEOUT_MS / 1000} s` });
      }
    } finally {
      clearTimeout(timer);
      const k = inflightIds.indexOf(agentId);
      if (k >= 0) inflightIds.splice(k, 1);
    }
    const ms = performance.now() - t0;
    const key = JOB_METHODS.has(method) || method === 'get_page' ? method : 'others';
    res.slowestMs[key] = Math.max(res.slowestMs[key] ?? 0, Math.round(ms * 10) / 10);
    if (ms > 2000) res.slow.push({ i, method, params: text.slice(0, 400), ms: Math.round(ms) });
    res.requests++;
  };

  for (let i = 0; i < n; i++) {
    if (conn.isClosed) break;
    const r = new Rng(BigInt(seed) * 15485863n + BigInt(i));
    if (r.chance(0.01) && envelopes) {
      // The envelope itself: IDs that are not positive integers, frames that the agent must not reply to or act on.
      recent.push(`#${i} (envelope)`);
    (conn as unknown as Raw).write(r.pick<object>([
        { type: 'request', id: r.pick<unknown>([0, -1, 1.5, '7', null, 2 ** 53, 1e300, [], {}]), method: 'list_variables', params: {} },
        { type: 'request', id: 2 ** 40 + i, method: r.pick<unknown>([null, 7, [], 'cancel']), params: { id: 'x' } },
        { type: r.pick(['response', 'event', 'hello', 'welcome', '', 7]), id: 2 ** 40 + i, method: 'list_variables', params: {} },
        { id: 2 ** 40 + i, method: 'list_variables' },
      ]));
      res.envelopes++;
      continue;
    }
    const p = one(i, r);
    running.add(p);
    void p.finally(() => running.delete(p));
    if (running.size >= concurrency) await Promise.race(running);
  }
  await Promise.all(running);
  // Still replies, and still the same session.
  try {
    await Promise.race([conn.request('list_variables', {}), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), REPLY_TIMEOUT_MS))]);
  } catch (e) {
    res.findings.push({ i: n, method: 'list_variables', params: '{}', detail: `the agent no longer answers after the run: ${(e as Error).message}` });
  }
  if (conn.isClosed) res.findings.push({ i: n, method: '-', params: '', detail: 'the connection closed during the run' });
  sub.dispose();
  return res;
}
