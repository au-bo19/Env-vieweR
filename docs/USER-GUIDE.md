# Env vieweR user guide

Env vieweR shows the variables of your Julia and Python sessions in the side bar, and it opens large tables in a fast grid.

Env vieweR works like the Environment pane of RStudio. You can use it with a Python or Julia REPL, a notebook or the Interactive Window. The **Variables** pane shows the contents of your session: names, types, sizes and short values. It updates after each command. When you open a data frame, the table viewer shows it. The viewer scrolls through large tables smoothly. It can also sort, filter and search the rows while your session keeps working.

> **Preview.** This is version 0.1. It is tested on Windows 11 and Linux, but not on macOS (see [Limits](#limits)).

## Supported sessions

| Where your code runs | Language | How Env vieweR connects |
| --- | --- | --- |
| A terminal REPL (`python`, `ipython`) | Python 3.9 or newer | Automatically, in new terminals |
| The Native REPL of the Python extension | Python | Automatically (`envViewer.nativeRepl.injectProcessEnv`) |
| Jupyter notebooks and the Interactive Window | Python | Automatically, after you give access once |
| The Julia REPL (from the Julia extension, or a plain `julia` terminal) | Julia 1.10 or newer | After you run **Env vieweR: Enable for Julia** |
| IJulia notebooks | Julia | Automatically, after you give access once. IJulia must be installed |
| A session that started before Env vieweR | Python or Julia | With **Env vieweR: Attach to Session…** |

The table viewer opens pandas, polars and pyarrow tables, numpy arrays, and all tables that the Julia package Tables.jl can read (including DataFrames). For a polars `LazyFrame` or a DuckDB relation, it shows a preview of the first rows (see [Lazy queries](#lazy-queries)).

Env vieweR does not change your data, and it never imports a library that your session did not load itself.

## Get started

### Python

- **Terminal REPLs.** Open a new terminal and start `python` or `ipython`. The Variables pane shows the session's variables. A terminal that opened before the extension started needs **Attach** once.
- **The Native REPL.** The Native REPL connects automatically. (Shift+Enter sends code to it when `python.REPL.sendToNativeREPL` is on.) To do this, Env vieweR puts its settings into the environment of VS Code, which the Native REPL inherits. If you turn off `envViewer.nativeRepl.injectProcessEnv`, use **Attach** in the Native REPL.
- **Notebooks and the Interactive Window.** After the first cell runs, Env vieweR uses the Jupyter extension to start its agent in the kernel. The Jupyter extension then asks you **once** if Env vieweR may access your kernels. Select **Allow**. If you want to connect kernels yourself, turn off `envViewer.jupyter.autoAttach` and use **Attach**.

### Julia

Run **Env vieweR: Enable for Julia** once. The command adds one line to your `startup.jl` file (in `~/.julia/config/`). A comment identifies the line:

```julia
# Env vieweR: remove with "Env vieweR: Disable for Julia"
```

The line loads the agent only when VS Code started the REPL and Env vieweR is active. Otherwise, it does nothing. From then on, new Julia REPLs show their variables. To remove the line, run **Env vieweR: Disable for Julia**.

The first time, Env vieweR precompiles the agent in the background. This takes about one minute. The compiled agent goes into the folder of Env vieweR, not into your `~/.julia` folder. To precompile it again, for example after you install a new Julia version, run **Env vieweR: Precompile Julia Agent**.

**IJulia notebooks** connect just like Python notebooks. The environment that the kernel uses must have IJulia. You do not need **Enable for Julia** for notebooks. If the agent is not precompiled for your Julia version, Env vieweR precompiles it before the first notebook connects. A notification shows the progress.

### Sessions that started before Env vieweR: Attach

1. Run **Env vieweR: Attach to Session…**. The command is also at the top of the pane.
2. Select a session from the list. The list shows the kernel of the active notebook and all open terminals.

Env vieweR then types one line into the session. This line names a single-use file with the connection data. The agent deletes the file right after it reads it.

A Julia session can only use a precompiled agent. If the agent is not precompiled for your Julia version, Attach precompiles it first and shows the progress in a notification. This happens once for each Julia version. You do not need **Enable for Julia** for it.

If a session is not in the list, use **Copy attach code…**. This command puts the line on the clipboard. Paste it into the session within 60 seconds.

## The Variables pane

- **Follow mode.** The pane shows the session that ran code last. When more than one session is open, the pane follows you from one session to the next. A notebook that is on the screen has priority over other sessions.
- **The pin.** To keep one session in the pane, select it in the header or click the pin. The pane stays on that session until you remove the pin.
- **Search.** Type in the search box to find a name in all sessions. Press Enter to show the session and select the variable.
- **Expand.** You can expand lists, dicts, tuples, structs and named tuples. The pane shows 100 child items at a time, and expanded items also update after each command.
- **Open a table.** Double-click the table, or click the table icon on its row. **Open Table…** at the top of the pane shows all tables in all sessions.
- **Preview a lazy query.** Double-click a polars `LazyFrame` or a DuckDB relation, or click the eye icon on its row. This runs the query (see [Lazy queries](#lazy-queries)).

The pane only gets variable lists while it is visible. When it is hidden, your sessions do no work for it.

## The table viewer

The viewer reads only the rows on the screen, so a large table opens as quickly as a small one.

| To | Do this |
| --- | --- |
| Sort | Click a column header. Click again for descending order. Click a third time to remove the sort |
| Sort by more than one column | Shift+click more headers |
| Filter | Click the filter button (Ctrl+Shift+F). A row of filters shows below the headers: ranges for numbers and dates, checklists for categories, and text with "contains", "starts with", "equals" or a regular expression |
| Search all columns | Ctrl+F |
| Go to a row | Ctrl+G |
| See the full text of a cell | Enter, or double-click |
| Copy | Ctrl+C (Ctrl+Shift+C to include the column names), up to 100,000 cells. The grid shows decimal numbers with 7 digits, but the copy has all their digits |
| Select all | Ctrl+A |
| Move | Arrow keys, Page Up, Page Down, Home and End. Add Ctrl to go to the corners of the table |
| Stop a long sort or filter | Click **Cancel** in the status bar |

- **The first screen comes first.** A sort shows the first rows of the new order as soon as it knows them, and the rest of the sort continues in the background.
- **"Sort anyway?"** If the estimated time of a sort or filter is more than 30 seconds, the viewer asks you before it starts (`envViewer.slowOperationSeconds`).
- **Your session continues to respond.** Sorts and filters run on background threads, on a snapshot of the data. If you run code during a sort, the table waits, not your command.
- **When the data changes.** If you assign a new value to the variable, the tab shows **Data changed** and a **Reopen** button. A sorted or filtered view applies its sort and filter again automatically if that is fast. If not, it shows a **Reapply** button.

## Lazy queries

A lazy object, for example a polars `LazyFrame` or a DuckDB relation, is a query that did not run yet, so it has no rows. The pane shows it as "not evaluated", and Env vieweR never runs it unless you ask.

**Preview.** Double-click a polars `LazyFrame` or a DuckDB relation, or click the eye icon on its row. Env vieweR runs the query for its first 1,000 rows and shows them in a tab.

- The tab has the word **(preview)** in its title and a colored banner above the table: "Only showing a preview of this lazy object (first 1,000 rows)."
- Sort, filter and search only use the rows of the preview. So the largest value in a preview may not be the largest value of the query.
- If the query returns fewer than 1,000 rows, the banner shows "all 42 rows", for example.
- If you change the variable, the tab shows **Data changed**. The query only runs again when you click **Reopen** or **Reapply**.

**See all rows.** The viewer does not show the full result of a lazy query. To see it, collect the query into a variable, then open that variable:

```python
df = lf.collect()   # polars
df = rel.df()       # DuckDB: a pandas table. rel.pl() gives a polars table
```

**The size of the full result.** The banner also shows how many rows the full result has, and an estimate of the memory that it uses when you collect it:

| The banner shows | Meaning |
| --- | --- |
| "Estimated size when collected: 331 MB (12,004,701 rows)" | The number of rows is exact. The size is an estimate |
| "Estimated size when collected: at least 240 MB (8,000,000+ rows)" | The count stopped after 2 seconds, or you stopped it. Click **Count all rows** to count to the end. This also runs the full query |
| "Estimated size when collected: unknown" | The query has a step that needs all its input, for example a sort, a join, a group-by or a Python function. Click **Run query to estimate** to run the query. **This does about the same work as `collect()`**: it can take as long and use a lot of memory. Env vieweR counts the rows but does not keep them |

- The size uses the same measure as the **Size** column and as `df.estimated_size()` of polars. For columns of numbers, dates, text and lists of numbers, it was within 1% in tests. For other nested columns, it uses the average of the preview, so it may be less accurate.
- For DuckDB, the size is that of a polars table with the same rows. A pandas table may use more memory.
- polars does not include all the memory of text in this measure. It keeps up to 16 more bytes for each text value. While it runs, a query can also need more memory than its result uses.

**What a preview can cost.** Some queries must read all their input before they can give the first row, for example a sort or a group-by. For these queries, a preview can take as long as `collect()` and use as much memory while it runs. If the query needs more memory than the computer has, polars can stop your session, just as `collect()` can. Python functions in the query also run.

**Stop a preview.** Close the tab. A DuckDB query then stops. For polars, Env vieweR discards the result, but polars may still run the query to its end.

**DuckDB relations.** Previews need DuckDB 2. A preview uses the connection of the relation, and your session has priority on this connection:

- If you run code during a preview or a count, Env vieweR stops its query. The preview starts again when your code finishes. In a basic Python REPL (Python 3.12 or older), and if the query calls a Python function, DuckDB can refuse your command with `ResourceInUseException`. Run the command again.
- If the connection has an unfinished result (for example after `fetchone()`) or an open transaction, there is no preview, because a preview could change them. The tab tells you why.
- If the relation can read an Arrow stream (for example a `RecordBatchReader`), there is no preview, because DuckDB can read a stream only once.
- DuckDB 1 relations have no preview, and the tab tells you this. In DuckDB 1, a second query silently cuts an unfinished result on the same connection.
- A grouped relation (`rel.group_by(...)`) has no rows. Call `agg()` on it, and open the result.

Env vieweR has no previews for other lazy objects: Dask, Spark and Ibis objects, generators, iterators, and Julia iterators.

## Memory

Env vieweR does not copy your whole table to sort it. But if a sort column has more than one chunk (for example from a parquet file), the sort makes a temporary copy of that column. The memory check includes this copy. A sorted or filtered view uses about **4 bytes per row** while it is open. While a sort runs, it uses **16 to 20 bytes per row**. In Julia, each additional sort column adds about 8 bytes per row. For 30 million rows, that is 120 MB for an open view and about 600 MB during a sort.

Before a sort or filter starts, Env vieweR checks that there is enough memory for it. It always keeps a reserve free: the larger of 1 GB and 10% of the RAM (`envViewer.memoryReserveMB`). In a container, it uses the memory limit of the container, not the memory of the machine. If there is not enough memory, the viewer tells you, for example: "Sorting needs about 600 MB, but only 300 MB is available." Your session does not change.

**Julia in a small container.** A Julia session with DataFrames loaded uses about 2.4 GB. If Julia runs out of memory while it compiles code, the operating system may stop it. In a 4 GB container, Julia has little memory left for sorts.

## Settings

| Setting | Default | Function |
| --- | --- | --- |
| `envViewer.memoryReserveMB` | `0` (automatic) | The memory, in MB, that sorts and filters always keep free. The automatic value is the larger of 1 GB and 10% of the RAM. The minimum value is 256 |
| `envViewer.slowOperationSeconds` | `30` | A sort or filter with a longer estimated time asks you before it starts |
| `envViewer.jupyter.autoAttach` | `true` | Connect the kernels of notebooks and the Interactive Window after a cell runs |
| `envViewer.nativeRepl.injectProcessEnv` | `true` | Let the Native REPL connect automatically. A change applies after you reload the window |
| `envViewer.busyTimeoutMs` | `250` | If a session does not reply within this time, the pane shows the session as busy, not as disconnected |
| `envViewer.disconnectedGraceSeconds` | `30` | How long a closed session stays in the list, in gray |

A change to `envViewer.memoryReserveMB` or `envViewer.slowOperationSeconds` applies only to sessions that start after the change. A change to `envViewer.busyTimeoutMs` or `envViewer.disconnectedGraceSeconds` applies after you reload the window.

`envViewer.nativeRepl.injectProcessEnv` applies only from your user settings, also in remote windows. A project cannot change it. The value is the same for all VS Code profiles.

## Limits

- **Local sessions only.** Env vieweR does not support remote Jupyter servers. Remote-SSH, WSL and Dev Containers should work, because the extension runs on the same machine as your sessions, but they are not tested.
- **Tested on Windows 11 and Linux (Ubuntu 24.04),** with Python 3.9 to 3.14 and Julia 1.10 and 1.13. macOS is not tested.
- **Changes in place** (`df.iloc[0, 1] = 5`) do not show immediately in an open table, and the tab does not tell you about them. The next sort uses the current data. It also applies an active filter again if you ran code after the filter. A new filter uses the current data too, but it keeps the order of the last sort. To apply the same filter again, press **Enter** in its box or in the search box. If you change single cells of a pandas `object` string column (`df.loc[0, "s"] = "x"`), a sort or filter may still use the old text. In that case, open the table again. The tab does notice when you assign a new value to the name.
- **Columns of Python objects** (pandas `object` strings): Env vieweR converts these columns the first time that you sort them. On large tables, this takes a few seconds.
- **Julia:** The pane only shows variables in `Main`, not in other modules. The Pkg prompt does not tell Env vieweR when a command starts or stops.
- The table viewer does not open arrays with three or more dimensions.
- **Lazy queries:** Only polars `LazyFrame` objects and DuckDB 2 relations have a preview, and the viewer shows at most their first 1,000 rows.

## Troubleshooting

- **No variables show.** Run **Env vieweR: Show Sessions** to see all connected sessions. Terminals that opened before the extension started need **Attach**. For Julia, make sure that you ran **Enable for Julia** and that the REPL started after that.
- **"Something went wrong in Env vieweR's agent".** Click **Show Agent Logs** in the message, or run **Env vieweR: Show Agent Logs**. The agent's log says what failed. If you report the problem, include the log.
- **The extension's log** is in the Output panel, under "Env vieweR".
- **A notebook does not connect.** The kernel must run on this machine, and you must select **Allow** in the access prompt of the Jupyter extension. To reconnect, use **Attach**.
- **To remove Env vieweR from Julia,** run **Env vieweR: Disable for Julia**. Alternatively, delete the marked line from `~/.julia/config/startup.jl`.

## Privacy and security

Env vieweR talks to your sessions through a local socket. Only your user account can open this socket, and each window uses a random token. No data leaves your machine. The agent can only read data: its protocol cannot send code to your session or change a value. It runs one of your lazy queries only when you ask for a preview or a row count. The full security notes are in `docs/SECURITY.md` in the source repository.
