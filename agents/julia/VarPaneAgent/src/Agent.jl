# The agent: the connection, the new connection with backoff, the io and worker tasks, and events.
#
# - varpane-io: on the :default pool when the REPL thread is not in it, else @async. Connects, sends hello,
#   reads frames. Replies to `cancel` immediately, and with `BUSY` immediately when the busy flag is set. Puts
#   all other requests on the Channel of the worker. Never touches user objects.
# - varpane-worker: @async from start(), on the thread of the REPL. Runs the requests one at a time (through
#   invokelatest), sends events, and checks views at idle events. Julia tasks on one thread are cooperative,
#   so the worker runs only while the REPL is idle or user code yields, and it checks the busy flag first.
# - Jobs (Jobs.jl, Views.jl): sorts, filters and profiles run on :default threads over snapshots that the
#   worker took while the session was idle. The request stays in progress (the handler returned DEFERRED),
#   and the job replies to it. The worker makes the pages that waited for a job (`later`) when the session is
#   idle again.
# Each task body catches all exceptions. Nothing reaches the REPL.

const AGENT_VERSION = "0.1.0"

mutable struct Agent
    service::Service
    kind::String
    label::String
    frontend::String
    ipc::String
    token::String
    q::Channel{Any}
    events::Channel{Any}              # (method, params) for the event sender, in order
    conn::Any                         # Protocol.Connection or nothing
    stopped::Threads.Atomic{Bool}
    busy::Threads.Atomic{Bool}
    polling::Threads.Atomic{Bool}
    exec_count::Threads.Atomic{Int}
    cancelled::Set{Int}
    clock::ReentrantLock
    connects::Int
    stats::Dict{String,Threads.Atomic{Int}}
    welcomed::Threads.Atomic{Bool}
    # The link of the Jupyter bridge (the URI of the notebook), sent back in hello. "" outside kernels. An
    # argument, never an environment variable: that would go into all processes that the user starts.
    link_id::String
end

const AGENT = Ref{Union{Nothing,Agent}}(nothing)

Agent(service::Service, kind, label, frontend, ipc, token; link_id::AbstractString="") = Agent(service, kind, label, frontend, ipc, token,
    Channel{Any}(Inf), Channel{Any}(Inf), nothing, Threads.Atomic{Bool}(false), Threads.Atomic{Bool}(false), Threads.Atomic{Bool}(false),
    Threads.Atomic{Int}(0), Set{Int}(), ReentrantLock(), 0,
    Dict{String,Threads.Atomic{Int}}(k => Threads.Atomic{Int}(0) for k in ("requests", "busy", "overruns", "errors")), Threads.Atomic{Bool}(false),
    String(link_id))

is_busy(a::Agent) = a.busy[] || vsc_working()

# ---- io task --------------------------------------------------------------------------------

function io_main(a::Agent)
    attempt = 0
    while !a.stopped[]
        outcome = try
            connect_once(a)
        catch err
            log_exception("connection attempt failed unexpectedly", err)
            :failed
        end
        (outcome === :rejected || a.stopped[]) && return
        outcome === :served && (attempt = 0)
        delays = CONFIG.reconnect_delays_s
        delay = outcome === :no_welcome ? last(delays) : delays[min(attempt + 1, length(delays))]
        attempt += 1
        try
            sleep(delay)
        catch
        end
    end
end

