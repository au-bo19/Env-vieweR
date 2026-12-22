# Env vieweR wire protocol, version 1

This folder is the contract between the extension and all agents:

- `types.ts` is the source of truth.
- `npm run schema` makes `schema/protocol.schema.json` from `types.ts`. Do not edit the schema by hand.
- `conformance/` contains the cases that all implementations must pass.

The TypeScript reference implementation is `framing.ts` (frames) and `page.ts` (binary pages). The Python and Julia implementations are `agents/python/varpane_agent/protocol.py` and `agents/julia/VarPaneAgent/src/Protocol.jl`.

## Transport

The extension listens and the agents connect:

- **Windows:** a named pipe `\\.\pipe\varpane-<32 hex>`. Python opens it in overlapped mode through `_winapi` (`agents/python/varpane_agent/transport.py`). Thus one thread can wait in a read while other threads write. Julia opens it with `Sockets.connect(path)`.
- **Linux and macOS:** a Unix socket in `$XDG_RUNTIME_DIR/varpane/` or `$TMPDIR/varpane-<uid>/`. The directory has mode 0700.

The agents get the path and the token as `VARPANE_IPC` and `VARPANE_TOKEN`.

## Frames

```
u32 frame_len | u32 header_len | header (UTF-8 JSON object) | payload (bytes)
```

- **Byte order and lengths.** Little-endian. `frame_len` counts the bytes after itself: `4 + header_len + payload_len`.
- **Frame size limits.** A receiver refuses a `frame_len` above 64 MiB, or above 64 KiB before the handshake is complete. The receiver does this check when it has the 4-byte length. It does not wait for the body.
- **Header validity.** The header must be valid UTF-8 and exactly one JSON object (RFC 8259). Thus NaN, Infinity, comments, trailing commas and a byte-order mark are not permitted. JSON whitespace before and after the object is permitted.
- **Payload alignment.** When a frame has a payload, the sender adds ASCII spaces to the header, so that the payload starts at a multiple of 8 from the start of the frame (`(8 + header_len) % 8 == 0`). A receiver must also accept frames without this alignment.
- **Integers.** Integers in headers stay below 2^53. 64-bit values that can be larger, for example filter bounds, go as decimal strings.
- **Header limits.** A sender keeps headers to a maximum of 64 levels of nesting. It keeps strings as valid Unicode (no unpaired surrogate escapes such as `"\ud800"`), and it keeps integers below 2^53. A receiver can refuse a header that is outside these limits as `bad_json`, or it can read it. But it must not fail in a different way. The three decoders are different here:
  - Julia refuses lone surrogates and nesting deeper than 512 levels.
  - Python refuses integers of 4,300 digits or more.
  - TypeScript reads all three.

  The fuzz tests (`test/fuzz/`) accept these differences.
- **Errors close the connection.** A framing error (a `FramingErrorKind` value in `framing.ts`) ends the connection. The receiver writes the error to its log and closes the socket.

## Conversation

1. **Hello.** The agent connects and sends `hello` within 5 s.
2. **Welcome or close.**
   - If the token is incorrect, the extension closes the socket and sends nothing.
   - If the extension does not support the `protocol` value, it sends `reject {supported: [min, max]}` and closes the socket.
   - In all other cases, the extension replies with `welcome {session_id, protocol}`.
3. **Requests and events.** After the handshake, only the extension sends `request` frames, and only agents send `event` frames.
   - Each request gets exactly one `response`, with `result` or with `error`.
   - More than one request can be in progress, and the responses can come in any order.
   - `cancel {id}` makes the target request fail with `CANCELLED`. If the target request is already complete, its result does not change. `cancel` always replies with `{}`.
4. **Busy agents.** An agent that cannot reply while user code runs replies later. A Julia agent is an example: while user code runs without a yield, Julia does not run the tasks that serve the socket.
   - If the extension receives nothing within 250 ms of a request (500 ms for a job), it shows the session as busy until the agent sends frames again. Agents do not need a heartbeat.
   - An agent that can find that it is busy (the frame check of the Python agent) replies with `BUSY` immediately.
5. **Idle and generation.** After each user command, the agent sends `idle {generation}`. The value of `generation` increases by one.
6. **Variable lists.** `list_variables` returns only the changes (`full: false`) when `since_generation` is equal to the generation of the last list that the agent sent. In all other cases, it returns all variables (`full: true`).

The shapes of the requests, results and events are the interfaces in `types.ts`. Their names agree one to one (`list_variables` → `ListVariablesParams` and `ListVariablesResult`).

## Sorts and filters

`set_sort` and `set_filter` change the rows that a view shows. `get_page` and `get_cell` then use the row positions of the visible order. Two rules complete the types:

