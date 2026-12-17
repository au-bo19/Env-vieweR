/**
 * The page round-trip benchmark: from the write of a request until the response frame is fully received and
 * decoded into typed-array views. One request at a time, at random offsets that are always the same.
 * bench/rtt/rtt.ts (plain Node) and the "Benchmark Page Round Trip" command (extension host) use it.
 * This module does not import vscode.
 */
import { decodePage, type DictCache } from '../../protocol/page.ts';
import type { AgentConnection } from '../ipc/connection.ts';

export interface RttOptions {
  /** The variable to open. */
  variable: string;
  rows: number;
  cols: number;
  iterations: number;
  warmup: number;
  seed?: number;
}

export interface Stats {
  n: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface RttResult {
  options: RttOptions;
  nrows: number;
  roundTripMs: Stats;
  payloadBytes: { p50: number; max: number };
  pagesPerSecond: number;
  wallMs: number;
}

export function stats(xs: number[]): Stats {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? NaN;
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return { n: s.length, mean: r(s.reduce((a, b) => a + b, 0) / s.length), p50: r(q(0.5)), p95: r(q(0.95)), p99: r(q(0.99)), max: r(s[s.length - 1] ?? NaN) };
}

export async function benchPages(conn: AgentConnection, o: RttOptions): Promise<RttResult> {
  const { result: view } = await conn.request('open_view', { path: [{ name: o.variable }] });
  const cols = Array.from({ length: Math.min(o.cols, view.ncols) }, (_, i) => i);
  const dicts: DictCache = new Map();
  let x = o.seed ?? 12345;
  const nextOffset = () => {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    return Math.floor((x / 4294967296) * Math.max(1, view.nrows - o.rows));
  };
  const times: number[] = [];
  const sizes: number[] = [];
  const t0 = performance.now();
  let measuredStart = t0;
  for (let i = 0; i < o.warmup + o.iterations; i++) {
    if (i === o.warmup) measuredStart = performance.now();
    const dictsKnown = Object.fromEntries([...dicts].map(([c, d]) => [String(c), d.version]));
    const start = performance.now();
    const { result: header, frame } = await conn.request('get_page', {
      view_id: view.view_id, row_start: nextOffset(), row_count: o.rows, columns: cols, dicts_known: dictsKnown,
    });
    const page = decodePage(header, frame.buffer, frame.payloadOffset, frame.payloadLength, dicts);
    const t = performance.now() - start;
    if (page.columns.length !== cols.length || header.row_count !== o.rows) throw new Error('unexpected page shape');
    if (i >= o.warmup) {
      times.push(t);
      sizes.push(frame.payloadLength);
    }
  }
  const wall = performance.now() - measuredStart;
  await conn.request('close_view', { view_id: view.view_id });
  const sz = [...sizes].sort((a, b) => a - b);
  return {
    options: o,
    nrows: view.nrows,
    roundTripMs: stats(times),
    payloadBytes: { p50: sz[Math.floor(sz.length / 2)] ?? 0, max: sz[sz.length - 1] ?? 0 },
    pagesPerSecond: Math.round((o.iterations / wall) * 1000),
    wallMs: Math.round(performance.now() - t0),
  };
}
