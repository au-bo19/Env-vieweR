/**
 * The Variables pane: a WebviewView in the activity bar container of Env vieweR (refer to docs/DESIGN.md).
 *
 * - A plain TypeScript webview (webview/variables/), a CSP nonce for each load, no retainContextWhenHidden:
 *   VS Code destroys the document of a hidden pane. The pane gets the full cached list when it shows again.
 * - No work while hidden: the pane holds a list demand on the registry only while it is visible. Thus
 *   idle events of the agents cause lists only then. At other times, sessions only mark their list as old.
 * - The pane opens tables through TableViews.open.
 */
import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import type { Logger } from '../log.ts';
import type { SessionRegistry } from '../sessions/registry.ts';
import type { Disposable } from '../util/emitter.ts';
import type { FromPane, PaneSnapshot, ToPane } from '../../webview/shared/varsMessages.ts';
import type { TableViews } from './tablePanel.ts';
import { VariablesModel, type EditorLinks } from './variablesModel.ts';

export const VARIABLES_VIEW_ID = 'envViewer.variables';

export interface VariablesViewOptions {
  links?: EditorLinks;
  /** The "Attach…" link of the empty state. */
  attach?(): void;
}

export class VariablesView implements vscode.WebviewViewProvider {
  view: vscode.WebviewView | undefined;
  model: VariablesModel | undefined;
  private demand: Disposable | undefined;
  private readonly subs: vscode.Disposable[] = [];
  private readonly extensionUri: vscode.Uri;
  private readonly registry: SessionRegistry;
  private readonly tables: TableViews;
  private readonly log: Logger;
  private readonly opts: VariablesViewOptions;
  private notice: string | undefined;

  constructor(extensionUri: vscode.Uri, registry: SessionRegistry, tables: TableViews, log: Logger, opts: VariablesViewOptions = {}) {
    this.extensionUri = extensionUri;
    this.registry = registry;
    this.tables = tables;
    this.log = log;
    this.opts = opts;
  }

  /** A line for the empty state of the pane (Jupyter access denied). */
  setNotice(text: string | undefined): void {
    this.notice = text;
    this.model?.setNotice(text);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.disposeView();
    this.view = view;
    const media = vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = html(view.webview, media);
    const model = new VariablesModel({
      registry: this.registry,
      post: (m: ToPane) => void view.webview.postMessage(m),
      open: (session, info) => this.tables.open(session, info),
      copy: (text) => void vscode.env.clipboard.writeText(text),
      ...(this.opts.links ? { links: this.opts.links } : {}),
      ...(this.opts.attach ? { attach: this.opts.attach } : {}),
      showLogs: () => void vscode.commands.executeCommand('envViewer.showAgentLogs'),
      logger: this.log,
    });
    if (this.notice) model.notice = this.notice;
    this.model = model;
    this.subs.push(
      view.webview.onDidReceiveMessage((m: FromPane) => model.handle(m)),
      view.onDidChangeVisibility(() => this.updateDemand()),
      view.onDidDispose(() => this.disposeView()),
    );
    this.updateDemand();
  }

  private updateDemand(): void {
    const visible = !!this.view?.visible;
    if (visible && !this.demand) {
      this.demand = this.registry.demandListing();
      this.log.debug('variables pane visible: listing on');
    } else if (!visible && this.demand) {
      this.demand.dispose();
      this.demand = undefined;
      this.log.debug('variables pane hidden: listing off');
    }
  }

  /** Tests: the state of the pane, after it loaded (`ui`: type into the search field, push Enter on a result). */
  async probe(bench?: number, timeoutMs = 10000, ui: { type?: string; enterHit?: number; expand?: string } = {}): Promise<PaneSnapshot> {
    const t0 = Date.now();
    for (;;) {
      if (this.model?.epoch != null) {
        try {
          return await this.model.probe(bench, 3000, ui);
        } catch {
          // the document is still in the load process
        }
      }
      if (Date.now() - t0 > timeoutMs) throw new Error('the Variables pane did not load');
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** True when the pane asks the registry for lists at this time. */
  get listing(): boolean {
    return !!this.demand;
  }

  private disposeView(): void {
    this.demand?.dispose();
    this.demand = undefined;
    this.model?.dispose();
    this.model = undefined;
    for (const d of this.subs.splice(0)) d.dispose();
    this.view = undefined;
  }

  dispose(): void {
    this.disposeView();
  }
}

function html(webview: vscode.Webview, media: vscode.Uri): string {
  const nonce = randomBytes(16).toString('base64');
  const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'variables.js'));
  const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'variables.css'));
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src ${webview.cspSource}`,
    `font-src ${webview.cspSource}`,
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>Variables</title>
</head>
<body>
<div id="root">
  <div id="head">
    <span id="state-dot" class="dot"></span>
    <select id="session" aria-label="Session"></select>
    <button id="pin" class="icon" type="button" aria-pressed="false" title="Pin this session (stop following)">
      <svg class="unpinned" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 2.5h5M6.5 2.5v4l-2 2v1h7v-1l-2-2v-4M8 9.5v4.5" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>
      <svg class="pinned" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 2h5v1l-1 .5v3l2 2v1.5h-7V8.5l2-2v-3l-1-.5z" fill="currentColor"/><path d="M8 10v4.5" stroke="currentColor" stroke-width="1.3"/></svg>
    </button>
    <span id="ago"></span>
  </div>
  <div id="searchbar"><input id="search" type="text" placeholder="Search all sessions" aria-label="Search all sessions" spellcheck="false" autocomplete="off"></div>
  <div id="colhead" role="row">
    <span role="columnheader">Name<span class="rz"></span></span>
    <span role="columnheader" class="h-type">Type<span class="rz"></span></span>
    <span role="columnheader" class="h-size">Size<span class="rz"></span></span>
    <span role="columnheader">Value</span>
    <span></span>
  </div>
  <div id="empty"><span id="empty-text"></span> <a id="attach" href="#" role="button">Attach…</a><div id="notice"></div></div>
  <div id="list" tabindex="0" role="tree" aria-label="Variables"><div id="spacer"></div></div>
  <div id="hits" tabindex="-1" role="listbox" aria-label="Search results"></div>
</div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
}
