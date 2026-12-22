# Jobs: sorts, filters and profiles that run outside the REPL thread.
#
# - The driver task of a job runs on a :default thread (Threads.@spawn :default) and spreads chunks over the
#   :default threads with `jmap`. Jobs read only snapshots (Engine.jl), never the vectors of the user.
# - `check(job)` runs between chunks (64k rows, approximately 50 ms of work at most): it throws Cancelled after
#   a cancel, and it sends progress every 250 ms. While user code runs (after a busy event), it waits for the
#   idle event with sleep (so that the thread is free), not with a busy loop. A job that stops for 10 minutes
#   is cancelled.
# - GC.safepoint() after each chunk: a long loop without one would stop the REPL thread at the next collection.
# - Without a :default thread other than the thread of the REPL (Julia 1.10 with -t 1), jobs run cooperatively
#   on the REPL thread: `check` yields every 20 ms, and the job stops at each busy event.
#
# Rules for the code here and in Engine.jl: never give a new binding to a variable that a closure captures
# (free buffers with resize!(v, 0); sizehint!(v, 0)), use `local` for the names that a closure shares with its
# function, give `scratch =` to sortperm!, and count the results before the allocation.

struct Cancelled <: Exception
    reason::String
end

mutable struct Job
    kind::Symbol
    cancelled::Threads.Atomic{Bool}
    reason::String
    busy::Any                       # () -> Bool: the busy flag of the session
    send_progress::Any              # (done, total, phase) -> nothing, or nothing
    progress::Tuple{Int,Int,String}
    plock::ReentrantLock
    last_sent::Float64
    started::Float64
    paused_s::Float64
    last_yield::Float64
    coop::Bool                      # cooperative: runs on the REPL thread
    done::Threads.Atomic{Bool}
    finish_cbs::Vector{Any}
    # the first screen of a sort (top-k rows) while the full sort runs, and the requests that wait for the job
    # (View.vlock guards the first screen, and also plock guards the requests)
    first::Union{Nothing,Vector{Int32}}
    first_version::Int
    first_nvisible::Int             # the number of visible rows of the new order (the filter can run again)
    waiting::Vector{Any}            # (ctx, answer::Function)
end

const PROGRESS_EVERY_S = 0.25
const PAUSE_LIMIT_S = 600.0
const COOP_SLICE_S = 0.02

Job(kind::Symbol; busy=() -> false, send_progress=nothing, coop::Bool=job_threads_free() == 0) =
    Job(kind, Threads.Atomic{Bool}(false), "Cancelled.", busy, send_progress, (0, 0, ""), ReentrantLock(), time(), time(), 0.0,
        time(), coop, Threads.Atomic{Bool}(false), Any[], nothing, 0, 0, Any[])

"""
The task of a job runs on the thread of the REPL. This is possible only when that thread is in the :default
pool (Julia 1.10 and 1.11 with `-t N`): the scheduler can then run any :default task there. Such a job yields
every COOP_SLICE_S, as a cooperative job does, so that a typed command waits one chunk at most.
"""
on_repl_thread() = Threads.threadid() == 1 && Threads.threadpool() === :default

"""The threads that a job can use, other than the thread of the REPL."""
job_threads_free() = Threads.nthreads(:default) - (Threads.threadpool() === :default ? 1 : 0)

cancel!(j::Job, reason::AbstractString="Cancelled.") = (j.reason = String(reason); j.cancelled[] = true; nothing)
iscancelled(j::Job) = j.cancelled[]

function set_progress!(j::Job, done::Integer, total::Integer, phase::AbstractString)
    lock(j.plock) do
        j.progress = (Int(done), Int(total), String(phase))
    end
    nothing
end

function send_progress_now(j::Job)
    f = j.send_progress
    f === nothing && return
    d, t, ph = lock(() -> j.progress, j.plock)
    isempty(ph) && return
    try
        f(d, t, ph)
    catch
    end
end

"""Between chunks: throw Cancelled, send progress, and wait while the session is busy."""
function check(j::Job)
    j.cancelled[] && throw(Cancelled(j.reason))
    now = time()
    if now - j.last_sent >= PROGRESS_EVERY_S && now - j.started >= PROGRESS_EVERY_S
        j.last_sent = now
        send_progress_now(j)
    end
    if j.busy()
        t0 = time()
        while j.busy()
            sleep(0.02)  # frees the thread (and, for a cooperative job, the REPL)
            j.cancelled[] && throw(Cancelled(j.reason))
            if time() - t0 > PAUSE_LIMIT_S
                cancel!(j, "The session stayed busy for 10 minutes.")
                throw(Cancelled(j.reason))
            end
        end
        j.paused_s += time() - t0
        j.last_yield = time()
    elseif (j.coop || on_repl_thread()) && now - j.last_yield >= COOP_SLICE_S
        yield()
        j.last_yield = time()
        j.cancelled[] && throw(Cancelled(j.reason))
    end
    GC.safepoint()
    nothing
end

function finish!(j::Job)
    cbs = lock(j.plock) do
        j.done[] = true
        c = copy(j.finish_cbs)
        empty!(j.finish_cbs)
        c
    end
    for cb in cbs
        try
            cb()
        catch
        end
    end
    nothing
