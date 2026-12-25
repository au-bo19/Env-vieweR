/**
 * The entry point of the Env vieweR extension. It starts the IPC server (with token authentication), the environment
 * injection, the session registry, the logs, the table viewer, the Variables pane, the Jupyter bridge, the editor links
 * and Attach. It also registers the commands that show the state.
 */
import * as vscode from 'vscode';
import fs from 'node:fs';
import { listLogs } from './agentLogs.ts';
import { AttachCommand } from './attach.ts';
import { AttachFiles } from './attachFile.ts';
import { JupyterBridgeVscode } from './jupyter/bridgeVscode.ts';
import { sessionLabel } from './sessions/labels.ts';
import { LinkState } from './sessions/links.ts';
import { EditorLinksVscode } from './sessions/linksVscode.ts';
import { chooseEndpoint, freshEndpoint, type Endpoint } from './ipc/endpoint.ts';
import { IpcServer } from './ipc/server.ts';
import type { Logger } from './log.ts';
import type { Hello } from '../protocol/types.ts';
import { applyToCollection, applyToProcessEnv, budgetVars, buildAgentEnv, DEFAULT_SLOW_SECONDS, type AgentEnv, type BudgetSettings } from './env.ts';
import { SessionRegistry } from './sessions/registry.ts';
import { formatSessions } from './sessions/report.ts';
import { MockAgents } from './dev/mockAgents.ts';
import { TableViews } from './views/tablePanel.ts';
import { VARIABLES_VIEW_ID, VariablesView } from './views/variablesView.ts';
import { JuliaSupport } from './julia/commands.ts';
import path from 'node:path';

/**
 * False in the release build (`node esbuild.mjs --production`): the build does not register the mock
 * agent and benchmark commands, and it does not include the integration suites (src/integration.ts).
 */
declare const VARPANE_DEV: boolean;

/** The section of the settings in package.json (contributes.configuration). Internal IDs keep the name varpane. */
const CONFIG_SECTION = 'envViewer';

export interface VarPaneApi {
  registry: SessionRegistry;
  env: AgentEnv;
  mocks: MockAgents;
  tables: TableViews;
  variables: VariablesView;
  julia: JuliaSupport;
  log: Logger;
  jupyter: JupyterBridgeVscode;
  links: EditorLinksVscode;
  linkState: LinkState;
  attach: AttachCommand;
  attachFiles: AttachFiles;
  /** Measurements (the nb suite): the time when each kernel started its restart, by link ID. */
  restartingAt: Map<string, number>;
}

function wrapChannel(ch: vscode.LogOutputChannel): Logger {
  return {
    trace: (m) => ch.trace(m),
    debug: (m) => ch.debug(m),
    info: (m) => ch.info(m),
    warn: (m) => ch.warn(m),
    error: (m) => ch.error(m),
  };
}

