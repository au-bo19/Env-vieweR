/**
 * The grid benchmark driver in the extension host. It starts a mock agent, opens its `big` table in a real
 * table viewer tab, runs the scripted benchmark of the webview (webview/grid/bench.ts) and collects the
 * results. The integration check (short plan) and `npm run bench:grid` (full plan) use it.
 */
import type { VarInfo } from '../../protocol/types.ts';
import type { BenchPlan, GridSnapshot } from '../../webview/shared/messages.ts';
import type { AgentEnv } from '../env.ts';
import type { Logger } from '../log.ts';
import type { Session, SessionRegistry } from '../sessions/registry.ts';
import type { TablePanel, TableViews } from '../views/tablePanel.ts';
import { waitForSession } from './hostBench.ts';
import type { MockAgentProcess, MockAgents } from './mockAgents.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface GridBenchDeps {
  registry: SessionRegistry;
  mocks: MockAgents;
  env: AgentEnv;
  tables: TableViews;
  log: Logger;
}

export interface OpenedTable {
  panel: TablePanel;
  /** The time from the open command (with the webview load) to the first frame with all visible cells drawn. */
  openToFirstPaintMs: number;
  first: GridSnapshot;
  /** Simulates session activity for the benchmark (mock control commands, or Python code). */
  control(command: string): void;
  close(): void;
}

/** Opens `info` of session `s` in a table tab and waits until the first screen is drawn. */
export async function openTable(d: GridBenchDeps, s: Session, info: VarInfo, control: (cmd: string) => void, onClose: () => void, timeoutMs = 30000): Promise<OpenedTable> {
  const openedAt = Date.now();
  const panel = d.tables.open(s, info);
  let snap: GridSnapshot | undefined;
  for (;;) {
    if (Date.now() - openedAt > timeoutMs) throw new Error(`the table did not paint within ${timeoutMs} ms: ${JSON.stringify(snap)}`);
    if (panel.relay.epoch !== null) {
      try {
        snap = await panel.probe(1000);
        if (snap.firstPaintAt !== null) break;
      } catch {
        // the webview is still in the load process
      }
    }
    await sleep(15);
  }
  // The two clocks are wall-clock milliseconds on the same machine.
  const openToFirstPaintMs = snap.firstPaintAt! - openedAt;
  return {
    panel, openToFirstPaintMs, first: snap, control,
    close() {
      panel.dispose();
      onClose();
    },
  };
}

export interface OpenedMockTable extends OpenedTable {
  mock: MockAgentProcess;
}

/** Starts a mock agent with `args`, opens `big`, and waits until the first screen is drawn. */
export async function openMockTable(d: GridBenchDeps, args: string[], timeoutMs = 30000): Promise<OpenedMockTable> {
  const mock = d.mocks.start(d.env.vars, args);
  const s = await waitForSession(d.registry, (x) => x.hello.pid === mock.pid, 15000);
  const t0 = Date.now();
  while (!s.vars.has('big')) {
    if (Date.now() - t0 > 10000) throw new Error('the mock agent did not list its variables');
    await d.registry.refreshVariables(s.id); // lists are on demand (the pane can be hidden)
    await sleep(10);
  }
  const t = await openTable(d, s, s.vars.get('big')!, (cmd) => mock.control(cmd), () => mock.control('quit'), timeoutMs);
  return { ...t, mock };
}

/** Runs `plan` in the webview of the table. The webview asks for session control commands (`run 2000`). */
export function runPlan(t: OpenedTable, plan: BenchPlan, timeoutMs: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sub.dispose();
      reject(new Error(`the grid benchmark did not finish within ${Math.round(timeoutMs / 1000)} s (is the window visible?)`));
    }, timeoutMs);
    const sub = t.panel.onOther((m) => {
      if (m.kind === 'benchControl') t.control(m.command);
      else if (m.kind === 'benchResult') {
        clearTimeout(timer);
        sub.dispose();
        resolve(m.result as Record<string, unknown>);
      }
    });
    t.panel.post({ kind: 'bench', plan });
  });
}

/** Polls the webview until `pred` is true. Returns the last snapshot and the result of `pred`. */
export async function waitForSnapshot(panel: TablePanel, pred: (s: GridSnapshot) => boolean, timeoutMs: number): Promise<{ ok: boolean; snap: GridSnapshot | undefined; ms: number }> {
  const t0 = performance.now();
  let snap: GridSnapshot | undefined;
  while (performance.now() - t0 < timeoutMs) {
    try {
      snap = await panel.probe(2000);
      if (pred(snap)) return { ok: true, snap, ms: Math.round(performance.now() - t0) };
    } catch {
      // continue to poll
    }
    await sleep(20);
  }
  return { ok: false, snap, ms: Math.round(performance.now() - t0) };
}

export const FULL_PHASES: BenchPlan['phases'] = ['baseline', 'wheel', 'wheel-cold', 'thumb-sweep', 'jumps', 'busy', 'soak'];

export interface GridBenchTableResult {
  table: string;
  args: string[];
  openToFirstPaintMs: number;
  result: Record<string, unknown>;
  relay: unknown;
}

/** The full benchmark (npm run bench:grid): the 30M × 30 table, then the 1M × 5,000 table. */
export async function runFullGridBench(d: GridBenchDeps, soakMs: number): Promise<GridBenchTableResult[]> {
  const tables: { table: string; args: string[]; phases: BenchPlan['phases'] }[] = [
    { table: '30M × 30', args: [], phases: FULL_PHASES },
    { table: '1M × 5,000', args: ['--rows', '1000000', '--cols', '5000'], phases: ['baseline', 'wheel', 'wheel-cold', 'thumb-sweep', 'jumps', 'hscroll', 'busy', 'soak'] },
  ];
  const out: GridBenchTableResult[] = [];
  for (const t of tables) {
    d.log.info(`grid benchmark: ${t.table}`);
    const opened = await openMockTable(d, t.args);
    try {
      const result = await runPlan(opened, { phases: t.phases, soakMs, wheelPxPerS: 6000, seed: 20261212 }, soakMs + 5 * 60 * 1000);
      out.push({ table: t.table, args: t.args, openToFirstPaintMs: opened.openToFirstPaintMs, result, relay: { ...opened.panel.relay.stats } });
    } finally {
      opened.close();
      await sleep(500);
    }
  }
  return out;
}
