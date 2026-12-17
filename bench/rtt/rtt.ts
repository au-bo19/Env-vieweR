/**
 * Benchmark: the page round trip between the real IPC server code and the mock agent.
 *
 *   npm run bench:rtt            (builds dist/ first)
 *   node bench/rtt/rtt.ts [--iterations N] [--out FILE]
 *
 * Measures the time from the request write to the decoded response frame (typed-array views). The benchmark
 * sends one request at a time, at deterministic random offsets in 30M rows. Writes bench/results/rtt-<date>.json.
 * Target: p95 < 5 ms for 100 rows × 30 columns.
 */
import { spawn } from 'node:child_process';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newToken } from '../../src/ipc/auth.ts';
import { IpcServer } from '../../src/ipc/server.ts';
import { makeIpcPath } from '../../src/ipc/transport.ts';
import { nullLogger } from '../../src/log.ts';
import type { AgentConnection } from '../../src/ipc/connection.ts';
import { benchPages, stats } from '../../src/dev/rttBench.ts';
import { buildPage, standardTable } from '../../agents/mock/table.ts';

const REPO = path.resolve(import.meta.dirname, '..', '..');
const argv = process.argv;
const opt = (name: string, def: string) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1]! : def);
const iterations = Number(opt('iterations', '10000'));
const mockScript = path.join(REPO, 'dist', 'mock-agent.js');
if (!fs.existsSync(mockScript)) throw new Error('dist/mock-agent.js is missing: run npm run build');

const token = newToken();
const server = new IpcServer({ path: makeIpcPath(), token, logger: nullLogger, busyTimeoutMs: 250, extensionVersion: 'bench' });
const connected = new Promise<AgentConnection>((resolve) => server.onSession(resolve));
await server.listen();
const agent = spawn(process.execPath, [mockScript], { env: { ...process.env, VARPANE_IPC: server.path, VARPANE_TOKEN: token }, stdio: ['pipe', 'ignore', 'inherit'] });
const conn = await connected;

/** The cost on the agent side only: this process builds the same pages, without IPC. */
function agentBuildMs(rows: number, cols: number, n: number) {
  const t = standardTable(30_000_000, 30);
  const columns = Array.from({ length: cols }, (_, i) => i);
  const times: number[] = [];
  let x = 777;
  for (let i = 0; i < n + 200; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    const start = Math.floor((x / 4294967296) * (t.nrows - rows));
    const t0 = performance.now();
    buildPage(t, 'v', 1, start, rows, columns, { 5: 1, 15: 1, 25: 1 });
    if (i >= 200) times.push(performance.now() - t0);
  }
  return stats(times);
}

const scenarios = [
  { name: '100 rows × 30 columns (acceptance)', rows: 100, cols: 30, iterations },
  { name: '256 rows × 30 columns (grid block)', rows: 256, cols: 30, iterations: Math.min(iterations, 3000) },
  { name: '100 rows × 1 column', rows: 100, cols: 1, iterations: Math.min(iterations, 3000) },
];

const results = [];
for (const sc of scenarios) {
  const r = await benchPages(conn, { variable: 'big', rows: sc.rows, cols: sc.cols, iterations: sc.iterations, warmup: 500 });
  const build = agentBuildMs(sc.rows, sc.cols, 2000);
  results.push({ scenario: sc.name, ...r, agentBuildMs: build });
  const s = r.roundTripMs;
  console.log(`${sc.name}: p50 ${s.p50} ms, p95 ${s.p95} ms, p99 ${s.p99} ms, max ${s.max} ms over ${s.n} pages; ` +
    `payload ${r.payloadBytes.p50} B; ${r.pagesPerSecond} pages/s; agent build alone p50 ${build.p50} ms`);
}

const exited = new Promise((r) => agent.on('exit', r));
agent.stdin!.write('quit\n');
await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
await server.close();

let commit = 'uncommitted';
try {
  commit = execSync('git rev-parse --short HEAD', { cwd: REPO, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
} catch { /* no commits */ }
const acceptance = results[0]!.roundTripMs.p95 < 5;
const report = {
  benchmark: 'page-round-trip',
  date: new Date().toISOString(),
  commit,
  target: 'p95 < 5 ms for 100 × 30 pages',
  pass: acceptance,
  machine: { platform: process.platform, release: os.release(), cpu: os.cpus()[0]?.model, cores: os.cpus().length, memoryGB: Math.round(os.totalmem() / 2 ** 30) },
  node: process.version,
  transport: process.platform === 'win32' ? 'named pipe' : 'unix socket',
  method: 'One request at a time; time from request write to the response frame received and decoded (typed-array views over the frame). Offsets are deterministic random across 30M rows; dictionaries are sent once and then declared in dicts_known, as the client does. 500 warm-up pages per scenario are not counted.',
  results,
};
const outFile = opt('out', path.join(REPO, 'bench', 'results', `rtt-${report.date.slice(0, 10)}.json`));
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(report, null, 1) + '\n');
console.log(`${acceptance ? 'PASS' : 'FAIL'}: 100 × 30 p95 ${results[0]!.roundTripMs.p95} ms (target < 5 ms). Wrote ${path.relative(REPO, outFile)}`);
process.exit(acceptance ? 0 : 1);
