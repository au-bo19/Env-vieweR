// The settings: the real activate() runs against a stand-in for vscode, and each envViewer.* setting in
// package.json must have its effect.
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { ExtensionContext } from 'vscode';
import { encodeFrame } from '../protocol/framing.ts';
import type { VarPaneApi } from '../src/extension.ts';
import { JUPYTER_EXTENSION_ID } from '../src/jupyter/jupyterApi.ts';
import { REPO, sleep, until } from './support/harness.ts';
import { declared, fake, manifest, useFakeVscode } from './support/vscode.ts';

useFakeVscode();
(globalThis as { VARPANE_DEV?: boolean }).VARPANE_DEV = false; // esbuild defines it in the bundle
const { activate } = await import('../src/extension.ts');

/** A value different from the default for each declared setting. */
const CHANGED: Record<string, unknown> = {
  'envViewer.nativeRepl.injectProcessEnv': false,
  'envViewer.busyTimeoutMs': 900,
  'envViewer.disconnectedGraceSeconds': 7,
  'envViewer.memoryReserveMB': 4096,
  'envViewer.slowOperationSeconds': 90,
  'envViewer.jupyter.autoAttach': false,
};

/** The variables of process.env that the injection can change. */
const injected = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(VARPANE_|PYTHONPATH$)/i.test(k)));

let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
});

/** Runs activate() with these settings of the user and of the workspace. */
async function start(settings: Record<string, unknown> = {}, ofWorkspace: Record<string, unknown> = {}): Promise<{ api: VarPaneApi; terminalEnv: Map<string, string> }> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'varpane-settings-'));
  fake.setSettings(settings, ofWorkspace);
  fake.reads.length = 0;
  fake.extensionsAsked.length = 0;
  const terminalEnv = new Map<string, string>();
  const state = new Map<string, unknown>();
  const store = { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => void state.set(k, v) };
  const subscriptions: { dispose(): unknown }[] = [];
  stop = () => {
    for (const d of subscriptions.reverse()) d.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  const api = await activate({
    subscriptions,
    extension: { packageJSON: manifest },
    extensionPath: REPO,
    extensionUri: { fsPath: REPO },
    asAbsolutePath: (p: string) => path.join(REPO, p),
    globalStorageUri: { fsPath: path.join(tmp, 'global') },
    logUri: { fsPath: path.join(tmp, 'log') },
    workspaceState: store,
    globalState: store,
    secrets: { get: async (k: string) => state.get(k), store: store.update },
    environmentVariableCollection: {
      replace: (k: string, v: string) => terminalEnv.set(k, v),
      prepend: (k: string, v: string) => terminalEnv.set(k, v),
      clear: () => terminalEnv.clear(),
    },
  } as unknown as ExtensionContext);
  return { api, terminalEnv };
}

/** Connects an agent that replies to nothing. Returns the time until the extension shows it as unresponsive. */
async function waitUntilBusy(api: VarPaneApi): Promise<number> {
  const sock = net.connect(api.env.vars.VARPANE_IPC);
  sock.on('error', () => {});
  sock.resume();
  try {
    sock.write(encodeFrame({
      type: 'hello', protocol: 1, token: api.env.vars.VARPANE_TOKEN, language: 'python', language_version: '3.14.0', agent_version: '0',
      kind: 'repl', label: 'silent', pid: 1, cwd: '/', capabilities: [],
    }));
    await until(() => api.registry.all().length === 1, 5000);
    const conn = api.registry.all()[0]!.conn;
    const waited = new Promise<number>((resolve) => conn.onUnresponsive((e) => resolve(e.waitedMs)));
    conn.request('list_variables', {}).catch(() => { /* the socket closes */ });
    return await waited;
  } finally {
    sock.destroy();
  }
}

/** True when a cell that ran makes the bridge ask for the Jupyter extension (the first step of the injection). */
async function cellAttaches(uri: string): Promise<boolean> {
  fake.extensionsAsked.length = 0;
  fake.cellRan(uri);
  await sleep(20);
  return fake.extensionsAsked.includes(JUPYTER_EXTENSION_ID);
}

