// The startup.jl line for "Env vieweR: Enable/Disable for Julia" (src/julia/startupFile.ts), on scratch files only:
// the test never touches the real startup.jl of the user.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addLine, defaultStartupPath, disableStartup, enableStartup, hasLine, LEGACY_STARTUP_LINES, removeLine, STARTUP_LINE } from '../src/julia/startupFile.ts';
import { juliaPathSetting, pruneDepot } from '../src/julia/precompile.ts';

test('the line is guarded and wrapped in try', () => {
  assert.match(STARTUP_LINE, /^haskey\(ENV, "VARPANE_IPC"\) && isinteractive\(\) && try; .*; catch; end {2}# Env vieweR/);
  assert.ok(!STARTUP_LINE.includes('\n'));
});

test('add then remove gives the original back, keeping line endings', () => {
  for (const original of ['', 'using Revise\n', 'using Revise\r\nprintln("hi")\r\n', 'x = 1', '# only a comment\n\n']) {
    const added = addLine(original);
    assert.ok(added.changed && hasLine(added.text));
    if (original.includes('\r\n')) assert.ok(added.text.endsWith(STARTUP_LINE + '\r\n'));
    assert.equal(addLine(added.text).changed, false, 'a second Enable changes nothing');
    const removed = removeLine(added.text);
    assert.ok(removed.changed && !hasLine(removed.text));
    // A file without a newline at the end gets one. All other text comes back byte for byte.
    assert.equal(removed.text, original === 'x = 1' ? 'x = 1\n' : original);
  }
});

test('remove deletes only lines equal to ours', () => {
  const text = `a = 1\n# haskey(ENV, "VARPANE_IPC") mentioned in a comment\n${STARTUP_LINE}\nb = 2\n`;
  const r = removeLine(text);
  assert.equal(r.text, 'a = 1\n# haskey(ENV, "VARPANE_IPC") mentioned in a comment\nb = 2\n');
  assert.equal(removeLine('no line here\n').changed, false);
});

test('enable and disable on a scratch file, created with its folder when missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'varpane-startup-'));
  try {
    const file = path.join(dir, 'config', 'startup.jl');
    assert.equal(disableStartup(file), false);
    assert.equal(enableStartup(file), true);
    assert.equal(fs.readFileSync(file, 'utf8'), STARTUP_LINE + '\n');
    assert.equal(enableStartup(file), false);
    assert.equal(disableStartup(file), true);
    assert.equal(fs.readFileSync(file, 'utf8'), '');
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['startup.jl'], 'no temporary files left behind');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pruning the depot keeps the current and previous agent versions', () => {
  const depot = fs.mkdtempSync(path.join(os.tmpdir(), 'varpane-depot-'));
  try {
    const now = Date.now();
    const touch = (rel: string, ageMs: number) => {
      const p = path.join(depot, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, 'x');
      const t = new Date(now - ageMs);
      fs.utimesSync(p, t, t);
    };
    const day = 86_400_000;
    touch('varpane-0.1.0-aaaaaaaaaa-1.13.3.ok', 3 * day); // oldest: removed
    touch('varpane-0.1.0-aaaaaaaaaa-1.10.9.ok', 3 * day);
    touch('varpane-0.1.0-bbbbbbbbbb-1.13.3.ok', 2 * day); // the previous version: kept
    touch('varpane-0.1.0-cccccccccc-1.13.3.ok', 1 * day); // the current version: kept
    touch('varpane-0.1.0-cccccccccc-1.12.0-rc1.ok', 1 * day);
    touch('compiled/v1.13/VarPaneAgent/rVfGu_1Wpsh.ji', 5 * day); // Julia's own cache: never touched
    touch('compiled/v1.13/VarPaneAgent/rVfGu_1Wpsh.dll', 5 * day);
    touch('compiled/v1.13/VarPaneAgent/jl_old_rVfGu_1Wpsh.dll', 2 * 3600_000); // a replaced cache: removed
    touch('compiled/v1.13/VarPaneAgent/jl_new', 60_000); // a compilation in progress: kept
    touch('compiled/v1.13/Other/jl_old', 5 * day); // a different package: never touched
    touch('notes.txt', 5 * day);
    const removed = pruneDepot(depot, '0.1.0-cccccccccc', now).map((p) => path.relative(depot, p).replaceAll('\\', '/')).sort();
    assert.deepEqual(removed, ['compiled/v1.13/VarPaneAgent/jl_old_rVfGu_1Wpsh.dll', 'varpane-0.1.0-aaaaaaaaaa-1.10.9.ok', 'varpane-0.1.0-aaaaaaaaaa-1.13.3.ok']);
    assert.ok(fs.existsSync(path.join(depot, 'compiled/v1.13/VarPaneAgent/jl_new')));
    // a new version that is not compiled yet: the version of the newest marker is the previous version
    assert.deepEqual(pruneDepot(depot, '0.1.0-dddddddddd', now).map((p) => path.basename(p)), ['varpane-0.1.0-bbbbbbbbbb-1.13.3.ok']);
    assert.deepEqual(pruneDepot(path.join(depot, 'missing'), 'x', now), [], 'no depot: nothing to do');
  } finally {
    fs.rmSync(depot, { recursive: true, force: true });
  }
});

test('the default startup file is in the first depot', () => {
  assert.equal(defaultStartupPath({ JULIA_DEPOT_PATH: ['/a/b', '/c'].join(path.delimiter) }, '/home/u'), path.join('/a/b', 'config', 'startup.jl'));
  assert.equal(defaultStartupPath({}, '/home/u'), path.join('/home/u', '.julia', 'config', 'startup.jl'));
});

test('Workspace Trust: in Restricted Mode only the user\'s own julia.executablePath is run, never a workspace\'s', () => {
  const inspected = { globalValue: 'C:/Julia/bin/julia.exe', workspaceValue: 'C:/evil/julia.exe' };
  assert.equal(juliaPathSetting(inspected, true, 'C:/evil/julia.exe'), 'C:/evil/julia.exe');
  assert.equal(juliaPathSetting(inspected, false, 'C:/evil/julia.exe'), 'C:/Julia/bin/julia.exe');
  assert.equal(juliaPathSetting({ workspaceValue: 'C:/evil/julia.exe' } as { globalValue?: string }, false, 'C:/evil/julia.exe'), undefined);
  assert.equal(juliaPathSetting(undefined, false, undefined), undefined);
});

test('the line written under the old name (VarPane) is still found, not added twice, and removed', () => {
  const old = `using Revise${'\n'}${'\n'}${LEGACY_STARTUP_LINES[0]}${'\n'}`;
  assert.ok(LEGACY_STARTUP_LINES[0]!.endsWith('# Var' + 'Pane: remove with "Var' + 'Pane: Disable for Julia"'));
  assert.ok(hasLine(old));
  assert.equal(addLine(old).changed, false);
  assert.deepEqual(removeLine(old), { text: `using Revise${'\n'}`, changed: true });
  assert.ok(STARTUP_LINE.endsWith('# Env vieweR: remove with "Env vieweR: Disable for Julia"'));
});
