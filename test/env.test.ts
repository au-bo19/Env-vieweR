// Environment injection and the sessions report.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyToCollection, applyToProcessEnv, budgetVars, buildAgentEnv, type EnvCollection } from '../src/env.ts';
import { formatSessions } from '../src/sessions/report.ts';
import type { Session } from '../src/sessions/registry.ts';

function fakeCollection() {
  const ops: string[] = [];
  const coll: EnvCollection = {
    persistent: true,
    description: undefined,
    replace: (k, v) => ops.push(`replace ${k}=${v}`),
    prepend: (k, v) => ops.push(`prepend ${k}=${v}`),
    clear: () => ops.push('clear'),
  };
  return { coll, ops };
}

function extensionRoot(withShim: boolean) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'varpane-env-'));
  if (withShim) {
    fs.mkdirSync(path.join(root, 'agents', 'python', 'bootstrap'), { recursive: true });
    fs.writeFileSync(path.join(root, 'agents', 'python', 'bootstrap', 'sitecustomize.py'), '');
  }
  return root;
}

describe('environment injection', () => {
  test('without the Python shim, PYTHONPATH is not touched', () => {
    const env = buildAgentEnv('PIPE', 'TOKEN', extensionRoot(false));
    assert.equal(env.pythonShimDir, undefined);
    const { coll, ops } = fakeCollection();
    applyToCollection(coll, env);
    assert.equal(coll.persistent, false);
    assert.deepEqual(ops, ['clear', 'replace VARPANE_IPC=PIPE', 'replace VARPANE_TOKEN=TOKEN', `replace VARPANE_AGENT_DIR=${env.vars.VARPANE_AGENT_DIR}`]);
  });

  test('with the shim, PYTHONPATH gets it first', () => {
    const root = extensionRoot(true);
    const env = buildAgentEnv('PIPE', 'TOKEN', root);
    const shim = path.join(root, 'agents', 'python', 'bootstrap');
    assert.equal(env.pythonShimDir, shim);
    const { coll, ops } = fakeCollection();
    applyToCollection(coll, env);
    assert.ok(ops.includes(`prepend PYTHONPATH=${shim}${path.delimiter}`));
  });

  test('process.env changes are undone exactly', () => {
    const env = buildAgentEnv('PIPE', 'TOKEN', extensionRoot(true));
    const target: NodeJS.ProcessEnv = { PYTHONPATH: 'user/path', VARPANE_TOKEN: 'older' };
    const undo = applyToProcessEnv(env, target);
    assert.equal(target.VARPANE_IPC, 'PIPE');
    assert.equal(target.PYTHONPATH, `${env.pythonShimDir}${path.delimiter}user/path`);
    undo();
    assert.deepEqual(target, { PYTHONPATH: 'user/path', VARPANE_TOKEN: 'older' });

    const empty: NodeJS.ProcessEnv = {};
    const undo2 = applyToProcessEnv(env, empty);
    assert.equal(empty.PYTHONPATH, env.pythonShimDir);
    undo2();
    assert.deepEqual(empty, {});
  });

  test('the budget settings are passed only when they differ from the default', () => {
    assert.deepEqual(budgetVars({}), {});
    assert.deepEqual(budgetVars({ memoryReserveMB: 0, slowOperationSeconds: 30 }), {});
    assert.deepEqual(budgetVars({ memoryReserveMB: 2048.4, slowOperationSeconds: 90 }), { VARPANE_MEMORY_RESERVE_MB: '2048', VARPANE_TOO_SLOW_S: '90' });
    assert.deepEqual(budgetVars({ memoryReserveMB: -5, slowOperationSeconds: Number.NaN }), {});
    const env = buildAgentEnv('PIPE', 'TOKEN', extensionRoot(false), undefined, undefined, { slowOperationSeconds: 5 });
    const { coll, ops } = fakeCollection();
    applyToCollection(coll, env);
    assert.ok(ops.includes('replace VARPANE_TOO_SLOW_S=5'));
    assert.ok(!ops.some((o) => o.includes('VARPANE_MEMORY_RESERVE_MB')));
  });
});

describe('sessions report', () => {
  test('lists sessions with state and variables', () => {
    const s = {
      id: 's-1', label: 'Julia REPL', state: 'busy', busyReason: 'unresponsive', generation: 4, varsGeneration: 3, varsDirty: true,
      lastExecAt: 1000, connectedAt: 0,
      hello: { language: 'julia', language_version: '1.13.3', kind: 'repl', frontend: 'vscode-julia', pid: 42 },
      vars: new Map([['df', { name: 'df', type_name: 'DataFrame', kind: 'table', summary: '30,000,000 × 12 DataFrame', size_bytes: 2_880_000_000, size_is_lower_bound: true }]]),
    } as unknown as Session;
    const text = formatSessions([s], 61_000);
    assert.match(text, /Julia REPL .*busy \(not answering\).*generation 4.*ran 1 min ago/);
    assert.match(text, /1 variable, listed at generation 3 \(out of date\)/);
    assert.match(text, /df\s+DataFrame\s+table\s+≥ 2\.7 GB\s+30,000,000 × 12 DataFrame/);
    assert.match(formatSessions([]), /No sessions/);
  });
});