- **`view_version`.** This value increases by one each time the rows of a view change:
  - at the **first screen** of a sort, when the agent can already reply to pages for the first rows of the new order (at that time, it sends `progress {phase: "first_screen"}`);
  - at the **completion** of a sort or filter, if it had no first screen;
  - at a **revert**, when a job that showed a first screen is cancelled or fails, and the view goes back to its previous rows. When a new `set_sort` or `set_filter` replaces that job, the revert comes before the first change of the new job, also if the old job ends later.

  The version of a view never goes down, and the agent never uses a version again for different rows. Each page carries the version that made its rows. A `set_sort` or `set_filter` result carries the version of its completed rows. **A client shows the highest version that it received in a result or a page. It discards tiles of lower versions.**
- **Repeat to confirm.** If the estimated time of a job is more than 30 s, the agent does not start the job. It replies with `TOO_SLOW {estimated_ms}`. **If the same request comes again on the same view within 60 s** (the same `keys`, or the same `filters` and `search`), this is the confirmation of the user. The agent then starts the job.

Other rules:

- **One job for each view.** A new `set_sort` or `set_filter` on a view cancels the running job of the view. That job replies with `CANCELLED`.
- **Progress.** A job sends `progress {id, done, total, phase}` for its request `id`, at most every 250 ms. The phases are `"snapshot"`, `"first_screen"`, `"sort"`, `"refine"`, `"filter"` and `"search"`.
- **A sort of a filtered view.** If a user command ran after the filter, `set_sort` first evaluates the `filters` and the `search` of the view again on the current data. Thus `nrows_visible` can change with a `set_sort`, from its first screen.
- **A failure keeps the old state.** If a `set_sort` or `set_filter` fails or is cancelled, the view keeps its previous sort and filter.
- **`capabilities`.** `"filter.regex"`: the agent accepts `regex` text filters, in the dialect of its engine. If the engine refuses a pattern, the agent replies with `BAD_REQUEST` and the message of the engine.

## Previews of lazy queries

A lazy object is a query that did not run yet. The variable list marks it with `previewable: true` when the agent can show its first rows.

- **`open_view {path, preview: true}`** runs the query and opens a view of its first rows. The request is a job: it sends `progress` with the phase `"query"`, and `cancel` ends it. The result has `preview: {complete, collect_call?}`. `complete: true` means that the view has all rows of the query. `collect_call` is the method that gives the user all rows, for example `"collect()"`. It is only a text for the user. Without `preview`, `open_view` on a lazy object fails with `UNSUPPORTED`.
- **`estimate_collect {view_id, full?}`** gives the number of rows and the size that the full result would have. Without `full`, the agent does only quick work, and it never runs a costly query. With `full: true`, it runs the full query, and sends `progress` with the phase `"count"`, the rows until now as `done`, and a `total` of 0.
- **The client sends `preview` and `full` only when the user asks for them.**
- **`QUERY_FAILED`**: the query of the user failed. The message is one sentence with the reason.
- `view_stale` for a preview means that the variable changed. The rows of the preview stay available.

## Binary pages

`get_page` returns a `PageHeader` as `result`. The cells are in the payload. Each `BufRef` points into the payload.

- **Buffer offsets.** Each buffer starts at a multiple of 8 in the payload.
- **Numbers.** Little-endian values at their natural width (`i8` to `u64`, `f32`, `f64`). In JavaScript, 64-bit integers become `BigInt64Array` or `BigUint64Array`.
- **`bool`.** One byte for each row, 0 or 1.
- **`utf8`.** `row_count + 1` int32 offsets into `data`.
  - The agent cuts each cell at 512 bytes, on a character boundary.
  - The optional `truncated` bitmap identifies the cells that the agent cut.
- **Missing values.** The optional `validity` bitmap has one bit for each row, least significant bit first. 1 means that the value is present. A page omits the bitmap when no value is missing.
  - NaN is a value, not a missing value.
- **`dict32`.** int32 codes and a `dict_version`.
  - The page includes the level strings (`dict`) only when the `dicts_known` of the request does not have that column at that version.
  - A dictionary with more than 10,000 levels goes as plain `utf8`.
- **Dates and times.**
  - `date` is int32 days since 1970-01-01.
  - `datetime`, `duration` and `time` are int64 values in the `unit` of the column.
  - `decimal` and `object` columns are formatted `utf8`.
- **Row numbers.** `row_ids` contains the original row numbers, as int32 or int64, for sorted or filtered views.

## Conformance

### Frames: `conformance/framing/cases.json`

`framing/gen-cases.ts` (`npm run conformance:gen`) makes this file. It makes each frame byte by byte.

