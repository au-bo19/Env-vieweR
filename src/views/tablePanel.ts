/**
 * The table viewer tabs: one WebviewPanel for each open table. PageRelay connects each tab to its agent view.
 * This module also has the "Env vieweR: Open Table…" command. The Variables pane opens tables through TableViews.open.
 *
 * The webview does not stay alive while it is hidden (no retainContextWhenHidden): it saves its scroll
 * state with setState. When it loads again, it sends `ready` with a new epoch. The agent view stays open.
 */
import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import type { VarInfo } from '../../protocol/types.ts';
import type { Logger } from '../log.ts';
import type { Session, SessionRegistry } from '../sessions/registry.ts';
import { Emitter } from '../util/emitter.ts';
import type { FromWebview, GridAction, GridSnapshot, ToWebview } from '../../webview/shared/messages.ts';
import { PREVIEW_RUNNING, PREVIEW_TITLE } from '../../webview/shared/previewText.ts';
import { PageRelay, type Outgoing } from './pageRelay.ts';

export class TablePanel {
  readonly panel: vscode.WebviewPanel;
  readonly relay: PageRelay;
  /** The session that the tab reads from. After a restart and Reopen, the new session. */
  session: Session;
  /** Set when the session restarted: Reopen moves the tab to this session. */
  restartedTo: Session | undefined;
  readonly variable: VarInfo;
  private readonly subs: vscode.Disposable[] = [];
  private readonly onOtherEmitter = new Emitter<FromWebview>();
  private readonly onDisposeEmitter = new Emitter<void>();
  /** The messages that the relay does not handle (benchmark results and controls, probe results). */
  readonly onOther = this.onOtherEmitter.event;
  readonly onDispose = this.onDisposeEmitter.event;
  private nextProbe = 1;
  disposed = false;
  /** For tests only (the soak test): copied text goes here instead of to the system clipboard. */
  copyTo: ((text: string) => void) | undefined;

  constructor(extensionUri: vscode.Uri, session: Session, variable: VarInfo, registry: SessionRegistry, log: Logger) {
    this.session = session;
    this.variable = variable;
    const media = vscode.Uri.joinPath(extensionUri, 'dist', 'webview');
    const preview = !variable.viewable && !!variable.previewable;
    const title = preview ? `${variable.name} (preview)` : variable.name;
    this.panel = vscode.window.createWebviewPanel('varpane.table', title, { viewColumn: vscode.ViewColumn.Active, preserveFocus: false }, {
      enableScripts: true,
      localResourceRoots: [media],
      retainContextWhenHidden: false,
    });
    this.panel.webview.html = html(this.panel.webview, media, title, preview);
    const webview = this.panel.webview;
    this.relay = new PageRelay({
      conn: session.conn,
      path: variable.path,
      title,
      preview,
      sessionLabel: session.label,
      session: session.state,
      post: (m: ToWebview) => void webview.postMessage(m),
      copy: (text) => (this.copyTo ? this.copyTo(text) : void vscode.env.clipboard.writeText(text)),
      showLogs: () => void vscode.commands.executeCommand('envViewer.showAgentLogs'),
      logger: log,
    });
    this.relay.onOther = (m) => this.onOtherEmitter.fire(m);
    // Reopen after view_stale (and the re-apply): a new agent view with the sort and filter sent again,
    // then a new document that restores its scroll state. After a restart, the same path in the new
    // session.
    this.relay.beforeReopen = () => {
      if (this.restartedTo && this.relay.restartPending) {
        this.session = this.restartedTo;
        this.restartedTo = undefined;
      }
    };
    this.relay.onReload = () => {
      if (!this.disposed) this.panel.webview.html = html(this.panel.webview, media, title, preview);
    };
    this.subs.push(
      webview.onDidReceiveMessage((m: FromWebview) => this.relay.handle(m)),
      this.panel.onDidDispose(() => this.dispose()),
    );
    const sub = registry.onDidChange(({ session: s, kind, from }) => {
      if (kind === 'restarted' && from && (from.id === this.session.id || from.id === this.restartedTo?.id)) {
        this.restartedTo = s;
        this.relay.setRestarted(s.conn, s.label, s.state);
        return;
      }
      if (s.id !== this.session.id) return;
      if (kind === 'state') this.relay.setSessionState(s.state);
      if (kind === 'removed') this.relay.setSessionState('disconnected');
    });
    this.subs.push({ dispose: () => sub.dispose() });
  }

  /** Sends a message that does not come from the relay (benchmark, probe). */
  post(m: Outgoing): void {
    this.relay.postRaw(m);
  }

  /**
   * Asks the webview for its state. With `selectCell`, it also selects a cell and measures its pixels. With
   * `act`, it first does a user action (for tests).
   */
  probe(timeoutMs = 5000, selectCell?: { r: number; c: number; focused: boolean }, act?: GridAction): Promise<GridSnapshot> {
    const probe = this.nextProbe++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        sub.dispose();
        reject(new Error('the table webview did not answer the probe'));
      }, timeoutMs);
      const sub = this.onOther((m) => {
        if (m.kind === 'probeResult' && m.probe === probe) {
          clearTimeout(t);
          sub.dispose();
          resolve(m.snapshot);
        }
      });
      this.post({ kind: 'probe', probe, ...(selectCell ? { selectCell } : {}), ...(act ? { act } : {}) });
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.relay.dispose();
    for (const d of this.subs) d.dispose();
    this.panel.dispose();
    this.onDisposeEmitter.fire();
    this.onOtherEmitter.dispose();
    this.onDisposeEmitter.dispose();
  }
}

