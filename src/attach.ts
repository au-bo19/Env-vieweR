/**
 * "Env vieweR: Attach to Session…". A quick pick shows the kernel of the active notebook or Interactive
 * Window, all terminals (Python, IPython, Julia or unknown, from the last command line of the shell
 * integration), and "Copy attach code…" for all other sessions (a Native REPL that started before
 * Env vieweR became active, or a session outside the terminals of VS Code).
 *
 * - A kernel: the bridge injects the agent, also when envViewer.jupyter.autoAttach is off.
 * - A terminal: terminal.sendText types one line. The line gives only the name of a single-use attach
 *   file (src/attachFile.ts) that contains the socket path and the token.
 *
 * Attach covers Julia REPLs with keepAlive when injectProcessEnv is off, terminals that opened before
 * Env vieweR became active, IPython in a terminal, and a Native REPL that started before Env vieweR became active.
 */
import * as vscode from 'vscode';
import type { Logger } from './log.ts';
import { AttachFiles, detectTerminalLanguage, type AttachData } from './attachFile.ts';
import type { JupyterBridgeVscode } from './jupyter/bridgeVscode.ts';
import { attachLine } from './jupyter/snippets.ts';
import { activeEditorInfo } from './sessions/linksVscode.ts';
import type { Session, SessionRegistry } from './sessions/registry.ts';

export type AttachLanguage = 'python' | 'julia';

export interface AttachDeps {
  registry: SessionRegistry;
  bridge: JupyterBridgeVscode;
  files: AttachFiles;
  agentsDir: string;
  data(): AttachData;
  /** Before a Julia attach line: precompiles the agent when it is necessary (the attach line loads only a precompiled agent). */
  prepareJulia?(): Promise<boolean>;
  logger: Logger;
}

export class AttachCommand {
  private readonly lastCommand = new Map<vscode.Terminal, string>();
  private readonly subs: vscode.Disposable[] = [];
  private readonly d: AttachDeps;

  constructor(d: AttachDeps) {
    this.d = d;
    const w = vscode.window as typeof vscode.window & {
      onDidStartTerminalShellExecution?: vscode.Event<{ terminal: vscode.Terminal; execution: { commandLine: { value: string } } }>;
    };
    if (w.onDidStartTerminalShellExecution) {
      this.subs.push(w.onDidStartTerminalShellExecution((e) => this.lastCommand.set(e.terminal, e.execution.commandLine.value)));
    }
    this.subs.push(vscode.window.onDidCloseTerminal((t) => this.lastCommand.delete(t)));
  }

  languageOf(t: vscode.Terminal): 'python' | 'ipython' | 'julia' | undefined {
    const opts = t.creationOptions as vscode.TerminalOptions;
    return detectTerminalLanguage(t.name, typeof opts?.shellPath === 'string' ? opts.shellPath : undefined, this.lastCommand.get(t));
  }

  async run(): Promise<void> {
    type Item = vscode.QuickPickItem & { action: () => Promise<unknown> };
    const items: Item[] = [];
    const ed = activeEditorInfo();
    const nb = vscode.window.activeNotebookEditor?.notebook;
    if (ed && (ed.kind === 'notebook' || ed.kind === 'interactive') && nb) {
      const linked = this.d.registry.byLink(ed.uri);
      items.push({
        label: `$(notebook) ${ed.kind === 'interactive' ? 'Interactive Window' : nb.uri.path.split('/').pop()} kernel`,
        description: linked ? `connected as ${linked.label}` : 'the active notebook',
        action: () => this.attachKernel(nb),
      });
    }
    for (const t of vscode.window.terminals) {
      const lang = this.languageOf(t);
      items.push({
        label: `$(terminal) ${t.name}`,
        description: lang === 'ipython' ? 'IPython' : lang === 'python' ? 'Python' : lang === 'julia' ? 'Julia' : 'unknown',
        action: () => this.attachTerminal(t),
      });
    }
    items.push({ label: '$(clippy) Copy attach code…', description: 'for another session: paste it there within 60 s', action: () => this.copyCode() });
    const pick = await vscode.window.showQuickPick(items, { title: 'Env vieweR: Attach to Session', placeHolder: 'The session to show in Env vieweR' });
    if (pick) await pick.action();
  }

