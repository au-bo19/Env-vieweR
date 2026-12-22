// The VS Code part of the Jupyter bridge against a stand-in for vscode: renamed notebooks and folders.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentConnection } from '../../src/ipc/connection.ts';
import { JUPYTER_EXTENSION_ID } from '../../src/jupyter/jupyterApi.ts';
import { LinkState } from '../../src/sessions/links.ts';
import { SessionRegistry } from '../../src/sessions/registry.ts';
import { testLogger, until } from '../support/harness.ts';
import { fake, useFakeVscode } from '../support/vscode.ts';

useFakeVscode();
const { JupyterBridgeVscode } = await import('../../src/jupyter/bridgeVscode.ts');

const none = () => ({ dispose() {} });

test('a renamed notebook, and a renamed folder that contains notebooks, keep their sessions', async () => {
  const kernel = { language: 'python', status: 'idle', onDidChangeStatus: none, async *executeCode() {} };
  fake.extensions.set(JUPYTER_EXTENSION_ID, { kernels: { getKernel: async () => kernel } });
  const registry = new SessionRegistry({ logger: testLogger, graceMs: 300, autoRefresh: false });
  const jupyter = new JupyterBridgeVscode({ registry, links: new LinkState(), logger: testLogger, autoAttach: () => true });
  const connect = (id: string, link_id: string) => registry.add({
    sessionId: id, hello: { kind: 'kernel', language: 'python', label: id, link_id }, isClosed: true,
    onEvent: none, onUnresponsive: none, onResponsive: none, onClose: none,
  } as unknown as AgentConnection);
  try {
    const nb = 'file:///c%3A/w/old/sub/my%20a.ipynb';
    const sibling = 'file:///c%3A/w/old2/b.ipynb';
    for (const uri of [nb, sibling]) {
      fake.cellRan(uri);
      await until(() => jupyter.bridge.status(uri)?.injected === true, 1000, 'the injection');
    }
    const s = connect('a', nb);
    const t = connect('b', sibling);

    fake.renamed('file:///c%3A/w/old', 'file:///c%3A/w/new%20name');
    const moved = 'file:///c%3A/w/new%20name/sub/my%20a.ipynb';
    assert.equal(registry.byLink(moved), s);
    assert.equal(registry.byLink(nb), undefined);
    assert.equal(jupyter.bridge.status(moved)?.injected, true);
    assert.equal(jupyter.bridge.status(nb), undefined);
    assert.equal(registry.byLink(sibling), t, 'a folder whose name only starts with the same text');
    assert.equal(jupyter.bridge.status(sibling)?.injected, true);

    fake.renamed(moved, 'file:///c%3A/w/c.ipynb');
    assert.equal(registry.byLink('file:///c%3A/w/c.ipynb'), s);
    assert.equal(jupyter.bridge.status('file:///c%3A/w/c.ipynb')?.injected, true);
  } finally {
    fake.extensions.clear();
    jupyter.dispose();
    registry.dispose();
  }
});