function html(webview: vscode.Webview, media: vscode.Uri, title: string, preview: boolean): string {
  const nonce = randomBytes(16).toString('base64');
  const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'grid.js'));
  const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'grid.css'));
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src ${webview.cspSource}`,
    `font-src ${webview.cspSource}`,
    `img-src ${webview.cspSource} data:`,
  ].join('; ');
  const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>${esc(title)}</title>
</head>
<body>
<div id="root">${preview ? `
  <div id="preview" role="note" title="${esc(PREVIEW_TITLE)}"><span id="pv-text">${esc(PREVIEW_RUNNING)}</span><span id="pv-size" role="status"></span><button id="pv-button"></button><span id="pv-note"></span></div>` : ''}
  <div id="toolbar" role="toolbar" aria-label="Table tools">
    <button id="tb-filter" class="tb-btn" title="Show the filter row (Ctrl+Shift+F)" aria-pressed="false">Filter</button>
    <span class="tb-search"><input id="search" type="text" placeholder="Search" aria-label="Search all columns" title="Search all columns (Ctrl+F)" spellcheck="false" autocomplete="off"><button id="search-case" class="tb-btn" title="Match case" aria-pressed="false">Aa</button></span>
  </div>
  <div id="filter-row" aria-label="Column filters"></div>
  <div id="wrap">
    <canvas id="grid" tabindex="0" aria-label="${esc(title)} table"></canvas>
    <div id="popover" role="dialog" aria-label="Cell text">
      <div class="head"><span id="pop-title"></span><span id="pop-note"></span><a id="pop-logs" href="#" role="button" title="Open Env vieweR's agent logs">Show Agent Logs</a><button id="pop-copy">Copy</button><button id="pop-close" title="Close (Esc)">✕</button></div>
      <textarea id="pop-text" readonly spellcheck="false"></textarea>
    </div>
  </div>
  <div id="status">
    <span id="st-size">Opening…</span>
    <span id="st-sel"></span>
    <span id="st-goto"><label for="goto">Go to row</label><input id="goto" type="text" inputmode="numeric" autocomplete="off"></span>
    <span id="st-msg"></span><a id="st-logs" href="#" role="button" title="Open Env vieweR's agent logs">Show Agent Logs</a>
    <span id="st-job" role="status"><span id="job-text"></span><span id="job-bar"><span id="job-fill"></span></span><button id="job-confirm">Sort anyway</button><button id="job-cancel" title="Stop it (the table keeps its previous order)">Cancel</button></span>
    <span id="st-stale" role="status"><span id="stale-text"></span><button id="stale-reopen" title="Open the variable again">Reopen</button></span>
  </div>
  <div id="fpop" role="dialog" aria-label="Filter options"></div>
</div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
}

/** The open table tabs, and the "Env vieweR: Open Table…" command. */
export class TableViews {
  readonly panels = new Set<TablePanel>();
  private readonly onOpenEmitter = new Emitter<TablePanel>();
  readonly onOpen = this.onOpenEmitter.event;
  private readonly extensionUri: vscode.Uri;
  private readonly registry: SessionRegistry;
  private readonly log: Logger;

  private readonly sub: { dispose(): void };

  constructor(extensionUri: vscode.Uri, registry: SessionRegistry, log: Logger) {
    this.extensionUri = extensionUri;
    this.registry = registry;
    this.log = log;
    // view_stale goes to the tab that shows that view.
    this.sub = registry.onEvent(({ session, event }) => {
      if (event.method !== 'view_stale') return;
      for (const p of this.panels) {
        if (p.session.id === session.id && p.relay.view?.view_id === event.params.view_id) p.relay.setStale(event.params.reason);
      }
    });
  }

  open(session: Session, variable: VarInfo): TablePanel {
    const p = new TablePanel(this.extensionUri, session, variable, this.registry, this.log);
    this.panels.add(p);
    p.onDispose(() => this.panels.delete(p));
    this.onOpenEmitter.fire(p);
    return p;
  }

  /** A quick pick of the viewable variables of all live sessions (the lists come first, 500 ms at most). */
  async pickAndOpen(): Promise<TablePanel | undefined> {
    await this.registry.refreshAll(500);
    const items: (vscode.QuickPickItem & { session: Session; v: VarInfo })[] = [];
    for (const s of this.registry.all()) {
      if (s.state === 'disconnected') continue;
      for (const v of s.vars.values()) {
        if (!v.viewable && !v.previewable) continue;
        items.push({ label: v.name, description: v.viewable ? v.summary : `${v.type_name} · preview the first rows (runs the query)`, detail: `${s.label}${s.state === 'busy' ? ' (busy)' : ''}`, session: s, v });
      }
    }
    if (items.length === 0) {
      void vscode.window.showInformationMessage('Env vieweR: no session has a table to open. Start Python or Julia in a new terminal, or run "Env vieweR: Attach to Session…" for a session that already runs.');
      return undefined;
    }
    const pick = await vscode.window.showQuickPick(items, { title: 'Env vieweR: Open Table', placeHolder: 'Variable to open', matchOnDescription: true, matchOnDetail: true });
    return pick ? this.open(pick.session, pick.v) : undefined;
  }

  dispose(): void {
    this.sub.dispose();
    for (const p of [...this.panels]) p.dispose();
    this.onOpenEmitter.dispose();
  }
}