function connect_once(a::Agent)
    conn = try
        Protocol.connect_agent(a.ipc)
    catch err
        log_debug("connect to $(a.ipc) failed: $(sprint(showerror, err))")
        return :failed
    end
    timer = Timer(_ -> close(conn), CONFIG.handshake_timeout_s)
    reply = try
        hello = Protocol.make_hello(a.token, a.kind, a.label; frontend=a.frontend, agent_version=AGENT_VERSION)
        isempty(a.link_id) || (hello["link_id"] = a.link_id)
        Protocol.send_frame(conn, hello)
        Protocol.recv_frame(conn).header
    catch err
        close(conn)
        log_info("handshake failed ($(typeof(err))); a wrong token or an extension that went away")
        return :no_welcome
    finally
        close(timer)
    end
    t = get(reply, "type", nothing)
    if t == "reject"
        close(conn)
        log_warn("the extension rejected this agent: $(get(reply, "message", ""))")
        return :rejected
    end
    if t != "welcome"
        close(conn)
        return :no_welcome
    end
    conn.decoder.max_frame_len = Protocol.MAX_FRAME_LEN
    a.connects += 1
    log_info("connected as $(get(reply, "session_id", "?")) (connection $(a.connects))")
    lock(a.clock) do
        empty!(a.cancelled)
    end
    put!(a.q, (:connected, conn))
    a.conn = conn
    a.welcomed[] = true
    try
        while !a.stopped[]
            frame = Protocol.recv_frame(conn)
            dispatch(a, conn, frame.header)
        end
    catch err
        if err isa Protocol.ConnectionClosed
            log_info("the extension closed the connection")
        elseif err isa Protocol.FramingError
            log_warn("framing error, closing: $(sprint(showerror, err))")
        else
            log_exception("reader failed", err)
        end
    finally
        a.conn = nothing
        a.welcomed[] = false
        close(conn)
        put!(a.q, (:disconnected, conn))
    end
    :served
end

function dispatch(a::Agent, conn, h::Dict{String,Any})
    if get(h, "type", nothing) != "request"
        log_debug("ignored a $(repr(get(h, "type", nothing))) frame")
        return
    end
    rid = get(h, "id", nothing)
    if !(rid isa Int && 1 <= rid <= MAX_SAFE_INT)  # the response sends it back: below 2^53
        log_warn("request without a valid id: $(repr(get(h, "method", nothing)))")
        return
    end
    if get(h, "method", nothing) == "cancel"
        p = get(h, "params", nothing)
        target = p isa Dict ? get(p, "id", nothing) : nothing
        if !(target isa Int && 1 <= target <= MAX_SAFE_INT)
            reply(a, conn, rid; error=bad_request("id must be a positive integer"))
            return
        end
        lock(a.clock) do
            push!(a.cancelled, target)
        end
        # A running job stops at its next chunk. The worker replies to a request that waits for a job.
        s = a.service
        j = lock(() -> get(s.inflight, target, nothing), s.ilock)
        if j !== nothing
            cancel!(j)
        else
            put!(a.q, (:call, () -> service_cancel!(s, target)))
        end
        reply(a, conn, rid; result=Dict{String,Any}())
        return
    end
    if is_busy(a)
        Threads.atomic_add!(a.stats["busy"], 1)
        reply(a, conn, rid; error=busy_error())
        return
    end
    put!(a.q, (:req, conn, h))
end

# ---- worker task ------------------------------------------------------------------------------

function worker_main(a::Agent)
    while true
        item = try
            take!(a.q)
        catch
            return
        end
        try
            k = item[1]
            if k === :stop
                return
            elseif k === :req
                run_request(a, item[2], item[3])
            elseif k === :idle
                on_idle(a)
            elseif k === :connected || k === :disconnected
                reset!(a.service)
            elseif k === :call
                Base.invokelatest(item[2])  # defined after this task started: use the latest world
            end
        catch err
            log_exception("worker step failed", err)
        end
    end
end

function on_idle(a::Agent)
    touch_activity!()
    s = a.service
    s.generation += 1
    send_event(a, "idle", Dict{String,Any}("generation" => s.generation, "exec_count" => a.exec_count[]))
    if !isempty(s.views.views) && !is_busy(a)
        for (vid, reason) in Base.invokelatest(stale_views!, s)
            send_event(a, "view_stale", Dict{String,Any}("view_id" => vid, "reason" => reason))
        end
    end
    rewrap_prompts!()
    maybe_warm!(() -> is_busy(a))
end

"""
Runs one request in the latest world (packages that loaded after the agent are visible) and changes each
exception into a protocol error: ProtoErrors without change, all others as INTERNAL (logged).
Returns (result, payload parts, error).
"""
function execute(s::Service, method, params)
    try
        r, p = Base.invokelatest(handle, s, method, params)
        return r, p, nothing
    catch e
        e isa ProtoError && return nothing, nothing, e
        log_exception("$method failed", e)
        return nothing, nothing, ProtoError("INTERNAL", "The agent failed: $(nameof(typeof(e))).")
    end
