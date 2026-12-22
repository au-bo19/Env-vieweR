# Env vieweR development notes

This document tells how to build, test and package Env vieweR. For the design, refer to [DESIGN.md](DESIGN.md). For the wire protocol, refer to [protocol/README.md](../protocol/README.md).

## Requirements

- Node 22.18 or newer. Node runs the TypeScript tests and scripts directly, without a compile step.
- VS Code 1.95 or newer.
- For the Python tests: [uv](https://docs.astral.sh/uv/) and Python 3.9 to 3.14. The test script finds the interpreters through `uv python find`.
- For the Julia tests: Julia 1.10 or newer on `PATH`.

The tests do not write to `~/.julia`, to the Jupyter folders of the user or to the user profile of VS Code. They use scratch folders in `.cache/` and `.venvs/`. Git ignores these folders.

## Build and run

1. Install the dependencies: `npm install`.
2. Build: `npm run build` (or `npm run watch`). esbuild writes the extension and the three webview bundles to `dist/`.
3. Push F5 in VS Code to start the extension in a development window (`.vscode/launch.json`).

The development build has more commands: **Start Mock Agent**, **Control Mock Agent**, **Start Wide Mock Agent** and **Benchmark Page Round Trip**. The mock agent (`agents/mock/`) serves a 30-million-row table that a deterministic generator makes. Use it to test the grid without a real session.

## Tests

`npm test` runs all automatic tests (`scripts/test-all.mjs`):

1. The type check (`npm run typecheck`).
2. A check that the JSON Schema agrees with `protocol/types.ts` (`npm run schema:check`).
3. The build.
4. The precompilation of the Julia agent into the test depot.
5. The TypeScript tests (`npm run test:ts`). These include the protocol conformance tests against the mock agent, real Python REPLs, a real Julia REPL, ipykernel and IJulia.
6. The Python tests (`npm run test:py`) on each Python and each scratch venv that the script finds.
7. The Julia tests (`npm run test:jl`).

A full run takes approximately 9 minutes.

**Scratch environments**

- `npm run py:venvs` makes the Python venvs in `.venvs/` with uv: `py310-old` (pandas 2, polars 1, numpy 1, DuckDB 1), `py314-new` (pandas 3, polars 2, numpy 2, pyarrow, DuckDB 2), `py314-nopa` (DuckDB 2, no pyarrow), and the kernel venvs `py314-kernel` and `py39-kernel` (ipykernel).
- `npm run jl:env` makes the Julia environments in `.cache/julia-depot/environments/`: `varpane-test` (DataFrames, CategoricalArrays, PooledArrays, Tables, Arrow, TimeZones and more) and `varpane-kernel` (IJulia).

If an environment is not there, the tests that need it do not run.

**Real tables.** These runs use real tables of 30 million rows. They need a large quantity of RAM (approximately 7 GB for Python).

- `npm run conformance:py:real`: the session conformance cases with a pandas 3 table, then a polars 2 table.
- `npm run conformance:jl:real`: the same cases with a DataFrame.

**Fuzz tests.** `npm test` runs a short fuzz test with a fixed seed. `npm run fuzz -- --minutes N --target all|frames|hello|pages|mock|python|julia` runs a long fuzz test. The results go to `bench/results/`.

## Integration tests

`npm run integration` opens a real VS Code window with a temporary profile. It runs `src/integration.ts` in the extension host, and then the window closes. The results go to `bench/results/`. Keep the window visible while the tests run, because `requestAnimationFrame` stops when the window is covered.

| Command | What it does |
| --- | --- |
| `npm run integration` | The main checks: the mock agent, Python and Julia sessions, the grid, sorts and filters |
| `npm run integration -- --suite preview` | The previews of lazy queries, with real polars and DuckDB (some seconds) |
| `npm run integration -- --suite nb` | Notebooks and the Interactive Window, through copies of the installed Jupyter and Python extensions. The window takes the focus for the Jupyter access dialog |
| `npm run integration -- --suite soak --minutes N` | The soak test: all kinds of sessions at the same time, with random actions. `--seed N` repeats a run |
| `npm run integration -- --vsix <file>` | The main checks on an installed VSIX (`npm run package -- --test` makes it) |
| `npm run bench:grid` | The grid benchmark on the mock agent (approximately 15 minutes) |
| `npm run bench:py`, `npm run bench:jl` | The time from the open command to the first drawn rows, on Python and Julia tables of 30 million rows |
| `npm run bench:sort` | The time from a header click to the first sorted screen |

The Python checks use `.venvs/py314-new`, `bench/.venv`, or the Python in `VARPANE_INT_PYTHON`. To test with a different VS Code, set `VARPANE_INT_CODE` to its command line.

## Benchmarks

The benchmarks are in `bench/` and write their results to `bench/results/`.

| Command | What it measures |
| --- | --- |
| `npm run bench:rtt` | The page round trip through the real IPC server and the mock agent (`bench/rtt/rtt.ts`) |
| `npm run bench:agent` | The Python agent: `open_view` and the first page on tables of 30 million rows, the variable list, the cost of the shim, and the fault tests on each Python (`bench/python_agent.py`, `bench/python_shim.py`) |
| `npm run bench:jl:agent` | The Julia agent: the same measurements, and the startup time of a REPL (`bench/julia_agent.jl`, `bench/julia-startup.ts`) |

Other files in `bench/` make the tables for the integration tests (`frames.py`, `frames.jl`, `conformance_real.jl`) and hold the session part of the soak test (`soak.py`, `soak.jl`).

`scripts/try/` has two scripts that make a test table of 1 million rows. Use them to try the extension by hand in Python or Julia.

## Packages

`npm run package` makes the release VSIX (`scripts/package.mjs`):

1. It builds the release version (`node esbuild.mjs --production`), without the development commands and without source maps.
2. It copies the files that `.vscodeignore` permits to `.cache/package`. It writes a `package.json` without the development commands, scripts and devDependencies. It uses `docs/USER-GUIDE.md` as the README of the VSIX.
3. It runs `vsce package --no-dependencies`.

The user guide becomes the README of the VSIX. Thus it must not contain relative links.

`npm run package -- --test` makes a VSIX that keeps the development commands and the mock agent, for `npm run integration -- --vsix`.

## Change the protocol

Refer to "Changing the protocol" in [protocol/README.md](../protocol/README.md). A protocol change and all its implementations go into one commit.

## Repository layout

```
package.json  esbuild.mjs  tsconfig.json  tsconfig.webview.json
src/                     the extension host (TypeScript)
  extension.ts           activation, commands, settings
  env.ts                 the environment variables for sessions
  attach.ts              the Attach command; attachFile.ts: the single-use attach file
  agentLogs.ts           Show Agent Logs
  ipc/                   the socket server, the connection, the token and the stable endpoint
  sessions/              the session registry, labels, editor links, search
  jupyter/               the bridge to the Jupyter extension and the kernel snippets
  julia/                 the startup.jl line, the precompilation and the Julia commands
  views/                 the Variables pane, the table panel and the page relay
  dev/                   the integration checks, benchmarks and the soak driver (development builds only)
webview/
  variables/             the Variables pane
  grid/                  the table viewer; core/ has the modules without DOM access
  shared/                the messages between the extension and the webviews, and the error sentences
protocol/                the wire protocol: types, framing, pages, schema, conformance cases
agents/
  python/                the Python agent (varpane_agent), the startup shim (bootstrap/) and its tests
  julia/                 the Julia agent (VarPaneAgent), the loaders (bootstrap.jl, kernel.jl, attach.jl) and its tests
  mock/                  the mock agent in Node
test/                    the TypeScript tests, the test support code and the integration runner
scripts/                 the test, environment, fuzz and package scripts
bench/                   the benchmarks and the tables for the integration tests
docs/                    the documents
media/                   the icons
```

## Conventions

- TypeScript in strict mode. The extension has no dependencies at run time. The webview bundles stay below 300 KB in total.
- The Python agent uses only the standard library and supports Python 3.9 and newer. Its tests use `unittest`.
- The Julia agent uses only the standard library and supports Julia 1.10 and newer. Its tests use `Test`.
- Only a small number of modules import `vscode`: `extension.ts`, `attach.ts`, `integration.ts`, `julia/commands.ts`, `jupyter/bridgeVscode.ts`, `sessions/linksVscode.ts`, `views/tablePanel.ts` and `views/variablesView.ts`. Keep the logic in the other modules, so that Node tests can run it.
- Test the user interface on 30 million rows, not only on small tables.
- Each change to an agent must pass the fault-injection tests.
- Measure before you make code faster: use py-spy for Python, the Profile standard library for Julia, and the performance traces of DevTools for the webviews.
