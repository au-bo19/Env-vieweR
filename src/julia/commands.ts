/**
 * The Julia commands:
 * - "Env vieweR: Enable for Julia" adds one guarded line to the startup.jl of Julia, after the user agrees.
 * - "Env vieweR: Disable for Julia" removes exactly that line.
 * - "Env vieweR: Precompile Julia Agent" precompiles the agent into the depot of Env vieweR.
 * The precompilation also runs in the background after activation (when the line is present) and after Enable, and
 * before "Attach to Session…" attaches a Julia REPL (ensurePrecompiled). When a Julia REPL opens without the line, a
 * notification offers Enable once.
 */
import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import type { Logger } from '../log.ts';
import { agentVersion, isPrecompiled, juliaPathSetting, precompileAgent, pruneDepot, type JuliaInfo } from './precompile.ts';
import { defaultStartupPath, disableStartup, enableStartup, hasLine, readStartup, STARTUP_LINE, STARTUP_PATH_SCRIPT } from './startupFile.ts';

const DONT_ASK_KEY = 'varpane.julia.dontOfferEnable';

function run(exe: string, args: string[], env: NodeJS.ProcessEnv = process.env, timeoutMs = 60_000): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(exe, args, { env, timeout: timeoutMs, windowsHide: true, encoding: 'utf8' }, (err, stdout) => resolve(err ? undefined : stdout));
  });
}

/**
 * The Julia executables to use: `julia.executablePath` of the Julia extension (in Restricted Mode, only the user's
 * value), and `julia` on PATH.
 */
export async function detectJulias(): Promise<JuliaInfo[]> {
  const cfg = vscode.workspace.getConfiguration('julia');
  const configured = juliaPathSetting(cfg.inspect<string>('executablePath'), vscode.workspace.isTrusted, cfg.get<string>('executablePath'));
  const candidates = [...new Set([configured, 'julia'].filter((x): x is string => !!x && x.trim() !== ''))];
  const out: JuliaInfo[] = [];
  for (const exe of candidates) {
    const s = await run(exe, ['--startup-file=no', '--history-file=no', '-e', 'print(VERSION, "\\n", Sys.BINDIR)'], { ...process.env, JULIA_LOAD_PATH: '@stdlib' });
    const [version, bindir] = (s ?? '').trim().split(/\r?\n/);
    if (version && bindir && !out.some((j) => j.bindir === bindir && j.version === version)) out.push({ exe, version, bindir });
  }
  return out;
}

/** The startup.jl that Julia would load. Asks Julia. If that fails, uses the startup.jl of the first depot. */
export async function startupFileFor(j: JuliaInfo | undefined): Promise<string> {
  if (j) {
    const s = await run(j.exe, ['--startup-file=no', '--history-file=no', '-e', STARTUP_PATH_SCRIPT]);
    if (s && s.trim()) return s.trim();
  }
  return defaultStartupPath();
}

export class JuliaSupport {
  private precompiling: Promise<void> | undefined;
  /** The Julia versions whose precompilation failed in this session. */
  private readonly failed = new Set<string>();
  private readonly context: vscode.ExtensionContext;
  private readonly log: Logger;
  private readonly agentsDir: string;
  readonly depot: string;

  constructor(context: vscode.ExtensionContext, log: Logger, agentsDir: string, depot: string) {
    this.context = context;
    this.log = log;
    this.agentsDir = agentsDir;
    this.depot = depot;
  }

  register(): void {
    const c = this.context;
    c.subscriptions.push(
      vscode.commands.registerCommand('envViewer.enableJulia', () => this.enable()),
      vscode.commands.registerCommand('envViewer.disableJulia', () => this.disable()),
      vscode.commands.registerCommand('envViewer.precompileJulia', () => this.precompile(true)),
      vscode.window.onDidOpenTerminal((t) => {
        this.maybeOffer(t).catch((e) => this.log.warn(`Julia: the offer to enable Env vieweR failed: ${(e as Error).message}`));
      }),
    );
    // In the background, after activation: remove old caches, then precompile when Julia
    // is enabled.
    const timer = setTimeout(() => {
      this.prune();
      void this.precompileIfEnabled();
    }, 3000);
    c.subscriptions.push({ dispose: () => clearTimeout(timer) });
  }

  async enable(): Promise<void> {
    const julias = await detectJulias();
    const file = await startupFileFor(julias[0]);
    if (hasLine(readStartup(file))) {
      void vscode.window.showInformationMessage(`Env vieweR is already enabled for Julia in ${file}.`);
      return;
    }
    const pick = await vscode.window.showInformationMessage(
      'Enable Env vieweR for Julia?',
      { modal: true, detail: `This adds one line to ${file}:\n\n${STARTUP_LINE}\n\nThe line only works in a Julia REPL that starts from VS Code while Env vieweR runs. To remove the line, run "Env vieweR: Disable for Julia".` },
      'Add line',
    );
    if (pick !== 'Add line') return;
    try {
      enableStartup(file);
      this.log.info(`Julia: added the startup line to ${file}`);
      void vscode.window.showInformationMessage('Env vieweR is enabled for Julia. New Julia REPLs will show their variables.');
      void this.precompile(false, julias);
    } catch (e) {
      void vscode.window.showErrorMessage(`Env vieweR could not change ${file}: ${(e as Error).message}`);
    }
  }