end

is_cancelled(a::Agent, rid::Int) = lock(() -> rid in a.cancelled, a.clock)

function take_cancelled!(a::Agent, rid::Int)
    lock(a.clock) do
        rid in a.cancelled ? (delete!(a.cancelled, rid); true) : false
    end
end

function run_request(a::Agent, conn, h::Dict{String,Any})
    conn === a.conn || return  # from a connection that closed
    touch_activity!()  # the user looks at the pane or a table: the warm-up waits
    rid = h["id"]::Int
    method = get(h, "method", nothing)
    take_cancelled!(a, rid) && return reply(a, conn, rid; error=cancelled_error())
    if is_busy(a)
        Threads.atomic_add!(a.stats["busy"], 1)
        return reply(a, conn, rid; error=busy_error())
    end
    Threads.atomic_add!(a.stats["requests"], 1)
    t0 = time_ns()
    params = get(h, "params", nothing)
    params === nothing && (params = Dict{String,Any}())
    a.service.ctx = request_ctx(a, conn, rid)
    result, parts, err = execute(a.service, method, params)
    result === DEFERRED && return  # a job (or a waiting page) replies to it
    err !== nothing && err.code == "INTERNAL" && Threads.atomic_add!(a.stats["errors"], 1)
    ms = (time_ns() - t0) / 1e6
    if ms > CONFIG.request_budget_ms
        Threads.atomic_add!(a.stats["overruns"], 1)
        log_warn("$method took $(round(ms; digits=1)) ms (budget $(CONFIG.request_budget_ms) ms)")
    end
    take_cancelled!(a, rid) && return reply(a, conn, rid; error=cancelled_error())
    method == "open_view" && err === nothing && table_opened!()  # the warm-up of the engine can run now
    err === nothing ? reply(a, conn, rid; result=result, parts=parts) : reply(a, conn, rid; error=err)
end

# ---- replies from jobs ---------------------------------------------------------------------------

"""The reply channel of one request, usable from all threads (the connection locks its writes)."""
function request_ctx(a::Agent, conn, rid::Int)
    rep = (; result=nothing, error=nothing, parts=nothing) -> begin
        conn === a.conn || return nothing  # else the ID can belong to a request of the new connection
        lock(() -> delete!(a.cancelled, rid), a.clock)
        error === nothing ? reply(a, conn, rid; result=result, parts=parts) : reply(a, conn, rid; error=error)
    end
    prog = (d, t, ph) -> (conn === a.conn && send_event(a, "progress",
        Dict{String,Any}("id" => rid, "done" => Int(d), "total" => Int(t), "phase" => String(ph))); nothing)
    later = f -> (put!(a.q, (:call, () -> run_later(a, conn, rid, f))); nothing)
    ReqCtx(rid, rep, prog, later)
end

"""A request that waited for a job: the worker makes it now, when the session is idle."""
function run_later(a::Agent, conn, rid::Int, f)
    conn === a.conn || return
    take_cancelled!(a, rid) && return reply(a, conn, rid; error=cancelled_error())
    if is_busy(a)
        Timer(_ -> put!(a.q, (:call, () -> run_later(a, conn, rid, f))), 0.02)
        return
    end
    a.service.ctx = request_ctx(a, conn, rid)
    try
        r, parts = Base.invokelatest(f)
        reply(a, conn, rid; result=r, parts=parts)
    catch e
        if e isa ProtoError
            reply(a, conn, rid; error=e)
        else
            log_exception("a deferred request failed", e)
            reply(a, conn, rid; error=ProtoError("INTERNAL", "The agent failed: $(nameof(typeof(e))).", nothing))
        end
    end
    nothing
end

"""Runs f() on the worker when the session is idle and returns its value (the snapshot of one more column
for a job, for search). From the thread of the worker (cooperative jobs), it runs immediately."""
function on_worker(a::Agent, f)
    ch = Channel{Any}(1)
    put!(a.q, (:call, () -> _on_worker_attempt(a, f, ch)))
    r, e = take!(ch)
    e === nothing || throw(e)
    r
