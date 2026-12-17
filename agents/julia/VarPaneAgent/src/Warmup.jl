# The warm-up after a table package loads. Without it, the first open of a DataFrame in a session took
# approximately 600 ms, nearly all for compilation: the precompile workload cannot know the types of DataFrames,
# and the load of DataFrames invalidates some compiled code of the agent. Thus, when an idle event finds that
# DataFrames is newly loaded, a task on a :default thread makes its own small DataFrame (usual column types, and
# categorical, pooled, date and zoned columns when those packages are loaded) and runs the same list, open, page
# and cell code on it. The REPL thread does not wait for it, and the warm-up never touches the objects of the
# user: only its own objects, with the caches of the agent protected by CACHE_LOCK, and the module snapshot of
# Packages.jl (only the REPL thread reads Base.loaded_modules).
# It also sorts, filters, searches and profiles each column (3,000 rows, so that the first-screen path also
# runs). Thus the first header click on a DataFrame does not compile the engine for its types.
#
# Julia compiles one thing at a time. Thus, when the user typed code that had to compile (a one-line function,
# a new specialization), the code waited for the compilation of the warm-up in progress: typed commands had a
# delay of 202 ms at the 95th percentile and up to 310 ms, during the full 6 s (measured on Julia 1.13.3).
# Commands that compile nothing had no delay. For this reason:
# - The warm-up runs in pieces, approximately one column of one request each, so that a piece compiles for tens
#   of ms (one full get_children compiled for 1.1 s).
# - Before each piece, it waits until the session was quiet for WARM_QUIET_S: not busy, and no key, busy or idle
#   event, or request from the extension (LAST_ACTIVITY). A user who types makes the warm-up wait, so that the
#   command of the user seldom meets a piece in progress, and a piece is short when it does.
# - Part 1 (list, children, open, page, cells) runs after `using DataFrames`. Part 2, the engine (sort, filter,
#   search, profile: 4.5 s of the 6), runs only after the user opened a table in the session, because most
#   sessions that load DataFrames never sort in Env vieweR.

const WARMED = Set{Symbol}()   # only on the REPL thread

"""The pause between two pieces of the warm-up: a compilation that the user started then gets the compiler."""
const WARM_GAP_S = Ref(0.005)
"""The time that the session must be quiet before each piece of the warm-up."""
const WARM_QUIET_S = Ref(1.0)
"""The last sign of the user (time()): a key, a busy or idle event, a request from the extension."""
const LAST_ACTIVITY = Threads.Atomic{Float64}(0.0)
touch_activity!() = (LAST_ACTIVITY[] = time(); nothing)

"""The pieces of the last warm-up, each as (label, ms), without the waits: part 1, then part 2 (the log, the benchmark)."""
const LAST_WARMUP = Ref(Pair{String,Float64}[])
const LAST_ENGINE_WARMUP = Ref(Pair{String,Float64}[])

# Part 2 starts when part 1 is complete (WARM_STATE) and a table was opened (ENGINE_ASKED).
const WARM_LOCK = ReentrantLock()
const WARM_STATE = Ref{Any}(nothing)     # (service, view ID, columns, busy) of the view of part 1
const ENGINE_ASKED = Ref(false)
const ENGINE_STARTED = Ref(false)

"""True when a thread other than the thread of the REPL can run the warm-up."""
can_warm() = Threads.nthreads(:default) >= (Threads.threadpool() === :interactive ? 1 : 2)

"""
On the REPL thread, at idle events: starts the warm-up for a newly loaded DataFrames. `busy` is the busy
predicate of the session: the warm-up waits while it is true.
"""
function maybe_warm!(busy=() -> false)
    try
        can_warm() || return
        refresh_loaded!()
        :DataFrames in WARMED && return
        loaded(PKG_DATAFRAMES) === nothing && return
        push!(WARMED, :DataFrames)
        spawn_default(() -> Base.invokelatest(warm_dataframes, busy))
    catch err
        log_exception("starting the warm-up failed", err)
    end
    nothing
end

"""After a table opened (the worker, after each successful open_view): part 2 can run."""
function table_opened!()
    lock(WARM_LOCK) do
        ENGINE_ASKED[] && return
        ENGINE_ASKED[] = true
        start_engine_warm_locked()
    end
    nothing
end

function start_engine_warm_locked()
    st = WARM_STATE[]
    (st === nothing || !ENGINE_ASKED[] || ENGINE_STARTED[]) && return
    ENGINE_STARTED[] = true
    spawn_default(() -> Base.invokelatest(warm_engine, st))
    nothing
end

"""True when the session is quiet enough for the next piece."""
warm_quiet(busy) = !busy() && time() - LAST_ACTIVITY[] >= WARM_QUIET_S[]

"""Between two pieces: the pause, then a wait until the session is quiet (one hour at most)."""
function warm_between(busy)
    sleep(WARM_GAP_S[])
    t0 = time()
    while !warm_quiet(busy) && time() - t0 < 3600
        sleep(0.05)
    end
    nothing
end

"""
The pieces of one part: `between(label)` closes the last piece, waits for a quiet session, and starts the next.
Only the time of the pieces is recorded, not the waits.
"""
function piece_timer(busy, pieces::Vector{Pair{String,Float64}}, first::String)
    cur = Ref(first)
    started = Ref(time_ns())
    between = label -> begin
        push!(pieces, cur[] => (time_ns() - started[]) / 1e6)
        warm_between(busy)
        cur[] = label
        started[] = time_ns()
        nothing
    end
    finish = () -> push!(pieces, cur[] => (time_ns() - started[]) / 1e6)
    restart = () -> (started[] = time_ns(); nothing)
    between, finish, restart
