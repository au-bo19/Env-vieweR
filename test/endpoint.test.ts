// The socket path and the token stay the same for a workspace after reloads, unless a different window already serves them.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseEndpoint, isServed } from '../src/ipc/endpoint.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { testLogger } from './support/harness.ts';

function stores() {
  const state = new Map<string, unknown>();
  const secrets = new Map<string, string>();
  return {
    state: { get: <T>(k: string) => state.get(k) as T | undefined, update: async (k: string, v: unknown) => { state.set(k, v); } },
    secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => { secrets.set(k, v); } },
    raw: { state, secrets },
  };
}

describe('IPC endpoint', () => {
  test('stable across activations of the same workspace', async () => {
    const s = stores();
    const a = await chooseEndpoint(s.state, s.secrets);
    const b = await chooseEndpoint(s.state, s.secrets);
    assert.ok(a.stable && b.stable);
    assert.equal(a.path, b.path);
    assert.equal(a.token, b.token);
    assert.match(a.token, /^[0-9a-f]{32}$/);
    const other = await chooseEndpoint(stores().state, stores().secrets);
    assert.notEqual(other.path, a.path, 'another workspace gets its own');
  });

  test('a path another window serves gives a fresh endpoint', async () => {
    const s = stores();
    const a = await chooseEndpoint(s.state, s.secrets);
    const srv = new IpcServer({ path: a.path, token: a.token, logger: testLogger, busyTimeoutMs: 250, extensionVersion: 'test' });
    await srv.listen();
    try {
      assert.ok(await isServed(a.path));
      const b = await chooseEndpoint(s.state, s.secrets);
      assert.ok(!b.stable);
      assert.notEqual(b.path, a.path);
    } finally {
      await srv.close();
    }
    assert.ok(!(await isServed(a.path)));
  });

  test('SecretStorage failing gives a fresh endpoint', async () => {
    const s = stores();
    const e = await chooseEndpoint(s.state, { get: async () => { throw new Error('no keyring'); }, store: async () => {} });
    assert.ok(!e.stable);
  });
});