end

function _on_worker_attempt(a::Agent, f, ch::Channel{Any})
    if is_busy(a)
        Timer(_ -> put!(a.q, (:call, () -> _on_worker_attempt(a, f, ch))), 0.02)
        return
    end
    put!(ch, try
        (Base.invokelatest(f), nothing)
    catch e
        (nothing, e)
    end)
    nothing
end

# ---- sending ------------------------------------------------------------------------------------

function reply(a::Agent, conn, rid::Int; result=nothing, error::Union{Nothing,ProtoError}=nothing, parts=nothing)
    frame = error === nothing ? Dict{String,Any}("type" => "response", "id" => rid, "result" => result) :
            Dict{String,Any}("type" => "response", "id" => rid, "error" => error_json(error))
    try
        parts === nothing ? Protocol.send_frame(conn, frame) : Protocol.send_frame(conn, frame, parts)
    catch err
        err isa Protocol.ConnectionClosed && return
        log_exception("sending a response failed", err)
        if error === nothing
            try
                Protocol.send_frame(conn, Dict{String,Any}("type" => "response", "id" => rid,
                    "error" => Dict{String,Any}("code" => "INTERNAL", "message" => "The agent could not encode the reply.")))
            catch
            end
        end
    end
    nothing
end

const LAST_JOB_GC = Ref(0.0)

"""
The garbage collection of a completed job (Jobs.jl, COLLECT_AFTER_JOB), on the worker while the session is
idle. Quick jobs in sequence share one young collection every 250 ms. A full collection (after an
OutOfMemoryError) always runs.
"""
function collect_if_idle(a::Agent, full::Bool)
    is_busy(a) && return nothing
    t = time()
    !full && t - LAST_JOB_GC[] < 0.25 && return nothing
    GC.gc(full)
    LAST_JOB_GC[] = time()
    nothing
end

"""Puts an event in the queue of the sender task, which sends the events in order."""
send_event(a::Agent, method::String, params::Dict{String,Any}) = (put!(a.events, (method, params)); nothing)

"""
The event sender: on a :default thread when the REPL thread is not in that pool, so that a `busy` event can
go out while user code runs without a yield (when libuv lets it). All events go through here, so that they
keep their order: hooks put `busy` in the queue directly. `idle` comes from the worker after it increased the
generation.
"""
function sender_main(a::Agent)
    while true
        item = try
            take!(a.events)
        catch
            return
        end
        item === :stop && return
        try
            _send_event(a, item[1], item[2])
        catch err
            log_exception("sending an event failed", err)
        end
    end
end

function _send_event(a::Agent, method::String, params::Dict{String,Any})
    c = a.conn
    if c === nothing
        log_debug("$method event dropped: not connected")
        return
    end
    try
        Protocol.send_frame(c, Dict{String,Any}("type" => "event", "method" => method, "params" => params))
    catch err
        log_debug("$method event not sent: $(typeof(err))")
    end
    nothing
end

# ---- lifecycle ----------------------------------------------------------------------------------

