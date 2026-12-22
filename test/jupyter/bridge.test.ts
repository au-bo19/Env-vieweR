// The state machine of the Jupyter bridge with a fake kernel API, the snippets (the same text as
// test/support/kernel_client.py makes), and the life cycle of the attach file.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AttachFiles, detectTerminalLanguage } from '../../src/attachFile.ts';
import { JupyterBridge, RESTART_IDLE_MS, type BridgeDeps, type InjectRecord } from '../../src/jupyter/bridge.ts';
import type { JupyterExports, JupyterKernel, KernelOutput, KernelStatus } from '../../src/jupyter/jupyterApi.ts';
import { attachLine, juliaSnippet, pythonSnippet, snippetFor } from '../../src/jupyter/snippets.ts';
import { KERNEL_CLIENT, kernelPython, sleep, testLogger, until } from '../support/harness.ts';

class FakeKernel implements JupyterKernel {
  language: string;
  status: KernelStatus = 'idle';
  private listeners = new Set<(s: KernelStatus) => unknown>();
  executed: string[] = [];
  /** What executeCode does: resolve, throw, or wait for the gate. */
  behaviour: 'ok' | 'deny' | 'fail' | 'gate' = 'ok';
  gate: Promise<void> = Promise.resolve();
  constructor(language = 'python') {
    this.language = language;
  }
  onDidChangeStatus = (l: (s: KernelStatus) => unknown) => {
    this.listeners.add(l);
    return { dispose: () => this.listeners.delete(l) };
  };
  setStatus(s: KernelStatus): void {
    this.status = s;
    for (const l of [...this.listeners]) l(s);
  }
  get listenerCount(): number {
    return this.listeners.size;
  }
  async *executeCode(code: string): AsyncIterable<KernelOutput> {
    this.executed.push(code);
    if (this.behaviour === 'gate') await this.gate;
    if (this.behaviour === 'deny') throw Object.assign(new Error('Access to Jupyter Kernels has been revoked'), { name: 'vscode.jupyter.apiAccessRevoked' });
    if (this.behaviour === 'fail') throw new Error('kernel died');
    yield* [];
  }
}

function setup(o: { kernel?: FakeKernel | undefined; jupyter?: boolean; autoAttach?: boolean; prepareJulia?: () => Promise<unknown> } = {}) {
  const kernels = new Map<string, FakeKernel | undefined>();
  const sessions = new Set<string>();
  const injected: InjectRecord[] = [];
  const events: string[] = [];
  const api: JupyterExports = { kernels: { getKernel: async (uri) => kernels.get(String(uri)) } };
  const deps: BridgeDeps = {
    jupyter: async () => (o.jupyter === false ? undefined : api),
    hasSession: (l) => sessions.has(l),
    autoAttach: () => o.autoAttach ?? true,
    newCancelSource: () => ({ token: { isCancellationRequested: false }, cancel() {}, dispose() {} }),
    logger: testLogger,
    onAccessDenied: () => events.push('denied'),
    onInjected: (r) => injected.push(r),
    onRestarting: (l) => events.push(`restarting ${l}`),
  };
  if (o.prepareJulia) deps.prepareJulia = o.prepareJulia;
  const bridge = new JupyterBridge(deps);
  return { bridge, kernels, sessions, injected, events };
}

const doc = (l: string) => ({ uri: l, linkId: l });
const NB = 'file:///c%3A/w/a.ipynb';