- **`decode` cases.** Give `input_hex` to a new decoder with `max_frame_len` (the default is 64 MiB) in three ways: complete, one byte at a time, and in 7-byte chunks. Then signal the end of the stream.
  - The frames that the decoder makes (the header as JSON, the payload as hex) must be equal to `expect.frames`.
  - The error kind, if there is one, must be equal to `expect.error`.
  - The decoder must still return the frames that come before an incorrect frame in the same input.
- **`encode` cases.** Encode `header` with the payload, then make sure that:
  - the lengths agree;
  - the payload starts at a multiple of 8 when there is a payload;
  - the decoder returns the same header and payload.

  The output does not have to be the same byte for byte, because the JSON key order and the spaces can be different.

Runners:

- TypeScript: `test/framing.test.ts`.
- Python: `agents/python/tests/test_framing.py`.
- Julia: `agents/julia/VarPaneAgent/test/runtests.jl`.

### Sessions: `conformance/session/cases.json`

`session/gen-cases.ts` makes this file. `test/conformance/session-runner.ts` acts as the extension in front of a connected agent.

- **Validation.** The runner validates each response and event against the JSON Schema, and it decodes each page.
- **Steps.** Each step sends `request` with `params` and examines `expect`:
  - `result`, compared with the matchers below;
  - `error`, an error code;
  - `page`, which examines `row_start`, `row_count`, `nrows_visible`, `cells: [[row, col, value]]` and `truncated: [[row, col]]`.

  `save: {name: "result.x.y"}` keeps a value. Later steps use it as `"$name"`.
- **Matchers.**
  - An object matches a subset of its keys.
  - An array must match exactly, element by element.
  - `{"$contains": [...]}`: each item in the list matches an element.
  - `{"$len": n}`, `{"$type": "integer" | "string" | ...}`, `{"$maxLength": n}` and `{"$maxBytes": n}`.
  - `{"$absent": true}`: the key must not be present.
- **Cell values** have the format that `cellToJson` gives:
  - `null` for a missing value;
  - 64-bit integers as decimal strings;
  - NaN as `"NaN"`;
  - categoricals as their level;
  - dates as day numbers, and datetimes as int64 strings.

**Fixture `standard-v1`.** An agent must hold this state before the session cases run.

- `big`: the reference table, 30,000,000 rows × 30 columns. Column 0 is `id` (int64, equal to the row number). Columns 1 to 29 use these kinds in a cycle:

  | Kind | Type | Missing values |
  | --- | --- | --- |
  | `f64` | float64 | some NaN |
  | `str_hi` | strings with many distinct values | some missing, some longer than 512 bytes |
  | `i64` | int64 | none |
  | `dt_tz` | datetime, ns, America/New_York | none |
  | `cat` | categorical, 10 levels | some missing |
  | `bool` | bool | none |
  | `i64_null` | nullable int64 | some missing |
  | `date` | date | none |
  | `str_lo` | strings with few distinct values | some missing |
  | `i32` | int32 | none |

  Each cell is a pure function of (row, column). `cell()` in `agents/mock/table.ts` defines it through the 32-bit `mix()` hash. The Python and Julia fixtures must give exactly the same values.
- `small`: a table of 1,000 × 3.
- `cfg`: a dict with the keys `'alpha'`, `2`, `True` and one key that is not a scalar at position 3. The value of that key is a list of 3 items.
- `s`: a string longer than 5 characters.
- `x`: a scalar. It must not be viewable.
- `lz`: a lazy object.

Runners (`test/conformance.test.ts`):

- The mock agent.
- The Python agent, in a real basic REPL that the shim loads, with the fixture from `agents/python/tests/support/fixture.py`. There, `big` and `small` are virtual tables: an adapter for tests only calculates each page with the same `mix()` and `cell()`, and writes it with the real page encoder of the agent. The cases run two times: with the standard library only, and with numpy loaded.
- `npm run conformance:py:real` runs the same cases with `big` as a real pandas 3 table of 30,000,000 × 30, then as a polars 2 table. This needs approximately 7 GB of RAM.
- The Julia agent, in a real Julia REPL in a hidden console (`test/support/console.py`, Windows). The `startup.jl` line loads the agent from a scratch depot. The fixture is `agents/julia/VarPaneAgent/test/support/Fixture.jl`. There, `big` and `small` are also virtual tables.
- `npm run conformance:jl:real` runs the same cases with `big` as a real DataFrame of 30,000,000 × 30. Its `ZonedDateTime` columns are in ms. Thus the runner compares them as ms (`datetimeColumnsInMs`).
- ipykernel and IJulia kernels.

## Changing the protocol

1. Edit `types.ts`.
2. Run `npm run schema`.
3. If the frame format changed, update the three framing implementations. Update the generators in `conformance/`.
4. Run `npm run conformance:gen` and the session generator. Then run `npm test`.

A protocol change and all its implementations go into one commit. A change that is not compatible increases `PROTOCOL_VERSION`. The extension continues to accept the previous version.
