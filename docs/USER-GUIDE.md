# Env vieweR user guide

Env vieweR shows the variables of your Julia and Python sessions in the side bar. It also opens large tables in a fast grid.

Env vieweR operates like the Environment pane of RStudio. When you work in a Python or Julia REPL, a notebook or the Interactive Window, the **Variables** pane shows the contents of your session: names, types, sizes and short values. The pane updates after each command. When you open a data frame, the table viewer shows it. The table viewer scrolls through large tables smoothly. It sorts, filters and searches the rows, and your session continues to operate.

> **Preview.** This is version 0.1. It is tested on Windows 11 only. Linux and macOS are not tested (refer to [Limits](#limits)).

## Supported sessions

| Where your code runs | Language | How Env vieweR connects |
| --- | --- | --- |
| A terminal REPL (`python`, `ipython`) | Python 3.9 or newer | Automatically, in new terminals |
| The Native REPL of the Python extension | Python | Automatically (`envViewer.nativeRepl.injectProcessEnv`) |
| Jupyter notebooks and the Interactive Window | Python | Automatically, after you give access one time |
| The Julia REPL (from the Julia extension, or a plain `julia` terminal) | Julia 1.10 or newer | After you run **Env vieweR: Enable for Julia** |
| IJulia notebooks | Julia | Automatically, after you give access one time. IJulia must be installed |
| A session that started before Env vieweR | Python or Julia | With **Env vieweR: Attach to Session…** |

The table viewer opens these types: pandas, polars and pyarrow tables, numpy arrays, and all tables that the Julia package Tables.jl can read. These include DataFrames. For a polars `LazyFrame` or a DuckDB relation, it shows a preview of the first rows (refer to [Lazy queries](#lazy-queries)).

Env vieweR does not change your data. It does not import a library that your session did not load itself.

## Get started

### Python

- **Terminal REPLs.** Open a new terminal and start `python` or `ipython`. The Variables pane shows the variables of the session. A terminal that opened before the extension started needs **Attach** one time.
- **The Native REPL.** The Native REPL connects automatically. (Shift+Enter sends code to the Native REPL when `python.REPL.sendToNativeREPL` is on.) Env vieweR puts its settings into the environment of VS Code, and the Native REPL gets this environment. If you set `envViewer.nativeRepl.injectProcessEnv` to off, use **Attach** in the Native REPL.
- **Notebooks and the Interactive Window.** After the first cell runs, Env vieweR tells the Jupyter extension to start the Env vieweR agent in the kernel. The Jupyter extension then asks you **one time** if Env vieweR can access your kernels. Select **Allow**. To connect kernels only when you tell Env vieweR to do it, set `envViewer.jupyter.autoAttach` to off and use **Attach**.

### Julia

Run **Env vieweR: Enable for Julia** one time. The command adds one line to your `startup.jl` file (in `~/.julia/config/`). A comment identifies the line:

```julia
# Env vieweR: remove with "Env vieweR: Disable for Julia"
```

The line loads the agent only when VS Code started the REPL and Env vieweR is active. In all other conditions, the line does nothing. After this step, new Julia REPLs show their variables. To remove the line, run **Env vieweR: Disable for Julia**.

The first time, Env vieweR precompiles the agent in the background. This takes approximately one minute. The compiled agent goes into the folder of Env vieweR, not into your `~/.julia` folder. To precompile the agent again, run **Env vieweR: Precompile Julia Agent**. Do this, for example, after you install a new Julia version.

**IJulia notebooks** connect in the same way as Python notebooks. IJulia must be installed in the environment that the kernel uses. You do not need **Enable for Julia** for notebooks. If the agent is not precompiled for your Julia version, Env vieweR precompiles it before the first notebook connects. A notification shows the progress.

### Sessions that started before Env vieweR: Attach

1. Run **Env vieweR: Attach to Session…**. The command is also at the top of the pane.
2. Select a session from the list. The list shows the kernel of the active notebook and all open terminals.

Env vieweR then types one line into the session. This line gives the name of a single-use file that contains the connection data. The agent deletes the file immediately after it reads the file.

A Julia session can use only a precompiled agent. If the agent is not precompiled for your Julia version, Attach precompiles it first. A notification shows the progress. This occurs one time for each Julia version, and you do not need **Enable for Julia** for it.

For a session that is not in the list, use **Copy attach code…**. This command puts the line on the clipboard. Paste the line into the session within 60 seconds.

## The Variables pane

- **Follow mode.** The pane shows the session that ran code last. When more than one session is open, the pane changes when you go from one session to a different session. A notebook that you look at has priority over other sessions.
- **The pin.** Select a session in the header, or click the pin. The pane then stays on that session until you remove the pin.
- **Search.** Type in the search box to find a name in all sessions. Press Enter to show the session and select the variable.
- **Expand.** You can expand lists, dicts, tuples, structs and named tuples. The pane shows 100 child items at a time. The expanded items also update after each command.
- **Open a table.** Double-click the table, or click the table icon on its row. **Open Table…** at the top of the pane shows all tables in all sessions.
- **Preview a lazy query.** Double-click a polars `LazyFrame` or a DuckDB relation, or click the eye icon on its row. This runs the query (refer to [Lazy queries](#lazy-queries)).

The pane gets variable lists only while it is visible. When the pane is hidden, your sessions do no work for it.

## The table viewer

The viewer reads only the rows on the screen. Thus, a large table opens as quickly as a small table.

| To | Do this |
| --- | --- |
| Sort | Click a column header. Click again for descending order. Click a third time to remove the sort |
| Sort by more than one column | Shift+click more headers |
| Filter | Click the filter button (Ctrl+Shift+F). A row of filters shows below the headers: ranges for numbers and dates, checklists for categories, and text with "contains", "starts with", "equals" or a regular expression |
| Search all columns | Ctrl+F |
| Go to a row | Ctrl+G |
| See the full text of a cell | Enter, or double-click |
| Copy | Ctrl+C (Ctrl+Shift+C to include the column names), up to 100,000 cells. The grid shows decimal numbers with 7 digits. The copy has all their digits |
| Select all | Ctrl+A |
| Move | Arrow keys, Page Up, Page Down, Home and End. Add Ctrl to go to the corners of the table |
| Stop a long sort or filter | Click **Cancel** in the status bar |

- **The first screen comes first.** A sort shows the first rows of the new order as soon as it knows them. The remaining part of the sort continues in the background.
- **"Sort anyway?"** If the estimated time of a sort or filter is more than 30 seconds, the viewer asks you before it starts (`envViewer.slowOperationSeconds`).
- **Your session continues to respond.** Sorts and filters run on background threads, on a snapshot of the data. If you run code during a sort, the table waits. The sort does not delay your command.
- **When the data changes.** If you assign a new value to the variable, the tab shows **Data changed** and a **Reopen** button. If it is fast to apply the sort and filter again, a sorted or filtered view does this automatically. If it is not fast, the view shows a **Reapply** button.

## Lazy queries

A lazy object, for example a polars `LazyFrame` or a DuckDB relation, is a query that did not run yet. It has no rows. The pane shows it as "not evaluated", and Env vieweR never runs it without you.

**Preview.** Double-click a polars `LazyFrame` or a DuckDB relation, or click the eye icon on its row. Env vieweR runs the query for its first 1,000 rows and shows them in a tab.

- The tab has the word **(preview)** in its title and a colored banner above the table: "Only showing a preview of this lazy object (first 1,000 rows)."
- Sort, filter and search use only the rows of the preview. For example, the largest value in a preview is not always the largest value of the query.
- If the query returns fewer than 1,000 rows, the banner shows "all 42 rows", for example.
- If you change the variable, the tab shows **Data changed**. The query runs again only when you click **Reopen** or **Reapply**.

**See all rows.** The viewer does not show the full result of a lazy query. Collect the query into a variable, then open that variable:

```python
df = lf.collect()   # polars
df = rel.df()       # DuckDB: a pandas table. rel.pl() gives a polars table
```

**The size of the full result.** The banner also shows approximately how much memory the full result uses when you collect it, and how many rows it has:

| The banner shows | Meaning |
| --- | --- |
| "Estimated size when collected: 331 MB (12,004,701 rows)" | The number of rows is exact. The size is an estimate |
| "Estimated size when collected: at least 240 MB (8,000,000+ rows)" | The count stopped after 2 seconds, or you stopped it. Click **Count all rows** to count to the end. This also runs the full query |
| "Estimated size when collected: unknown" | The query has a step that needs all its input, for example a sort, a join, a group-by or a Python function. Click **Run query to estimate** to run the query. **This does about the same work as `collect()`**: it can take as long and use a lot of memory. Env vieweR counts the rows and does not keep them |

- The size uses the same measure as the **Size** column and as `df.estimated_size()` of polars. For columns of numbers, dates, text and lists of numbers, it was within 1% in our tests. For other nested columns, it uses the average of the preview, thus it can be less accurate.
- For DuckDB, the size is that of a polars table with the same rows. A pandas table can use more memory.
- polars does not include all the memory of text in this measure. It keeps up to 16 bytes more for each text value. A query can also need more memory while it runs than its result uses.

**What a preview can cost.** Some queries must read all their input before they can give the first row, for example a sort or a group-by. For these queries, a preview can take as long as `collect()`, and can use as much memory while it runs. If the query needs more memory than the computer has, polars can stop your session, as `collect()` can. Python functions in the query also run.

**Stop a preview.** Close the tab. A DuckDB query then stops. For polars, Env vieweR discards the result, but polars can continue to run the query until its end.

**DuckDB relations.** Previews need DuckDB 2. A preview uses the connection of the relation, and your session has priority on this connection:

- If you run code during a preview or a count, Env vieweR stops its query. The preview starts again when your code is complete. In a basic Python REPL (Python 3.12 or older), and if the query calls a Python function, DuckDB can refuse your command with `ResourceInUseException`. Run the command again.
- If the connection has an unfinished result (for example after `fetchone()`) or an open transaction, there is no preview, because a preview could change them. The tab tells you the reason.
- If the relation can read an Arrow stream (for example a `RecordBatchReader`), there is no preview, because DuckDB can read a stream only one time.
- The relations of DuckDB 1 have no preview, and the tab tells you this. In DuckDB 1, a second query silently cuts an unfinished result on the same connection.
- A grouped relation (`rel.group_by(...)`) has no rows. Call `agg()` on it, and open the result.

Env vieweR does not show previews of other lazy objects: Dask, Spark and Ibis objects, generators, iterators, and Julia iterators.

## Memory

Env vieweR does not copy your whole table to sort it. If a sort column is stored in more than one chunk (for example from a parquet file), the sort makes a temporary copy of that column, and the memory check includes it. A sorted or filtered view uses approximately **4 bytes per row** while it is open. While a sort runs, it uses **16 to 20 bytes per row**. In Julia, each additional sort column uses approximately 8 bytes per row more. For 30 million rows, these values are 120 MB and approximately 600 MB.

Before a sort or filter starts, Env vieweR compares the memory that the operation needs with the available memory. It always keeps a reserve free. The reserve is the larger of 1 GB and 10% of the RAM (`envViewer.memoryReserveMB`). In a container, the memory limit of the container applies, not the memory of the machine. If there is not sufficient memory, the viewer tells you, for example: "Sorting needs about 600 MB; 300 MB is available." Your session does not change.

**Julia in a small container.** A Julia session with DataFrames loaded uses approximately 2.4 GB. If Julia has no more memory while it compiles code, the operating system can stop Julia. In a 4 GB container, Julia has little memory left for sorts.

## Settings

| Setting | Default | Function |
| --- | --- | --- |
| `envViewer.memoryReserveMB` | `0` (automatic) | The memory, in MB, that sorts and filters always keep free. The automatic value is the larger of 1 GB and 10% of the RAM. The minimum value is 256 |
| `envViewer.slowOperationSeconds` | `30` | A sort or filter with a longer estimated time asks you before it starts |
| `envViewer.jupyter.autoAttach` | `true` | Connect the kernels of notebooks and the Interactive Window after a cell runs |
| `envViewer.nativeRepl.injectProcessEnv` | `true` | Let the Native REPL connect automatically. A change applies after you reload the window |
| `envViewer.busyTimeoutMs` | `250` | If a session does not reply within this time, the pane shows the session as busy, not as disconnected |
| `envViewer.disconnectedGraceSeconds` | `30` | The time that a closed session stays in the list, in gray |

A change to `envViewer.memoryReserveMB` or `envViewer.slowOperationSeconds` applies only to sessions that start after the change. A change to `envViewer.busyTimeoutMs` or `envViewer.disconnectedGraceSeconds` applies after you reload the window.

`envViewer.nativeRepl.injectProcessEnv` applies only from your user settings, also in remote windows. A project cannot change it. The value is the same for all VS Code profiles.

## Limits

- **Local sessions only.** Env vieweR does not support remote Jupyter servers. Remote-SSH, WSL and Dev Containers are not tested. They are designed to work, because the extension runs on the same machine as your sessions.
- **Tested on Windows 11 only,** with Python 3.9 to 3.14 and Julia 1.10 and 1.13. Linux and macOS are not tested.
- **Changes in place** (`df.iloc[0, 1] = 5`) do not show immediately in an open table, and the tab does not tell you about them. The next sort uses the current data, and applies an active filter again if you ran code after the filter. A new filter also uses the current data, but keeps the order of the last sort. To apply the same filter again, press **Enter** in its box or in the search box. If you change single cells of a pandas `object` string column (`df.loc[0, "s"] = "x"`), a sort or filter can still use the old text: open the table again. A new value that you assign to the name shows.
- **Columns of Python objects** (pandas `object` strings): Env vieweR converts these columns the first time that you sort them. On large tables, this takes some seconds.
- **Julia:** The pane does not show variables in modules other than `Main`. The Pkg prompt does not tell Env vieweR when a command starts or stops.
- The table viewer does not open arrays with three or more dimensions.
- **Lazy queries:** Only polars `LazyFrame` objects and DuckDB 2 relations have a preview, and the viewer shows at most their first 1,000 rows.

## Troubleshooting

- **No variables show.** Run **Env vieweR: Show Sessions**. This command shows all connected sessions. Terminals that opened before the extension started need **Attach**. For Julia, make sure that you ran **Enable for Julia**, and that the REPL started after that.
- **"Something went wrong in Env vieweR's agent".** Click **Show Agent Logs** in the message, or run **Env vieweR: Show Agent Logs**. The log of the agent tells what failed. If you report the problem, include the log.
- **The log of the extension** is in the Output panel, below "Env vieweR".
- **A notebook does not connect.** The kernel must run on this machine. You must also select **Allow** in the access prompt of the Jupyter extension. To connect again, use **Attach**.
- **To remove Env vieweR from Julia,** run **Env vieweR: Disable for Julia**. Alternatively, delete the marked line from `~/.julia/config/startup.jl`.

## Privacy and security

Env vieweR communicates with your sessions through a local socket. Only your user account can open this socket, and each window uses a random token. No data goes out of your machine. The agent can only read data: its protocol cannot send code to your session or change a value. The agent runs a lazy query that you made only when you ask for its preview or its row count. The full security notes are in `docs/SECURITY.md` in the source repository.
