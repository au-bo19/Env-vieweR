/**
 * The guarded line that "Env vieweR: Enable for Julia" adds to the startup.jl of Julia, and its removal.
 * This module does not import vscode. Node tests examine it on scratch files only. The tests never touch
 * the real startup.jl of the user.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const STARTUP_MARKER = '# Env vieweR: remove with "Env vieweR: Disable for Julia"';
const STARTUP_CODE = 'haskey(ENV, "VARPANE_IPC") && isinteractive() && try; include(joinpath(ENV["VARPANE_AGENT_DIR"], "julia", "bootstrap.jl")); catch; end  ';
/** Does nothing unless VARPANE_IPC is set and the session is interactive. Never throws. */
export const STARTUP_LINE = STARTUP_CODE + STARTUP_MARKER;
/** The same line as the earlier versions wrote it, with the old product name. The functions still find and remove it.
 * The old name is in parts, so that a search and replace of the name cannot change it. */
export const LEGACY_STARTUP_LINES = [STARTUP_CODE + '# Var' + 'Pane: remove with "Var' + 'Pane: Disable for Julia"'];

const isOurs = (line: string) => line.trim() === STARTUP_LINE || LEGACY_STARTUP_LINES.includes(line.trim());

function splitLines(text: string): { lines: string[]; eol: string } {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return { lines: text.split(/\r?\n/), eol };
}

export function hasLine(text: string): boolean {
  return splitLines(text).lines.some(isOurs);
}

/** Adds the line after a blank line. Keeps the content and the line endings of the file. */
export function addLine(text: string): { text: string; changed: boolean } {
  if (hasLine(text)) return { text, changed: false };
  const { eol } = splitLines(text);
  if (text === '') return { text: STARTUP_LINE + eol, changed: true };
  const body = text.endsWith('\n') ? text : text + eol;
  return { text: body + eol + STARTUP_LINE + eol, changed: true };
}

/** Removes exactly the lines of Env vieweR (and the blank line that addLine put before one). Nothing else. */
export function removeLine(text: string): { text: string; changed: boolean } {
  const { lines, eol } = splitLines(text);
  if (!lines.some(isOurs)) return { text, changed: false };
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!isOurs(lines[i]!)) {
      out.push(lines[i]!);
      continue;
    }
    // addLine wrote "<blank><line><eol>" at the end: remove that blank line too.
    const restEmpty = lines.slice(i + 1).every((l) => l === '');
    if (restEmpty && out.length > 0 && out[out.length - 1] === '') out.pop();
  }
  return { text: out.join(eol), changed: true };
}

/** The file that `file` stands for: follows symbolic links, also when the last target does not exist (yet). */
function linkTarget(file: string): string {
  for (let hops = 0; ; hops++) {
    let next: string;
    try {
      return fs.realpathSync(file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || hops >= 40) throw e;
    }
    try {
      next = fs.readlinkSync(file);
    } catch {
      return file; // not a link: a new file
    }
    // A relative link starts at the real folder of the link.
    file = path.resolve(fs.realpathSync(path.dirname(file)), next);
  }
}

/**
 * Writes through a temporary file and a rename, so that a crash never leaves an incomplete startup.jl.
 * When startup.jl is a symbolic link (dotfiles), this replaces its target and the link stays. A link to a missing
 * file creates that file, but not its folder.
 */
function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const target = linkTarget(file);
  const mode = process.platform === 'win32' ? undefined : fs.statSync(target, { throwIfNoEntry: false })?.mode;
  const tmp = `${target}.varpane-${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    if (mode !== undefined) fs.chmodSync(tmp, mode & 0o7777);
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

export function readStartup(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw e;
  }
}

export function enableStartup(file: string): boolean {
  const { text, changed } = addLine(readStartup(file));
  if (changed) writeAtomic(file, text);
  return changed;
}

export function disableStartup(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  const { text, changed } = removeLine(readStartup(file));
  if (changed) writeAtomic(file, text);
  return changed;
}

/**
 * Julia loads the first config/startup.jl along DEPOT_PATH. If Julia is not asked, the first depot
 * is the first entry of JULIA_DEPOT_PATH, or ~/.julia. Use `startupFileFromJulia` (commands.ts) when possible.
 */
export function defaultStartupPath(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const first = (env.JULIA_DEPOT_PATH ?? '').split(path.delimiter).find((p) => p !== '');
  return path.join(first ?? path.join(home, '.julia'), 'config', 'startup.jl');
}

/** Julia code that prints the startup.jl that Julia would load (the first one that exists), or that of the first depot. */
export const STARTUP_PATH_SCRIPT =
  'let fs = [joinpath(d, "config", "startup.jl") for d in DEPOT_PATH]; i = findfirst(isfile, fs); print(i === nothing ? fs[1] : fs[i]) end';
