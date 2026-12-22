/**
 * A stand-in for the `vscode` module, with only the parts that activate() uses, so that a test can run the
 * real src/extension.ts without VS Code. useFakeVscode() must run before the import of a module that imports vscode.
 *
 * The configuration follows VS Code: a value of the workspace (only if the declared scope permits it), a value
 * of the user, the default in package.json, then the default of the caller. Thus a read of a key that does not exist silently gives the default of the caller.
 */
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { REPO } from './harness.ts';

export const manifest = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
/** The declared settings: the full key, and the default. */
export const declared: Record<string, { type: string; default: unknown; scope?: string }> = manifest.contributes.configuration.properties;

export function useFakeVscode(): void {
  registerHooks({
    resolve: (spec, ctx, next) => (spec === 'vscode' ? { url: import.meta.url, shortCircuit: true } : next(spec, ctx)),
  });
}

function fakeEvent<T>() {
  const listeners = new Set<(e: T) => void>();
  return {
    event: (f: (e: T) => void) => {
      listeners.add(f);
      return { dispose: () => listeners.delete(f) };
    },
    fire: (e: T) => { for (const f of [...listeners]) f(e); },
  };
}
const nothing = { dispose() {} };
const noEvent = () => nothing;

const values = new Map<string, unknown>();
const workspaceValues = new Map<string, unknown>();
/** The scopes that workspace settings can set. VS Code ignores a workspace value for "application" and "machine". */
const WORKSPACE_SCOPES = ['window', 'resource', 'language-overridable', 'machine-overridable'];
const workspaceCanSet = (key: string) => WORKSPACE_SCOPES.includes(declared[key]?.scope ?? 'window');
const configChanged = fakeEvent<{ affectsConfiguration(section: string): boolean }>();
const notebookChanged = fakeEvent<unknown>();
const filesRenamed = fakeEvent<unknown>();
const terminalOpened = fakeEvent<unknown>();

/** What a test can do with the stand-in, and what it recorded. */
export const fake = {
  /** Each configuration read: the full key, and the default of the caller. */
  reads: [] as { key: string; fallback: unknown }[],
  /** The IDs of the extensions that the code asked for. */
  extensionsAsked: [] as string[],
  /** The settings of the user, and of the workspace (.vscode/settings.json), by full key. Does not fire a change. */
  setSettings(user: Record<string, unknown>, ofWorkspace: Record<string, unknown> = {}): void {
    values.clear();
    workspaceValues.clear();
    for (const [k, v] of Object.entries(user)) values.set(k, v);
    for (const [k, v] of Object.entries(ofWorkspace)) workspaceValues.set(k, v);
  },
  /** The exports of the extensions that are installed, by ID. */
  extensions: new Map<string, unknown>(),
  /** The user renames a file or a folder: one event with these URIs. */
  renamed(oldUri: string, newUri: string): void {
    filesRenamed.fire({ files: [{ oldUri: Uri.parse(oldUri), newUri: Uri.parse(newUri) }] });
  },
  terminalOpened(name: string): void {
    terminalOpened.fire({ name });
  },
  /** The user changes one setting while the window is open. Undefined removes the value. */
  changeSetting(key: string, value: unknown): void {
    if (value === undefined) values.delete(key);
    else values.set(key, value);
    configChanged.fire({ affectsConfiguration: (s) => key === s || key.startsWith(`${s}.`) });
  },
  /** A cell of a notebook ran successfully. */
  cellRan(uri: string): void {
    notebookChanged.fire({
      notebook: { notebookType: 'jupyter-notebook', uri: { scheme: 'file', toString: () => uri } },
      cellChanges: [{ cell: { metadata: {} }, executionSummary: { success: true } }],
    });
  },
};

export const Uri = { parse: (s: string) => ({ toString: () => s }) };

export class CancellationTokenSource {
  token = { isCancellationRequested: false };
  cancel(): void {}
  dispose(): void {}
}

export const workspace = {
  isTrusted: true,
  notebookDocuments: [],
  getConfiguration: (section?: string) => ({
    get(name: string, fallback?: unknown): unknown {
      const key = section ? `${section}.${name}` : name;
      fake.reads.push({ key, fallback });
      if (workspaceValues.has(key) && workspaceCanSet(key)) return workspaceValues.get(key);
      return values.has(key) ? values.get(key) : key in declared ? declared[key]!.default : fallback;
    },
    inspect: () => undefined,
  }),
  onDidChangeConfiguration: configChanged.event,
  onDidChangeNotebookDocument: notebookChanged.event,
  onDidCloseNotebookDocument: noEvent,
  onDidRenameFiles: filesRenamed.event,
};

export const window = {
  terminals: [],
  createOutputChannel: () => ({ trace() {}, debug() {}, info() {}, warn() {}, error() {}, show() {}, dispose() {} }),
  registerWebviewViewProvider: () => nothing,
  showWarningMessage: async () => undefined,
  showInformationMessage: async () => undefined,
  onDidOpenTerminal: terminalOpened.event,
  onDidCloseTerminal: noEvent,
  onDidChangeActiveTextEditor: noEvent,
  onDidChangeActiveNotebookEditor: noEvent,
};

export const commands = { registerCommand: () => nothing, executeCommand: async () => undefined };

export const extensions = {
  getExtension: (id: string) => {
    fake.extensionsAsked.push(id);
    return fake.extensions.has(id) ? { isActive: true, exports: fake.extensions.get(id) } : undefined;
  },
  onDidChange: noEvent,
};
