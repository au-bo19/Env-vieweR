# Changelog

## 0.1.5 (preview), 2026-12-27

### Changed

- Env vieweR is now tested on Linux (Ubuntu 24.04), not only on Windows 11. macOS is still not tested.

### Corrected

- Julia, Arrow.jl 3: text columns with a dictionary showed `DataStrings.DataString` in each cell, and a sort on them failed.
- A preview of a DuckDB relation that took more than 2 seconds printed the progress bar of DuckDB into your terminal.
- Linux: sorts of Arrow text columns in Python were about three times slower than necessary. So the viewer sometimes asked you first when it did not need to.

## 0.1.4 (preview), 2026-12-25

### Changed

- The descriptions of the settings are clearer. They say what each setting does and when a change applies.
- Messages are easier to read. For example, a refused sort now shows "Sorting needs about 480 MB, but only 300 MB is available."
- If Env vieweR has no access to Jupyter kernels, the message now says how to give access.
- The user guide uses plainer words.

## 0.1.3 (preview), 2026-12-22

### Added

- **Previews of polars `LazyFrame` objects.** Double-click a `LazyFrame` in the Variables pane, or click its eye icon, to run the query for its first 1,000 rows. A colored banner shows that the rows are only a preview. To see all rows, collect the query into a variable and open that variable.
- The preview shows how many rows the full result has and estimates how much memory it uses when you collect it. If only the full query can tell this, a button counts the rows.
- **Previews of DuckDB relations** (`duckdb.sql(...)`), with DuckDB 2. If you run a command during a preview, Env vieweR stops its query first, so that your command gets the connection. DuckDB 1 relations have no preview, because it could cut an unfinished result of your session. If you open one, the tab tells you this.

### Corrected

- The pane showed DuckDB 2 relations as `<DuckDBPyRelation>`. Now it shows them as "not evaluated".

## 0.1.2 (preview), 2026-12-22

### Changed

- `envViewer.nativeRepl.injectProcessEnv` now applies only from your user settings, also in remote windows, and has the same value in all VS Code profiles. A project can no longer change it. If you turned it off anywhere else (workspace settings, remote settings or another profile), turn it off again in your user settings.
- The `envViewer.*` settings had no effect before, and the defaults always applied. If you changed a setting, your value now applies.
- numpy arrays of dates in days, weeks, months or years show as dates without a time.
- In a Python session without pyarrow and polars, Env vieweR refuses a regular expression that could take too long. With one of these libraries, categorical columns use the same regular expressions as string columns (no lookahead, no backreferences).

### Corrected: sessions and the Variables pane

- IPython in a terminal (`ipython`, `python -m IPython`) now connects automatically. Before, it needed **Attach**.
- Native REPL: the variables of the first execution could stay hidden.
- Python 3.13: paths showed as `<WindowsPath>` or `<PosixPath>`, not as their text.
- Expanded objects, lists and dicts now show changes in place (for example `obj.n = 2`) after each command.
- The list is no longer out of date when code finished while the pane was being hidden.
- Python: one value, name or key with invalid Unicode no longer hides all variables. It shows as "�".
- Notebooks: a renamed folder keeps the connection between its notebooks and their sessions. A kernel that restarts while Env vieweR attaches to it gets its variables again.
- Julia: a `startup.jl` that is a symbolic link stays a link when you enable or disable Env vieweR.
- Messages no longer name a command that exists only in development builds.

### Corrected: sort, filter and search

- If you sorted a large table again before the first sort ended, the grid could stay empty until the next sort or filter.
- **Cancel**, a failed sort or filter, and **Sort anyway** no longer leave the header or the filter boxes different from the rows.
- A search for a number or a date did not find all rows if you typed the text step by step.
- After a filter for the value `0`, a filter for `false` (or the opposite) could show wrong rows.
- After an in-place change (`df["n"] = ...`), a filter or search checks all rows of the current data, and a sort uses the new values. A sort also applies the active filter and search again if you ran code after them. To apply the same filter again, press **Enter** in its box.
- Range filters keep their exact bounds after **Reopen**, refuse impossible dates and times (2024-02-31, 25:99), and select the correct rows around clock changes.
- Python: a range filter without bounds kept NaN rows. An infinite bound on an integer column failed. Bounds on float32 columns were rounded.
- Julia: a number outside the range of an integer column (for example a maximum of -1 on an unsigned column) no longer finds the smallest or largest values. A search for a date finds the rows of a day whose midnight a clock change skips or repeats.
- Python: a regular expression on a categorical or Python string column could stop the session.
- A cancel at the start of a sort, filter or profile is no longer lost. In Python, a sort or filter no longer hangs after the worker threads were idle.
- Julia: a filter widget shows the current range or levels after the data changed in place.
- The filter menu no longer stays on "Loading values…", and the status bar no longer stays on "Session busy…" after the rows loaded.

