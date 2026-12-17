/**
 * The log files in the log folder of Env vieweR, newest first, for "Show Agent Logs" in a remote window.
 * In a remote window, `revealFileInOS` looks on the local machine. Thus the command opens the logs in an
 * editor. This module does not import vscode.
 *
 * The folder contains the logs of the agents (`python-<pid>.log`, `julia-<pid>.log`, rotated to `.1`) and the
 * file of the Env vieweR output channel. The list does not include rotated files.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface LogFile {
  path: string;
  name: string;
  mtimeMs: number;
  size: number;
}

export function listLogs(dir: string): LogFile[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: LogFile[] = [];
  for (const name of names) {
    if (!name.endsWith('.log')) continue;
    const p = path.join(dir, name);
    try {
      const st = fs.statSync(p);
      if (st.isFile()) out.push({ path: p, name, mtimeMs: st.mtimeMs, size: st.size });
    } catch { /* the file is gone */ }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
}
