# Changelog

## Unreleased

- Corrected: if you sorted a large table again before the first sort ended, the grid could stay empty until the next sort or filter.
- Corrected: the `envViewer.*` settings had no effect, and the defaults always applied. If you changed a setting before, for example `envViewer.nativeRepl.injectProcessEnv`, your value now applies.
- Corrected: a search for a number or a date did not find all rows if you typed the text gradually.
- Corrected: after a filter for the value `0`, a filter for `false` (or the opposite) could show incorrect rows.

## 0.1.1 (preview), 2026-12-18

- Corrected: after a sort or filter that took more than 250 ms to reply, the session showed as "running…" until the next command. Now, only your code and an agent that does not reply show as "running…".

## 0.1.0 (preview), 2026-12-17

This is the first release. It is tested on Windows 11. Linux and macOS are not tested.

### The Variables pane

- Shows the variables of your Python and Julia sessions, with their types, sizes and short values. The pane updates after each command.
- Operates with Python terminal REPLs (`python`, `ipython`), the Native REPL of the Python extension, Jupyter notebooks, the Interactive Window, the Julia REPL and IJulia notebooks.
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
- A sort examines the memory that it needs before it starts. If there is not sufficient memory, the viewer tells you, and your session does not change.
- When a variable gets a new value, the tab shows **Reopen**. If it is fast to apply the sort and filter of a view again, the view does this automatically. If not, the view shows **Reapply**.
- Each error shows as a sentence. When the cause is in the agent, the message has a **Show Agent Logs** link.

### Julia

- **Enable for Julia** adds one marked line to your `startup.jl` file. **Disable for Julia** removes the line.
- Env vieweR precompiles the agent in the background, into its own folder, not into your `~/.julia` folder. It removes old copies.
- After you open a table, Env vieweR prepares the sort code while your session is idle. Thus the first sort is fast. This preparation does not delay your commands.

### Settings

- `envViewer.memoryReserveMB`: the memory that sorts and filters always keep free.
- `envViewer.slowOperationSeconds`: the maximum estimated time of a sort or filter before the viewer asks you first.
- `envViewer.jupyter.autoAttach`, `envViewer.nativeRepl.injectProcessEnv`, `envViewer.busyTimeoutMs` and `envViewer.disconnectedGraceSeconds`.

### Requirements

- VS Code 1.95 or newer.
- Python 3.9 or newer. Julia 1.10 or newer.
- Notebooks need the Jupyter extension. IJulia must be installed in the environment of the kernel.

### Known limits

- Remote Jupyter servers are not supported. Remote-SSH, WSL and Dev Containers are not tested.
- An open table does not show changes in place (`df.iloc[0, 1] = 5`) until you open the table again.
- Env vieweR converts Python `object` string columns the first time that you sort them. On large tables, this takes some seconds.
- The pane does not show Julia variables in modules other than `Main`.
- Arrays with three or more dimensions do not open in the table viewer.