describe('settings', () => {
  test('without values of the user, the defaults in package.json apply', async () => {
    const before = injected();
    const { api, terminalEnv } = await start();
    assert.equal(process.env.VARPANE_TOKEN, api.env.vars.VARPANE_TOKEN);
    assert.equal(terminalEnv.get('VARPANE_TOKEN'), api.env.vars.VARPANE_TOKEN);
    assert.equal(api.registry.graceMs, 30_000);
    assert.equal(terminalEnv.has('VARPANE_MEMORY_RESERVE_MB'), false);
    assert.equal(terminalEnv.has('VARPANE_TOO_SLOW_S'), false);
    assert.equal(await cellAttaches('file:///a.ipynb'), true);
    stop!();
    stop = undefined;
    assert.deepEqual(injected(), before);
  });

  test('injectProcessEnv off: the token goes only to terminals, not to process.env', async () => {
    const before = injected();
    const { api, terminalEnv } = await start({ 'envViewer.nativeRepl.injectProcessEnv': false });
    assert.deepEqual(injected(), before);
    assert.ok(!Object.values(process.env).includes(api.env.vars.VARPANE_TOKEN));
    assert.equal(terminalEnv.get('VARPANE_TOKEN'), api.env.vars.VARPANE_TOKEN);
    // A change of a budget setting must not put it there.
    fake.changeSetting('envViewer.memoryReserveMB', 4096);
    assert.equal(terminalEnv.get('VARPANE_MEMORY_RESERVE_MB'), '4096');
    assert.deepEqual(injected(), before);
  });

  test('jupyter.autoAttach off: a cell that ran does not start the injection; a change applies immediately', async () => {
    await start({ 'envViewer.jupyter.autoAttach': false });
    assert.equal(await cellAttaches('file:///a.ipynb'), false);
    fake.changeSetting('envViewer.jupyter.autoAttach', true);
    assert.equal(await cellAttaches('file:///a.ipynb'), true);
    fake.changeSetting('envViewer.jupyter.autoAttach', false);
    assert.equal(await cellAttaches('file:///b.ipynb'), false);
  });

  test('a workspace cannot turn injectProcessEnv on again', async () => {
    const before = injected();
    const key = 'envViewer.nativeRepl.injectProcessEnv';
    const { api, terminalEnv } = await start({ [key]: false }, { [key]: true });
    assert.deepEqual(injected(), before);
    assert.ok(!Object.values(process.env).includes(api.env.vars.VARPANE_TOKEN));
    assert.equal(terminalEnv.get('VARPANE_TOKEN'), api.env.vars.VARPANE_TOKEN);
    assert.equal(declared[key]!.scope, 'application');
  });

  test('a workspace can set jupyter.autoAttach', async () => {
    const key = 'envViewer.jupyter.autoAttach';
    await start({ [key]: true }, { [key]: false });
    assert.equal(await cellAttaches('file:///a.ipynb'), false);
    stop!();
    stop = undefined;
    await start({ [key]: false }, { [key]: true });
    assert.equal(await cellAttaches('file:///a.ipynb'), true);
  });

  test('disconnectedGraceSeconds reaches the registry', async () => {
    const { api } = await start({ 'envViewer.disconnectedGraceSeconds': 7 });
    assert.equal(api.registry.graceMs, 7000);
  });

  test('busyTimeoutMs reaches the connections', async () => {
    const { api } = await start({ 'envViewer.busyTimeoutMs': 900 });
    const ms = await waitUntilBusy(api);
    assert.ok(ms >= 890, `unresponsive after ${ms} ms`);
  });

  test('the budget settings reach new sessions, also after a change', async () => {
    const { terminalEnv } = await start({ 'envViewer.memoryReserveMB': 4096, 'envViewer.slowOperationSeconds': 90 });
    const both = () => [terminalEnv, new Map(Object.entries(process.env))].map((m) => [m.get('VARPANE_MEMORY_RESERVE_MB'), m.get('VARPANE_TOO_SLOW_S')]);
    assert.deepEqual(both(), [['4096', '90'], ['4096', '90']]);
    fake.changeSetting('envViewer.memoryReserveMB', 2048);
    assert.deepEqual(both(), [['2048', '90'], ['2048', '90']]);
    fake.changeSetting('envViewer.slowOperationSeconds', 5);
    assert.deepEqual(both(), [['2048', '5'], ['2048', '5']]);
    fake.changeSetting('envViewer.memoryReserveMB', undefined);
    fake.changeSetting('envViewer.slowOperationSeconds', undefined);
    assert.deepEqual(both(), [[undefined, undefined], [undefined, undefined]]);
  });

  test('the code reads each declared setting, with the declared default, and no other setting', async () => {
    assert.deepEqual(Object.keys(CHANGED).sort(), Object.keys(declared).sort(), 'a new setting needs a test of its effect here');
    for (const [key, d] of Object.entries(declared)) {
      assert.equal(typeof d.default, d.type, key);
      assert.equal(typeof CHANGED[key], d.type, key);
      assert.notEqual(CHANGED[key], d.default, key);
    }
    await start(CHANGED);
    await cellAttaches('file:///a.ipynb');
    assert.deepEqual([...new Set(fake.reads.map((r) => r.key))].sort(), Object.keys(declared).sort());
    for (const r of fake.reads) assert.equal(r.fallback, declared[r.key]!.default, `the default of ${r.key} in the code`);
  });

  // An addition to the tests above, for code that they do not run.
  test('no source file reads a different configuration section', () => {
    const found = new Set<string>();
    for (const f of fs.readdirSync(path.join(REPO, 'src'), { recursive: true }).map(String).filter((p) => p.endsWith('.ts'))) {
      const text = fs.readFileSync(path.join(REPO, 'src', f), 'utf8');
      for (const m of text.matchAll(/getConfiguration\(([^)]*)\)/g)) found.add(`${f.replaceAll('\\', '/')}: ${m[1]}`);
    }
    assert.deepEqual([...found].sort(), [
      'extension.ts: CONFIG_SECTION',
      "integration.ts: 'envViewer'", // the settings suite changes a setting
      "integration.ts: 'workbench'", // the grid checks change the theme
      "julia/commands.ts: 'julia'", // julia.executablePath of the Julia extension
    ]);
  });
});
