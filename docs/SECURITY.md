# Env vieweR security notes

The internal name of the project is VarPane. The internal names (`varpane_agent`, `VarPaneAgent`, `VARPANE_*` and the socket names) keep that name.

## The socket

- Each VS Code window listens on its own socket. The name of the socket stays the same for a workspace (refer to [The token](#the-token)). A second window on the same folder finds that the name is in use. It then gets a new random name.
  - Linux and macOS: a Unix socket in a directory that only the user can read (mode 0700). The extension examines the owner of the directory. If the mode is too open, the extension corrects it.
  - Windows: a named pipe `\\.\pipe\varpane-<128-bit random hex>`.
- Node cannot set the access control list of a named pipe. The Windows default lets the creator, SYSTEM and administrators connect. It also lets *Everyone* open the pipe to read.
- Thus, on Windows, the random name and the token protect the pipe:
  - The extension sends nothing until the first frame of an agent contains the correct token.
  - The extension compares the token in constant time.
  - If the token is incorrect, the extension closes the socket and does not reply.
  - The extension closes connections that do not send `hello` within 5 s.
  - Before the handshake, the maximum frame size is 64 KiB.

## The token

The token is 128 bits from `crypto.randomBytes`. Sessions get it as `VARPANE_TOKEN` through the environment collection of the terminals. VS Code does not save this collection. When `envViewer.nativeRepl.injectProcessEnv` is on, the token is also in the environment of the extension host.

- **The token stays the same for a workspace.** A terminal REPL continues to run when the window reloads, and it keeps the `VARPANE_IPC` and `VARPANE_TOKEN` values that it started with. Thus the socket name and the token stay the same for a workspace, so that the agents can connect again after a reload (`src/ipc/endpoint.ts`):
  - The `workspaceState` of the workspace keeps the 128-bit socket ID.
  - The `SecretStorage` of VS Code (the credential store of the operating system) keeps the token, with the socket ID as its key.
- If `SecretStorage` fails (for example, when Linux has no keyring), or if a different window already uses the socket of the workspace, the window uses a new random socket and token.
- The protections in [The socket](#the-socket) do not change. But a token that becomes known stays valid for that workspace until somebody removes its secret. A person who can read the token from the environment of a session or from the credential store is the same user.

Thus, a process that can read the environment of a session can connect. This process belongs to the same user, who can already read the memory of the session.

## No code execution

The protocol has no eval operation and no write operation. Paths are lists of accessors (`name`, `attr`, `index`, `key`, `entry`), not code. Agents must not execute a string that they receive.

One request runs code that is already in the session: the preview of a polars `LazyFrame` or a DuckDB relation (`open_view` with `preview`) and the count of its rows (`estimate_collect` with `full`). They run the query of the user, with the Python functions and the file reads that it contains. The extension sends them only after a click, a double-click, Enter or a selection in **Open Table…** by the user. The quick size estimate after a preview can read the source files of the query again. It does not run Python functions.

## `process.env` injection

The setting `envViewer.nativeRepl.injectProcessEnv` controls this injection. It is on by default. The token and the socket path go into the environment of the extension host. Thus the Native REPL of the Python extension gets them.

All other processes that the extension host starts also get them. These include language servers, linters and debuggers. They also get the Python startup shim on `PYTHONPATH`. The shim loads the agent only in interactive sessions and in the Native REPL server (`python_files/python_server.py`). In all other processes, the shim only runs the `sitecustomize` that it hides.

To keep the token only in terminals, set this setting to off.

This setting applies only from your user settings (scope `application`). A project cannot turn the injection on again: VS Code ignores a value in `.vscode/settings.json` or in a `.code-workspace` file, in trusted and untrusted folders.

- **Remote windows (Remote-SSH, WSL, Dev Containers):** the value from your local user settings applies. VS Code ignores a value in the remote settings. Thus the settings in a `devcontainer.json` file cannot change it.
- **Profiles:** the value is the same for all VS Code profiles. It comes from the settings of the default profile. VS Code ignores a value in the settings of a different profile.
- **Settings Sync** copies this setting to your other machines, if you use it and did not exclude the setting.

A project can still set `envViewer.jupyter.autoAttach`. This does not expose the token. The setting only controls whether Env vieweR sends its snippet to a kernel after a cell runs, and the snippet contains no token. When `injectProcessEnv` is off, Env vieweR does not put the token into the environment of the extension host, so a local kernel does not get it from there. The snippet then does nothing. A kernel can have the token from a different source, for example when you start its Jupyter server in a terminal of VS Code. Such a kernel has the token with each value of `autoAttach`.

## Jupyter kernels: the snippets contain no token

Env vieweR starts its agent in a notebook kernel or an Interactive Window kernel with a short snippet. It runs the snippet through `executeCode` of the Jupyter extension. Before this, the user must let Env vieweR access the kernels. The Jupyter extension asks the user one time.

- The snippet contains only the lookup of the agent folder (`VARPANE_AGENT_DIR`) and the URI of the notebook (the link ID).
- The agent reads `VARPANE_IPC` and `VARPANE_TOKEN` from the environment of the kernel. A local kernel gets this environment from the extension host (`envViewer.nativeRepl.injectProcessEnv`, on by default). Thus the token is visible in the same places as before: the environment of the extension host and of all processes that it starts, which include the kernels.
- The snippet itself is visible in two places:
  - on the IOPub channel of the kernel, where a second client of the same kernel can see it;
  - in the Jupyter output channel, at log level Trace.

  This is not a problem, because the snippet contains only a file path and a notebook URI.
- Remote kernels (on a Jupyter server) do not get the environment. Thus the snippet finds no `VARPANE_IPC` and does nothing. Env vieweR does not support remote kernels, because that would make it necessary to send the token in the snippet.
- `envViewer.jupyter.autoAttach` stops the automatic injection.

## The attach file

The command "Env vieweR: Attach to Session…" starts the agent in a terminal REPL that has no `VARPANE_*` variables in its environment. The command types one line into the terminal. This line gives the name of a single-use attach file. Thus nobody types the token, and the token does not go into the history of the REPL. Only the path of the file goes into the history.

- The file is `attach-<96-bit random hex>.json` in the log folder of Env vieweR. On Windows, this folder is in the profile of the user, as the logs are. The extension makes the file exclusively (`wx`). On Linux and macOS, the mode of the file is 0600.
- The file contains the socket path, the token, the log folder of Env vieweR and its Julia depot.
- The agent reads the file and deletes it immediately. If nobody deletes the file, the extension deletes it after 60 s, or when the window closes.
- If the environment of a session already has `VARPANE_IPC`, the session uses that value and ignores the values in the file. It still deletes the file.
- "Copy attach code…" puts the same line on the clipboard, for a session that is not in a terminal of VS Code. The file has the same 60 s life.

## Agent logs

The agents write their logs to the log folder of the extension (`VARPANE_LOG_DIR`, "Env vieweR: Show Agent Logs"). The logs contain request methods, times and tracebacks of failures of the agent. The agent does not write cell values or the token to the log. But an error message from a data library can contain a value, and a traceback can quote that message.

## Sorts and filters

The agents read the tables of the user only while the session is idle. They do not change the tables.

- Sorts and filters run on threads of the agent: Python daemon threads, Julia `:default` tasks, or cooperative tasks when Julia has one thread. They use a snapshot that the agent made while the session waited at its prompt. A job stops for a short time when user code starts. A job holds index arrays and masks of 4 to 20 bytes per row, not a copy of the table.
- **The agent examines the memory before it uses it.** Each sort and filter estimates its peak memory. If the operation would leave less free memory than the reserve (`envViewer.memoryReserveMB`), the agent refuses it with `TOO_LARGE`. The agent reads the free memory with the standard library only:
  - Windows: `GlobalMemoryStatusEx` and the limits of the Job Object;
  - Linux: `/proc/meminfo` and the `memory.max` value of the cgroup;
  - macOS: `host_statistics64`.

  If an allocation fails (Python `MemoryError`, Julia `OutOfMemoryError`), the job catches the error and replies with `TOO_LARGE`. The session continues.
- **Regular expressions** come from the filter box of the user.
  - Arrow and polars columns use engines with linear time (RE2 and the Rust `regex` crate).
  - Julia uses PCRE with a match limit. Thus a pathological pattern fails. It does not run without end.
  - Python categorical levels and `object` strings use RE2 or the Rust `regex` crate when the session loaded pyarrow or polars. Without them they use Python `re`. The agent calculates a limit for the steps of each match, and refuses a pattern or a text that can need more. Thus a pathological pattern cannot block the session.
  - The agent replies to a pattern that does not compile with `BAD_REQUEST`. The grid shows "Invalid regular expression".
- Values from the user data do not go into a log or an error message in full. The agents quote request values through `brief()`: 40 characters at most, with arrays and objects described, not printed.

## Fuzz tests

A seeded generator (`test/fuzz/`, `npm run fuzz`) tests these parts:

- the frame decoders of the three languages;
- the handshake (`validateHello`);
- the page decoder;
- the request parameters of the mock, Python and Julia agents.

A receiver must refuse incorrect input with a protocol error. It must not crash or stop, and it must not write to the session of the user.

A 5-hour run sent 1.34 million frames, 469 million handshakes, 70 million pages and 29 million requests. It found no error in the decoders. It found errors in the Julia agent, which are now corrected.

The fuzz tests also found an error in `JSON.parse` of V8, which VS Code also has: V8 can read an object key of one escaped character as a backslash. This error cannot have an effect on users, because agents do not send such keys, and no user value becomes a key.

The "Header limits" in [protocol/README.md](../protocol/README.md) give the maximum that a receiver must accept: 64 levels of nesting, valid Unicode, and integers below 2^53.

## Soak test

`npm run integration -- --suite soak` operates all kinds of sessions at the same time with seeded random actions. The actions include sorts, filters, user code, restarts, dropped sockets and errors that the test causes. The test makes sure that no session crashes, that no unexpected error occurs, and that memory does not increase. A 7-hour run (7,869 actions) and a 1-hour run with memory checks for each process (1,236 actions) had no session crash and no unexpected error. In the 1-hour run, no agent process increased by more than 8 MB.

## Remote windows (Remote-SSH, WSL, Dev Containers)

The extension runs on the remote machine (`"extensionKind": ["workspace"]`), with the sessions. The socket, the token and the agent logs stay on the remote machine, with the same protections. Pages of table data go from the remote extension host to the local VS Code window through the remote connection, which VS Code encrypts. Remote Jupyter servers are not supported (refer to [Jupyter kernels](#jupyter-kernels-the-snippets-contain-no-token)). Remote windows are not tested.

## Workspace Trust

The extension declares limited support for untrusted workspaces (Restricted Mode). It runs no code from the workspace, but one setting needs attention. To precompile its Julia agent, the extension starts the Julia that `julia.executablePath` gives. The `.vscode/settings.json` file of a folder can set this value. Thus, in Restricted Mode, the extension uses only the value from the settings of the user, or `julia` on `PATH` (`juliaPathSetting` in `src/julia/precompile.ts`, tested in `test/julia-startup.test.ts`).

In all other respects, the extension operates in an untrusted window as it does in a trusted window. It shows the variables of sessions that the user started. Those sessions run code only because the user typed it.