### Corrected: tables and memory

- Copy and the full text of a cell give all digits of decimal numbers, not the 7 digits that the grid shows.
- If you replace a table that you opened from a dict, list, vector, tuple or object, its tab shows "Data changed". The tab no longer keeps the old table in memory. (An immutable Julia table stays until you close or reopen the tab.)
- A tab that you closed while the session ran code kept its memory until the session ended.
- A running sort or filter continues when you hide and show its tab.
- The memory check now includes all copies that a sort or filter makes: Arrow columns in chunks (for example from parquet files) in Python, and all sort columns in Julia. String columns above 2 GB now sort. You can now clear a filter even when memory is low.
- Python: wrong dates or a page error for numpy dates and durations in units other than s, ms, us and ns.
- Python: missing values in number and boolean levels of a pandas MultiIndex show as NA, and large integers stay exact.
- Python: a table with an Arrow `string_view` column gave an error after a sort.

## 0.1.1 (preview), 2026-12-18

- Corrected: after a sort or filter that took more than 250 ms to reply, the session showed as "running…" until the next command. Now, only your code and an agent that does not reply show as "running…".

## 0.1.0 (preview), 2026-12-17

This is the first release. It is tested on Windows 11, but not on Linux or macOS.

### The Variables pane

- Shows the variables of your Python and Julia sessions, with their types, sizes and short values. The pane updates after each command.
- Works with Python terminal REPLs (`python`, `ipython`), the Native REPL of the Python extension, Jupyter notebooks, the Interactive Window, the Julia REPL and IJulia notebooks.
- **Follow mode** shows the session that ran code last. The **pin** keeps one session in view.
- **Search** finds a name in all sessions.
- Expands lists, dicts, tuples, structs and named tuples, 100 child items at a time.
- **Attach to Session…** connects sessions that started before Env vieweR.

### The table viewer

- Opens large pandas, polars and pyarrow tables, numpy arrays and Julia Tables.jl sources (which include DataFrames). The viewer reads only the rows on the screen.
- **Sort** by one column or by more than one column (Shift+click). The first rows of the new order show before the full sort is complete.
- **Filter** with a row of filters: ranges for numbers and dates, checklists for categories, and text with "contains", "starts with", "equals" or a regular expression.
- **Search** all columns (Ctrl+F), go to a row (Ctrl+G), see the full text of a cell, and copy up to 100,000 cells.
- **Cancel** stops a long sort or filter. If the estimated time of a sort is more than 30 seconds, the viewer asks you first.
- Sorts and filters run in the background. They do not delay a command that you type.
- A sort checks the memory that it needs before it starts. If there is not enough memory, the viewer tells you and your session stays as it is.
- When a variable gets a new value, the tab shows **Reopen**. A sorted or filtered view applies its sort and filter again automatically if that is fast. If not, it shows **Reapply**.
- Each error shows as a sentence. If the cause is in the agent, the message has a **Show Agent Logs** link.

### Julia

- **Enable for Julia** adds one marked line to your `startup.jl` file. **Disable for Julia** removes the line.
- Env vieweR precompiles the agent in the background, into its own folder, not into your `~/.julia` folder. It removes old copies.
- After you open a table, Env vieweR prepares the sort code while your session is idle, so the first sort is fast. This does not delay your commands.

### Settings

- `envViewer.memoryReserveMB`: the memory that sorts and filters always keep free.
- `envViewer.slowOperationSeconds`: the maximum estimated time of a sort or filter before the viewer asks you first.
- `envViewer.jupyter.autoAttach`, `envViewer.nativeRepl.injectProcessEnv`, `envViewer.busyTimeoutMs` and `envViewer.disconnectedGraceSeconds`.

### Requirements

- VS Code 1.95 or newer.
- Python 3.9 or newer. Julia 1.10 or newer.
- Notebooks need the Jupyter extension. For Julia notebooks, the kernel's environment needs IJulia.

### Known limits

- Env vieweR does not support remote Jupyter servers. Remote-SSH, WSL and Dev Containers are not tested.
- An open table does not show changes in place (`df.iloc[0, 1] = 5`) until you open the table again.
- Env vieweR converts Python `object` string columns the first time that you sort them. On large tables, this takes a few seconds.
- For Julia, the pane only shows variables in `Main`, not in other modules.
- Arrays with three or more dimensions do not open in the table viewer.