describe('Jupyter bridge', () => {
  test('no kernel yet: nothing; a kernel: inject once; a live session: nothing more', async () => {
    const { bridge, kernels, sessions, injected } = setup();
    bridge.onCellExecuted(doc(NB));
    await sleep(10);
    assert.equal(injected.length, 0, 'getKernel returned nothing: the user has not run code there');
    const k = new FakeKernel();
    kernels.set(NB, k);
    bridge.onCellExecuted(doc(NB));
    await until(() => injected.length === 1, 1000, 'an injection');
    assert.equal(k.executed[0], pythonSnippet(NB));
    assert.equal(injected[0]!.ok, true);
    bridge.onCellExecuted(doc(NB)); // the bridge waits for the agent: no second injection
    await sleep(10);
    sessions.add(NB);
    bridge.onCellExecuted(doc(NB));
    await sleep(10);
    assert.equal(k.executed.length, 1);
    assert.equal(k.listenerCount, 1, 'one status subscription per kernel');
  });

  test('at most one injection in flight per document', async () => {
    const { bridge, kernels } = setup();
    const k = new FakeKernel();
    let open!: () => void;
    k.behaviour = 'gate';
    k.gate = new Promise((r) => (open = r));
    kernels.set(NB, k);
    const a = bridge.ensureAgent(doc(NB), 'cell');
    const b = bridge.ensureAgent(doc(NB), 'cell');
    await sleep(10);
    assert.equal(k.executed.length, 1);
    open();
    assert.equal(await a, true);
    assert.equal(await b, true);
  });

  test('Julia kernel: the agent is precompiled first; cells in that time start no second injection; Python skips it', async () => {
    let calls = 0;
    let open!: () => void;
    let gate = new Promise<void>((r) => (open = r));
    const { bridge, kernels } = setup({ prepareJulia: async () => { calls++; await gate; } });
    const k = new FakeKernel('Julia');
    kernels.set(NB, k);
    const a = bridge.ensureAgent(doc(NB), 'cell');
    bridge.onCellExecuted(doc(NB));
    bridge.onCellExecuted(doc(NB));
    await sleep(10);
    assert.equal(calls, 1, 'one precompile check for one injection');
    assert.equal(k.executed.length, 0, 'no snippet before the agent is precompiled');
    open();
    assert.equal(await a, true);
    assert.deepEqual(k.executed, [juliaSnippet(NB)]);

    const PY = 'file:///c%3A/w/b.ipynb';
    const p = new FakeKernel('python');
    kernels.set(PY, p);
    assert.equal(await bridge.ensureAgent(doc(PY), 'cell'), true);
    assert.equal(calls, 1, 'no precompile for Python kernels');

    // A failing preparation does not stop the injection (the kernel can run a Julia that is already precompiled).
    const JL2 = 'file:///c%3A/w/c.ipynb';
    const { bridge: b2, kernels: k2 } = setup({ prepareJulia: async () => { throw new Error('no julia'); } });
    const j2 = new FakeKernel('julia');
    k2.set(JL2, j2);
    assert.equal(await b2.ensureAgent(doc(JL2), 'cell'), true);
    assert.equal(j2.executed.length, 1);

    // An agent that connects during the preparation (Attach): no injection.
    gate = new Promise<void>((r) => (open = r));
    const { bridge: b3, kernels: k3, sessions: s3 } = setup({ prepareJulia: () => gate });
    const j3 = new FakeKernel('julia');
    k3.set(JL2, j3);
    const c = b3.ensureAgent(doc(JL2), 'cell');
    await sleep(10);
    s3.add(JL2);
    open();
    assert.equal(await c, false);
    assert.equal(j3.executed.length, 0);
  });

  test('restart: re-inject after `restarting` and 300 ms of idle, or at the next cell; busy postpones', async () => {
    const { bridge, kernels, sessions, events } = setup();
    const k = new FakeKernel('julia');
    kernels.set(NB, k);
    await bridge.ensureAgent(doc(NB), 'cell');
    assert.equal(k.executed[0], juliaSnippet(NB));
    sessions.add(NB);
    k.setStatus('restarting');
    sessions.delete(NB); // the old agent stopped with its process
    assert.deepEqual(events, [`restarting ${NB}`]);
    k.setStatus('idle');
    await sleep(RESTART_IDLE_MS / 2);
    k.setStatus('busy'); // the start-up code of the Jupyter extension
    k.setStatus('idle');
    await sleep(RESTART_IDLE_MS / 2 + 20);
    assert.equal(k.executed.length, 1, 'not yet: the kernel has not been idle for 300 ms');
    await until(() => k.executed.length === 2, RESTART_IDLE_MS + 500, 're-injection after 300 ms idle');
    // A second restart, and a cell before the kernel becomes stable: the bridge injects immediately.
    k.setStatus('restarting');
    bridge.onCellExecuted(doc(NB));
    await until(() => k.executed.length === 3, 500, 'injection at the next cell');
    await sleep(RESTART_IDLE_MS + 100);
    assert.equal(k.executed.length, 3, 'the idle timer does not inject twice');
  });

  test('restart: a timer that finds the kernel busy looks again instead of giving up', async () => {
    const { bridge, kernels, sessions } = setup();
    const k = new FakeKernel();
    kernels.set(NB, k);
    await bridge.ensureAgent(doc(NB), 'cell');
    sessions.add(NB);
    k.setStatus('restarting');
    sessions.delete(NB);
    k.setStatus('idle');
    k.status = 'busy'; // the status changed without an event (or the event came before the event of the bridge)
    await sleep(RESTART_IDLE_MS + 150);
    assert.equal(k.executed.length, 1, 'not while busy');
    k.status = 'idle';
    await until(() => k.executed.length === 2, RESTART_IDLE_MS * 3, 're-injection once the kernel is idle');
  });

  test('dead or terminating forgets the document; a new kernel object is watched again', async () => {
    const { bridge, kernels } = setup();
    const k = new FakeKernel();
    kernels.set(NB, k);
    await bridge.ensureAgent(doc(NB), 'cell');
    k.setStatus('dead');
    assert.equal(bridge.status(NB), undefined);
    assert.equal(k.listenerCount, 0);
    const k2 = new FakeKernel();
    kernels.set(NB, k2);
    await bridge.ensureAgent(doc(NB), 'cell');
    assert.equal(k2.executed.length, 1);
  });

  test('access denied: stop for the rest of the session, tell the pane once', async () => {
    const { bridge, kernels, events } = setup();
    const k = new FakeKernel();
    k.behaviour = 'deny';
    kernels.set(NB, k);
    assert.equal(await bridge.ensureAgent(doc(NB), 'cell'), false);
    assert.ok(bridge.denied);
    kernels.set('file:///b.ipynb', new FakeKernel());
    assert.equal(await bridge.ensureAgent(doc('file:///b.ipynb'), 'cell'), false);
    assert.equal(await bridge.ensureAgent(doc('file:///b.ipynb'), 'attach'), false);
    assert.deepEqual(events, ['denied']);
  });

  test('autoAttach off: only Attach injects; unknown languages and a missing Jupyter extension stay inert', async () => {
    const off = setup({ autoAttach: false });
    const k = new FakeKernel();
    off.kernels.set(NB, k);
    assert.equal(await off.bridge.ensureAgent(doc(NB), 'cell'), false);
    assert.equal(await off.bridge.ensureAgent(doc(NB), 'attach'), true);
    const r = setup();
    r.kernels.set(NB, new FakeKernel('R'));
    assert.equal(await r.bridge.ensureAgent(doc(NB), 'cell'), false);
    assert.equal(r.bridge.status(NB)?.dormant, true);
    const none = setup({ jupyter: false });
    assert.equal(await none.bridge.ensureAgent(doc(NB), 'cell'), false);
  });

  test('a failed injection is retried at the next cell; rename moves the state', async () => {
    const { bridge, kernels } = setup();
    const k = new FakeKernel();
    k.behaviour = 'fail';
    kernels.set(NB, k);
    assert.equal(await bridge.ensureAgent(doc(NB), 'cell'), false);
    k.behaviour = 'ok';
    assert.equal(await bridge.ensureAgent(doc(NB), 'cell'), true);
    const NB2 = 'file:///c%3A/w/renamed.ipynb';
    bridge.rename(NB, doc(NB2));
    assert.equal(bridge.status(NB), undefined);
    assert.equal(bridge.status(NB2)?.injected, true);
    bridge.dispose();
    assert.equal(k.listenerCount, 0);
  });
});

