// Bundles the extension, the mock agent and the two webviews (the table viewer and the Variables pane).
// Usage: node esbuild.mjs [--watch] [--production]
import * as esbuild from 'esbuild';
import fs from 'node:fs';

const watch = process.argv.includes('--watch');
const production = process.argv.includes('--production');
/** --dev-hooks: a production build that keeps VARPANE_DEV (the test VSIX: scripts/package.mjs --test). */
const devHooks = process.argv.includes('--dev-hooks');
/** The webview bundle must stay below 300 KB. */
const WEBVIEW_BUDGET = 300 * 1024;

/** @type {import('esbuild').BuildOptions} */
const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

/** @type {import('esbuild').BuildOptions} */
const webview = {
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  // A linked source map keeps grid.js small. The map loads only when DevTools opens.
  sourcemap: production ? false : 'linked',
  minify: production,
  logLevel: 'info',
  entryPoints: [
    { in: 'webview/grid/main.ts', out: 'grid' }, { in: 'webview/grid/grid.css', out: 'grid' },
    { in: 'webview/variables/main.ts', out: 'variables' }, { in: 'webview/variables/variables.css', out: 'variables' },
  ],
  outdir: 'dist/webview',
  metafile: true,
};

const builds = [
  // VARPANE_DEV: false in the release build. Thus the release build does not contain the mock and benchmark
  // commands and the integration suites (src/extension.ts).
  { ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', external: ['vscode'], define: { VARPANE_DEV: production && !devHooks ? 'false' : 'true' } },
  { ...common, entryPoints: ['agents/mock/main.ts'], outfile: 'dist/mock-agent.js' },
];

// The repository is "type": "module" (for the .ts tests and scripts). The bundles are CommonJS.
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/package.json', '{ "type": "commonjs" }\n');

/** All webview bundles together (the table viewer and the Variables pane) must stay below the budget. */
function checkBudget() {
  const files = ['grid.js', 'grid.css', 'variables.js', 'variables.css'];
  const sizes = files.map((f) => fs.statSync(`dist/webview/${f}`).size);
  const total = sizes.reduce((a, b) => a + b, 0);
  const msg = `webview bundles: ${files.map((f, i) => `${f} ${(sizes[i] / 1024).toFixed(1)} KB`).join(' + ')} = ${(total / 1024).toFixed(1)} KB (budget ${WEBVIEW_BUDGET / 1024} KB)`;
  if (total > WEBVIEW_BUDGET) {
    console.error(`FAIL ${msg}`);
    return false;
  }
  console.log(msg);
  return true;
}

if (watch) {
  for (const b of builds) await (await esbuild.context(b)).watch();
  await (await esbuild.context({ ...webview, plugins: [{ name: 'budget', setup(b) { b.onEnd(() => { checkBudget(); }); } }] })).watch();
} else {
  await Promise.all([...builds.map((b) => esbuild.build(b)), esbuild.build(webview)]);
  if (!checkBudget()) process.exit(1);
}
