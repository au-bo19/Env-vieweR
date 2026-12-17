/**
 * The single-use attach file. This module does not import vscode.
 *
 * "Attach to Session…" types a line into a terminal. The line gives only the path of this file. The file
 * contains the socket path and the token. Thus nobody types the token, and it does not go into the history of the REPL.
 * - The file is in the log folder of Env vieweR (on Windows, in the profile of the user). On Linux and macOS, its mode is 0600.
 * - The agent reads the file and deletes it immediately.
 * - If nobody deleted the file, the extension deletes it after ttlMs (60 s), and on dispose.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface AttachData {
  ipc: string;
  token: string;
  /** The log folder of Env vieweR, for the log of the agent when the environment of the session gives no folder. */
  log_dir?: string;
  /** The Julia depot of Env vieweR (the precompiled agent), for Julia sessions that started before Env vieweR. */
  julia_depot?: string;
  /** The budget settings (VARPANE_MEMORY_RESERVE_MB, VARPANE_TOO_SLOW_S), when they are different from the default. */
  memory_reserve_mb?: string;
  too_slow_s?: string;
}

export const ATTACH_TTL_MS = 60_000;

/** The REPL that a terminal runs, from its name, its program and the last command line that it ran (shell integration). */
export function detectTerminalLanguage(name: string, shellPath: string | undefined, lastCommand: string | undefined): 'python' | 'ipython' | 'julia' | undefined {
  const s = `${name} ${shellPath ?? ''} ${lastCommand ?? ''}`.toLowerCase();
  if (/\bipython\d*\b/.test(s)) return 'ipython';
  if (/\bjulia\b/.test(s)) return 'julia';
  if (/\bpython[\d.]*(?:\.exe)?\b|(?:^|\s)py(?:\.exe)?(?:\s|$)/.test(s)) return 'python';
  return undefined;
}

export class AttachFiles {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly dir: string;
  private readonly ttlMs: number;

  constructor(dir: string, ttlMs = ATTACH_TTL_MS) {
    this.dir = dir;
    this.ttlMs = ttlMs;
  }

  /** Writes a new attach file and returns its path. */
  write(data: AttachData): string {
    fs.mkdirSync(this.dir, { recursive: true });
    const file = path.join(this.dir, `attach-${crypto.randomBytes(12).toString('hex')}.json`);
    // wx: never follow or use again a file that exists. 0600 where modes apply.
    fs.writeFileSync(file, JSON.stringify(data), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    const t = setTimeout(() => this.remove(file), this.ttlMs);
    t.unref?.();
    this.timers.set(file, t);
    return file;
  }

  /** Deletes the file now (if the agent did not delete it). Returns true when the file was still there. */
  remove(file: string): boolean {
    clearTimeout(this.timers.get(file));
    this.timers.delete(file);
    try {
      fs.unlinkSync(file);
      return true;
    } catch {
      return false;
    }
  }

  /** True when the file is gone before its time limit: an agent read it (and then deleted it). */
  consumed(file: string): boolean {
    return this.timers.has(file) && !fs.existsSync(file);
  }

  /** The files that the extension wrote and did not remove (they can be gone already). */
  get pending(): string[] {
    return [...this.timers.keys()];
  }

  dispose(): void {
    for (const f of [...this.timers.keys()]) this.remove(f);
  }
}
