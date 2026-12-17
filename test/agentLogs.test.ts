// "Show Agent Logs" in a remote window shows the logs newest first (src/agentLogs.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listLogs } from '../src/agentLogs.ts';

test('logs newest first, without rotated files or folders', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'varpane-logs-'));
  try {
    const now = Date.now();
    const put = (name: string, ageMs: number) => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, 'line\n');
      const t = new Date(now - ageMs);
      fs.utimesSync(p, t, t);
    };
    put('python-12.log', 5_000);
    put('julia-34.log', 1_000);
    put('julia-34.log.1', 500);
    put('Env vieweR.log', 3_000);
    fs.mkdirSync(path.join(dir, 'sub.log'));
    assert.deepEqual(listLogs(dir).map((l) => l.name), ['julia-34.log', 'Env vieweR.log', 'python-12.log']);
    assert.equal(listLogs(dir)[0]?.size, 5);
    assert.deepEqual(listLogs(path.join(dir, 'missing')), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
