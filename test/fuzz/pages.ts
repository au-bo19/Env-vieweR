/**
 * The fuzz test of the extension side of the boundary: the data from an agent that the extension and the grid read.
 *
 * - `validateHello` (src/ipc/connection.ts): never throws, and agrees with the JSON Schema. It accepts all hellos
 *   that are valid for the schema, and each hello that it accepts is valid for the schema when the keys that it
 *   does not know are removed (it ignores unknown keys intentionally, for agents that are newer than the extension).
 * - `decodePage` and `cellToJson` (protocol/page.ts), on pages that the real PageBuilder made and that the test
 *   then breaks: they decode or throw PageFormatError, never a different error, and they stay fast.
 */
import { validateHello } from '../../src/ipc/connection.ts';
import { PageBuilder, PageFormatError, cellToJson, decodePage, type DictCache } from '../../protocol/page.ts';
import type { PageHeader } from '../../protocol/types.ts';
import { validator } from '../conformance/session-runner.ts';
import { Rng } from './rng.ts';

export interface SideFinding {
  target: 'hello' | 'page';
  seed: number;
  detail: string;
  input: string;
}

/** A random JSON value, hostile to the field that it replaces. */
function anyValue(r: Rng, depth = 0): unknown {
  switch (r.int(depth > 2 ? 9 : 12)) {
    case 0: return null;
    case 1: return r.chance(0.5);
    case 2: return r.pick([0, -1, 1, 7, 8, 2 ** 31, 2 ** 32, 2 ** 53 - 1, 2 ** 53, 1e308, -0, 0.5, -8, 1e-9, 3.5]);
    case 3: return r.int(1000);
    case 4: return '';
    case 5: return r.pick(['repl', 'kernel', 'native_repl', 'utf8', 'i64', 'f64', 'dict32', 'bool', 'i32', 'u8', 'x', 'é', '__proto__', 'constructor']);
    case 6: return 'a'.repeat(r.size(100));
    case 7: return String(r.int(100));
    case 8: return r.pick([{}, [], [[]], { offset: 0 }]);
    case 9: return Array.from({ length: r.size(4) }, () => anyValue(r, depth + 1));
    case 10: return { offset: r.pick([0, 8, 16, -8, 3, 1e9]), length: r.pick([0, 8, 16, 1e9, -1, 5]) };
    default: return Object.fromEntries(Array.from({ length: r.size(4) }, () => [r.pick(['offset', 'length', 'count', 'version', 'x']), anyValue(r, depth + 1)]));
  }
}

// ---- hello ---------------------------------------------------------------------------------------

const HELLO_KEYS = ['type', 'protocol', 'token', 'language', 'language_version', 'agent_version', 'kind', 'frontend', 'label', 'pid', 'ppid',
  'link_id', 'cwd', 'capabilities'];

function validHello(r: Rng): Record<string, unknown> {
  const h: Record<string, unknown> = {
    type: 'hello', protocol: 1, token: 'x'.repeat(32), language: r.pick(['python', 'julia', 'r', '']), language_version: '3.14.0',
    agent_version: '0.7.0', kind: r.pick(['repl', 'native_repl', 'kernel']), label: r.pick(['Python 3.14', '', '漢']), pid: r.int(100000),
    cwd: 'C:/x', capabilities: r.chance(0.5) ? [] : ['filter.regex'],
  };
  if (r.chance(0.5)) h.ppid = r.int(100000);
  if (r.chance(0.5)) h.frontend = 'basic';
  if (r.chance(0.3)) h.link_id = 'file:///a.ipynb';
  return h;
}

const known = (h: Record<string, unknown>) => Object.fromEntries(Object.entries(h).filter(([k]) => HELLO_KEYS.includes(k)));

export function fuzzHello(seed: number, n: number): { checked: number; accepted: number; findings: SideFinding[] } {
  const isHello = validator('Hello');
  const findings: SideFinding[] = [];
  let accepted = 0;
  for (let i = 0; i < n; i++) {
    const r = new Rng(BigInt(seed) * 7919n + BigInt(i));
    const h = validHello(r);
    for (let m = r.int(4); m > 0; m--) {
      const k = r.chance(0.85) ? r.pick(HELLO_KEYS) : r.pick(['extra', 'x', '__proto__']);
      if (r.chance(0.2)) delete h[k];
      else h[k] = anyValue(r);
    }
    h.type = 'hello'; // checked by the caller before validateHello
    if (typeof h.token !== 'string') h.token = 't'; // checked separately (tokenEquals)
    const input = JSON.stringify(h);
    let verdict: string | null;
    try {
      verdict = validateHello(h);
    } catch (e) {
      findings.push({ target: 'hello', seed: i, detail: `validateHello threw ${(e as Error).name}: ${(e as Error).message}`, input });
      continue;
    }
    if (verdict === null) accepted++;
    const schemaOk = isHello(known(h)) as boolean;
    if (verdict === null && !schemaOk) findings.push({ target: 'hello', seed: i, detail: 'validateHello accepted a hello the schema rejects', input });
    if (verdict !== null && isHello(h)) findings.push({ target: 'hello', seed: i, detail: `validateHello rejected a schema-valid hello: ${verdict}`, input });
  }
  return { checked: n, accepted, findings };
}

// ---- pages ---------------------------------------------------------------------------------------