describe('Jupyter bridge: the kernel process changes while an injection runs', () => {
  /** A bridge whose first injection waits for `open`. */
  function waiting() {
    const s = setup();
    const k = new FakeKernel();
    let open!: () => void;
    k.behaviour = 'gate';
    k.gate = new Promise((r) => (open = r));
    s.kernels.set(NB, k);
    const first = s.bridge.ensureAgent(doc(NB), 'cell');
    return { ...s, k, first, open };
  }

  test('a restart: the old injection does not count, before or after the kernel is stable', async () => {
    for (const late of [false, true]) {
      const { bridge, k, first, open } = waiting();
      await until(() => k.executed.length === 1, 1000, 'the first injection');
      k.behaviour = 'ok';
      k.setStatus('restarting');
      if (!late) open(); // executeCode ends without an error
      k.setStatus('idle');
      await until(() => k.executed.length === 2, RESTART_IDLE_MS + 700, `the injection into the new process (late: ${late})`);
      open();
      assert.equal(await first, false);
      assert.equal(bridge.status(NB)?.injected, true);
      bridge.onCellExecuted(doc(NB));
      await sleep(10);
      assert.equal(k.executed.length, 2, 'one injection for each process');
      bridge.dispose();
    }
  });

  test('the document closes before getKernel replies: no injection, and no listener stays', async () => {
    const { bridge, k, first } = waiting();
    bridge.forget(NB);
    assert.equal(await first, false);
    assert.equal(k.executed.length + k.listenerCount, 0);
  });

  test('two cells in quick succession inject one time, also when the second waits longer for the kernel', async () => {
    const { bridge, kernels } = setup();
    const k = new FakeKernel();
    kernels.set(NB, k);
    const a = bridge.ensureAgent(doc(NB), 'cell');
    await Promise.resolve();
    const b = bridge.ensureAgent(doc(NB), 'cell');
    await Promise.all([a, b]);
    assert.equal(k.executed.length, 1);
    bridge.dispose();
  });
});

