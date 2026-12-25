/**
 * The VS Code part of the Jupyter bridge. It gives JupyterBridge (src/jupyter/bridge.ts) the completed cells, the open
 * notebooks, the new names and the API of the Jupyter extension. For editor links and labels, it also records where the
 * code of a `.py` file ran: Interactive Window cells give their source file (`metadata.interactive.uristring`), and
 * Native REPL cells run while the file is the active editor.
 */
import * as vscode from 'vscode';
import type { Logger } from '../log.ts';
import { movedLink, type SessionRegistry } from '../sessions/registry.ts';
import type { LinkState } from '../sessions/links.ts';
import { JupyterBridge, type BridgeDeps, type BridgeDoc } from './bridge.ts';
import { JUPYTER_EXTENSION_ID, type JupyterExports } from './jupyterApi.ts';

const NOTEBOOK_TYPES = new Set(['jupyter-notebook', 'interactive']);

export function docOf(nb: vscode.NotebookDocument): BridgeDoc {
  return { uri: nb.uri, linkId: nb.uri.toString() };
}

/** The source file of an Interactive Window cell (metadata.interactive.uristring). */
export function interactiveSourceOf(cell: vscode.NotebookCell): string | undefined {
  const m = cell.metadata as { interactive?: { uristring?: unknown } } | undefined;
  const u = m?.interactive?.uristring;
  return typeof u === 'string' && u ? u : undefined;
}

export interface BridgeVscodeOptions {
  registry: SessionRegistry;
  links: LinkState;
  logger: Logger;
  autoAttach(): boolean;
  onAccessDenied?(): void;
  /** The nb suite: a marker file when an injection waits (the access prompt). */
  onSlowInject?(linkId: string, ms: number): void;
  onRestarting?(linkId: string, at: number): void;
  /** Before an injection into a Julia kernel: precompiles the agent when it is needed. */
  prepareJulia?(): Promise<unknown>;
  /** The newest source file of an Interactive Window changed: its session can need a new label. */
  onInteractiveSource?(linkId: string): void;
}

export class JupyterBridgeVscode {
  readonly bridge: JupyterBridge;
  private readonly subs: vscode.Disposable[] = [];
  private readonly o: BridgeVscodeOptions;
  private api: Promise<JupyterExports | undefined> | undefined;

  constructor(o: BridgeVscodeOptions) {
    this.o = o;
    const deps: BridgeDeps = {
      jupyter: () => this.jupyter(),
      hasSession: (linkId) => !!o.registry.byLink(linkId),
      autoAttach: o.autoAttach,
      newCancelSource: () => new vscode.CancellationTokenSource(),
      logger: o.logger,
    };
    if (o.onAccessDenied) deps.onAccessDenied = o.onAccessDenied;
    if (o.onSlowInject) deps.onSlowInject = o.onSlowInject;
    if (o.onRestarting) deps.onRestarting = o.onRestarting;
    if (o.prepareJulia) deps.prepareJulia = o.prepareJulia;
    this.bridge = new JupyterBridge(deps);
    this.subs.push(
      vscode.workspace.onDidChangeNotebookDocument((e) => this.onChange(e)),
      vscode.workspace.onDidCloseNotebookDocument((nb) => {
        if (NOTEBOOK_TYPES.has(nb.notebookType)) this.bridge.forget(nb.uri.toString());
      }),
      // A renamed folder gives one event with the URIs of the folder. Saving an untitled notebook gives no rename
      // event: VS Code closes the untitled document, and the Jupyter extension then stops its kernel.
      vscode.workspace.onDidRenameFiles((e) => {
        for (const f of e.files) {
          const oldId = f.oldUri.toString();
          const newId = f.newUri.toString();
          for (const id of this.bridge.linkIds()) {
            const to = movedLink(id, oldId, newId);
            if (to) this.bridge.rename(id, { uri: vscode.Uri.parse(to, true), linkId: to });
          }
          o.registry.relink(oldId, newId);
        }
      }),
      vscode.extensions.onDidChange(() => {
        // The Jupyter extension was installed or enabled: look again.
        if (!this.api) return;
        void this.api.then((a) => {
          if (!a) this.api = undefined;
        });
      }),
    );
  }

  /** The exports of the Jupyter extension. Activates the extension. Undefined when it is not installed. */
  jupyter(): Promise<JupyterExports | undefined> {
    if (!this.api) {
      this.api = (async () => {
        const ext = vscode.extensions.getExtension<JupyterExports>(JUPYTER_EXTENSION_ID);
        if (!ext) return undefined;
        try {
          const exp = ext.isActive ? ext.exports : await ext.activate();
          return exp && typeof exp.kernels?.getKernel === 'function' ? exp : undefined;
        } catch (e) {
          this.o.logger.warn(`Jupyter: activating the Jupyter extension failed: ${(e as Error).message}`);
          return undefined;
        }
      })();
      void this.api.then((a) => {
        if (!a) this.api = undefined; // try again later (the extension can be installed in the meantime)
      });
    }
    return this.api;
  }

  /** Kernels that started before Env vieweR became active: notebooks that already have cells that ran. */
  checkOpenNotebooks(): void {
    for (const nb of vscode.workspace.notebookDocuments) {
      if (!NOTEBOOK_TYPES.has(nb.notebookType)) continue;
      if (nb.getCells().some((c) => c.executionSummary?.executionOrder !== undefined)) void this.bridge.ensureAgent(docOf(nb), 'activation');
    }
  }

  private onChange(e: vscode.NotebookDocumentChangeEvent): void {
    const nb = e.notebook;
    if (!NOTEBOOK_TYPES.has(nb.notebookType)) return;
    const ran = e.cellChanges.filter((c) => c.executionSummary !== undefined);
    if (ran.length === 0) return;
    const linkId = nb.uri.toString();
    if (nb.notebookType === 'interactive') {
      for (const c of ran) {
        const src = interactiveSourceOf(c.cell);
        if (!src) continue;
        this.o.links.ranIn(src, { type: 'interactive', linkId });
        if (this.o.links.interactiveSource.get(linkId) !== src) {
          this.o.links.interactiveSource.set(linkId, src);
          this.o.onInteractiveSource?.(linkId);
        }
      }
    } else if (nb.uri.scheme === 'untitled' && !this.o.registry.byLink(linkId)) {
      // The Native REPL: a .py file that is the active editor sent this code.
      const ed = vscode.window.activeTextEditor;
      if (ed && ed.document.languageId === 'python') this.o.links.ranIn(ed.document.uri.toString(), { type: 'nativeRepl' });
    }
    // Only completed cells count (an execution summary with a result).
    if (ran.some((c) => c.executionSummary?.success !== undefined || c.executionSummary?.timing?.endTime !== undefined)) {
      this.bridge.onCellExecuted(docOf(nb));
    }
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    this.bridge.dispose();
  }
}
