/**
 * Editor links: the session that belongs to the active editor. The rules are in this module, which does not
 * import vscode, so that Node tests can examine them. src/sessions/linksVscode.ts gives them the events of VS Code.
 *
 * | Editor                                   | Linked session                                           |
 * | Notebook (jupyter-notebook)              | the session whose link ID is the URI of the document     |
 * | Interactive Window (interactive)         | the session whose link ID is its URI                     |
 * | Native REPL (jupyter-notebook, untitled:, no linked kernel) | the newest native_repl session        |
 * | .py file                                 | the place where the code of this file ran last: the       |
 * |                                          | Interactive Window whose cells give its name, the Native |
 * |                                          | REPL, or the terminal (hello.ppid of its session = the   |
 * |                                          | processId of the shell)                                  |
 * | .jl file                                 | the REPL of the Julia extension (frontend vscode-julia), |
 * |                                          | else the newest Julia REPL session                       |
 *
 * An editor without a link does not change the pane.
 */

export type EditorKind = 'notebook' | 'interactive' | 'text' | 'none';

export interface ActiveEditor {
  kind: EditorKind;
  /** The document URI, as `uri.toString()`. */
  uri: string;
  /** The notebookType for notebooks, the languageId for text documents. */
  type?: string;
}

/** The data that the rules need from a session (a part of registry.Session). */
export interface LinkSession {
  id: string;
  linkId?: string;
  state: 'idle' | 'busy' | 'disconnected';
  connectedAt: number;
  hello: { kind: string; language: string; frontend?: string; ppid?: number; pid: number };
}

/** The place where the code of a file ran last. */
export type RunTarget =
  | { type: 'interactive'; linkId: string }
  | { type: 'nativeRepl' }
  | { type: 'terminal'; processId: number };

export class LinkState {
  /** File URI → the place where its code ran last (Interactive Window cells, Native REPL cells, terminal executions). */
  readonly lastRun = new Map<string, RunTarget>();
  /** Interactive Window link → the URI of the source file of its newest cell (for its label). */
  readonly interactiveSource = new Map<string, string>();

  ranIn(fileUri: string, target: RunTarget): void {
    this.lastRun.set(fileUri, target);
  }
}

const live = (s: LinkSession) => s.state !== 'disconnected';
const newest = (list: LinkSession[]): LinkSession | undefined =>
  list.reduce<LinkSession | undefined>((b, s) => (!b || s.connectedAt > b.connectedAt ? s : b), undefined);

export function byLink(sessions: LinkSession[], linkId: string): LinkSession | undefined {
  return newest(sessions.filter((s) => live(s) && s.linkId === linkId));
}

function isJulia(e: ActiveEditor): boolean {
  return e.type === 'julia' || /\.jl$/i.test(e.uri);
}

function isPython(e: ActiveEditor): boolean {
  return e.type === 'python' || /\.pyw?$/i.test(e.uri);
}

/** The ID of the live session that `editor` links to, or undefined (no link: the pane does not change). */
export function linkedSession(editor: ActiveEditor | undefined, sessions: LinkSession[], st: LinkState): string | undefined {
  if (!editor || editor.kind === 'none') return undefined;
  if (editor.kind === 'notebook' || editor.kind === 'interactive') {
    const k = byLink(sessions, editor.uri);
    if (k) return k.id;
    // The Native REPL is a jupyter-notebook document with an untitled: URI and no Jupyter kernel.
    if (editor.kind === 'notebook' && editor.uri.startsWith('untitled:')) {
      return newest(sessions.filter((s) => live(s) && s.hello.kind === 'native_repl'))?.id;
    }
    return undefined;
  }
  if (isPython(editor)) {
    const t = st.lastRun.get(editor.uri);
    if (!t) return undefined;
    if (t.type === 'interactive') return byLink(sessions, t.linkId)?.id;
    if (t.type === 'nativeRepl') return newest(sessions.filter((s) => live(s) && s.hello.kind === 'native_repl'))?.id;
    return newest(sessions.filter((s) => live(s) && s.hello.language === 'python' && (s.hello.ppid === t.processId || s.hello.pid === t.processId)))?.id;
  }
  if (isJulia(editor)) {
    const julia = sessions.filter((s) => live(s) && s.hello.language === 'julia' && s.hello.kind === 'repl');
    return (newest(julia.filter((s) => s.hello.frontend === 'vscode-julia')) ?? newest(julia))?.id;
  }
  return undefined;
}

/**
 * The live kernel session of the active editor when it is a notebook or the Interactive Window. While
 * there is such a session, idle events from *other kernels* do not change the pane.
 */
export function activeKernelSession(editor: ActiveEditor | undefined, sessions: LinkSession[]): string | undefined {
  if (!editor || (editor.kind !== 'notebook' && editor.kind !== 'interactive')) return undefined;
  const k = byLink(sessions, editor.uri);
  return k && k.hello.kind === 'kernel' ? k.id : undefined;
}
