/**
 * Puts VARPANE_* and the Python startup shim (agents/python/bootstrap) into the environment of new sessions.
 *
 * 1. `environmentVariableCollection`: all terminals that open after activation get it. These include
 *    the Python terminal REPL and the REPL of the Julia extension.
 * 2. `process.env` of the extension host, if `envViewer.nativeRepl.injectProcessEnv` is on (the default):
 *    the Python extension starts the Native REPL server without an `env` argument, so the server gets
 *    this environment. This behavior of a shared extension host is not documented. Other Python
 *    processes that the host starts also get the environment, but the shim stays inactive in them.
 *
 * The module adds the PYTHONPATH entry only when the shim file exists. Thus it never hides the
 * sitecustomize of a user behind an empty file. This module does not import vscode: the caller gives the collection.
 */
import fs from 'node:fs';
import path from 'node:path';

/** The part of vscode.EnvironmentVariableCollection that this module uses. */
export interface EnvCollection {
  persistent: boolean;
  description: unknown;
  replace(variable: string, value: string): void;
  prepend(variable: string, value: string): void;
  clear(): void;
}

export interface AgentEnv {
  /** VARPANE_LOG_DIR: the folder for the log files of the agents (the log folder of the extension). */
  /** VARPANE_JULIA_DEPOT: the depot of Env vieweR that holds the compile caches of the Julia agent. */
  /** VARPANE_MEMORY_RESERVE_MB, VARPANE_TOO_SLOW_S: the two budget settings. */
  vars: {
    VARPANE_IPC: string;
    VARPANE_TOKEN: string;
    VARPANE_AGENT_DIR: string;
    VARPANE_LOG_DIR?: string;
    VARPANE_JULIA_DEPOT?: string;
    VARPANE_MEMORY_RESERVE_MB?: string;
    VARPANE_TOO_SLOW_S?: string;
  };
  /** The directory of the Python sitecustomize shim, when it exists. */
  pythonShimDir: string | undefined;
}

/** The budget settings, as the agents read them (config.py, Config.jl). */
export interface BudgetSettings {
  /** envViewer.memoryReserveMB: 0 is automatic, the larger of 1 GB and 10%. */
  memoryReserveMB?: number;
  /** envViewer.slowOperationSeconds: the limit for "Sort anyway?", 30 by default. */
  slowOperationSeconds?: number;
}

export const DEFAULT_SLOW_SECONDS = 30;

/** The variables for the settings. Each variable is set only when its setting is different from the default. */
export function budgetVars(s: BudgetSettings): Pick<AgentEnv['vars'], 'VARPANE_MEMORY_RESERVE_MB' | 'VARPANE_TOO_SLOW_S'> {
  const out: Pick<AgentEnv['vars'], 'VARPANE_MEMORY_RESERVE_MB' | 'VARPANE_TOO_SLOW_S'> = {};
  const mb = s.memoryReserveMB;
  if (typeof mb === 'number' && Number.isFinite(mb) && mb > 0) out.VARPANE_MEMORY_RESERVE_MB = String(Math.round(mb));
  const sec = s.slowOperationSeconds;
  if (typeof sec === 'number' && Number.isFinite(sec) && sec > 0 && sec !== DEFAULT_SLOW_SECONDS) out.VARPANE_TOO_SLOW_S = String(sec);
  return out;
}

export function buildAgentEnv(ipcPath: string, token: string, extensionRoot: string, logDir?: string, juliaDepot?: string, settings: BudgetSettings = {}): AgentEnv {
  const agentDir = path.join(extensionRoot, 'agents');
  const shimDir = path.join(agentDir, 'python', 'bootstrap');
  const vars: AgentEnv['vars'] = { VARPANE_IPC: ipcPath, VARPANE_TOKEN: token, VARPANE_AGENT_DIR: agentDir };
  if (logDir) vars.VARPANE_LOG_DIR = logDir;
  if (juliaDepot) vars.VARPANE_JULIA_DEPOT = juliaDepot;
  Object.assign(vars, budgetVars(settings));
  return { vars, pythonShimDir: fs.existsSync(path.join(shimDir, 'sitecustomize.py')) ? shimDir : undefined };
}

export function applyToCollection(coll: EnvCollection, env: AgentEnv): void {
  // Not persistent: else a restored terminal gets a socket path and a token that are not valid.
  coll.persistent = false;
  coll.description = 'Env vieweR: lets Python and Julia sessions in this window connect to the Variables pane.';
  coll.clear();
  for (const [k, v] of Object.entries(env.vars)) if (v !== undefined) coll.replace(k, v);
  if (env.pythonShimDir) coll.prepend('PYTHONPATH', env.pythonShimDir + path.delimiter);
}

/** Sets the variables in `target` (process.env). Returns a function that undoes exactly this change. */
export function applyToProcessEnv(env: AgentEnv, target: NodeJS.ProcessEnv = process.env): () => void {
  const previous = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(env.vars)) {
    if (v === undefined) continue;
    previous.set(k, target[k]);
    target[k] = v;
  }
  let prefix: string | undefined;
  if (env.pythonShimDir) {
    const old = target.PYTHONPATH;
    prefix = env.pythonShimDir + path.delimiter;
    target.PYTHONPATH = old ? prefix + old : env.pythonShimDir;
  }
  return () => {
    for (const [k, v] of previous) {
      if (target[k] !== env.vars[k as keyof AgentEnv['vars']]) continue; // a different process changed it after this module
      if (v === undefined) delete target[k];
      else target[k] = v;
    }
    if (env.pythonShimDir && target.PYTHONPATH !== undefined) {
      if (target.PYTHONPATH === env.pythonShimDir) delete target.PYTHONPATH;
      else if (prefix && target.PYTHONPATH.startsWith(prefix)) target.PYTHONPATH = target.PYTHONPATH.slice(prefix.length);
    }
  };
}
