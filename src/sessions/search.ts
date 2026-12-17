/**
 * The search across sessions: top-level variable names in the cached lists of the registry. The search runs
 * in the extension and sends no request to the agents. This module does not import vscode.
 *
 * Order: results from the session on the screen first. Then the other sessions, by the time they last ran
 * code (the newest connection first if equal). In a session: exact match, then prefix, then substring
 * (case-insensitive), then by name. At most `limit` results. `total` counts all of them ("N more").
 */
import type { VarInfo } from '../../protocol/types.ts';
import type { SearchHit } from '../../webview/shared/varsMessages.ts';

export interface SearchSession {
  id: string;
  label: string;
  state: 'idle' | 'busy' | 'disconnected';
  lastExecAt?: number;
  connectedAt: number;
  vars: Map<string, VarInfo>;
}

export interface SearchOutcome {
  hits: SearchHit[];
  total: number;
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/** 0 exact, 1 prefix, 2 substring, -1 no match. `q` is already in lowercase. */
export function matchRank(name: string, q: string): number {
  const n = name.toLowerCase();
  if (n === q) return 0;
  if (n.startsWith(q)) return 1;
  return n.includes(q) ? 2 : -1;
}

/**
 * A time measurement: 4 sessions × 1,000 cached variables, 1,000 queries of 1 to 3 characters
 * (always the same). The nb suite runs it in the extension host.
 */
export function searchTiming(): { n: number; p50: number; max: number } {
  const v = (name: string): VarInfo => ({ name, path: [{ name }], type_name: 'T', kind: 'scalar', summary: '1', has_children: false, viewable: false });
  const sessions: SearchSession[] = [0, 1, 2, 3].map((s) => ({
    id: `s${s}`, label: `S${s}`, state: 'idle', connectedAt: s, lastExecAt: s,
    vars: new Map(Array.from({ length: 1000 }, (_, i) => `${['df', 'x', 'model', 'data', 'tmp'][i % 5]}_${s}_${i}`).map((n) => [n, v(n)])),
  }));
  const alphabet = 'abcdefghijklmnopqrstuvwxyz_0123456789';
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const times: number[] = [];
  for (let i = 0; i < 1000; i++) {
    const q = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join('');
    const t0 = performance.now();
    searchSessions(sessions, q, 's0');
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const r3 = (x: number) => Math.round(x * 1000) / 1000;
  return { n: 1000, p50: r3(times[499]!), max: r3(times[999]!) };
}

export function searchSessions(sessions: SearchSession[], query: string, currentId: string | null,
  opts: { limit?: number; updating?: (id: string) => boolean } = {}): SearchOutcome {
  const q = query.trim().toLowerCase();
  const limit = opts.limit ?? 200;
  if (!q) return { hits: [], total: 0 };
  const order = sessions.filter((s) => s.state !== 'disconnected').sort((a, b) => {
    if (a.id === currentId) return -1;
    if (b.id === currentId) return 1;
    return (b.lastExecAt ?? 0) - (a.lastExecAt ?? 0) || b.connectedAt - a.connectedAt;
  });
  const hits: SearchHit[] = [];
  let total = 0;
  for (const s of order) {
    const found: [number, VarInfo][] = [];
    for (const v of s.vars.values()) {
      const r = matchRank(v.name, q);
      if (r >= 0) found.push([r, v]);
    }
    if (found.length === 0) continue;
    total += found.length;
    if (hits.length >= limit) continue;
    found.sort((a, b) => a[0] - b[0] || collator.compare(a[1].name, b[1].name));
    const note: SearchHit['note'] = s.state === 'busy' ? 'running' : opts.updating?.(s.id) ? 'updating' : undefined;
    for (const [rank, v] of found) {
      if (hits.length >= limit) break;
      const h: SearchHit = { sessionId: s.id, sessionLabel: s.label, rank, info: v };
      if (note) h.note = note;
      hits.push(h);
    }
  }
  return { hits, total };
}
