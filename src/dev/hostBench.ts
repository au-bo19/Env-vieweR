/** Helpers for the benchmark command and the integration check. This module does not import vscode. */
import type { AgentEnv } from '../env.ts';
import type { Session, SessionRegistry } from '../sessions/registry.ts';
import type { MockAgents } from './mockAgents.ts';
import { benchPages, type RttResult } from './rttBench.ts';

export function waitForSession(registry: SessionRegistry, pred: (s: Session) => boolean, timeoutMs: number): Promise<Session> {
  const found = registry.all().find(pred);
  if (found) return Promise.resolve(found);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      sub.dispose();
      reject(new Error('the agent did not connect in time'));
    }, timeoutMs);
    const sub = registry.onDidChange(({ session, kind }) => {
      if (kind === 'added' && pred(session)) {
        clearTimeout(t);
        sub.dispose();
        resolve(session);
      }
    });
  });
}

/** Starts a new mock agent, waits for its session, runs the 100 × 30 page benchmark, and stops the agent. */
export async function benchInHost(registry: SessionRegistry, mocks: MockAgents, env: AgentEnv, iterations: number): Promise<RttResult> {
  const m = mocks.start(env.vars);
  try {
    const s = await waitForSession(registry, (x) => x.hello.pid === m.pid, 15000);
    return await benchPages(s.conn, { variable: 'big', rows: 100, cols: 30, iterations, warmup: 200 });
  } finally {
    m.control('quit');
  }
}
