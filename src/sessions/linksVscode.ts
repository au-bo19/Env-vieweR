/**
 * The VS Code part of the editor links (src/sessions/links.ts). It tracks the active editor, and the terminal
 * executions that start while a `.py` or `.jl` file is the active editor (shell integration). The match to a session
 * uses hello.ppid = the process ID of the terminal shell. Implements EditorLinks for the model of the Variables pane.
 */
import * as vscode from 'vscode';
import { Emitter, type Disposable } from '../util/emitter.ts';
import type { EditorLinks } from '../views/variablesModel.ts';
import { activeKernelSession, linkedSession, type ActiveEditor, type LinkState } from './links.ts';
import type { SessionRegistry } from './registry.ts';

export function activeEditorInfo(): ActiveEditor | undefined {
  const nb = vscode.window.activeNotebookEditor;
  const te = vscode.window.activeTextEditor;
  // The cell editor of a notebook is also a text editor (scheme vscode-notebook-cell): the notebook has priority.
  if (nb && (!te || te.document.uri.scheme === 'vscode-notebook-cell')) {
    const t = nb.notebook.notebookType;
    return { kind: t === 'interactive' ? 'interactive' : 'notebook', uri: nb.notebook.uri.toString(), type: t };
  }
  if (te) return { kind: 'text', uri: te.document.uri.toString(), type: te.document.languageId };
  return undefined;
}

export class EditorLinksVscode implements EditorLinks {
  private readonly emitter = new Emitter<void>();
  private readonly subs: vscode.Disposable[] = [];
  private readonly registry: SessionRegistry;
  private readonly state: LinkState;
  private last: string | undefined;

  constructor(registry: SessionRegistry, state: LinkState) {
    this.registry = registry;
    this.state = state;
    const changed = () => {
      const key = JSON.stringify(activeEditorInfo() ?? null);
      if (key === this.last) return;
      this.last = key;
      this.emitter.fire();
    };
    this.subs.push(
      vscode.window.onDidChangeActiveTextEditor(changed),
      vscode.window.onDidChangeActiveNotebookEditor(changed),
    );
    // Shell integration: a command that starts in a terminal while a .py or .jl file is the active editor
    // (Run Selection/Line in Terminal, Run Python File).
    const w = vscode.window as typeof vscode.window & { onDidStartTerminalShellExecution?: vscode.Event<{ terminal: vscode.Terminal }> };
    if (w.onDidStartTerminalShellExecution) {
      this.subs.push(w.onDidStartTerminalShellExecution((e) => void this.ranInTerminal(e.terminal)));
    }
  }

  private async ranInTerminal(t: vscode.Terminal): Promise<void> {
    const ed = vscode.window.activeTextEditor;
    if (!ed || !['python', 'julia'].includes(ed.document.languageId)) return;
    const pid = await t.processId;
    if (pid !== undefined) this.state.ranIn(ed.document.uri.toString(), { type: 'terminal', processId: pid });
  }

  linkedSession(): string | undefined {
    return linkedSession(activeEditorInfo(), this.registry.all(), this.state);
  }

  activeKernelSession(): string | undefined {
    return activeKernelSession(activeEditorInfo(), this.registry.all());
  }

  activeLinkId(): string | undefined {
    const e = activeEditorInfo();
    return e && (e.kind === 'notebook' || e.kind === 'interactive') ? e.uri : undefined;
  }

  onDidChange(listener: () => void): Disposable {
    return this.emitter.event(listener);
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    this.emitter.dispose();
  }
}
