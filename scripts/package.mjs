// npm run package: the release VSIX.
//   1. the release build: node esbuild.mjs --production (no mock agent or benchmark commands, no source maps);
//   2. a staged copy in .cache/package: the files that .vscodeignore lets through, and a release package.json
//      without the development commands, scripts and devDependencies (the package.json of the repository does not change);
//   3. vsce package --no-dependencies (the bundles contain all dependencies) into the root of the repository.
// The script shows the files in the VSIX and its size. Publication (vsce publish, ovsx publish) is a manual step.
// --test: the same package with the development commands and the integration suites (esbuild
// --dev-hooks) and with the mock agent, as .cache/package-test/<name>-<version>-test.vsix, for
// `node test/integration/run.mjs --vsix <file>` (the installed package must pass the integration suite).
// At the end, the script builds dist/ again for development.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const test = process.argv.includes('--test');
const stage = path.join(repo, '.cache', test ? 'package-test-stage' : 'package');
/** Registered only in development builds (src/extension.ts, VARPANE_DEV). */
const DEV_COMMANDS = ['envViewer.startMockAgent', 'envViewer.controlMockAgent', 'envViewer.startWideMockAgent', 'envViewer.benchRoundTrip'];

function run(cmd, args, cwd = repo) {
  console.log(`> ${cmd} ${args.join(' ')}`);
  // A .cmd file (vsce on Windows) needs a shell. Put quotes around all arguments for it.
  const shell = process.platform === 'win32' && /\.cmd$/i.test(cmd);
  const q = (x) => (shell ? `"${x}"` : x);
  const r = shell
    ? spawnSync([cmd, ...args].map(q).join(' '), { cwd, stdio: 'inherit', shell })
    : spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`FAIL: ${cmd} exited with ${r.status}`);
    process.exit(1);
  }
}

/** The manifest the VSIX carries. */
function releaseManifest(pkg) {
  const out = structuredClone(pkg);
  delete out.scripts;
  delete out.devDependencies;
  delete out.private;
  if (test) return out;
  out.contributes.commands = out.contributes.commands.filter((c) => !DEV_COMMANDS.includes(c.command));
  for (const list of Object.values(out.contributes.menus ?? {})) {
    for (let i = list.length - 1; i >= 0; i--) if (DEV_COMMANDS.includes(list[i].command)) list.splice(i, 1);
  }
  return out;
}

/** The lines of .vscodeignore, in order: a plain line removes a path, "!" adds it again. The last match wins. */
function included(rel, rules) {
  let keep = true;
  for (const r of rules) if (r.re.test(rel)) keep = r.keep;
  return keep;
}

function globRe(g) {
  let s = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      s += g[i + 2] === '/' ? '(?:.*/)?' : '.*';
      i += g[i + 2] === '/' ? 2 : 1;
    } else if (c === '*') s += '[^/]*';
    else if (c === '?') s += '[^/]';
    else s += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${s}$`);
}

{
  run(process.execPath, ['esbuild.mjs', '--production', ...(test ? ['--dev-hooks'] : [])]);
  const rules = fs.readFileSync(path.join(repo, '.vscodeignore'), 'utf8').split(/\r?\n/).map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#')).map((l) => ({ keep: l.startsWith('!'), re: globRe(l.replace(/^!/, '')) }));
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(repo, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (['node_modules', '.git', '.cache', '.venvs', 'bench', 'test', 'docs', 'scripts', 'protocol', 'src', 'webview', '__pycache__', 'tests'].includes(e.name) && !dir) continue;
        if (e.name === '__pycache__' || e.name === 'tests' || e.name === 'test') continue;
        walk(rel);
      } else if ((included(rel, rules) || (test && rel === 'dist/mock-agent.js')) && rel !== 'package.json') files.push(rel);
    }
  };
  walk('');
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(stage, f)), { recursive: true });
    fs.copyFileSync(path.join(repo, f), path.join(stage, f));
  }
  // The README.md of the repository is a short introduction with a link to docs/USER-GUIDE.md. Without a
  // repository URL, vsce cannot change a relative link and stops. Thus the VSIX uses the user guide as its
  // README. The user guide must not contain relative links.
  fs.copyFileSync(path.join(repo, 'docs', 'USER-GUIDE.md'), path.join(stage, 'README.md'));
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify(releaseManifest(pkg), null, 2) + '\n');
  fs.copyFileSync(path.join(repo, '.vscodeignore'), path.join(stage, '.vscodeignore'));
  if (test) fs.appendFileSync(path.join(stage, '.vscodeignore'), '!dist/mock-agent.js\n');
  const outDir = test ? path.join(repo, '.cache', 'package-test') : repo;
  fs.mkdirSync(outDir, { recursive: true });
  const vsix = path.join(outDir, `${pkg.name}-${pkg.version}${test ? '-test' : ''}.vsix`);
  const vsce = path.join(repo, 'node_modules', '.bin', process.platform === 'win32' ? 'vsce.cmd' : 'vsce');
  run(vsce, ['package', '--no-dependencies', '--out', vsix, ...(fs.existsSync(path.join(stage, 'LICENSE')) ? [] : ['--skip-license'])], stage);
  console.log(`staged ${files.length + 1} files; ${path.relative(repo, vsix)}: ${(fs.statSync(vsix).size / 1024).toFixed(0)} KB`);
  run(process.execPath, ['esbuild.mjs']); // build dist/ again for development
}