end

function pieces_text(pieces)
    top = sort(pieces; by=last, rev=true)[1:min(3, end)]
    "$(length(pieces)) pieces, the longest " * join(["$(k) $(round(v; digits=1)) ms" for (k, v) in top], ", ")
end

function warm_columns()
    cols = Pair{String,Any}[
        "i64" => Int64[1, 2], "f64" => [1.5, NaN], "f32" => Float32[1, 2], "i32" => Int32[1, 2], "u8" => UInt8[1, 2],
        "b" => [true, false], "s" => ["a", "b"], "ms" => Union{Missing,String}["a", missing],
        "mf" => Union{Missing,Float64}[1.0, missing], "mi" => Union{Missing,Int64}[1, missing],
    ]
    D = loaded(PKG_DATES)
    if D !== nothing
        push!(cols, "d" => [getglobal(D, :Date)(2000), getglobal(D, :Date)(2001)])
        push!(cols, "dt" => [getglobal(D, :DateTime)(2000), getglobal(D, :DateTime)(2001)])
        TZ = loaded(PKG_TIMEZONES)
        if TZ !== nothing
            utc = getglobal(TZ, :FixedTimeZone)("UTC", 0)
            push!(cols, "z" => [getglobal(TZ, :ZonedDateTime)(getglobal(D, :DateTime)(2000), utc) for _ in 1:2])
        end
    end
    CA = loaded(PKG_CATEGORICAL)
    if CA !== nothing
        push!(cols, "c" => getglobal(CA, :categorical)(["a", "b"]))
        push!(cols, "cm" => getglobal(CA, :categorical)(Union{Missing,String}["a", missing]))
    end
    PA = loaded(PKG_POOLED)
    PA === nothing || push!(cols, "p" => getglobal(PA, :PooledArray)(["a", "b"]))
    cols
end

"""
Part 1, on a :default thread, in the latest world: list, children, open, page and cells, one column at a
time. Then part 2, when a table was opened (`engine=true`: immediately, for tests and the benchmark).
Returns true when part 1 is complete (and part 2, when it ran here).
"""
function warm_dataframes(busy=() -> false; engine::Bool=false)
    t0 = time_ns()
    pieces = Pair{String,Float64}[]
    LAST_WARMUP[] = pieces
    between, finish, restart = piece_timer(busy, pieces, "DataFrame")
    try
        DF = loaded(PKG_DATAFRAMES)
        DF === nothing && return false
        warm_between(busy)
        restart()
        # 3,000 rows (the index operation keeps the type of each column): above the first-screen limit. Made one
        # column at a time: the constructor with all columns at once compiled for 0.8 s.
        df = getglobal(DF, :DataFrame)()
        for (k, v) in warm_columns()
            between("column $k")
            df[!, k] = v[repeat(1:2, 1500)]
        end
        s = Service(Dict{Symbol,Any}(:warm_df => df, :warm_col => df[!, 1]))
        s.busy = busy  # its jobs also stop at busy events
        h(label, m, p) = (between(label); handle(s, m, p; refresh=false))
        path = Any[Dict{String,Any}("name" => "warm_df")]
        h("list_variables", "list_variables", Dict{String,Any}())
        n = size(df, 2)
        for c in 0:n-1
            h("get_children $c", "get_children", Dict{String,Any}("path" => path, "offset" => c, "limit" => 1))
        end
        o, _ = h("open_view", "open_view", Dict{String,Any}("path" => path))
        vid = o["view_id"]
        for c in 0:n-1
            h("get_page $c", "get_page", Dict{String,Any}("view_id" => vid, "row_start" => 0, "row_count" => 2,
                "columns" => Any[c], "dicts_known" => Dict{String,Any}()))
        end
        h("get_page all", "get_page", Dict{String,Any}("view_id" => vid, "row_start" => 0, "row_count" => 2,
            "columns" => Any[0:n-1...], "dicts_known" => Dict{String,Any}()))
        for c in 0:n-1
            h("get_cell $c", "get_cell", Dict{String,Any}("view_id" => vid, "row" => 0, "col" => c, "max_bytes" => 100))
        end
        finish()
        log_info("warm-up for DataFrames done in $(round((time_ns() - t0) / 1e6; digits=1)) ms on thread $(Threads.threadid()), " * pieces_text(pieces))
        st = (s, vid, o["columns"], busy)
        engine && return warm_engine(st)
        lock(WARM_LOCK) do
            WARM_STATE[] = st
            start_engine_warm_locked()
        end
        return true
    catch err
        log_exception("the DataFrames warm-up failed (the first open will compile instead)", err)
        return false
    end
end

"""Part 2, on a :default thread: sort, filter, search and profile each column of part 1."""
function warm_engine(st)
    t0 = time_ns()
    pieces = Pair{String,Float64}[]
    LAST_ENGINE_WARMUP[] = pieces
    s, vid, columns, busy = st
    between, finish, restart = piece_timer(busy, pieces, "start")
    try
        warm_between(busy)
        restart()
        exercise_engine(s, vid, columns; refresh=false, between)
        finish()
        log_info("engine warm-up done in $(round((time_ns() - t0) / 1e6; digits=1)) ms, " * pieces_text(pieces))
        return true
    catch err
        log_exception("the engine warm-up failed (the first sort will compile instead)", err)
        return false
    end
end