/** A valid page of random columns, made with the builder of the agents (protocol/page.ts). */
function validPage(r: Rng): { header: PageHeader; payload: Uint8Array } {
  const n = r.size(300);
  const b = new PageBuilder(n);
  const ncols = r.range(1, 6);
  for (let c = 0; c < ncols; c++) {
    const present = r.chance(0.3) ? (i: number) => i % 3 !== 0 : undefined;
    switch (r.int(6)) {
      case 0: b.numeric(c, 'f64', (a) => { for (let i = 0; i < n; i++) a[i] = i * 1.5 - 7; }, present); break;
      case 1: b.numeric(c, 'i64', (a) => { for (let i = 0; i < n; i++) a[i] = BigInt(i) * 3_000_000_000n; }, present); break;
      case 2: b.numeric(c, r.pick(['i8', 'i32', 'u16', 'f32'] as const), (a) => { for (let i = 0; i < n; i++) a[i] = i % 100; }, present); break;
      case 3: b.bool(c, (i) => i % 2 === 0, present); break;
      case 4: b.utf8(c, (i) => (i % 5 === 0 ? null : `s${i}é漢`.repeat(1 + (i % 3)))); break;
      default: b.dict32(c, (i) => (i % 7 === 0 ? null : i % 3), r.range(1, 9), r.chance(0.7) ? ['a', 'b', 'c'] : undefined); break;
    }
  }
  const rowIds = r.chance(0.4) ? b.rowIds(Array.from({ length: n }, (_, i) => (r.chance(0.5) ? i * 2 : 3_000_000_000 + i))) : undefined;
  const parts = b.w.parts;
  const payload = new Uint8Array(parts.reduce((a, p) => a + p.byteLength, 0));
  let o = 0;
  for (const p of parts) {
    payload.set(p, o);
    o += p.byteLength;
  }
  const header = { view_id: 'v1', view_version: 1, row_start: 0, row_count: n, nrows_visible: n, columns: b.columns, ...(rowIds ? { row_ids: rowIds } : {}) } as PageHeader;
  return { header, payload };
}

/** All paths to a value in `x` (objects and arrays), to select one to break. */
function paths(x: unknown, at: (string | number)[] = [], out: (string | number)[][] = []): (string | number)[][] {
  out.push(at);
  if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) paths(v, [...at, Array.isArray(x) ? Number(k) : k], out);
  return out;
}

function breakHeader(r: Rng, h: Record<string, unknown>): void {
  const all = paths(h).filter((p) => p.length > 0);
  for (let m = r.range(1, 3); m > 0; m--) {
    const p = r.pick(all);
    let parent = h as Record<string | number, unknown>;
    for (const k of p.slice(0, -1)) {
      const next = parent[k];
      if (!next || typeof next !== 'object') return;
      parent = next as Record<string | number, unknown>;
    }
    const last = p[p.length - 1]!;
    // An earlier mutation can have changed an object on this path into an array: do not change its `length`.
    if (Array.isArray(parent) && typeof last !== 'number') continue;
    if (r.chance(0.15)) delete parent[last];
    else parent[last] = typeof parent[last] === 'number' && r.chance(0.5) ? (parent[last] as number) + r.pick([-8, -1, 1, 8, 1000, 2 ** 31]) : anyValue(r);
  }
}

export function fuzzPages(seed: number, n: number): { checked: number; decoded: number; findings: SideFinding[]; slowestMs: number } {
  const findings: SideFinding[] = [];
  let decoded = 0;
  let slowestMs = 0;
  for (let i = 0; i < n; i++) {
    const r = new Rng(BigInt(seed) * 104729n + BigInt(i));
    const { header, payload } = validPage(r);
    const h = JSON.parse(JSON.stringify(header)) as Record<string, unknown>; // as it arrives: JSON
    let body = payload;
    const k = r.float();
    if (k < 0.75) breakHeader(r, h);
    if (k > 0.5) {
      body = payload.slice(0, r.chance(0.5) ? payload.length : r.int(payload.length + 1));
      for (let m = r.int(4); m > 0 && body.length; m--) body[r.int(body.length)] = r.int(256);
    }
    // The payload is at an offset that is a multiple of 8 in a frame buffer, as the decoder gives it.
    const buf = new ArrayBuffer(16 + body.length);
    new Uint8Array(buf, 16).set(body);
    const dicts: DictCache = new Map(r.chance(0.3) ? [[0, { version: 1, levels: ['x'] }]] : []);
    const t0 = performance.now();
    try {
      const page = decodePage(h as unknown as PageHeader, buf, 16, body.length, dicts);
      for (const c of page.columns) for (let row = 0; row < page.header.row_count; row++) {
        try {
          cellToJson(c, row);
        } catch (e) {
          if (!(e instanceof PageFormatError)) throw e; // a dictionary that is not in the page: an expected refusal
        }
      }
      if (page.rowIds) for (const x of page.rowIds) void x;
      decoded++;
    } catch (e) {
      if (!(e instanceof PageFormatError)) {
        findings.push({ target: 'page', seed: i, detail: `${(e as Error)?.name}: ${(e as Error)?.message}`, input: JSON.stringify(h).slice(0, 2000) });
      }
    }
    const ms = performance.now() - t0;
    slowestMs = Math.max(slowestMs, ms);
    if (ms > 1000) findings.push({ target: 'page', seed: i, detail: `decoding took ${ms.toFixed(0)} ms`, input: JSON.stringify(h).slice(0, 2000) });
  }
  return { checked: n, decoded, findings, slowestMs };
}
