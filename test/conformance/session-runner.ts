/**
 * The session conformance runner: it acts as the extension in front of one connected agent and examines each step of
 * protocol/conformance/session/cases.json. It also validates each frame that the agent sends against the
 * generated JSON Schema. protocol/README.md documents the matcher rules.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Ajv, type ValidateFunction } from 'ajv';
import type { AgentConnection } from '../../src/ipc/connection.ts';
import { RequestError } from '../../src/ipc/connection.ts';
import { cellToJson, decodePage, isTruncated, type DictCache } from '../../protocol/page.ts';
import type { Method, PageHeader } from '../../protocol/types.ts';
import { REPO } from '../support/harness.ts';

export interface SessionCase {
  name: string;
  /** The functions that the agent of the runner must have ("tz": a time-zone database, for a datetime search by date). */
  needs?: string[];
  steps: Step[];
}
interface Step {
  request: string;
  params: Record<string, unknown>;
  save?: Record<string, string>;
  expect?: { result?: unknown; error?: string; page?: PageExpect };
}
interface PageExpect {
  row_start?: number;
  row_count?: number;
  nrows_visible?: number;
  cells?: [number, number, unknown][];
  truncated?: [number, number][];
  /** The original row number of each row of the page (sorted or filtered views). */
  row_ids?: number[];
}

export function loadSessionCases(): { fixture: string; cases: SessionCase[] } {
  return JSON.parse(fs.readFileSync(path.join(REPO, 'protocol', 'conformance', 'session', 'cases.json'), 'utf8'));
}

// ---- schema ----------------------------------------------------------------------------------

const schema = JSON.parse(fs.readFileSync(path.join(REPO, 'protocol', 'schema', 'protocol.schema.json'), 'utf8'));
const ajv = new Ajv({ strict: false, allErrors: true });
ajv.addSchema(schema);
const validators = new Map<string, ValidateFunction>();
export function validator(def: string): ValidateFunction {
  let v = validators.get(def);
  if (!v) {
    v = ajv.compile({ $ref: `${schema.$id}#/definitions/${def}` });
    validators.set(def, v);
  }
  return v;
}
export function assertSchema(def: string, value: unknown, what: string): void {
  const v = validator(def);
  if (!v(value)) throw new Error(`${what} does not match ${def}: ${ajv.errorsText(v.errors)}`);
}

const RESULT_DEFS: Record<string, string> = {
  list_variables: 'ListVariablesResult', get_children: 'GetChildrenResult', get_value_preview: 'TextResult',
  open_view: 'OpenViewResult', get_page: 'PageHeader', set_sort: 'ViewChangeResult', set_filter: 'ViewChangeResult',
  get_cell: 'TextResult', estimate_size: 'EstimateSizeResult', close_view: 'Empty', cancel: 'Empty',
};
/** The results that have one of more than one shape. */
const RESULT_ANY_OF: Record<string, string[]> = { column_profile: ['RangeProfile', 'LevelsProfile'] };

/**
 * A reply against the schema (for the parameter fuzz test): the response frame, and the result of the method
 * when there is one. Returns the parts that do not match, or null.
 */
export function schemaProblem(method: string, header: unknown, result?: unknown): string | null {
  const r = validator('Response');
  if (!r(header)) return `the response does not match Response: ${ajv.errorsText(r.errors)}`;
  if (result === undefined) return null;
  const def = RESULT_DEFS[method];
  if (def) {
    const v = validator(def);
    if (!v(result)) return `the ${method} result does not match ${def}: ${ajv.errorsText(v.errors)}`;
  }
  const anyOf = RESULT_ANY_OF[method];
  if (anyOf && !anyOf.some((d) => validator(d)(result))) return `the ${method} result matches none of ${anyOf.join(', ')}`;
  return null;
}

// ---- matching --------------------------------------------------------------------------------

type Vars = Map<string, unknown>;

function subst(x: unknown, vars: Vars): unknown {
  if (typeof x === 'string' && x.startsWith('$') && vars.has(x.slice(1))) return vars.get(x.slice(1));
  if (Array.isArray(x)) return x.map((e) => subst(e, vars));
  if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, subst(v, vars)]));
  return x;
}

