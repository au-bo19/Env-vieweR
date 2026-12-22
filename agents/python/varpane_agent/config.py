"""All budgets and limits of the Python agent, in one place (refer to "Safety rules" in docs/DESIGN.md).

Module constants: tests change them by assignment. The values that copy the wire protocol must agree with
protocol/types.ts.

Two of them are user settings: the extension gives them to new sessions as VARPANE_MEMORY_RESERVE_MB and
VARPANE_TOO_SLOW_S, only when they are different from the default.
"""
import os


def env_number(name, default, lo, hi, environ=None):
    """A number from the environment, limited to [lo, hi]. The default when it is absent or not a number."""
    raw = (os.environ if environ is None else environ).get(name, "")
    try:
        v = float(raw.strip())
    except (ValueError, AttributeError):
        return default
    if v != v:  # NaN
        return default
    return min(hi, max(lo, v))


# ---- user settings -------------------------------------------------------------------------------
# The memory reserve: an operation can allocate the available memory minus this value. 0: automatic, the larger
# of 1 GB and 10% of the RAM or of the container limit. A set value is never below 256 MB.
MEMORY_RESERVE_BYTES = 0
# If the estimate of a sort or filter is above this value, the reply is TOO_SLOW ("Sort anyway?").
TOO_SLOW_MS = 30_000.0


SETTINGS_ATTACH_KEYS = {"VARPANE_MEMORY_RESERVE_MB": "memory_reserve_mb", "VARPANE_TOO_SLOW_S": "too_slow_s"}


def load_settings(environ=None, attach_data=None):
    """Reads the two settings from the environment (at import, and for tests). `attach_data`, the values of the
    attach file, supplies a variable that the environment does not have (a session that started before Env vieweR)."""
    global MEMORY_RESERVE_BYTES, TOO_SLOW_MS
    env = dict(os.environ if environ is None else environ)
    if type(attach_data) is dict:
        for var, key in SETTINGS_ATTACH_KEYS.items():
            if not env.get(var) and type(attach_data.get(key)) is str:
                env[var] = attach_data[key]
    mb = env_number("VARPANE_MEMORY_RESERVE_MB", 0, 0, 1 << 30, env)
    MEMORY_RESERVE_BYTES = 0 if mb <= 0 else int(max(256, mb) * (1 << 20))
    TOO_SLOW_MS = env_number("VARPANE_TOO_SLOW_S", 30.0, 1.0, 86_400.0, env) * 1000.0


load_settings()

# ---- protocol (protocol/types.ts) ------------------------------------------------------------
MAX_CELL_BYTES = 512          # a page cuts string cells here and sets their flag
MAX_DICT_LEVELS = 10000       # larger categoricals go as utf8
MAX_CHILDREN = 100            # get_children limit
SUMMARY_MAX_CHARS = 200       # VarInfo.summary

# ---- rule 7: the user's next command is never delayed ----------------------------------------
REQUEST_BUDGET_MS = 20        # synchronous work for each request. The log records the requests that take longer
LIST_TARGET_MS = 20           # 1,000 variables (targets table)
REPR_TIMEOUT_MS = 20          # a user __repr__ in get_value_preview
ENTRY_SCAN_BUDGET_MS = 20     # to find {entry: n} by iteration. After that, TOO_SLOW
ENTRY_SCAN_CHUNK = 65536      # the items between budget checks

# ---- rule 5 and 6: safe previews, depth limits -----------------------------------------------
SUMMARY_DEPTH = 2             # nested containers in a summary
SUMMARY_ITEMS = 10            # the items of each container in a summary
PATH_MAX_DEPTH = 64           # accessor path length
PREVIEW_MAX_CHARS = 100000    # the limit for max_chars of get_value_preview
INT_REPR_MAX_BITS = 256       # the summary of a larger int gives its size, not its digits

# ---- rule 2: allocations -----------------------------------------------------------------------
PAGE_MAX_ROWS = 10000         # get_page row_count
PAGE_MAX_BYTES = 32 * 1024 * 1024  # the estimated page size. Above it, TOO_LARGE
GET_CELL_MAX_BYTES = 1024 * 1024   # the limit for max_bytes of get_cell

# ---- rule 4: lazy queries run only for a preview that the user asked for -----------------------
PREVIEW_ROWS = 1000           # the rows of a preview
ESTIMATE_LIMIT_S = 2.0        # the time limit of the size estimate that comes with each preview
DUCKDB_LIMIT_S = 0.5          # the same for DuckDB, which refuses other work on the connection during this time
GIVE_BACK_S = 0.2             # before a command of the user: the maximum wait for a DuckDB query of the agent to stop

# ---- rule 9: disconnects -----------------------------------------------------------------------
RECONNECT_DELAYS_S = (0.25, 0.5, 1.0, 2.0, 4.0, 8.0, 15.0, 30.0)  # then every 30 s
HANDSHAKE_TIMEOUT_S = 5.0     # no welcome within this time: close and try again later
BYE_TIMEOUT_MS = 50           # at exit

# ---- loading -----------------------------------------------------------------------------------
NATIVE_REPL_WAIT_S = 5.0      # the maximum wait for python_server.py to define execute

# ---- rule 1: logs ------------------------------------------------------------------------------
LOG_MAX_BYTES = 1024 * 1024   # then the log rotates to .1
