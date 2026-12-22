# Env vieweR design

This document describes how Env vieweR operates. It is for persons who read or change the code. For the use of the extension, refer to [the user guide](USER-GUIDE.md). For the build and the tests, refer to [the development notes](DEVELOPMENT.md).

The internal name of the project is VarPane. The code keeps this name in the agent modules (`varpane_agent`, `VarPaneAgent`), in the environment variables (`VARPANE_*`) and in the socket names. All text that a user sees uses the name Env vieweR.

## Goals

Env vieweR is a VS Code extension. It shows the live variables of Julia and Python sessions in the side bar, as the Environment pane of RStudio does. It opens tables in a fast grid that can sort and filter. A large table must open, scroll, sort and filter. These operations must not stop or crash the session that holds the table.

**Supported sessions**

- The Julia REPL that the Julia extension starts, with typed input and with Shift+Enter evaluation.
- A plain `julia` REPL in a terminal.
- A Python REPL in a VS Code terminal (`python`, `ipython`).
- The Native REPL of the Python extension.
- Jupyter kernels for Python and Julia, in notebooks and in the Interactive Window.
- More than one session at the same time, with automatic discovery, follow mode and a search across sessions.

**Not supported**

- R. The architecture lets a later version add R without changes to the extension. Refer to [Other languages](#other-languages).
- Changes to data. The extension and the agents can only read.
- Remote Jupyter servers on a different machine. Spark and Dask clusters.
- Sorts of tables that are larger than the RAM. The agent refuses them with a clear message.

## Performance targets

The reference machine is a laptop with 8 cores, 16 to 32 GB of RAM and an SSD. The reference table has 30 million rows and 20 columns of mixed types.

The "Measured" column gives the results on Windows 11 with 16 logical CPUs and 31 GB of RAM.

| Operation | Target | Measured: Python | Measured: Julia |
| --- | --- | --- | --- |
| Hook cost for each user command | < 0.1 ms | 0.0002 ms | 0.00003 ms |
| Variable list, 1,000 variables, in the agent | < 20 ms | 3.7 ms | 2.5 ms |
| Open a table until the first rows show | < 200 ms | 36 to 49 ms | 37 to 46 ms |
| `open_view` and the first page (256 × 20), in the agent | < 10 ms | 1.3 ms | 0.38 ms |
| Page round trip (100 × 30, mock agent, extension host) | < 30 ms | 0.61 ms at p95 | (same) |
| Scroll speed | 60 frames per second | No missed frame at 60 frames per second (mock agent, 30M rows) | (same) |
| Numeric filter | < 150 ms | 23 to 24 ms | 30 ms |
| Text "contains" filter | < 1.5 s | 0.51 to 0.63 s | 0.19 s |
| Numeric sort until the first screen shows | < 400 ms | 80 to 85 ms | 59 ms |
| Full numeric sort | < 2 s with threads, < 4 s with one thread | 0.83 s, 2.4 s with one thread | 0.26 s, 2.2 s with one thread |
| Full string sort | < 6 s | 1.3 to 3.4 s | 0.61 s |
| Memory for each sorted or filtered view | ≤ 4 bytes per row while open. ≤ 16 bytes per row during a sort (≤ 20 for strings) | 4.0 bytes per row while open. 6.7 to 19.2 bytes per row during a sort | 4.0 bytes per row while open. 16.0 bytes per row during a sort |
| Memory of a webview | < 150 MB for all table sizes | 103 MB maximum in a 7-hour soak test | (same) |
| Agent import time | < 50 ms (Python), < 300 ms (Julia, precompiled) | 24 to 39 ms | 144 ms |

The first sort in a session is slower. It first sorts a sample of 1 million rows to calibrate the time model, and it starts the thread pool. This adds approximately 0.4 to 0.6 s.

If an operation cannot stay in its memory budget, the agent refuses it or does less work, and it shows a clear message. An operation must not cause the operating system to stop the session because of insufficient memory.

## Architecture

Data stays in the session that holds it. A small agent in each session does all the heavy work. VS Code gets one screen of rows at a time.

The agents connect to a socket of the extension. The extension sends pages of limited size to the webviews. It does not hold a full table at any time.

**Components**

1. **Extension host** (TypeScript, Node). It holds the session registry, the IPC server, and the bridges to Jupyter and to the terminals. It sends messages between the agents and the webviews.
2. **Variables pane.** A WebviewView in the side bar, as the Environment pane of RStudio.
3. **Table viewer.** One WebviewPanel for each open table (an editor tab, as `View()` in RStudio). A canvas grid draws the table.
4. **Agents.** `varpane_agent` (Python, standard library only) and `VarPaneAgent.jl` (Julia, standard library only). Each agent runs in the process of the user session.
5. **Transport.** A local socket that the extension owns. An agent connects to it when its session starts. Thus the extension does not have to search for sessions.

**Principles**

- The extension holds only a cache of pages with a fixed maximum size. Row data is only in the session.
- All languages use one protocol. To add a language, write one more agent.
- The extension runs on the same machine as the sessions (`extensionKind: ["workspace"]`). Thus Remote-SSH, WSL and Dev Containers can operate. The webviews draw on the local machine and get the messages through VS Code.
- The protocol is the only contract between the extension and the agents. The webviews contain no code that is specific to a language.

## Wire protocol

All languages use one protocol with a version number. JSON headers carry the control data. Raw binary payloads carry the cell data. The transport is a local stream socket: a Unix domain socket on Linux and macOS, and a named pipe on Windows. The extension listens and the agents connect.

`protocol/types.ts` and [protocol/README.md](../protocol/README.md) are the full specification. If this section and those files are different, those files are correct.

**Frames** (little-endian):

```
u32 frame_len | u32 header_len | header (UTF-8 JSON) | payload (binary, optional)
```

The header contains `type` (request, response or event), `id`, `method`, and `params`, `result` or `error`. Cell data does not go through JSON or base64.

**Handshake.** The first frame of an agent is `hello`. It contains the protocol version, the token, the language, the session kind (`repl`, `native_repl` or `kernel`), a label, the process ID and the capabilities of the agent. `ppid` links a session to its terminal. `link_id` links a kernel to its notebook. The extension replies with `welcome {session_id, protocol}`. If the token is incorrect, the extension closes the socket and sends nothing. If the extension does not support the protocol version, it sends `reject {supported}` and closes the socket.

**Requests (from the extension to the agent)**

| Method | Parameters | Result |
| --- | --- | --- |
| `list_variables` | `since_generation?` | `generation`, `busy`, the changed `vars`, the `removed` names |
| `get_children` | `path`, `offset`, `limit` | `items`, `total` |
| `get_value_preview` | `path`, `max_chars` | `text`, `truncated` |
| `open_view` | `path` | `view_id`, `nrows`, `ncols`, `schema` |
| `get_page` | `view_id`, `row_start`, `row_count`, `columns`, `dicts_known?` | A page header and a binary payload |
| `set_sort` | `view_id`, `keys: [{col, desc, nulls_last}]` | `nrows`, and `progress` events |
| `set_filter` | `view_id`, `filters`, `search?` | `nrows_visible`, `nrows_total` |
| `column_profile` | `view_id`, `col`, `kind: range \| levels` | A profile, or `TOO_SLOW` |
| `get_cell` | `view_id`, `row`, `col`, `max_bytes` | The full text of one cell |
| `estimate_size` | `path` | The deep size in bytes (only on request, and it can be cancelled) |
| `close_view` | `view_id` | Nothing |
| `cancel` | `id` | Nothing |

**Events (from the agent to the extension):** `busy`, `idle {generation, exec_count}`, `vars_dirty`, `view_stale {view_id, reason}`, `progress {id, done, total, phase}` and `bye`.

**Paths** are lists of accessors, for example `[{"name": "df"}, {"key": "a"}, {"index": 3}, {"attr": "x"}]`. A path is not code. The agents have no eval operation. They do not execute a string that they get through the protocol.

**VarInfo** (one variable): `name`, `path`, `type_name`, `kind` (table, array, scalar, string, collection, function, module, lazy, other), `summary` (200 characters or less), `shape?`, `size_bytes?` (only when it is fast to get), `size_is_lower_bound`, `has_children` and `viewable`.

**ColumnInfo** (one column): `name`, `logical_type`, `nullable`, `sortable` and `filterable`. The logical types are int8 to int64, uint8 to uint64, float32, float64, bool, string, categorical, date, time, datetime (with a unit and a time zone), duration, decimal and object. A column can also have `type_name` (the native type) and `role: "index"` (a pandas index level, shown as a leading column).

**Binary pages.** The page format is columnar. It is similar to Arrow, but smaller.

- The page header gives the location of each column in the payload.
- Numbers and booleans are raw little-endian values. The webview reads them as typed arrays and does not copy them. An int64 column becomes a `BigInt64Array`.
- Strings are int32 offsets followed by UTF-8 bytes. The agent cuts each cell at 512 bytes and sets a flag for the cut cells.
- Missing values use one validity bit for each row. A column without missing values has no validity bits.
- Datetimes are int64 values. The header gives the unit and the time zone. The webview formats them.
- Categoricals are int32 codes with a `dict_version`. The client sends the dictionary versions that it has in `dicts_known`. The agent includes a dictionary only when the client does not have it. Thus the agents keep no state for each client. A column with more than 10,000 levels goes as strings.
- `row_ids` are the original row numbers (int32 or int64) of a sorted or filtered view. The grid shows them as RStudio shows row names.
- All other types go as formatted strings that the agent cuts to a maximum length.

**Errors** have the form `{code, message, detail}`. The codes are:

- `TOO_LARGE {needed_bytes, available_bytes}`
- `TOO_SLOW {estimated_ms}`
- `BUSY`, `CANCELLED`, `STALE`, `NOT_FOUND`, `UNSUPPORTED`
- `BAD_REQUEST` (incorrect parameters)
- `INTERNAL`

No agent sends `DISCONNECTED`. The extension uses it to fail the pending requests when a socket closes. The user interface shows each error as a sentence (`webview/shared/errorText.ts`). For `INTERNAL`, and for a `BAD_REQUEST` that the extension did not expect, the message has a **Show Agent Logs** link.

**Versions.** `protocol` is an integer. The extension supports the current version and the version before it. The `capabilities` list gives the optional functions of an agent (for example `filter.regex`). All agents must pass the shared conformance tests. If the version of an agent is different from the version of the extension, the extension shows a notification one time for each agent process.

## Sessions

Each session tells the extension that it exists. Thus the extension does not have to find sessions. The difficult part is to load the agent in each session without work for the user.

### Where an agent connects

- When the extension starts, it opens its socket. It sets `VARPANE_IPC` (the socket path), `VARPANE_TOKEN`, `VARPANE_AGENT_DIR` and `VARPANE_LOG_DIR` through `context.environmentVariableCollection`. New terminals get these variables. VS Code marks old terminals as terminals that need a restart.
- The socket path and the token stay the same for a workspace (`src/ipc/endpoint.ts`). `workspaceState` keeps the path ID, and `SecretStorage` keeps the token. A terminal REPL continues to run when the window reloads. Its agent then connects again to the reloaded window, with backoff. A second window on the same folder gets a new random path and token. The same occurs when `SecretStorage` fails. Refer to [SECURITY.md](SECURITY.md).
- Jupyter kernels get the same values from the environment of the extension host.

### How the agent loads

| Session | How the agent loads |
| --- | --- |
| Julia REPL from the Julia extension | The command **Enable for Julia** adds one line to `~/.julia/config/startup.jl` after the user agrees. The line does nothing if `VARPANE_IPC` is not set. The global `startup.jl` runs before the startup file of the Julia extension. |
| Python REPL in a terminal | A `sitecustomize.py` shim is the first item on `PYTHONPATH`, through the environment collection. The shim first runs the real `sitecustomize` that it hides. Then it wraps `sys.__interactivehook__`, so that the agent loads only in interactive sessions. `site.main()` sets this hook before it runs `sitecustomize`, so the wrap is possible. IPython does not call this hook. Thus, only when the command line starts IPython (`ipython`, `python -m IPython`), the shim waits for the import of `IPython.terminal.ipapp` and starts the agent immediately before the first prompt. Programs that import or embed IPython do not load the agent. The shim does not use `PYTHONSTARTUP`, because the Python extension sets this variable for its shell integration and replaces values of the user. |
| Native REPL of the Python extension | The Native REPL is a child process of the extension host (`python_files/python_server.py`), not a terminal. The Python extension starts it without an `env` argument. Thus the extension sets `VARPANE_*` and the `PYTHONPATH` of the shim in `process.env` of the extension host when it starts. The shim identifies the server by `sys.argv[0]` and wraps `__main__.execute`. The namespace is `__main__.USER_GLOBALS`. The pane does not show the functions that the server puts there (`input`). The agent knows them by their globals, which are the globals of the server module. The setting `envViewer.nativeRepl.injectProcessEnv` controls this. **Attach** is the alternative. |
| Jupyter kernels (Python, Julia) in notebooks and the Interactive Window | The extension uses the Jupyter extension API. When a kernel starts or restarts, the extension runs a short snippet with `executeCode`. The Jupyter extension asks the user one time to give access to Env vieweR. |
| All other sessions (for example a Julia that the user started by hand) | The **Attach** command sends one line to the terminal (`terminal.sendText`) or to the kernel. The line gives the path of a single-use file that contains the connection data. |

### Session registry

- Each record contains the ID, the language, the kind, the label, the process ID, the working directory, the state (idle, busy or disconnected), `last_exec_at`, `generation` and the cached variable list.
- Labels are, for example, "Julia REPL", "analysis.ipynb · Python 3.12", "Interactive · scratch.py" and "Python terminal 2".
- Each VS Code window has its own socket. A session belongs to the window whose environment it got.
- **The busy rule.** An agent can be unable to reply while user code runs. A Julia agent is an example: during user code that does not yield, Julia does not run the libuv tasks that serve the socket. Thus, if no frame comes within 250 ms of a request, the extension shows the session as busy (`envViewer.busyTimeoutMs`). For a job (a sort, a filter, a profile or a size estimate), the limit is 250 ms more, because the first `progress` event of a job comes 250 ms after its start. When the agent sends frames again, the session goes back to its state from before the silence. Thus a slow agent does not stay busy: an `idle` event comes only after user code. The request stays open, and a late reply is still used. Only a closed socket ends a connection.

### Follow mode

- The pane shows the session that most recently completed code.
- When the active editor is a notebook, the kernel of that notebook has priority.
- The pin keeps the selected session until the user removes the pin.
- Editor links: a notebook links to its kernel by URI, and the Interactive Window links to its kernel. A `.jl` file links to the Julia REPL. A `.py` file links to the terminal that last got Shift+Enter. The extension tracks this terminal through the shell integration events of VS Code.
- When a kernel restarts, follow mode waits up to 10 s for the new kernel before it shows a different session.

### Search across sessions

The search uses the cached variable lists in the extension. It does not send requests to the agents. Each result shows the name, the type, the shape and the session. Enter changes to that session and shows the variable. The search finds only top-level variables.

### Lifecycle

- When a socket closes, the session shows in gray for 30 s (`envViewer.disconnectedGraceSeconds`). Then the session goes away.
- When a kernel restarts, it keeps its label and gets a new session ID. Open table tabs show "Session restarted" and a **Reopen** button.
- When the extension reloads, the agents connect again with backoff. The agents remove all their views. The extension opens views again when the user asks for them.

## Python agent

The Python agent (`agents/python/varpane_agent/`) uses only the standard library. The VSIX contains it. The bootstrap adds its folder to `sys.path`. Thus nothing is installed in the environments of the user.

The agent supports Python 3.9 and newer, pandas 2 and 3, polars 1 and 2, numpy 1.24 and newer, and pyarrow. In free-threaded Python builds (3.13t, 3.14t), the agent stays inactive. The agent reads objects while user code runs only when the GIL protects them, and free-threaded builds have no GIL.

**Transport.** On Windows, the agent opens the named pipe in overlapped mode through `_winapi`. With `open(path, "r+b")`, a thread that waits in `read()` blocks all `write()` calls on the same handle until data comes. In other systems, the agent uses a Unix socket.

**Threads and idle detection**

- A reader thread and a worker thread own the socket and the requests. They read user objects only while the session is idle. Long jobs use snapshots.
- These are the idle signals, from the best to the worst:
  1. IPython kernels: the `pre_run_cell` and `post_run_cell` events.
  2. The basic REPL: the agent replaces `sys.ps1` with a `str` subclass. Each time the REPL draws the prompt, `__str__` marks the session as idle and increases the generation. Then it returns the prompt that was there before. The replacement must be a `str` subclass, because the new REPL uses the prompt as a string. It must chain to a ps1 object that is already there, because the shell integration of the Python extension also changes the prompt.
  3. The new REPL (`_pyrepl`, Python 3.13 and newer): this REPL calls `str(sys.ps1)` each time it draws a key. Thus the agent wraps `_pyrepl.simple_interact.multiline_input`. When the REPL calls the function, the session is idle. When the function returns, the session is busy.
  4. The Native REPL: the agent wraps `__main__.execute` of `python_server.py`. The server can start the first execution before the wrap. The agent then finds this execution in the frames of the main thread, and marks the session as idle when it ends.
  5. A safety check before each read: the agent looks at the frames of the main thread in `sys._current_frames()`. A frame whose file name starts with `<stdin`, `<python-input` or `<string>` shows that user code runs. The request then gets `BUSY`. This check also operates during C calls that release the GIL.
- The basic REPL has no busy signal. The pane shows the session as busy when a request gets `BUSY`.

**Variable list**

- The namespace is `__main__.__dict__` in a REPL, and `get_ipython().user_ns` in a kernel.
- The list does not show names that start with `_`, or the IPython history (`In`, `Out`, `_i*`). Functions, classes and modules go into a group at the bottom of the pane.
- The agent does only O(1) work for each variable: the type name, the shape of known types, `nbytes` for numpy arrays and numeric pandas columns, and `memory_usage(deep=False)`.
- Differences: the agent keeps `{name: (id(obj), type, shape_key)}` from the last list and sends only the changed entries. `shape_key` finds tables whose shape changed in place.
- The agent does not import a data library. An adapter becomes active only if its library is already in `sys.modules`.
- A filter on warnings stops warnings from the modules of the agent. Thus a warning from a job does not show in the cell of the user.

**Table adapters**

| Type | Page | Fast sort and filter |
| --- | --- | --- |
| pandas DataFrame, Series | `iloc` slice or `take(indices)` | numpy for numeric columns. `pyarrow.compute` for strings with Arrow storage (the default `str` type of pandas 3 when pyarrow is installed) |
| polars DataFrame, Series | `slice`, `gather` | Multithreaded `arg_sort` and `filter` of polars |
| pyarrow Table, RecordBatch | `slice`, `take` | `pyarrow.compute` |
| numpy ndarray (1-D, 2-D) | Direct index | numpy |
| polars LazyFrame, DuckDB 2 relation | A preview of the first rows, only when the user asks for it (refer to "Previews of lazy queries") | On the rows of the preview |
| DuckDB 1 relation, Ibis, Dask, Spark | The agent does not evaluate them | None |

The pandas adapter handles nullable integer types, categoricals, datetimes with time zones, `ArrowDtype` columns and the two storage types of `str`. Columns of `object` strings are the slow case. When pyarrow is available, the engine converts such a key column to Arrow one time for each view. This conversion has a budget check. The view keeps the result until the column gets a different array.

**Previews of lazy queries** (`engine/lazy.py`)

- `open_view` with `preview` runs the query for its first 1,000 rows on a helper thread. The view holds the small result, and a weak reference to the lazy object to find that the variable changed.
- Each library has a provider: `engine/lazy_polars.py` and `engine/lazy_duckdb.py`. `engine/lazy.py` tells the functions of a provider.
- After each preview, the extension asks for the quick estimate of the size. The agent does it only when it is local, cheap and has a time limit. For all other queries, only the user can start the count.

polars:

- The agent uses `collect()`, not `collect(background=True)`. If the handle of a background query goes away before the query ends, polars panics on a thread of its pool and stops the process of the user. polars also does not reliably stop a cancelled query. Thus, after a cancel, the agent discards the late result.
- `estimate_collect` gives the size of the full result: the number of rows, multiplied by the bytes for each row. The unit is that of `estimated_size()`, which the Size column uses for a collected table.
  - Rows come from the metadata of the source when the plan drops no rows. If not, the agent counts the batches of `collect_batches`. polars makes batches only while the agent takes them, so this count really stops, and it pauses while user code runs.
  - The width of columns with a fixed width comes from the preview. The same pass adds the real lengths of strings and of lists of numbers.
- The quick estimate has a limit of 2 s. The agent does it only when it knows each line of the plan that `explain()` prints: scans, filters, projections and expressions that operate row by row. For all other plans (sorts, joins, group-bys, Python functions), and for remote files, only the user can start the count.

DuckDB 2:

- A relation runs on the connection of the user: only that connection has its temporary tables, its registered Python objects and its uncommitted changes.
- DuckDB refuses other work on the connection while a query runs. Thus the busy event of the session first stops the queries of the agent, and waits for this for 200 ms at most. The wait occurs only when such a query runs. The basic REPL has no busy event, so the agent finds the command some milliseconds later.
- `interrupt()` of the connection stops a query in some milliseconds, except in a Python function. An interrupt before the start of the query has no effect, so the agent sends it again until the query stops.
- The agent refuses a preview when the connection has an unfinished result, or an open transaction. A query that fails or stops aborts the transaction of the user. Two statements with the same `txid_current()` show an open transaction.
- The agent refuses a preview when a source can be an Arrow stream, which DuckDB can read only one time. The plan shows 1 row for a source with an unknown length. The agent then accepts only variables of known types that DuckDB can read again.
- The first rows come as Python values, and dates and times as integers. The agent holds them in its own small table (`adapters/rows_.py`), so a preview needs no pandas, polars or pyarrow.
- The estimate is one query that counts the rows and adds up the lengths of the text. The quick estimate has a limit of 0.5 s. The agent does it only for a plan with scans, filters and projections, without remote extensions, and when the session registered no Python functions in DuckDB. A plan can show only the alias of the result of a function, so the agent looks for the functions in the catalog.
- DuckDB 1 has no previews: a second query silently cuts an unfinished result of the connection after 2,048 rows. A relation of DuckDB 1 does not give its connection, so the agent cannot examine it. The list also marks these relations as `previewable`, so that a double-click opens a tab that tells the reason. The agent does not touch the relation.

**Views**

- A view holds its table through a weak reference: a top-level variable, or a table in a container (an entry of a dict, list, vector or tuple, or a field of an object). Thus, when the user deletes or replaces a 30-million-row frame, the session can free it while its tab is open. Python frees it immediately, Julia at the next garbage collection. An immutable Julia value (for example a `NamedTuple` of vectors) permits no weak reference, so its view keeps it.
- A table in a container gives `data_changed` when its path gives a different table, and `removed` when its path gives no table. If the user deletes an entry of a dict before it, a table whose key is not a JSON scalar gets a new position. This is not a change.
- A column that the user opened from the pane is a new object each time. In Julia, this also applies to the elements of arrays other than `Array` and its usual views. Its view holds it through a strong reference and compares a shape key.
- polars `Categorical` columns go as text in each page, because polars 1 keeps categories in a global pool and polars 2 removed `get_categories`. `Enum` columns use `dict32` with their fixed categories.
- If a different thread changes a table while the agent makes a page, the request gets `STALE`, not `INTERNAL`.

## Julia agent

The Julia agent (`agents/julia/VarPaneAgent/`) is a package that uses only the standard library. It has its own small JSON reader and writer. A package that loads into each session must not change the package versions in the project of the user. Thus the agent finds table packages when it runs. It does not declare them as dependencies.

The agent supports Julia 1.10 and newer.

**Load and compile time**

- The VSIX contains the package and its own environment. The `startup.jl` line includes `agents/julia/bootstrap.jl` only when `VARPANE_IPC` is set and the session is interactive.
- The extension precompiles the package in the background into its own depot (`VARPANE_JULIA_DEPOT`), not into `~/.julia`. It does this after the installation and after **Enable for Julia**, for each Julia version that it finds. It also removes old copies. Thus the first REPL has no compile delay. Without the startup line, the precompilation occurs on demand, before **Attach** types the Julia attach line and before the Jupyter bridge injects into an IJulia kernel (`JuliaSupport.ensurePrecompiled`). A Julia version whose precompilation failed is not tried again in the same session.
- `bootstrap.jl` loads the agent only when the depot of Env vieweR has a precompiled copy. Then it puts `LOAD_PATH` and `DEPOT_PATH` back to their values before. It defines nothing in `Main`.
- `load.jl` contains the code that `bootstrap.jl`, `kernel.jl` (IJulia kernels) and `attach.jl` (Attach) share.
- The package has `precompile` statements for the important paths: the variable list, and the page encoding for the usual column types.
- The warm-up (`Warmup.jl`) compiles the DataFrame paths on a `:default` thread after DataFrames loads. It runs in small parts, and only after the session was quiet for 1 s. The sort part runs only after the user opens a table.

**Tasks, threads and idle detection**

- The socket task runs on the `:default` thread pool when that pool has threads and the REPL is on the interactive thread. In other conditions, it runs as an `@async` task.
- The worker runs on the thread of the REPL. It runs cooperatively, so it cannot race with code of the REPL.
- While user code runs and does not yield, Julia does not run the libuv work (timers and sockets) when there is one `:default` thread. With more threads, it runs this work only sometimes. Thus the Julia agent cannot always reply while user code runs. The busy rule of the extension (250 ms) covers this.
- These are the idle signals:
  1. The REPL of the Julia extension, typed input and Shift+Enter: both run on `VSCodeServer.EVAL_BACKEND_TASK`. `VSCodeServer.IS_BACKEND_WORKING[]` is true exactly while user code runs. VSCodeServer loads after `startup.jl`, so the agent finds it later in `Base.loaded_modules`. The agent reads this flag only while the session is busy.
  2. A plain `julia` REPL: a function in `Base.active_repl_backend.ast_transforms` marks the session as busy before each evaluation. A hook on the prompt marks the session as idle after the evaluation.
  3. IJulia kernels: `IJulia.push_preexecute_hook`, `IJulia.push_postexecute_hook` and the post-error hook.
- The agent reads live user data only while the session is idle.
- Commands in the Pkg prompt (`]`) and in a `TERM=dumb` session give no busy or idle signal.

**Variable list**

- The agent uses `names(Main; all = true)` and hides generated names that contain `#`. Only `Main` is listed.
- The agent does only O(1) work: `typeof`, `size`, `length` for arrays, and `sizeof` for arrays of bits types. It does not use `Base.summarysize`, because that function walks the full object. `estimate_size` uses a walk with a limit on the worker.
- The agent writes the summaries with its own formatter, which has a size limit. It does not use the `show` method of the value.

**Value previews.** `get_value_preview` of an unknown type runs the `show` method of the user on a `:default` thread.

- The output has a size limit. If the result comes later than 20 ms, the agent discards it.
- If this fails, the agent makes the preview from the fields of the value (`getfield`).
- `CONFIG.user_show = false` stops the use of user `show` methods.
- A `show` method that loops without a write has no GC safepoint. The next garbage collection then stops all threads until the loop ends, which includes the REPL thread. The agent blocks such a type after one second.
- The limit is a size limit only, not a time limit. A tested time limit inside the writes crashed the process after a looping `show` stopped the garbage collector.

**Table adapters**

- The agent finds `DataFrames`, `Tables`, `Arrow`, `CategoricalArrays` and `PooledArrays` in `Base.loaded_modules`. It calls them through `Base.invokelatest`.
- DataFrame: the columns are plain vectors. The agent reads them and does not copy them. A page is an index into each visible column.
- All Tables.jl sources with column access: `Tables.columns`, `Tables.columnnames` and `Tables.getcolumn`.
- `AbstractMatrix`, `AbstractVector` and a `NamedTuple` of vectors: the agent handles them directly.
- `CategoricalArray` and `PooledArray`: the agent uses the integer codes and the pool directly. Levels are immediately available, and a sort by codes is fast.
- The agent does not iterate generators and `Iterators.*` objects.

## Sort, filter and search engine

A view is a list of row numbers over a table that does not change. Sorts and filters do not copy the table and do not change user data. Thus their memory cost is small, and the engine knows it before it starts.

The engine is in `agents/python/varpane_agent/engine/` and in `Engine.jl`, `Jobs.jl` and `Memory.jl` of the Julia agent. `protocol/conformance/session/reference-engine.ts` defines the expected results. The mock agent (`agents/mock/engine.ts`) implements the same rules.

**Order.** All agents use the same order:

- Values go in ascending order. `desc` reverses only the values. Ties keep their row order in the two directions.
- NaN comes after all numbers. Missing values come after NaN (`nulls_last`). With `nulls_last: false`, missing values come first, then NaN.
- -0.0 is equal to 0.0. Strings sort by their UTF-8 bytes (code points). false comes before true. Categoricals sort by code.
- With more than one key, the order is lexicographic. The next key refines each run of ties of a key.

**View state** (one for each open table tab, in the agent)

- `base`: the table and a fingerprint (object identity, row count, column count, column identities).
- `perm`: the sort order, as Int32 when the table has fewer than 2^31 rows. Else Int64. An unsorted view has no `perm`.
- `idx`: the filtered row numbers as Int32, in the order of `perm`. Thus a new filter does not cause a new sort.
- A page is `visible[row_start : row_start + count]`, taken from each visible column.
- The cost is 4 bytes per row for each index array. Thus a sorted view of 30 million rows uses 120 MB.
- `view_version` increases each time the visible rows change. The agent takes the next version at the moment of the change, not at the start of a job, so versions never go down. Each page carries the version of its rows. The grid discards tiles of an earlier version.

**Cost model and budgets.** The engine does a check before each operation that touches all rows.

- Bytes: a sort needs a snapshot of the key (8 bytes per row for numbers or object pointers), a temporary 8-byte permutation and the final 4-byte permutation. A filter needs a 1-byte mask and a 4-byte index. In Julia, a sort needs 12 bytes per row and a snapshot of each key: 8 bytes per row (4 for categoricals), 1 bit per row for missing values, and the new strings of columns that do not store `String` values. A Julia profile needs the snapshot of its column. To clear a sort or a filter needs no check, so low memory never refuses it.
- Available memory: the value from the operating system, minus a reserve. On Windows, the engine uses `GlobalMemoryStatusEx` and the limits of the Job Object. On Linux, it uses `MemAvailable` and the cgroup limit when that limit is lower. On macOS, it uses `host_statistics64`. The reserve is the larger of 1 GB and 10% of the RAM or of the container limit (`envViewer.memoryReserveMB`).
- If the budget is too small, the agent returns `TOO_LARGE` with the two numbers. The grid shows "Sorting needs about 480 MB; 300 MB is available."
- If an allocation fails (Python `MemoryError`, Julia `OutOfMemoryError`), the job catches the error and returns `TOO_LARGE` with `needed_bytes` only. The session continues.
- Julia runs one full garbage collection before it refuses a request because of memory. It runs this collection on the REPL thread while the session is idle.
- Time: at the first sort, the engine calibrates its time model for the machine. It sorts a sample of 1 million rows. If the estimated time is more than 30 s (`envViewer.slowOperationSeconds`), the agent returns `TOO_SLOW`. The grid asks "Sort anyway?". If the same request comes again on the same view within 60 s, the agent starts it.

**Jobs**

- Sorts, filters, searches and profiles run as jobs on threads of the agent (Python daemon threads, Julia `:default` tasks). With one Julia thread, the jobs run cooperatively.
- A job uses a snapshot of the key columns. The agent makes the snapshot while the session waits at its prompt. The snapshot is fast, and it protects the sort from user code that changes the table later.
- A job stops for a short time when user code starts, and continues when the session is idle again. Thus a job does not delay a command of the user.
- Each view has one job at a time. A new `set_sort` or `set_filter` cancels the running job of the view.
- Jobs send `progress {id, done, total, phase}` at most every 250 ms.
- A job that fails or that the user cancels keeps the sort and the filter that the view had before.

**Sorts**

1. First screen: a top-k pass (`argpartition`, polars `top_k`, Julia `partialsortperm`) finds the first rows in one O(n) pass. The agent then sends `progress {phase: "first_screen"}`, and the grid shows these rows. The pass also operates for Arrow strings and polars strings. When the k-th value of a single key ties with more than 65,536 rows (a column with few distinct values), the first screen is the rows before the tie, then the first tied rows in row order.
2. Snapshot: the agent takes the buffers of the key columns while the session is idle. Arrow buffers cannot change, so the worker thread takes only references to the chunks of an Arrow column. If the column has more than one chunk, the job then joins the chunks for the sort. The memory check counts this copy before the job starts. Filters, searches and profiles read the chunks as they are.
3. Full sort on worker threads, in chunks. The user can cancel the sort between chunks.
   - Python numbers: a parallel sample sort. numpy `argsort` releases the GIL, so the chunks sort in parallel. polars uses its multithreaded `arg_sort`.
   - Python strings: the engine does not use `pyarrow.compute.sort_indices` or pandas `argsort`, because they take 22 to 23 s for 30 million rows. It makes an 8-byte prefix key from the Arrow offsets and data buffers in numpy, sorts this key in parallel, then refines the ties. The engine converts `object` columns to Arrow first.
   - Julia: `sortperm` for each chunk on `Threads.nthreads(:default)` threads, then a k-way merge. Strings sort by an 8-byte prefix key (UInt64, big-endian) first, then the ties by a full comparison.

Some sorts have no early first screen: sorts with missing values first, a second key below a first key with many ties, polars `Categorical`, and strings that still tie 8 bytes after their common prefix. For these sorts, the first screen comes with the full sort.

**Filters**

- Filter types: a numeric or date range `{col, min, max, include_missing}`, a set of values `{col, values}` for categoricals, text `{col, op: contains | starts_with | equals | regex, case_sensitive}`, missing or not missing, and booleans. Filters on different columns combine with AND, as in RStudio.
- The engine uses vectorized code: numpy, polars and `pyarrow.compute` (in slices of 2 million rows), with a Python loop for the other cases. In Julia, it uses broadcasts over typed vectors, in chunks across threads.
- Narrower filters: when a new filter only makes the previous filter narrower (more characters in "contains", or a smaller range), the engine examines only the rows of the current `idx`. The engine does this only until the next command of the user, because a command can change values in place. A longer search text also makes the search narrower, but not when the new text is a number or a date: number and date columns match by value, so "31" finds rows that "3" did not find.
- Sorts and old filter results: the view keeps the mask of its filter with the generation of the data behind it. If a command of the user ran after the filter, the next sort first evaluates the filter and the search again, and its result can have a different number of rows. The engine does not do this after each command, because each command would then cause a full pass over the table. **Enter** in a filter box sends the same filter again. Typing does not.
- Regular expressions: Arrow and polars columns use engines with linear time (RE2 and the Rust `regex` crate). Julia uses PCRE with a match limit. Python categorical levels and `object` strings use RE2 or the Rust `regex` crate when the session loaded pyarrow or polars. Without these libraries they use Python `re`, which backtracks and holds the GIL. Thus the agent calculates a limit for the steps of each match from the parsed pattern and the length of the text. It refuses a pattern that can need too many steps, for example `(a+)+$`, with the message for an invalid regular expression. A long text is matched position by position, with a check for Cancel.
- The grid waits 150 ms after the last key in a filter box. Then it cancels the previous request and sends the new filter.

**Search** (the search box of RStudio) finds a substring in all columns that contain text. It runs in chunks that the user can cancel, with progress. The engine searches number columns only when the search text is a number.

**Column profiles** (for the filter widgets). The engine calculates a profile when the user opens a filter, and the view keeps it until the next command of the user.

- Numbers and dates: the minimum, the maximum and the count of missing values, in one pass.
- Categoricals and pooled arrays: the levels from the dictionary.
- Strings: the distinct values, found with a hash table. The engine stops at 1,000 values. If a column has more values, the widget shows only the text box. For `object` columns with more than 5 million rows, the engine uses a sample.

**When the data changes.** At each idle event, open views compare their fingerprints. This costs O(1). The extension applies the sort and the filter again automatically when the estimated time is less than 500 ms. If not, the tab shows "Data changed — Reapply". A view does not see changes in place, because pages read live data.

## Variables pane

The Variables pane is a WebviewView in the side bar, in its own container in the activity bar. A native TreeView cannot show aligned columns or a session header. Thus the pane is a webview. It uses plain TypeScript and a small virtual list.

**Layout**

- Header: the session picker (language icon, label, idle or busy dot, "ran 2 min ago"), the pin and the search box.
- Groups: Data (tables, and arrays with 2 or more dimensions), Values (scalars, strings, 1-D arrays), Collections (dicts, lists, structs), and Functions and Modules (a collapsed group at the bottom).
- Columns: Name, Type, Size and Value. Size shows byte counts that are fast to get, or "≥ n". Value is a summary on one line, for example `30,000,000 × 12 DataFrame`. In a narrow side bar, the Size column hides first, then the Type column.
- The expand arrow shows the columns of a table with their types and first values, the items of lists and dicts (100 at a time), and the fields of structs.
- The table icon, or a double-click, opens the table viewer for tables, arrays and vectors.

**Performance**

- The list is virtual. 10,000 rows draw in less than 16 ms.
- Updates apply the differences from `list_variables`. The pane does not draw the full list again after each command.
- The differences do not show a change inside a value (`obj.n = 2`), because the agent does not examine the contents of the variables. Thus, after each command, the pane gets the children of the expanded nodes that the tree shows again: one request at a time, parents first, with all loaded pages. It writes only the rows that changed. If the session is busy, the old children stay until the next list.
- No work while the pane is hidden: the pane registers a demand for lists with the registry only while it is visible. Then the extension asks the agents for lists. While nobody asks, the agents only keep a flag. **Open Table…** and **Show Sessions** get lists when the user runs them.

## Table viewer

The table viewer is a canvas grid with its own scroll bars. Browsers limit the height of an element to approximately 32 million pixels. 30 million rows at 24 pixels need 720 million pixels. Thus a normal scroll container cannot operate. The grid calculates the row number from the scroll position.

**Drawing**

- One canvas has the size of the viewport times `devicePixelRatio`. The grid draws again on `requestAnimationFrame`, only when something changed.
- The grid draws only the visible rows and the visible columns. Thus tables with thousands of columns operate.
- Logical scroll: `firstRow = round(fraction × (nrows − visibleRows))`. The thumb has a minimum size. When the user drags the thumb, the grid jumps to the row. The mouse wheel and the trackpad move by pixels. Page Up, Page Down, Home, End and "Go to row" jump directly.
- Text: numbers align to the right, in a tabular font. The grid caches text measurements. Long cells end with an ellipsis. Column widths come from the header and the first page. The user can change them. After a sort, a column can become wider to show the sorted values (never narrower, 360 pixels at most, and not after the user changed the width). A fixed column on the left shows the original row numbers.
- The webview formats values from the typed arrays with its own number formatter. It does not use `Intl.NumberFormat` for each cell. It uses BigInt for 64-bit integers larger than 2^53.

**Display rules**

- Row numbers start at 1 (`row_ids` + 1 when the page has them).
- Integers in cells have no thousands separators. Row numbers and the status bar have them.
- Floats show up to 7 significant digits. They use an exponent at 1e15 and above, and below 1e-5.
- A copy and the full text of a cell give the full value of a float: the shortest text that gives the same float64 (for a float32 column, the same float32) back. Whole float32 numbers below 1e15 have all their digits, as in the grid.
- Missing values show `NA` in dim italic text. NaN shows in the warning color. Infinities show as `Inf` and `-Inf`.
- Datetimes show the wall time in the zone of the column. One `Intl.DateTimeFormat` for each zone gives the UTC offset, and the grid caches it for 15 minutes. The calendar calculation is custom. The fraction of a second shows to the unit of the column, and the grid omits it when it is zero.
- When a copy contains cells that the agent cut at 512 bytes, the copy also contains the cut text. The status bar tells how many cells were cut.

**Data flow**

- Block cache: tiles of 256 rows × a fixed group of 32 columns, kept in least-recently-used order, with a limit of 32 MB. The cache does not remove visible tiles. When a table has 32 columns or fewer, a tile contains the full block of rows. The fixed column groups make a horizontal scroll through a wide table (5,000 columns) as fast as a vertical scroll.
- The grid gets one row of tiles above and one below the viewport in advance, and one column group to the left and to the right. When the view moves more than 3 screens in one frame (a fast drag of the thumb), the grid gets only the visible tiles, with a maximum of 2 requests at a time, and cancels all other requests. At other times, it cancels the requests for tiles that are more than one tile outside the viewport.
- Tiles that did not arrive show light placeholders. The user interface does not wait for the network.
- The webview owns the tile cache, the fetch plan and the decision to cancel. The extension (`src/views/pageRelay.ts`) owns the agent view (`open_view`, `close_view`) and one AbortController for each request. An abort sends `cancel`. The extension also sends the session state to the webview. It holds no rows.
- The webview owns the cache of categorical dictionaries and sends `dicts_known` with each request. The extension sends it to the agent without changes. A webview that is hidden and shown again, or that reloads, starts with an empty cache. Thus the agent includes the levels in its next pages.
- Hidden tabs do not stay alive (no `retainContextWhenHidden`). The webview saves its scroll position, column widths and selection with `setState`, at most one time in each frame. It restores them when it shows again. The agent view stays open while the tab is hidden.
- Each webview document selects a random epoch. The two sides discard replies for a different epoch. Thus a reloaded webview does not get pages that it did not ask for. `webview/shared/messages.ts` is the message contract.
- Pages go as ArrayBuffers through `postMessage`. VS Code transfers them efficiently when the extension targets VS Code 1.57 or newer. A round trip of 100 KB takes 0.8 ms. Do not send a Node `Buffer`: it arrives as a JSON object `{type, data}`.
- The decoder makes typed-array views over the buffer. It does not copy the buffer.

**Interactions** (as `View()` in RStudio)

- Click a header to sort in ascending order, then in descending order, then to remove the sort. Shift+click adds a secondary key.
- A sort from a header goes to the top of the table when the new order arrives. It does not do this if the user scrolled in the meantime.
- The filter row has one widget for each column: range boxes, a list of levels with a search, or a text box.
- A search box searches all columns.
- The status bar shows, for example, "3,201,554 of 30,000,000 rows · sorted by price ↓ · 12 columns". It also shows the busy and stale state, the progress of a job, and a **Cancel** button.
- The user can select and copy up to 100,000 cells. The grid refuses larger copies with a message.
- Enter or a double-click on a cut cell gets its full value (`get_cell`, with a maximum size).
- When the variable gets a new value (`view_stale`), the status bar shows "Data changed · Reopen", or "Variable removed". **Reopen** closes the agent view, opens the path again and reloads the tab. The tab restores its scroll position when the shape is the same.

## Safety rules

The agent is in the process of the user. Thus a crash or a large allocation in the agent can destroy the work of the user. These rules apply to all agents. The fault-injection tests examine each rule.

1. Each entry point of the agent catches all exceptions and returns them as protocol errors. The agent writes nothing to the REPL and does not leave the REPL in an error state. The agent logs go to a file.
2. No allocation that increases with the table size occurs without a budget check. Only index arrays, masks and key snapshots are permitted, and the engine estimates each of them first.
3. The variable list uses only O(1) metadata. These calls are not permitted in the variable list: `memory_usage(deep=True)`, `Base.summarysize`, `len()` on an unknown iterable, and all properties of a lazy object.
4. The agent does not evaluate lazy objects: polars LazyFrame, DuckDB relations, Dask, Spark, Ibis, generators, iterators and Julia `Iterators.*`. The pane shows them as "lazy". There is one exception: the preview of a polars LazyFrame or a DuckDB 2 relation, and the count of its rows, when the user asks for them. The agent never repeats a preview without the user.
5. Safe previews: the agent shows full text only for known types (numbers, booleans, `None` or `nothing`, cut strings, small containers to a depth of 2 and 10 items, known table and array types). Other objects show their type name until the user expands them. Python `repr` runs with a time limit. The agent discards late and very large results.
6. Nested structures have depth limits and cycle detection. Children come in pages of 100.
7. The agent does not delay the next command of the user. It reads live objects only while the session is idle. Heavy work runs on worker threads over snapshots. Synchronous work for each request has a budget of 20 ms. (The budget cannot stop a C call. The agent logs the calls that go past it.)
8. The user can cancel all long operations. The agent discards late results of library calls that it cannot stop.
9. If the extension crashes, reloads or disconnects, the session continues without changes. The agent connects again with backoff and removes its views.
10. Security: the socket is in a directory that only the user can read, or it is a named pipe with a random name. A token is necessary. The protocol has no eval or write operations, and paths are lists of accessors, not code. Refer to [SECURITY.md](SECURITY.md).
11. The agent does not import user libraries. Fast paths become active only for libraries that the user loaded.
12. Startup cost: the bootstrap returns immediately unless `VARPANE_IPC` is set. The inactive Python shim costs less than 5 ms for each Python start.
13. Error messages and logs do not contain full user values. The agents quote request values through `brief()` (40 characters at most, with arrays and objects described, not printed).

## Known limits

- **Platforms.** Only Windows 11 is tested. The Linux and macOS console driver (`test/support/pty.py`), the memory readers on a real Linux or macOS system, a 4 GB container, Remote-SSH and WSL are not tested.
- **Julia in a 4 GB container.** A Julia session with DataFrames loaded and the warm-up complete already uses approximately 2.35 GB. If Julia compiles code at the memory limit, the operating system stops Julia. The budget cannot catch the compiler.
- **The first open of a Julia table.** If the user opens a table in the first seconds after `using DataFrames`, before the first part of the warm-up, the first page takes 255 to 410 ms. The first call into the agent after `using DataFrames` compiles for 350 to 600 ms at the idle event.
- **Julia job memory.** After a job on 30 million rows, Julia keeps 8 to 9 bytes per row of garbage until a full garbage collection. The view itself keeps 4 bytes per row.
- **polars string sorts** use up to 64 bytes per row the first time. The allocator of polars keeps this memory.
- **`object` string columns** change to Arrow at their first sort or text filter. This takes approximately 3 s for 30 million rows and memory equal to the size of the strings. The view keeps the result until the column gets a different array (`df["s"] = values`). A write into the same array (`df.loc[0, "s"] = "x"`) does not change the result, so a later sort or filter of this view uses the old strings. A sort that evaluates an old filter again is different: it converts its columns again.
- **Julia on one thread.** The numeric filter takes 165 ms, and the target is 150 ms.
- **`get_cell`** carries no view version. If a filter changes the view while the grid gets the full text of a cell, the grid can show an error or the text of a different row.
- **Kernel reconnection.** A notebook kernel that connects again shows as restarted ("Session restarted", **Reopen**). The user must open the table again in the two cases. Only the text is incorrect.
- **Busy signals.** The Pkg prompt of Julia, a `TERM=dumb` Julia session and the basic Python REPL give no busy event.
- **Changes in place** do not cause `view_stale`. Until the next sort or filter, the rows of a filtered view can violate the filter. Until the next sort, the rows of a sorted view can be out of order: a filter keeps the old permutation.
- **Remote kernels** are not supported. A kernel on a Jupyter server does not get the `VARPANE_*` variables. Thus the snippet does nothing.
- **A Julia injection** blocks the kernel for approximately 200 ms, one time when the kernel starts. A cell that runs during that time waits.
- **Search** finds only top-level variables.
- **Arrays with 3 or more dimensions** do not open in the table viewer.
- **V8 `JSON.parse`.** In V8, `JSON.parse` can read an object key of one escaped character (`" "`, `"\f"`) as a backslash. VS Code has this V8 version. No agent sends such a key, and no user value becomes a key. Keep user data in arrays in all new protocol messages.

## Other languages

An R agent is possible without changes to the extension or the webviews. It can be an R package without required dependencies. It can serve requests from the event loop of R while the console is idle, as httpgd and vscode-R do. `addTaskCallback` can give the idle events. Sorts can use `order(method = "radix")`, or `forderv` of data.table when it is loaded.

## Sources

- [Accessing Jupyter kernels from other extensions](https://www.github.com/microsoft/vscode-jupyter/wiki/Jupyter-Kernel-API-Access) and the [Jupyter extension API](https://www.github.com/microsoft/vscode-jupyter/wiki/Extension-API)
- [The Python extension replaces PYTHONSTARTUP (issue 25485)](https://github.com/microsoft/vscode-python/issues/25485)
- [Python in VS Code, August 2025 release](https://devblogs.microsoft.com/python/python-in-visual-studio-code-august-2025-release/)
- [Running Python code in VS Code (Native REPL)](https://code.visualstudio.com/docs/python/run)
- [Startup order of the Julia extension (Discourse)](https://discourse.julialang.org/t/julia-additionalargs-e-repl-not-recognised/124466)
- [Julia 1.12 highlights](https://julialang.org/blog/2025/10/julia-1.12-highlights/)
- [pandas 3.0.0 release notes](https://pandas.pydata.org/docs/whatsnew/v3.0.0.html)
- [AG Grid: massive row counts](https://ag-grid.com/javascript-data-grid/massive-row-count/) and [Deephaven: displaying a quadrillion rows](https://deephaven.io/blog/2022/01/24/displaying-a-quadrillion-rows/)
- [Webview.postMessage API documents (mirror)](https://jsr.io/@narumincho/vscode/doc/~/Webview.postMessage) and [VS Code PR 148429](https://github.com/microsoft/vscode/pull/148429)