end

function on_finish!(j::Job, cb)
    run_now = lock(j.plock) do
        j.done[] ? true : (push!(j.finish_cbs, cb); false)
    end
    run_now && cb()
    nothing
end

"""The ranges of 1:n in chunks of `size` (a multiple of 64, so that BitVector chunks are never shared)."""
spans(n::Int, size::Int=1 << 16) = [lo:min(n, lo + size - 1) for lo in 1:size:n]

"""
    jmap(f, j, k) -> Vector

f(i) for i in 1:k on the :default threads (dynamic scheduling, job_threads() tasks at most), with a check of
the job between items. The results are in order. Cooperatively (no other thread): on this task, in order. The
first error (or Cancelled) is thrown again after all started items are complete.
"""
function jmap(f::F, j::Job, k::Int) where {F}
    out = Vector{Any}(undef, k)
    k == 0 && return out
    next = Threads.Atomic{Int}(1)
    err = Ref{Any}(nothing)
    elock = ReentrantLock()
    if j.coop || job_threads_free() <= 0 || k == 1
        # The same worker function as the threads run, on this task: the precompile workload (one thread)
        # then compiles exactly the code that a multithreaded session runs.
        _jmap_worker(f, j, k, out, next, err, elock)
    else
        ntasks = min(k, max(1, job_threads_free()))
        @sync for _ in 1:ntasks
            Threads.@spawn :default _jmap_worker(f, j, k, out, next, err, elock)
        end
    end
    e = err[]
    e === nothing || throw(e)
    out
end

function _jmap_worker(f::F, j::Job, k::Int, out::Vector{Any}, next::Threads.Atomic{Int}, err::Base.RefValue{Any}, elock::ReentrantLock) where {F}
    while true
        i = Threads.atomic_add!(next, 1)
        i > k && break
        lock(() -> err[], elock) === nothing || break
        try
            check(j)
            out[i] = f(i)
        catch e
            lock(elock) do
                err[] === nothing && (err[] = e)
            end
            break
        end
    end
    nothing
end

"""
Collects the garbage of a job after it ends: `COLLECT_AFTER_JOB[](full)`. Agent.jl gives it to the worker,
which collects on the REPL thread while the session is idle. Without an agent (tests), it does nothing, and
Julia collects when it needs to.

Never call GC.gc on the thread of a job. A fuzz test crashed Julia 1.13.3 on Windows
(EXCEPTION_ACCESS_VIOLATION, no message) within approximately 1,500 quick sorts, sent two at a time, while the
:default task of each job ran GC.gc(false) itself. Without that call, 24,000 sorts ran without a crash. With
the collector off, there was also no crash.
"""
const COLLECT_AFTER_JOB = Ref{Any}(full -> nothing)

"""
Runs body(j) as the driver of the job (a :default task, or cooperatively a task on this thread), then
done(result, error) on that task. Never throws.
"""
function run_job!(j::Job, body::B, done::D) where {B,D}
    task = () -> begin
        local result = nothing
        local err = nothing
        try
            result = Base.invokelatest(body, j)
        catch e
            err = e
        end
        try
            Base.invokelatest(done, result, err)
        catch e
            log_exception("job completion failed", e)
        end
        finish!(j)
        # Else the garbage of the job stays committed until the next collection (measured: 4-25 ms after an
        # operation on 30M rows): the worker collects it while the session is idle (COLLECT_AFTER_JOB).
        try
            (j.coop || j.busy()) || Base.invokelatest(COLLECT_AFTER_JOB[], false)
        catch
        end
        nothing
    end
    j.coop ? (@async task()) : Threads.@spawn :default task()
    nothing
end

# ---- requests that get their reply later --------------------------------------------------------------

"""A handler returns DEFERRED when a job (or a waiting page) replies through its ReqCtx."""
struct Deferred end
const DEFERRED = Deferred()

"""
The reply channel of a request (Agent.jl makes one for each request. Tests use the default, which collects):
reply(; result, error, parts), progress(done, total, phase), later(fn): the worker runs fn() -> (result, parts)
when the session is idle, and its result or ProtoError is the reply.
"""
struct ReqCtx
    rid::Int
    reply::Any
    progress::Any
    later::Any
    replies::Vector{Any}
    events::Vector{Any}
end

function ReqCtx(rid::Int=0)
    replies = Any[]
    events = Any[]
    rep = (; result=nothing, error=nothing, parts=nothing) -> (push!(replies, (result, error, parts)); nothing)
    prog = (d, t, ph) -> (push!(events, (d, t, ph)); nothing)
    later = f -> begin
        try
            r, parts = Base.invokelatest(f)
            rep(; result=r, parts=parts)
        catch e
            e isa ProtoError ? rep(; error=e) : rep(; error=ProtoError("INTERNAL", "The agent failed: $(nameof(typeof(e))).", nothing))
        end
    end
    ReqCtx(rid, rep, prog, later, replies, events)
end
ReqCtx(rid::Int, reply, progress, later) = ReqCtx(rid, reply, progress, later, Any[], Any[])
