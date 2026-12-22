// The Julia commands against a stand-in for vscode. Does not run Julia.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ExtensionContext } from 'vscode';
import { until } from './support/harness.ts';
import { fake, useFakeVscode } from './support/vscode.ts';

useFakeVscode();
const { JuliaSupport } = await import('../src/julia/commands.ts');

test('a failure of the offer when a Julia REPL opens goes into the log, not into an unhandled rejection', async () => {
  const warnings: string[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  const subscriptions: { dispose(): unknown }[] = [];
  const log = { trace() {}, debug() {}, info() {}, warn: (m: string) => warnings.push(m), error() {} };
  const context = { subscriptions, globalState: { get: () => { throw new Error('the state is not available'); } } };
  try {
    new JuliaSupport(context as unknown as ExtensionContext, log, 'agents', 'depot').register();
    fake.terminalOpened('Julia REPL (v1.13.3)');
    await until(() => warnings.length + unhandled.length > 0, 1000, 'the failure');
    assert.deepEqual(unhandled, []);
    assert.match(warnings[0]!, /the state is not available/);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    for (const d of subscriptions) d.dispose();
  }
});
