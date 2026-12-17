# All budgets and limits of the Julia agent, in one place (refer to "Safety rules" in docs/DESIGN.md).
# One mutable struct with typed fields: reads are type-stable, and tests change values by assignment
# (`VarPaneAgent.CONFIG.request_budget_ms = 5`). The values that copy the wire protocol must agree with
# protocol/types.ts.

Base.@kwdef mutable struct Config
    # ---- protocol (protocol/types.ts) ----
    max_cell_bytes::Int = 512            # a page cuts string cells here and sets their flag
    max_dict_levels::Int = 10_000        # larger categoricals go as utf8
    max_children::Int = 100             # get_children limit
    summary_max_chars::Int = 200         # VarInfo.summary

    # ---- rule 7: the user's next command is never delayed ----
    request_budget_ms::Float64 = 20.0    # synchronous work for each request on the REPL thread. The log records the requests that take longer
    list_target_ms::Float64 = 20.0       # 1,000 variables (targets table)
    show_timeout_ms::Float64 = 20.0      # the maximum wait for a `show` of the user in get_value_preview
    # On by default. A `show` of the user runs on a :default thread, with a size limit. The agent discards a
    # late result. Known risk: a `show` that loops without a write has no GC safepoint, so the next garbage
    # collection stops all threads until the loop ends, which includes the REPL thread. Off: previews of
    # unknown types come only from their fields (getfield, no user code).
    user_show::Bool = true
    entry_scan_budget_ms::Float64 = 20.0 # to find {entry: n} by iteration. After that, TOO_SLOW

    # ---- rules 5 and 6: safe previews, depth limits ----
    summary_depth::Int = 2               # nested containers in a summary
    summary_items::Int = 10              # the items of each container in a summary
    bigint_max_bits::Int = 256           # the summary of a larger integer gives its size
    path_max_depth::Int = 64             # accessor path length
    preview_max_chars::Int = 100_000     # the limit for max_chars of get_value_preview
    type_name_max_chars::Int = 200       # VarInfo.type_name

    # ---- rule 2: allocations ----
    page_max_rows::Int = 10_000          # get_page row_count
    page_max_bytes::Int = 32 * 1024 * 1024
    get_cell_max_bytes::Int = 1024 * 1024

    # ---- idle detection ----
    busy_poll_ms::Float64 = 20.0         # only between a busy event and the next idle event
    repl_wait_s::Float64 = 20.0          # the maximum wait for repl.interface at startup

    # ---- rule 9: disconnects ----
    reconnect_delays_s::Vector{Float64} = [0.25, 0.5, 1.0, 2.0, 4.0, 8.0, 15.0, 30.0]  # then every 30 s
    handshake_timeout_s::Float64 = 5.0
    bye_timeout_ms::Float64 = 50.0

    # ---- rule 1: logs ----
    log_max_bytes::Int = 1024 * 1024     # then the log rotates to .1

    # ---- user settings. load_settings! reads them ----
    # The memory reserve: an operation can allocate the available memory minus this value. 0: automatic, the
    # larger of 1 GB and 10% of the RAM or of the limit. A set value is never below 256 MB.
    memory_reserve_bytes::Int = 0
    too_slow_ms::Float64 = 30_000.0      # if the estimate of a sort or filter is above this value, the reply is TOO_SLOW
end

const CONFIG = Config()

"""A number from `env[name]`, limited to [lo, hi]. `default` when it is absent or not a number."""
function env_number(env, name::AbstractString, default::Float64, lo::Float64, hi::Float64)
    v = tryparse(Float64, strip(get(env, name, "")))
    (v === nothing || isnan(v)) && return default
    clamp(v, lo, hi)
end

const SETTINGS_ATTACH_KEYS = ("VARPANE_MEMORY_RESERVE_MB" => "memory_reserve_mb", "VARPANE_TOO_SLOW_S" => "too_slow_s")

"""
The two settings, from VARPANE_MEMORY_RESERVE_MB and VARPANE_TOO_SLOW_S. The extension sets them in new
sessions only when they are different from the default. `attach`, the values of the attach file, supplies a
variable that the environment does not have (a session that started before Env vieweR). `start` and tests call it.
"""
function load_settings!(c::Config=CONFIG, env0=ENV, attach::AbstractDict=Dict{String,String}())
    env = Dict{String,String}(String(k) => String(v) for (k, v) in env0 if k in first.(SETTINGS_ATTACH_KEYS))
    for (var, key) in SETTINGS_ATTACH_KEYS
        isempty(get(env, var, "")) && haskey(attach, key) && (env[var] = string(attach[key]))
    end
    mb = env_number(env, "VARPANE_MEMORY_RESERVE_MB", 0.0, 0.0, 2.0^30)
    c.memory_reserve_bytes = mb <= 0 ? 0 : round(Int, max(256.0, mb) * 2.0^20)
    c.too_slow_ms = env_number(env, "VARPANE_TOO_SLOW_S", 30.0, 1.0, 86_400.0) * 1000.0
    c
end