function getPath(obj: unknown, dotted: string): unknown {
  return dotted.split('.').reduce<unknown>((o, k) => (o == null ? undefined : (o as Record<string, unknown>)[k]), obj);
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

/** Returns a description of the first mismatch, or null. */
export function match(want: unknown, got: unknown, at = '$'): string | null {
  if (isObj(want)) {
    if ('$type' in want) {
      const t = want.$type;
      const ok = t === 'integer' ? Number.isSafeInteger(got) : t === 'array' ? Array.isArray(got) : typeof got === t;
      return ok ? null : `${at}: expected a ${t}, got ${JSON.stringify(got)}`;
    }
    if ('$len' in want) return Array.isArray(got) && got.length === want.$len ? null : `${at}: expected length ${want.$len}, got ${Array.isArray(got) ? got.length : JSON.stringify(got)}`;
    if ('$maxLength' in want) return typeof got === 'string' && got.length <= (want.$maxLength as number) ? null : `${at}: expected at most ${want.$maxLength} characters`;
    if ('$maxBytes' in want) return typeof got === 'string' && Buffer.byteLength(got) <= (want.$maxBytes as number) ? null : `${at}: expected at most ${want.$maxBytes} UTF-8 bytes`;
    if ('$contains' in want) {
      if (!Array.isArray(got)) return `${at}: expected an array`;
      for (const [i, w] of (want.$contains as unknown[]).entries()) {
        if (!got.some((g) => match(w, g) === null)) return `${at}: no element matches $contains[${i}] ${JSON.stringify(w)}`;
      }
      return null;
    }
    if (!isObj(got)) return `${at}: expected an object, got ${JSON.stringify(got)}`;
    for (const [k, w] of Object.entries(want)) {
      if (isObj(w) && w.$absent === true) {
        if (k in got) return `${at}.${k}: expected to be absent`;
        continue;
      }
      if (!(k in got)) return `${at}.${k}: missing`;
      const m = match(w, got[k], `${at}.${k}`);
      if (m) return m;
    }
    return null;
  }
  if (Array.isArray(want)) {
    if (!Array.isArray(got)) return `${at}: expected an array, got ${JSON.stringify(got)}`;
    if (want.length !== got.length) return `${at}: expected ${want.length} elements, got ${got.length}`;
    for (let i = 0; i < want.length; i++) {
      const m = match(want[i], got[i], `${at}[${i}]`);
      if (m) return m;
    }
    return null;
  }
  if (typeof want === 'number' && typeof got === 'number' && Number.isNaN(want) && Number.isNaN(got)) return null;
  return Object.is(want, got) || want === got ? null : `${at}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`;
}

// ---- running ---------------------------------------------------------------------------------

/**
 * For a run whose datetime columns are in milliseconds (the real 30M table of the Julia agent: DateTime and
 * ZonedDateTime of Julia have a resolution of ms): in the given columns, `unit: "ns"` expectations become "ms",
 * and the expected cells (int64 ns as decimal strings) become ms. All values of the standard-v1 generator are
 * multiples of 100 ms, so the comparison stays exact.
 */
export function datetimeColumnsInMs(c: SessionCase, cols: ReadonlySet<number>): SessionCase {
  const copy = JSON.parse(JSON.stringify(c)) as SessionCase;
  for (const step of copy.steps) {
    const exp = step.expect as { result?: { columns?: unknown }; page?: { cells?: [number, number, unknown][] } } | undefined;
    const columns = exp?.result?.columns;
    if (Array.isArray(columns)) {
      columns.forEach((col, i) => {
        if (cols.has(i) && col && typeof col === 'object' && (col as { unit?: string }).unit === 'ns') (col as { unit: string }).unit = 'ms';
      });
    }
    for (const cell of exp?.page?.cells ?? []) {
      if (cols.has(cell[1]) && typeof cell[2] === 'string' && /^-?\d+$/.test(cell[2])) {
        const ns = BigInt(cell[2]);
        if (ns % 1_000_000n !== 0n) throw new Error(`cell (${cell[0]}, ${cell[1]}) is not a whole millisecond`);
        cell[2] = String(ns / 1_000_000n);
      }
    }
  }
  return copy;
}

/** True when a runner whose agent does not have `missing` must skip the case. */
export const skipFor = (c: SessionCase, missing: readonly string[]): string | false =>
  c.needs?.some((n) => missing.includes(n)) ? `needs ${c.needs.join(', ')}` : false;

/** Runs one case against a connected agent. Throws with a clear message at the first failure. */
export async function runCase(conn: AgentConnection, c: SessionCase): Promise<void> {
  const vars: Vars = new Map();
  const dicts = new Map<string, DictCache>(); // for each view
  for (const [i, step] of c.steps.entries()) {
    const where = `${c.name}, step ${i + 1} (${step.request})`;
    const params = subst(step.params, vars) as Record<string, unknown>;
    let result: unknown;
    let errorCode: string | undefined;
    let frame;
    try {
      const reply = await conn.request(step.request as Method, params as never);
      result = reply.result;
      frame = reply.frame;
      assertSchema('Response', frame.header, `${where}: response`);
      const def = RESULT_DEFS[step.request];
      if (def) assertSchema(def, result, `${where}: result`);
      const anyOf = RESULT_ANY_OF[step.request];
      if (anyOf && !anyOf.some((d) => validator(d)(result))) throw new Error(`${where}: result matches none of ${anyOf.join(', ')}`);
    } catch (e) {
      if (!(e instanceof RequestError) || !e.header) throw e;
      errorCode = e.code;
      assertSchema('Response', e.header, `${where}: error response`);
    }
    const exp = step.expect ? (subst(step.expect, vars) as NonNullable<Step['expect']>) : undefined;
    if (exp?.error !== undefined) {
      if (errorCode !== exp.error) throw new Error(`${where}: expected error ${exp.error}, got ${errorCode ?? 'a result'}`);
      continue;
    }
    if (errorCode !== undefined) throw new Error(`${where}: unexpected error ${errorCode}`);
    if (exp?.result !== undefined) {
      const m = match(exp.result, result);
      if (m) throw new Error(`${where}: ${m}`);
    }
    if (exp?.page) {
      const h = result as PageHeader;
      const cache = dicts.get(h.view_id) ?? new Map();
      dicts.set(h.view_id, cache);
      const page = decodePage(h, frame!.buffer, frame!.payloadOffset, frame!.payloadLength, cache);
      const pe = exp.page;
      for (const k of ['row_start', 'row_count', 'nrows_visible'] as const) {
        if (pe[k] !== undefined && h[k] !== pe[k]) throw new Error(`${where}: ${k} ${h[k]} != ${pe[k]}`);
      }
      for (const [r, col, want] of pe.cells ?? []) {
        const dc = page.byCol.get(col);
        if (!dc) throw new Error(`${where}: column ${col} missing from the page`);
        const got = cellToJson(dc, r - h.row_start);
        const m = match(want, got, `cell (${r}, ${col})`);
        if (m) throw new Error(`${where}: ${m}`);
      }
      for (const [r, col] of pe.truncated ?? []) {
        if (!isTruncated(page.byCol.get(col)!, r - h.row_start)) throw new Error(`${where}: cell (${r}, ${col}) should be flagged truncated`);
      }
      if (pe.row_ids) {
        if (!page.rowIds) throw new Error(`${where}: the page has no row_ids`);
        const got = Array.from(page.rowIds as ArrayLike<number | bigint>, (x) => Number(x));
        const m = match(pe.row_ids, got, 'row_ids');
        if (m) throw new Error(`${where}: ${m}`);
      }
    } else if (step.request === 'get_page' && result) {
      // Still decode each page, so that layout errors show also without cell expectations.
      const h = result as PageHeader;
      const cache = dicts.get(h.view_id) ?? new Map();
      dicts.set(h.view_id, cache);
      decodePage(h, frame!.buffer, frame!.payloadOffset, frame!.payloadLength, cache);
    }
    // Save paths are relative to the response: "result.view_id".
    for (const [name, p] of Object.entries(step.save ?? {})) {
      const v = getPath({ result }, p);
      if (v === undefined) throw new Error(`${where}: nothing at ${p} to save as $${name}`);
      vars.set(name, v);
    }
  }
}
