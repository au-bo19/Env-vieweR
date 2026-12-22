/** A plain-text report of the sessions and their variables, for the "Show Sessions" command. This module does not import vscode. */
import type { Session } from './registry.ts';

function ago(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let x = n / 1024;
  let i = 0;
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024;
    i++;
  }
  return `${x < 10 ? x.toFixed(1) : Math.round(x)} ${units[i]}`;
}

function pad(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n - 1) + '…' : s + ' '.repeat(n - s.length);
}

export function formatSessions(sessions: Session[], now = Date.now()): string {
  if (sessions.length === 0) return 'No sessions connected. Start Python or Julia in a new terminal, or run "Env vieweR: Attach to Session…" for a session that already runs.';
  const lines: string[] = [`${sessions.length} session${sessions.length === 1 ? '' : 's'}`];
  for (const s of sessions) {
    const h = s.hello;
    const state = s.state === 'busy' ? `busy${s.busyReason === 'unresponsive' ? ' (not answering)' : ''}` : s.state;
    const facts = [
      `${h.language} ${h.language_version}`,
      h.kind + (h.frontend ? `/${h.frontend}` : ''),
      `pid ${h.pid}`,
      state,
      `generation ${s.generation}`,
      s.lastExecAt ? `ran ${ago(now - s.lastExecAt)}` : 'no command run yet',
    ];
    lines.push('', `${s.state === 'disconnected' ? '○' : '●'} ${s.label}  [${facts.join(' · ')}]  ${s.id}`);
    if (s.varsGeneration === null) {
      lines.push('    (variables not listed yet)');
      continue;
    }
    const vars = [...s.vars.values()].sort((a, b) => a.name.localeCompare(b.name));
    lines.push(`    ${vars.length} variable${vars.length === 1 ? '' : 's'}, listed at generation ${s.varsGeneration}${s.varsDirty ? ' (out of date)' : ''}`);
    for (const v of vars) {
      const size = v.size_bytes !== undefined ? `${v.size_is_lower_bound ? '≥ ' : ''}${formatBytes(v.size_bytes)}` : '';
      lines.push(`    ${pad(v.name, 14)} ${pad(v.type_name, 20)} ${pad(v.kind, 11)} ${pad(size, 10)} ${v.summary}`);
    }
  }
  return lines.join('\n');
}