"""
    start(kind=:repl; ns=Main, ipc=ENV["VARPANE_IPC"], token=ENV["VARPANE_TOKEN"], link_id="")

Starts the agent one time for each process: the io and worker tasks, and the hooks of the session. Never throws.

- `:repl`: the REPL hooks. Call it on the thread of the REPL (startup.jl, or the REPL itself for attach).
- `:kernel` (the snippet of the Jupyter bridge, through kernel.jl): the pre-, post- and post-error hooks of
  IJulia. The agent finds IJulia in Base.loaded_modules and never loads it. Without IJulia, the agent stays off.
  Called in the request task of IJulia, so the worker runs on thread 1 of the kernel, while the kernel is idle
  or a cell yields. A second call with the same link ID does nothing. With a different link ID, or with a
  `:repl` agent that the startup.jl line started in this kernel, the old agent stops and the new agent replaces it.
"""
function start(kind::Symbol=:repl; ns=Main, ipc=get(ENV, "VARPANE_IPC", ""), token=get(ENV, "VARPANE_TOKEN", ""),
        label=nothing, hooks::Bool=true, load_ms::Real=0.0, link_id::AbstractString="", log_dir::AbstractString="",
        ijulia::Union{Nothing,Module}=nothing, settings::AbstractDict=Dict{String,String}())
    try
        isempty(log_dir) || set_log_dir!(log_dir)
        cur = AGENT[]
        if cur !== nothing
            if kind === :kernel && !(cur.kind == "kernel" && cur.link_id == link_id)
                log_info("replacing the running $(cur.kind) agent (link $(repr(cur.link_id)) -> $(repr(link_id)))")
                stop("relinked")
            else
                return cur
            end
        end
        load_settings!(CONFIG, ENV, settings)
        if ENDIAN_BOM != 0x04030201
            log_warn("big-endian hosts are not supported; the agent stays off")
            return nothing
        end
        if isempty(ipc) || isempty(token)
            log_warn("VARPANE_IPC or VARPANE_TOKEN is not set; the agent stays off")
            return nothing
        end
        IJ = nothing
        if kind === :kernel
            IJ = ijulia === nothing ? get(Base.loaded_modules, PKG_IJULIA, nothing) : ijulia  # tests give a fake
            if IJ === nothing
                log_warn("start(:kernel): IJulia is not loaded in this process; the agent stays off")
                return nothing
            end
            frontend = "ijulia"
            label === nothing && (label = "Julia $(VERSION.major).$(VERSION.minor)")
        else
            frontend = get(ENV, "JULIA_VSCODE_REPL", "") == "1" ? "vscode-julia" : "basic"
            label === nothing && (label = "Julia REPL")
        end
        a = Agent(Service(ns), kind === :kernel ? "kernel" : "repl", label, frontend, ipc, token; link_id=link_id)
        a.service.busy = () -> is_busy(a)
        a.service.on_worker = f -> on_worker(a, f)
        a.service.is_cancelled = rid -> is_cancelled(a, rid)
        AGENT[] = a
        @async worker_main(a)
        spawn_default(() -> io_main(a))
        spawn_default(() -> sender_main(a))
        COLLECT_AFTER_JOB[] = full -> (try put!(a.q, (:call, () -> collect_if_idle(a, full))) catch end; nothing)
        if kind === :kernel
            install_kernel_hooks!(IJ)
        elseif kind === :repl && hooks
            if isdefined(Base, :active_repl) && Base.active_repl !== nothing
                install_repl_hooks(Base.active_repl)
            else
                atreplinit(install_repl_hooks)
            end
        end
        atexit(() -> stop("exit"))
        log_info("VarPaneAgent $AGENT_VERSION started on Julia $VERSION in $(round(load_ms; digits=1)) ms ($kind, $frontend; threads $(Threads.nthreads(:default))+$(Threads.nthreads(:interactive)), REPL thread pool $(Threads.threadpool())$(isempty(link_id) ? "" : ", link $(repr(link_id))"))")
        return a
    catch err
        log_exception("start failed", err)
        return nothing
    end
end

"""Stops the agent: sends `bye` (waits bye_timeout_ms at most), closes the socket, and ends the tasks."""
function stop(reason::String="stopped")
    a = AGENT[]
    a === nothing && return nothing
    try
        remove_kernel_hooks!()
        COLLECT_AFTER_JOB[] = full -> nothing
        a.stopped[] = true
        c = a.conn
        if c !== nothing
            done = Threads.Atomic{Bool}(false)
            @async begin
                try
                    Protocol.send_frame(c, Dict{String,Any}("type" => "event", "method" => "bye", "params" => Dict{String,Any}("reason" => reason)))
                catch
                end
                done[] = true
            end
            timedwait(() -> done[], CONFIG.bye_timeout_ms / 1000; pollint=0.005)
            close(c)
        end
        put!(a.q, (:stop,))
        put!(a.events, :stop)
    catch
    end
    AGENT[] = nothing
    nothing
end

"""Starts the agent in a session where it did not load at startup (the REPL already runs)."""
attach(; kwargs...) = start(:repl; kwargs...)