  async attachKernel(nb: vscode.NotebookDocument): Promise<boolean> {
    const ok = await this.d.bridge.bridge.ensureAgent({ uri: nb.uri, linkId: nb.uri.toString() }, 'attach');
    if (!ok && !this.d.registry.byLink(nb.uri.toString())) {
      void vscode.window.showWarningMessage(this.d.bridge.bridge.denied
        ? 'Env vieweR: Env vieweR was not given access to Jupyter kernels. "Jupyter: Manage Access To Jupyter Kernels" changes that.'
        : 'Env vieweR: could not attach to this kernel. Run a cell first; see the Env vieweR output for details.');
    }
    return ok;
  }

  /** Types the attach line into a terminal. Resolves with the session that connected, if there is one. */
  async attachTerminal(t: vscode.Terminal, language?: AttachLanguage, timeoutMs = 20_000): Promise<Session | undefined> {
    let lang: AttachLanguage | undefined = language ?? (this.languageOf(t) === 'julia' ? 'julia' : this.languageOf(t) ? 'python' : undefined);
    if (!lang) {
      const p = await vscode.window.showQuickPick([{ label: 'Python', lang: 'python' as const }, { label: 'Julia', lang: 'julia' as const }],
        { title: `Which REPL runs in "${t.name}"?` });
      if (!p) return undefined;
      lang = p.lang;
    }
    if (lang === 'julia') await this.prepareJulia();
    const file = this.d.files.write(this.d.data());
    const pid = await t.processId;
    const known = new Set(this.d.registry.all().map((s) => s.id));
    const waiting = new Promise<Session | undefined>((resolve) => {
      const timer = setTimeout(() => {
        sub.dispose();
        resolve(undefined);
      }, timeoutMs);
      const sub = this.d.registry.onDidChange(({ session: s, kind }) => {
        if ((kind !== 'added' && kind !== 'restarted') || known.has(s.id) || s.hello.language !== lang) return;
        if (pid !== undefined && s.hello.ppid !== pid && s.hello.pid !== pid) return;
        clearTimeout(timer);
        sub.dispose();
        resolve(s);
      });
    });
    t.sendText(attachLine(lang, this.d.agentsDir, file), true);
    this.d.logger.info(`attach: typed the attach line into terminal "${t.name}" (${lang})`);
    const s = await waiting;
    if (!s) {
      const name = lang === 'julia' ? 'Julia' : 'Python';
      // The agent deletes the attach file when it reads it. Thus a missing file tells that the REPL ran the line.
      if (this.d.files.consumed(file)) {
        this.d.logger.warn(`attach: terminal "${t.name}" ran the attach line, but no agent connected within ${Math.round(timeoutMs / 1000)} s`);
        const hint = lang === 'julia' ? ' Possibly the agent is not precompiled for the Julia version of this REPL.' : '';
        void vscode.window.showWarningMessage(`Env vieweR: the ${name} REPL in "${t.name}" ran the attach code, but the agent did not start.${hint}`, 'Show Agent Logs')
          .then((pick) => pick && vscode.commands.executeCommand('envViewer.showAgentLogs'));
      } else {
        this.d.logger.warn(`attach: no agent connected from terminal "${t.name}" within ${Math.round(timeoutMs / 1000)} s`);
        void vscode.window.showWarningMessage(`Env vieweR: no ${name} session connected from "${t.name}". Is the REPL waiting at its prompt?`);
      }
    }
    return s;
  }

  /** Precompiles the Julia agent when it is necessary. Never throws; a failure only goes into the log. */
  private async prepareJulia(): Promise<void> {
    try {
      if (this.d.prepareJulia && !(await this.d.prepareJulia())) {
        this.d.logger.warn('attach: found no Julia with a precompiled agent ("Env vieweR: Precompile Julia Agent"); typing the attach line all the same');
      }
    } catch (e) {
      this.d.logger.warn(`attach: preparing the Julia agent failed: ${(e as Error).message}`);
    }
  }

  private async copyCode(): Promise<void> {
    const p = await vscode.window.showQuickPick([{ label: 'Python', lang: 'python' as const }, { label: 'Julia', lang: 'julia' as const }],
      { title: 'Env vieweR: attach code for which language?' });
    if (!p) return;
    if (p.lang === 'julia') await this.prepareJulia();
    const file = this.d.files.write(this.d.data());
    await vscode.env.clipboard.writeText(attachLine(p.lang, this.d.agentsDir, file));
    void vscode.window.showInformationMessage('Env vieweR: the attach code is on the clipboard. Paste it into the session within 60 seconds.');
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
  }
}
