// The release build removes the development commands (scripts/package.mjs), so its texts must not name them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { REPO } from './support/harness.ts';

test('the release bundles do not name a development command', async () => {
  const list = /const DEV_COMMANDS = \[(.*?)\]/s.exec(fs.readFileSync(path.join(REPO, 'scripts/package.mjs'), 'utf8'))![1]!;
  const ids = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
  const commands: { command: string; title: string }[] = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).contributes.commands;
  const titles = commands.filter((c) => ids.includes(c.command)).map((c) => c.title);
  assert.equal(titles.length, ids.length);
  assert.ok(titles.includes('Start Mock Agent'));
  // The same options as esbuild.mjs --production.
  const common = { absWorkingDir: REPO, bundle: true, minify: true, write: false, logLevel: 'silent', charset: 'utf8' } as const;
  const out = await Promise.all([
    build({ ...common, platform: 'node', format: 'cjs', target: 'node20', entryPoints: ['src/extension.ts'], external: ['vscode'], define: { VARPANE_DEV: 'false' } }),
    build({ ...common, platform: 'browser', format: 'iife', target: 'es2022', entryPoints: ['webview/grid/main.ts', 'webview/variables/main.ts'], outdir: 'out' }),
  ]);
  for (const f of out.flatMap((r) => r.outputFiles)) {
    for (const text of [...titles, ...ids]) assert.ok(!f.text.includes(text), `${path.basename(f.path)} names ${text}`);
  }
});