describe('snippets', () => {
  test('carry no token; the link is a literal; $ cannot interpolate in Julia', () => {
    const link = 'file:///c%3A/a$b/"q\\.ipynb';
    const py = pythonSnippet(link);
    const jl = juliaSnippet(link);
    assert.doesNotMatch(py + jl, /TOKEN"?\]|VARPANE_TOKEN/);
    assert.ok(py.includes(JSON.stringify(link)));
    assert.ok(jl.includes('a\\$b'));
    assert.equal(snippetFor('Python', NB), pythonSnippet(NB));
    assert.equal(snippetFor('julia', NB), juliaSnippet(NB));
    assert.equal(snippetFor('R', NB), undefined);
  });

  const kpy = kernelPython();
  test('the same text as test/support/kernel_client.py', { skip: kpy ? false : 'no .venvs/py314-kernel' }, () => {
    for (const lang of ['python', 'julia']) {
      for (const link of [NB, 'untitled:/Interactive-1.interactive', 'file:///c%3A/w/é $x "y".ipynb']) {
        const r = spawnSync(kpy!, ['-I', KERNEL_CLIENT, 'snippet', lang, link], { encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
        assert.equal(r.stdout, lang === 'python' ? pythonSnippet(link) : juliaSnippet(link), `${lang} ${link}`);
      }
    }
  });

  test('the attach line names only the attach file', () => {
    const py = attachLine('python', 'C:\\ext\\agents', 'C:\\logs\\attach-ab12.json');
    assert.equal(py, 'import sys; sys.path.append(r"C:\\ext\\agents\\python"); import varpane_agent; varpane_agent.attach(r"C:\\logs\\attach-ab12.json")');
    const jl = attachLine('julia', '/opt/ext/agents', '/tmp/logs/attach-ab12.json');
    assert.equal(jl, 'Base.invokelatest(include(raw"/opt/ext/agents/julia/attach.jl"), raw"/tmp/logs/attach-ab12.json")');
  });

  test('terminal language detection', () => {
    assert.equal(detectTerminalLanguage('Python', undefined, 'python -i'), 'python');
    assert.equal(detectTerminalLanguage('pwsh', undefined, '& C:/venv/Scripts/python.exe'), 'python');
    assert.equal(detectTerminalLanguage('pwsh', undefined, 'ipython'), 'ipython');
    assert.equal(detectTerminalLanguage('Julia REPL (v1.13.3)', 'C:\\julia\\bin\\julia.exe', undefined), 'julia');
    assert.equal(detectTerminalLanguage('pwsh', undefined, 'git status'), undefined);
    assert.equal(detectTerminalLanguage('bash', undefined, undefined), undefined);
  });
});

describe('attach file', () => {
  test('written 0600 with wx, read by its path; removed after the time to live, or on dispose', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-attach-'));
    const files = new AttachFiles(dir, 150);
    const f = files.write({ ipc: '\\\\.\\pipe\\x', token: 'secret' });
    assert.ok(path.basename(f).startsWith('attach-') && f.endsWith('.json'));
    assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { ipc: '\\\\.\\pipe\\x', token: 'secret' });
    if (process.platform !== 'win32') assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    await until(() => !fs.existsSync(f), 2000, 'removed after the time to live');
    assert.equal(files.consumed(f), false, 'removed by the time to live, not read by an agent');
    const g = files.write({ ipc: 'p', token: 't' });
    assert.equal(files.consumed(g), false);
    fs.unlinkSync(g); // the agent deleted it first
    assert.equal(files.consumed(g), true);
    assert.equal(files.remove(g), false);
    const h = files.write({ ipc: 'p', token: 't' });
    files.dispose();
    assert.equal(fs.existsSync(h), false);
    assert.deepEqual(files.pending, []);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
