/**
 * Precompiles the Julia agent in the background into the depot of Env vieweR, for each Julia version.
 * This module does not import vscode.
 *
 * The cache goes only to the Env vieweR depot: JULIA_DEPOT_PATH puts that depot first and adds the
 * bundled depots of Julia (for the stdlib caches), never ~/.julia. The bootstrap later finds the cache
 * through VARPANE_JULIA_DEPOT. It loads the agent only when the agent is precompiled.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface JuliaInfo {
  exe: string;
  version: string;
  bindir: string;
}

/** The version and the Sys.BINDIR of a Julia executable, or undefined when it does not run. */
/**
 * The `julia.executablePath` that the extension can run (Workspace Trust). In Restricted Mode (an
 * untrusted workspace), only the setting of the user applies: the .vscode/settings.json of a folder must
 * not select a program for the extension to start. `effective` is the value with all scopes applied.
 */
export function juliaPathSetting(inspected: { globalValue?: string } | undefined, trusted: boolean, effective: string | undefined): string | undefined {
  return trusted ? effective : inspected?.globalValue;
}

export function probeJulia(exe: string, timeoutMs = 60_000): JuliaInfo | undefined {
  const r = spawnSync(exe, ['--startup-file=no', '--history-file=no', '-e', 'print(VERSION, "\\n", Sys.BINDIR)'], {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    env: { ...process.env, JULIA_LOAD_PATH: '@stdlib' },
  });
  if (r.status !== 0 || !r.stdout) return undefined;
  const [version, bindir] = r.stdout.trim().split(/\r?\n/);
  return version && bindir ? { exe, version, bindir } : undefined;
}

/** The bundled depots of Julia (share/julia and local/share/julia), which contain the stdlib caches. */
export function bundledDepots(bindir: string): string[] {
  return [path.join(bindir, '..', 'local', 'share', 'julia'), path.join(bindir, '..', 'share', 'julia')];
}

/** An environment whose depot list is `first` and the bundled depots. Julia then does not see ~/.julia. */
export function scratchJuliaEnv(first: string, bindir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, JULIA_DEPOT_PATH: [first, ...bundledDepots(bindir)].join(path.delimiter), ...extra };
}

export function markerPath(depot: string, agentVersion: string, juliaVersion: string): string {
  return path.join(depot, `varpane-${agentVersion}-${juliaVersion}.ok`);
}

export function isPrecompiled(depot: string, agentVersion: string, juliaVersion: string): boolean {
  return fs.existsSync(markerPath(depot, agentVersion, juliaVersion));
}

export interface PrecompileResult {
  ok: boolean;
  ms: number;
  output: string;
}

/** Precompiles VarPaneAgent from `agentsDir/julia` into `depot` with Julia `j`. Then writes the marker. */
export function precompileAgent(j: JuliaInfo, agentsDir: string, depot: string, agentVersion: string, opts: { lowPriority?: boolean } = {}): Promise<PrecompileResult> {
  fs.mkdirSync(depot, { recursive: true });
  const env = scratchJuliaEnv(depot, j.bindir, { JULIA_LOAD_PATH: [path.join(agentsDir, 'julia'), '@stdlib'].join(path.delimiter) });
  const t0 = Date.now();
  return new Promise((resolve) => {
    const p = spawn(j.exe, ['--startup-file=no', '--history-file=no', '-e', 'using VarPaneAgent'], { env, windowsHide: true });
    if (opts.lowPriority && p.pid) {
      try {
        os.setPriority(p.pid, 10);
      } catch { /* optional step */ }
    }
    let output = '';
    p.stdout.on('data', (d) => (output += d));
    p.stderr.on('data', (d) => (output += d));
    p.on('error', (e) => resolve({ ok: false, ms: Date.now() - t0, output: output + String(e) }));
    p.on('exit', (code) => {
      const ok = code === 0;
      if (ok) fs.writeFileSync(markerPath(depot, agentVersion, j.version), new Date().toISOString());
      resolve({ ok, ms: Date.now() - t0, output: output.slice(-4000) });
    });
  });
}

const MARKER = /^varpane-(.+?-[0-9a-f]{10})-(.+)\.ok$/;
/** Temporary and replaced cache files of Julia (`jl_` + random). If such a file is older than this value, no compilation uses it. */
export const STALE_TEMP_MS = 60 * 60 * 1000;

/**
 * Removes old files from the depot of Env vieweR at activation. Julia names the cache of a package
 * after the package and the compile flags, not after its version. Thus a new agent version replaces the
 * old cache, and Julia itself keeps a maximum of 10 caches for each package. These files increase in number:
 * - the markers of old agent versions. The function keeps the marker of the current version and the newest
 *   other marker (the previous version, which a different window can still run). It removes all others.
 * - `jl_*` files in `compiled/v*\/VarPaneAgent`: a replaced cache that Windows kept locked (approximately
 *   25 MB each), or a temporary file of a compilation that stopped. The function removes only the files that are
 *   older than one hour, because a running compilation writes the same names. A file in use cannot be
 *   removed. It stays until the next time.
 * This function never throws. It returns the paths that it removed.
 */
export function pruneDepot(depot: string, currentAgentVersion: string, now = Date.now()): string[] {
  const removed: string[] = [];
  const rm = (p: string) => {
    try {
      fs.rmSync(p, { force: true });
      removed.push(p);
    } catch { /* in use, or already gone */ }
  };
  let names: string[];
  try {
    names = fs.readdirSync(depot);
  } catch {
    return removed;
  }
  const newest = new Map<string, number>();
  const markers: { name: string; version: string }[] = [];
  for (const name of names) {
    const version = MARKER.exec(name)?.[1];
    if (!version) continue;
    let t = 0;
    try {
      t = fs.statSync(path.join(depot, name)).mtimeMs;
    } catch { /* keep t = 0 */ }
    markers.push({ name, version });
    newest.set(version, Math.max(newest.get(version) ?? 0, t));
  }
  const previous = [...newest].filter(([v]) => v !== currentAgentVersion).sort((a, b) => b[1] - a[1])[0]?.[0];
  for (const { name, version } of markers) if (version !== currentAgentVersion && version !== previous) rm(path.join(depot, name));
  let versions: string[] = [];
  try {
    versions = fs.readdirSync(path.join(depot, 'compiled')).filter((d) => /^v\d+\.\d+$/.test(d));
  } catch { /* there is no compiled file yet */ }
  for (const v of versions) {
    const dir = path.join(depot, 'compiled', v, 'VarPaneAgent');
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.startsWith('jl_'));
    } catch {
      continue;
    }
    for (const f of files) {
      const p = path.join(dir, f);
      try {
        if (now - fs.statSync(p).mtimeMs > STALE_TEMP_MS) rm(p);
      } catch { /* already gone */ }
    }
  }
  return removed;
}

/**
 * The version of the agent from Project.toml and a hash of its sources. Thus the extension precompiles a
 * changed agent again, also when the version did not change (development builds).
 */
export function agentVersion(agentsDir: string): string {
  const pkg = path.join(agentsDir, 'julia', 'VarPaneAgent');
  const toml = fs.readFileSync(path.join(pkg, 'Project.toml'), 'utf8');
  const version = /^version\s*=\s*"([^"]+)"/m.exec(toml)?.[1] ?? '0';
  const h = crypto.createHash('sha1');
  const src = path.join(pkg, 'src');
  for (const f of fs.readdirSync(src).sort()) h.update(f).update(fs.readFileSync(path.join(src, f)));
  h.update(toml);
  return `${version}-${h.digest('hex').slice(0, 10)}`;
}