  async disable(): Promise<void> {
    const file = await startupFileFor((await detectJulias())[0]);
    try {
      const changed = disableStartup(file);
      this.log.info(changed ? `Julia: removed the startup line from ${file}` : `Julia: no startup line in ${file}`);
      void vscode.window.showInformationMessage(changed ? `Env vieweR is disabled for Julia (line removed from ${file}).` : `Env vieweR was not enabled for Julia in ${file}.`);
    } catch (e) {
      void vscode.window.showErrorMessage(`Env vieweR could not change ${file}: ${(e as Error).message}`);
    }
  }

  private prune(): void {
    try {
      const removed = pruneDepot(this.depot, agentVersion(this.agentsDir));
      if (removed.length > 0) this.log.info(`Julia: removed ${removed.length} old file(s) from ${this.depot}`);
    } catch (e) {
      this.log.warn(`Julia: pruning the depot failed: ${(e as Error).message}`);
    }
  }

  private async precompileIfEnabled(): Promise<void> {
    try {
      const julias = await detectJulias();
      if (julias.length === 0) return;
      if (!hasLine(readStartup(await startupFileFor(julias[0])))) return;
      await this.precompile(false, julias);
    } catch (e) {
      this.log.warn(`Julia: background precompile check failed: ${(e as Error).message}`);
    }
  }

  /**
   * Before "Attach to Session…" types the Julia attach line, and before the Jupyter bridge injects into an IJulia
   * kernel: make sure that the agent is precompiled for each Julia that the extension finds. The attach line and
   * kernel.jl load only a precompiled agent. Without the startup line, the background precompilation does not run, so
   * the first attach or notebook for a Julia version must start it.
   * A notification shows the progress, because the user waits. Returns false when the extension found no Julia or no
   * Julia has a precompiled agent. The attach line can still work then (with a Julia that the extension does not find).
   */
  async ensurePrecompiled(): Promise<boolean> {
    const js = await detectJulias();
    if (js.length === 0) return false;
    const v = agentVersion(this.agentsDir);
    // A version that failed in this session is not tried again (each kernel restart would start a new minute of work).
    // "Env vieweR: Precompile Julia Agent" tries it again.
    const missing = js.filter((j) => !isPrecompiled(this.depot, v, j.version) && !this.failed.has(j.version));
    if (missing.length > 0) {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Env vieweR: precompiling the agent for Julia ${missing.map((j) => j.version).join(', ')} (only once)…` },
        () => this.precompile(false, missing, false),
      );
    }
    return js.some((j) => isPrecompiled(this.depot, v, j.version));
  }

  /**
   * Precompiles the agent for each Julia that has no cache (or for all Julias when `force` is true).
   * `lowPriority` is false when the user waits for the result.
   */
  precompile(force: boolean, julias?: JuliaInfo[], lowPriority = true): Promise<void> {
    if (this.precompiling) return this.precompiling;
    const work = async () => {
      const js = julias ?? (await detectJulias());
      if (js.length === 0) {
        if (force) void vscode.window.showWarningMessage('Env vieweR found no Julia (julia.executablePath or julia on PATH).');
        return;
      }
      const v = agentVersion(this.agentsDir);
      for (const j of js) {
        if (!force && isPrecompiled(this.depot, v, j.version)) continue;
        this.log.info(`Julia ${j.version}: precompiling the agent into ${this.depot}`);
        const r = await precompileAgent(j, this.agentsDir, this.depot, v, { lowPriority });
        if (r.ok) {
          this.failed.delete(j.version);
          this.log.info(`Julia ${j.version}: agent precompiled in ${(r.ms / 1000).toFixed(1)} s`);
        } else {
          this.failed.add(j.version);
          this.log.error(`Julia ${j.version}: precompiling the agent failed:\n${r.output}`);
        }
        if (force) void vscode.window.showInformationMessage(r.ok ? `Env vieweR: the Julia ${j.version} agent is precompiled.` : `Env vieweR could not precompile the agent for Julia ${j.version}. For details, see the Env vieweR output.`);
      }
    };
    this.precompiling = work().finally(() => (this.precompiling = undefined));
    return this.precompiling;
  }

  /** Offers Enable once, when a Julia REPL opens and the startup line is not there. */
  private async maybeOffer(t: vscode.Terminal): Promise<void> {
    if (!/^Julia REPL/.test(t.name)) return;
    if (this.context.globalState.get<boolean>(DONT_ASK_KEY)) return;
    const file = await startupFileFor((await detectJulias())[0]);
    if (hasLine(readStartup(file))) return;
    const pick = await vscode.window.showInformationMessage('Show Julia variables in Env vieweR?', 'Enable', 'Not now', "Don't ask again");
    if (pick === 'Enable') await this.enable();
    else if (pick === "Don't ask again") await this.context.globalState.update(DONT_ASK_KEY, true);
  }
}