export async function activate(context: vscode.ExtensionContext): Promise<VarPaneApi> {
  const t0 = performance.now();
  const channel = vscode.window.createOutputChannel('Env vieweR', { log: true });
  context.subscriptions.push(channel);
  const log = wrapChannel(channel);
  const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const version = String(context.extension.packageJSON.version ?? '0.0.0');

  // Editor links: the location where code ran, and the newest source file of the Interactive Window (for labels).
  const linkState = new LinkState();
  const registry = new SessionRegistry({
    logger: log,
    graceMs: cfg.get<number>('disconnectedGraceSeconds', 30) * 1000,
    autoRefresh: false, // lists only while the Variables pane is visible (the pane holds a list demand)
    labeler: (hello, linkId) => sessionLabel(hello, linkId, linkId ? linkState.interactiveSource.get(linkId) : undefined),
  });
  // The same socket path and token for this workspace after reloads, so that agents in terminals that continue after a
  // reload reconnect (src/ipc/endpoint.ts). A new pair if the stable pair cannot be used. The extension refuses an
  // agent from a different Env vieweR version. It tells the user once for each process.
  const rejectedPids = new Set<number>();
  const onRejected = (hello: Hello) => {
    if (rejectedPids.has(hello.pid)) return;
    rejectedPids.add(hello.pid);
    void vscode.window.showWarningMessage(`Env vieweR: the agent in "${hello.label}" is from another version of Env vieweR, so its variables are not shown. Restart that session.`);
  };
  const makeServer = (ep: Endpoint) => {
    const s = new IpcServer({ path: ep.path, token: ep.token, logger: log, busyTimeoutMs: cfg.get<number>('busyTimeoutMs', 250), extensionVersion: version, onRejected });
    s.onSession((conn) => registry.add(conn));
    return s;
  };
  let endpoint = await chooseEndpoint(context.workspaceState, context.secrets);
  let server = makeServer(endpoint);
  try {
    await server.listen();
  } catch (e) {
    log.warn(`could not listen on the workspace's socket (${(e as Error).message}); using a new one`);
    endpoint = freshEndpoint();
    server = makeServer(endpoint);
    await server.listen();
  }
  log.info(endpoint.stable ? 'socket and token are stable for this workspace: agents reconnect after a reload' : 'socket and token are new for this window');
  const ipcPath = endpoint.path;
  const token = endpoint.token;
  registry.onDidChange(({ session: s, kind }) => {
    if (kind === 'added') log.info(`session added: ${s.label} (${s.id})`);
    else if (kind === 'removed') log.info(`session removed: ${s.label} (${s.id})`);
    else if (kind === 'state') log.debug(`${s.label}: ${s.state}`);
  });

  // The environment for new sessions. Set it before activation returns: `onCommand:python.execInREPL`
  // activates Env vieweR before the first Native REPL starts.
  // The compile caches of the Julia agent are in the depot of Env vieweR, never in ~/.julia.
  const juliaDepot = path.join(context.globalStorageUri.fsPath, 'julia-depot');
  const budgetSettings = (): BudgetSettings => {
    const c = vscode.workspace.getConfiguration(CONFIG_SECTION);
    return { memoryReserveMB: c.get<number>('memoryReserveMB', 0), slowOperationSeconds: c.get<number>('slowOperationSeconds', DEFAULT_SLOW_SECONDS) };
  };
  const env = buildAgentEnv(ipcPath, token, context.extensionPath, context.logUri.fsPath, juliaDepot, budgetSettings());
  applyToCollection(context.environmentVariableCollection, env);
  let undoProcessEnv: (() => void) | undefined;
  if (cfg.get<boolean>('nativeRepl.injectProcessEnv', true)) {
    undoProcessEnv = applyToProcessEnv(env);
    log.info('VARPANE_* set in the extension host environment (for the Native REPL)');
  }
  context.subscriptions.push(
    { dispose: () => undoProcessEnv?.() },
    // Sessions that start after a change of the budget settings get the new values.
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration(`${CONFIG_SECTION}.memoryReserveMB`) && !e.affectsConfiguration(`${CONFIG_SECTION}.slowOperationSeconds`)) return;
      undoProcessEnv?.();
      delete env.vars.VARPANE_MEMORY_RESERVE_MB;
      delete env.vars.VARPANE_TOO_SLOW_S;
      Object.assign(env.vars, budgetVars(budgetSettings()));
      applyToCollection(context.environmentVariableCollection, env);
      if (undoProcessEnv) undoProcessEnv = applyToProcessEnv(env);
      log.info('budget settings changed: new sessions will use them');
    }),
  );
  if (!env.pythonShimDir) log.warn('the Python startup shim is missing from this build: PYTHONPATH is left unchanged');
  try {
    fs.mkdirSync(context.logUri.fsPath, { recursive: true }); // the agents write their logs here
  } catch { /* the agents then use a temporary folder */ }

  const julia = new JuliaSupport(context, log, context.asAbsolutePath('agents'), juliaDepot);
  julia.register();

  const mocks = new MockAgents(context.asAbsolutePath('dist/mock-agent.js'), log);
  const tables = new TableViews(context.extensionUri, registry, log);

  // The Jupyter bridge: the agent in notebook and Interactive Window kernels, through executeCode.
  const restartingAt = new Map<string, number>();
  const markerDir = process.env.VARPANE_NB_MARKER; // the nb integration suite replies to the access prompt
  let promptMarks = 0;
  const ACCESS_NOTICE = 'Notebook variables are off because Env vieweR does not have access to Jupyter kernels. To give access, run "Jupyter: Manage Access To Jupyter Kernels".';
  let variables: VariablesView | undefined;
  const jupyter = new JupyterBridgeVscode({
    registry,
    links: linkState,
    logger: log,
    autoAttach: () => vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>('jupyter.autoAttach', true),
    onAccessDenied: () => variables?.setNotice(ACCESS_NOTICE),
    onRestarting: (linkId, at) => restartingAt.set(linkId, at),
    prepareJulia: () => julia.ensurePrecompiled(),
    onInteractiveSource: (linkId) => {
      const s = registry.byLink(linkId);
      if (s) registry.relabel(s.id);
    },
    ...(markerDir ? { onSlowInject: (linkId: string) => {
      try {
        fs.mkdirSync(markerDir, { recursive: true });
        fs.writeFileSync(path.join(markerDir, `prompt-${++promptMarks}`), linkId);
      } catch { /* the runner then stops after its time limit */ }
    } } : {}),
  });
  const links = new EditorLinksVscode(registry, linkState);
  const attachFiles = new AttachFiles(context.logUri.fsPath);
  const attach = new AttachCommand({
    registry,
    bridge: jupyter,
    files: attachFiles,
    agentsDir: context.asAbsolutePath('agents'),
    data: () => ({
      ipc: ipcPath,
      token,
      log_dir: context.logUri.fsPath,
      julia_depot: juliaDepot,
      ...(env.vars.VARPANE_MEMORY_RESERVE_MB ? { memory_reserve_mb: env.vars.VARPANE_MEMORY_RESERVE_MB } : {}),
      ...(env.vars.VARPANE_TOO_SLOW_S ? { too_slow_s: env.vars.VARPANE_TOO_SLOW_S } : {}),
    }),
    prepareJulia: () => julia.ensurePrecompiled(),
    logger: log,
  });
  variables = new VariablesView(context.extensionUri, registry, tables, log, {
    links,
    attach: () => void attach.run(),
  });
  context.subscriptions.push(
    { dispose: () => jupyter.dispose() },
    { dispose: () => links.dispose() },
    { dispose: () => attach.dispose() },
    { dispose: () => attachFiles.dispose() },
    vscode.window.registerWebviewViewProvider(VARIABLES_VIEW_ID, variables),
    { dispose: () => variables?.dispose() },
    { dispose: () => tables.dispose() },
    { dispose: () => mocks.dispose() },
    { dispose: () => registry.dispose() },
    { dispose: () => void server.close() },
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('envViewer.showSessions', async () => {
      // Refresh the sessions that can reply quickly. A busy session keeps its last snapshot.
      await registry.refreshAll(500);
      channel.info(`\n${formatSessions(registry.all())}`);
      channel.show(true);
    }),

    vscode.commands.registerCommand('envViewer.refreshVariables', async () => {
      await registry.refreshAll(2000);
    }),

    vscode.commands.registerCommand('envViewer.showAgentLogs', async () => {
      // On the local machine: show the folder in the file manager of the operating system. In a remote window
      // (Remote-SSH, WSL), the folder is on the remote machine, which revealFileInOS cannot reach: select a log, newest first, and open it in an editor.
      if (!vscode.env.remoteName) {
        await vscode.commands.executeCommand('revealFileInOS', context.logUri);
        return;
      }
      const logs = listLogs(context.logUri.fsPath);
      if (logs.length === 0) {
        void vscode.window.showInformationMessage(`Env vieweR has no logs yet in ${context.logUri.fsPath}.`);
        return;
      }
      const pick = logs.length === 1 ? logs[0] : (await vscode.window.showQuickPick(
        logs.map((l) => ({ label: l.name, description: `${new Date(l.mtimeMs).toLocaleString()}, ${Math.max(1, Math.round(l.size / 1024))} KB`, l })),
        { title: 'Env vieweR: Show Agent Logs', placeHolder: 'The newest log is first' },
      ))?.l;
      if (pick) await vscode.window.showTextDocument(context.logUri.with({ path: path.posix.join(context.logUri.path, pick.name) }), { preview: false });
    }),

    vscode.commands.registerCommand('envViewer.openTable', () => tables.pickAndOpen()),

    vscode.commands.registerCommand('envViewer.attach', () => attach.run()),
  );

  // For development only: the mock agent and the page round-trip benchmark.
  if (VARPANE_DEV) context.subscriptions.push(
    vscode.commands.registerCommand('envViewer.startMockAgent', () => {
      mocks.start(env.vars);
    }),

    vscode.commands.registerCommand('envViewer.startWideMockAgent', () => {
      mocks.start(env.vars, ['--rows', '1000000', '--cols', '5000']);
    }),

    vscode.commands.registerCommand('envViewer.controlMockAgent', async () => {
      const list = mocks.list();
      if (list.length === 0) {
        void vscode.window.showInformationMessage('No mock agent is running. Run "Env vieweR: Start Mock Agent" first.');
        return;
      }
      const target = list.length === 1 ? list[0] : (await vscode.window.showQuickPick(list.map((m) => ({ label: m.label, m }))))?.m;
      if (!target) return;
      const pick = await vscode.window.showQuickPick([
        { label: 'Run user code for 2 s, without answering (like Julia)', cmd: 'run 2000' },
        { label: 'Run user code for 2 s, answering BUSY (like Python)', cmd: 'runasync 2000' },
        { label: 'Change variables without a command (vars_dirty)', cmd: 'dirty' },
        { label: 'Drop the connection', cmd: 'drop' },
        { label: 'Quit (sends bye)', cmd: 'quit' },
      ], { title: target.label });
      if (pick) target.control(pick.cmd);
    }),

    vscode.commands.registerCommand('envViewer.benchRoundTrip', async () => {
      const { benchInHost } = await import('./dev/hostBench.ts');
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Env vieweR: benchmarking 100 × 30 pages against the mock agent' },
        () => benchInHost(registry, mocks, env, 2000),
      );
      log.info(`page round trip (extension host): ${JSON.stringify(result)}`);
      const r = result.roundTripMs;
      void vscode.window.showInformationMessage(`Env vieweR: 100 × 30 page round trip p50 ${r.p50} ms, p95 ${r.p95} ms over ${r.n} pages (target p95 < 5 ms).`);
    }),
  );

  // Kernels that started before Env vieweR became active (their notebooks already have cells that ran).
  jupyter.checkOpenNotebooks();

  log.info(`Env vieweR ${version} activated in ${Math.round(performance.now() - t0)} ms`);

  const api: VarPaneApi = { registry, env, mocks, tables, variables, julia, log, jupyter, links, linkState, attach, attachFiles, restartingAt };
  if (VARPANE_DEV && process.env.VARPANE_INTEGRATION_OUT) {
    const out = process.env.VARPANE_INTEGRATION_OUT;
    void import('./integration.ts').then((m) => m.runIntegrationCheck(api, out, t0));
  }
  return api;
}

export function deactivate(): void {
  // The disposables that activate() registered close the server, the sessions and the mock agents.
}
