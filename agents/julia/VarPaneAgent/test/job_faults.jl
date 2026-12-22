# Fault injection for jobs, in this process. faults.jl includes this file (its helpers: exec, code, np, FakeExt
# and fx_*). The REPL part is test/julia-faults.test.ts, and the kernel part is kernel.jl.
#
# 1. A user thread resizes the table, gives it a new value or frees it during a snapshot, a sort and a filter.
# 2. The socket drops during a sort: the job stops, nothing goes out, and a new connection operates.
# 3. Cancel at each job phase, and after the completion.
# 5. Hostile values: the engine never calls an isless, == or hash that throws or loops. Vector{Any}.
# 6. A busy session: the job stops. The command of the user takes the same time as alone (within 5%).
# 8. A regex that backtracks: the match limit of PCRE gives BAD_REQUEST. The user can cancel a slow regex.
# 9. A new sort or filter replaces a running job: the view versions never go down, also if the old job ends late.

struct Evil6
    x::Int
end
const EVIL_CALLS = Threads.Atomic{Int}(0)
Base.isless(::Evil6, ::Evil6) = (Threads.atomic_add!(EVIL_CALLS, 1); error("isless"))
Base.:(==)(::Evil6, ::Evil6) = (Threads.atomic_add!(EVIL_CALLS, 1); while true end)
Base.hash(::Evil6, h::UInt) = (Threads.atomic_add!(EVIL_CALLS, 1); error("hash"))

const RID6 = Ref(5000)
"""Starts a request on the Service. Returns (rid, ctx, the immediate result or DEFERRED, or (:error, code))."""
function start6(s, method; kw...)
    RID6[] += 1
    ctx = VA.ReqCtx(RID6[])
    s.ctx = ctx
    r = try
        first(VA.handle(s, method, Dict{String,Any}(String(k) => v for (k, v) in kw)))
    catch e
        e isa VA.ProtoError || rethrow()
        (:error, e.code)
    end
    RID6[], ctx, r
end
function wait6(ctx; timeout=60)
    t0 = time()
    while isempty(ctx.replies)
        time() - t0 > timeout && error("no reply within $timeout s")
        sleep(0.002)
    end
    res, err, _ = ctx.replies[1]
    err === nothing ? res : (:error, err.code)
end
function call6f(s, method; kw...)
    _, ctx, r = start6(s, method; kw...)
    r === VA.DEFERRED ? wait6(ctx) : r
end
K6(c, d=false) = Any[Dict{String,Any}("col" => c, "desc" => d, "nulls_last" => true)]
open6f(s, name) = exec(s, "open_view"; path=np(name))[1]["view_id"]
jobof(s, rid) = lock(() -> get(s.inflight, rid, nothing), s.ilock)

"""
A request whose job stops at two points until the test opens them: before its first chunk (`start`), and
immediately after its first screen (`rest`, where a cancel cannot stop it).
"""
struct Gated6
    start::Base.Event
    rest::Base.Event
    first::Base.Event
    ctx::Any
end
function gated6(s, method; kw...)
    start, rest, first = Base.Event(), Base.Event(), Base.Event()
    c = VA.ReqCtx(0)
    ctx = VA.ReqCtx(0, c.reply, (d, t, ph) -> (ph == "first_screen" && (notify(first); wait(rest)); nothing), c.later, c.replies, c.events)
    s.busy = () -> (wait(start); false)
    s.ctx = ctx
    @test VA.handle(s, method, Dict{String,Any}(String(k) => v for (k, v) in kw))[1] === VA.DEFERRED
    Gated6(start, rest, first, ctx)
end
open6!(g::Gated6) = (notify(g.start); notify(g.rest))
"""Opens all gates and gives the result, or (:error, code)."""
end6(g::Gated6) = (open6!(g); wait6(g.ctx))
wait_first6(g::Gated6) = (notify(g.start); @test timedwait(() -> g.first.set, 30.0) === :ok)

"""A source that calls a hook before each snapshot, on the worker."""
struct HookSource6 <: VA.Source
    inner::VA.Source
    hook::Any
end
VA.src_nrows(h::HookSource6) = VA.src_nrows(h.inner)
VA.src_columns(h::HookSource6) = VA.src_columns(h.inner)
VA.src_fingerprint(h::HookSource6, x) = VA.src_fingerprint(h.inner, x)
VA.src_shape_key(h::HookSource6, x) = VA.src_shape_key(h.inner, x)
VA.src_snapshot(h::HookSource6, x, c::Int) = (h.hook(); VA.src_snapshot(h.inner, x, c))

@testset "job faults (in process)" begin
    @testset "1. a user thread resizes the table during snapshots, sorts and filters: OK or STALE" begin
        trace("job faults: 1. resize")
        v = rand(300_000)
        s = VA.Service(Dict{Symbol,Any}(:v => v))
        vid = open6f(s, :v)
        stop = Threads.Atomic{Bool}(false)
        task = Threads.@spawn :default begin
            while !stop[]
                append!(v, rand(10_000))
                deleteat!(v, 1:10_000)
                resize!(v, 250_000)
                append!(v, rand(50_000))
                yield()
            end
        end
        outcomes = Dict{Any,Int}()
        bad = 0
        for i in 1:60
            m = (:sort, :filter, :profile)[mod1(i, 3)]
            r = m === :sort ? call6f(s, "set_sort"; view_id=vid, keys=K6(0, isodd(i))) :
                m === :filter ? call6f(s, "set_filter"; view_id=vid, filters=Any[Dict{String,Any}("col" => 0, "op" => "range", "max" => 0.5)]) :
                call6f(s, "column_profile"; view_id=vid, col=0, kind="range")
            k = r isa Tuple ? r[2] : "OK"
            outcomes[k] = get(outcomes, k, 0) + 1
            if k == "OK" && m === :sort
                st = @atomic s.views.views[vid].state
                sort(st.perm) == 1:st.nrows || (bad += 1)
            end
            k == "STALE" && (vid = open6f(s, :v))
        end
        stop[] = true
        wait(task)
        @test issubset(keys(outcomes), Set(["OK", "STALE"]))
        @test get(outcomes, "STALE", 0) > 0
        @test bad == 0
    end

    @testset "1. the table rebound and freed while a job runs" begin
        trace("job faults: 1. rebind and free")
        ns = Dict{Symbol,Any}(:t => (x=rand(2_000_000),))
        s = VA.Service(ns)
        s.busy = () -> (sleep(0.002); false)  # makes each chunk slower
        vid = open6f(s, :t)
        _, ctx, r = start6(s, "set_sort"; view_id=vid, keys=K6(0))
        @test r === VA.DEFERRED
        ns[:t] = (x=[1.0],)       # a new value
        GC.gc()
        @test wait6(ctx) isa Dict  # the job sorted its snapshot
        delete!(ns, :t)
        GC.gc(); GC.gc()
        reasons = VA.stale_views!(s)
        @test !isempty(reasons) && reasons[1][2] in ("removed", "data_changed")
    end

    @testset "3. cancel at every phase; a cancel after completion" begin
        trace("job faults: 3. cancel")
        n = 400_000
        words = ["https://example.com/items/$(i % 3)/xxxxxxxxxxxx/$(lpad(i % 50_000, 5, '0'))" for i in 1:n]
        ns = Dict{Symbol,Any}(:a => (x=rand(n),), :w => (s=words, x=rand(n), l=[string(i % 500) for i in 1:n]))
        s = VA.Service(ns)
        s.busy = () -> (sleep(0.004); false)
        s.on_worker = f -> (sleep(0.3); f())  # the column snapshots of the search take some time
        cases = [("set_sort", :a, (keys=K6(0),), "first_screen"), ("set_sort", :a, (keys=K6(0, true),), "sort"),
            ("set_sort", :w, (keys=K6(0),), "refine"), ("set_filter", :a, (filters=Any[Dict{String,Any}("col" => 0, "op" => "range", "min" => 0.2)],), "filter"),
            ("set_filter", :w, (filters=Any[], search=Dict{String,Any}("text" => "items/1")), "snapshot"),
            ("set_filter", :w, (filters=Any[], search=Dict{String,Any}("text" => "items/1")), "search"),
            ("column_profile", :w, (col=2, kind="levels"), "profile"), ("column_profile", :w, (col=1, kind="range"), "profile")]
        for (method, name, params, phase) in cases
            vid = open6f(s, name)
            before = (@atomic s.views.views[vid].state)
            rid, ctx, r = start6(s, method; view_id=vid, params...)
            @test r === VA.DEFERRED
            hit = false
            t0 = time()
            while time() - t0 < 30 && isempty(ctx.replies)
                j = jobof(s, rid)
                if j !== nothing
                    hit = phase == "first_screen" ? j.first !== nothing : lock(() -> j.progress[3], j.plock) == phase
                    hit && (VA.service_cancel!(s, rid); break)
                end
                sleep(0.0005)
            end
            r = wait6(ctx)
            ok = hit && r == (:error, "CANCELLED")
            ok || @info "cancel case" method name phase hit r
            @test ok
            st = @atomic s.views.views[vid].state
            @test st.keys == before.keys && st.filters == before.filters  # the old state, possibly with a new version
            @test code(exec(s, "get_page"; view_id=vid, row_start=0, row_count=3, columns=Any[0])) == "OK"
        end
        s.busy = () -> false
        vid = open6f(s, :a)
        rid, ctx, _ = start6(s, "set_sort"; view_id=vid, keys=K6(0))
        r = wait6(ctx)
        @test VA.service_cancel!(s, rid) == false
        @test (@atomic s.views.views[vid].state).version == r["view_version"]
    end

    @testset "5. hostile values are never compared; Vector{Any} is not sortable" begin
        trace("job faults: 5. hostile")
        EVIL_CALLS[] = 0
        s = VA.Service(Dict{Symbol,Any}(:h => (e=[Evil6(i) for i in 1:5000], a=Any[isodd(i) ? i : string(i) for i in 1:5000], x=collect(1:5000))))
        o = exec(s, "open_view"; path=np(:h))[1]
        @test [c["sortable"] for c in o["columns"]] == [false, false, true]
        vid = o["view_id"]
        for c in (0, 1)
            @test call6f(s, "set_sort"; view_id=vid, keys=K6(c)) == (:error, "UNSUPPORTED")
            @test call6f(s, "set_filter"; view_id=vid, filters=Any[Dict{String,Any}("col" => c, "op" => "is_missing")]) == (:error, "UNSUPPORTED")
            @test call6f(s, "column_profile"; view_id=vid, col=c, kind="levels") == (:error, "UNSUPPORTED")
        end
        r = call6f(s, "set_filter"; view_id=vid, filters=Any[], search=Dict{String,Any}("text" => "12"))
        @test r isa Dict && r["nrows_visible"] == 1  # only x == 12. The search does not examine the object columns
        @test call6f(s, "set_sort"; view_id=vid, keys=Any[Dict{String,Any}("col" => 2, "desc" => true, "nulls_last" => true), K6(0)[1]]) == (:error, "UNSUPPORTED")
        @test EVIL_CALLS[] == 0
    end

    @testset "6. a busy session: the job pauses; the user's command is not slowed" begin
        trace("job faults: 6. busy")
        busy = Threads.Atomic{Bool}(false)
        s = VA.Service(Dict{Symbol,Any}(:b => (x=rand(6_000_000),)))
        s.busy = () -> busy[]
        vid = open6f(s, :b)
        y = rand(5_000_000)
        function command()
            t0 = time_ns()
            acc = 0.0
            for k in eachindex(y)
                acc += sqrt(y[k])
            end
            (time_ns() - t0) / 1e9, acc
        end
        command()
        alone = minimum(first(command()) for _ in 1:5)
        rid, ctx, r = start6(s, "set_sort"; view_id=vid, keys=K6(0))
        sleep(0.03)
        busy[] = true          # the command of the user starts: the job stops at its next chunk
        sleep(0.05)
        during = minimum(first(command()) for _ in 1:5)
        @test isempty(ctx.replies)   # stopped, not complete
        busy[] = false
        @test wait6(ctx) isa Dict
        ok = during <= alone * 1.05 + 0.002
        ok || @info "busy session" alone during
        @test ok
    end

    @testset "8. regular expressions: the match limit is BAD_REQUEST; a slow one is cancellable" begin
        trace("job faults: 8. regex")
        s = VA.Service(Dict{Symbol,Any}(:r => (s=fill("a"^28 * "!", 20_000),), :q => (s=fill("a"^19 * "!", 20_000),)))
        vid = open6f(s, :r)
        t = @elapsed r = call6f(s, "set_filter"; view_id=vid, filters=Any[Dict{String,Any}("col" => 0, "op" => "regex", "text" => "(a+)+\$")])
        @test r == (:error, "BAD_REQUEST")
        @test t < 10
        vid = open6f(s, :q)
        rid, ctx, _ = start6(s, "set_filter"; view_id=vid, filters=Any[Dict{String,Any}("col" => 0, "op" => "regex", "text" => "(a+)+\$")])
        sleep(0.5)
        t0 = time()
        VA.service_cancel!(s, rid)
        r = wait6(ctx)
        @test r == (:error, "CANCELLED") || r isa Dict  # complete before the cancel on a fast machine
        @test time() - t0 < 10
    end

    @testset "9. a new job replaces a job that showed its first screen" begin
        trace("job faults: 9. replaced jobs")
        x = rand(20_000)
        up, down = sortperm(x), sortperm(x; rev=true)
        half = Any[Dict{String,Any}("col" => 0, "op" => "range", "max" => 0.5)]
        s = VA.Service(Dict{Symbol,Any}(:a => (x=x,)))
        versions = Int[]  # as the client sees them, in results and pages
        see!(v) = (push!(versions, v); v)
        """(version, row numbers) of the first 5 rows. The grid discards a page with a lower version than before."""
        function page9(vid)
            h, parts = VA.handle(s, "get_page", Dict{String,Any}("view_id" => vid, "row_start" => 0, "row_count" => 5, "columns" => Any[0]))
            see!(h["view_version"])
            haskey(h, "row_ids") || return h["view_version"], collect(1:5)
            ref = h["row_ids"]["values"]
            bytes = reduce(vcat, (Vector{UInt8}(p) for p in parts))[ref["offset"]+1:ref["offset"]+ref["length"]]
            h["view_version"], Int.(collect(reinterpret(Int32, bytes))) .+ 1
        end
        """Opens the view and starts sort A up to its first screen. Gives (view ID, A, version of the first screen)."""
        function first9()
            empty!(versions)
            vid = open6f(s, :a)
            see!(1)
            a = gated6(s, "set_sort"; view_id=vid, keys=K6(0))
            wait_first6(a)
            v, rows = page9(vid)
            @test v > 1 && rows == up[1:5]
            vid, a, v
        end
        """B completes: its result and the pages after it agree."""
        function finish9(vid, b, rows)
            r = end6(b)
            @test r isa Dict
            see!(r["view_version"])
            @test page9(vid) == (r["view_version"], rows)
            r
        end
        cases = [("sort", "set_sort", (keys=K6(0, true),), down[1:5]), ("clear the sort", "set_sort", (keys=Any[],), collect(1:5)),
            ("filter", "set_filter", (filters=half,), findall(<=(0.5), x)[1:5])]
        @testset "B is a $name" for (name, method, params, rows) in cases
            # A ends before B commits.
            vid, a, shown = first9()
            b = gated6(s, method; view_id=vid, params...)
            v, got = page9(vid)     # the old rows come back when B starts, at a new version
            @test v > shown && got == 1:5
            @test end6(a) == (:error, "CANCELLED")
            page9(vid)
            finish9(vid, b, rows)
            @test issorted(versions)
            # A ends after B commits.
            vid, a, _ = first9()
            b = gated6(s, method; view_id=vid, params...)
            r = finish9(vid, b, rows)
            @test end6(a) == (:error, "CANCELLED")
            @test page9(vid) == (r["view_version"], rows)
            @test issorted(versions)
        end
        @testset "A ends during the first screen of B" begin
            vid, a, shown = first9()
            b = gated6(s, "set_sort"; view_id=vid, keys=K6(0, true))
            wait_first6(b)
            v, rows = page9(vid)
            @test v > shown && rows == down[1:5]
            @test end6(a) == (:error, "CANCELLED")
            @test page9(vid) == (v, down[1:5])
            finish9(vid, b, down[1:5])
            @test issorted(versions)
        end
        @testset "a cancel, then B before the revert of A" begin
            vid, a, _ = first9()
            VA.cancel!(@atomic s.views.views[vid].job)
            b = gated6(s, "set_sort"; view_id=vid, keys=K6(0, true))
            @test end6(a) == (:error, "CANCELLED")
            page9(vid)
            finish9(vid, b, down[1:5])
            @test issorted(versions)
        end
        @testset "a filter that commits while a sort starts is not lost" begin
            vid = open6f(s, :a)
            view = s.views.views[vid]
            a = gated6(s, "set_filter"; view_id=vid, filters=half)
            source = view.source
            view.source = HookSource6(source, () -> end6(a))  # the filter completes during the snapshot of the sort
            b = gated6(s, "set_sort"; view_id=vid, keys=K6(0, true))
            view.source = source
            ra = end6(a)
            @test ra isa Dict
            rb = finish9(vid, b, filter(i -> x[i] <= 0.5, down)[1:5])
            @test rb["view_version"] > ra["view_version"]
            @test rb["nrows_visible"] == ra["nrows_visible"]
        end
    end

    @testset "2. the socket dropped mid-sort: the job stops; nothing is sent; reconnect" begin
        trace("job faults: 2. socket dropped")
        path = pipe_name() * "-$(time_ns())"  # Test sets a new RNG seed for each testset: use a new name
        token = "t" * string(rand(UInt64))
        server = listen(path)
        fx = FakeExt(server, nothing, VA.Protocol.FrameDecoder(), Any[], Dict{Int,Any}())
        ns = Dict{Symbol,Any}(:big => (x=rand(3_000_000),))
        saved = copy(VA.CONFIG.reconnect_delays_s)
        VA.CONFIG.reconnect_delays_s = [0.05, 0.1]
        a = VA.start(:none; ns=ns, ipc=path, token=token, hooks=false)
        try
            fx_accept!(fx, token)
            fx_send(fx, 1, "open_view", Dict("path" => np(:big)))
            vid = fx_response(fx, 1).header["result"]["view_id"]
            fx_send(fx, 2, "set_sort", Dict("view_id" => vid, "keys" => K6(0)))
            # wait for the first screen, then hold the job with the busy flag and drop the socket
            t0 = time()
            local j = nothing
            while time() - t0 < 20
                j = lock(() -> get(a.service.inflight, 2, nothing), a.service.ilock)
                (j !== nothing && j.first !== nothing) && break
                sleep(0.0005)
            end
            @test j !== nothing
            a.busy[] = true
            close(fx.sock)
            fx_accept!(fx, token)
            t0 = time()
            while !j.cancelled[] && time() - t0 < 10
                sleep(0.005)
            end
            @test j.cancelled[]          # the disconnect reset the views, which cancels their jobs
            a.busy[] = false
            t0 = time()
            while !j.done[] && time() - t0 < 20
                sleep(0.005)
            end
            @test j.done[]
            fx_send(fx, 3, "list_variables", Dict())
            @test haskey(fx_response(fx, 3).header, "result")
            @test isempty(fx.stash)       # no reply to request 2 on the new connection
            fx_send(fx, 4, "get_page", Dict("view_id" => vid, "row_start" => 0, "row_count" => 1, "columns" => [0]))
            @test fx_response(fx, 4).header["error"]["code"] == "NOT_FOUND"
            @test a.stats["errors"][] == 0
        finally
            a.busy[] = false
            VA.CONFIG.reconnect_delays_s = saved
            VA.stop("test")
            try close(fx.sock) catch end
            close(server)
        end
    end
end
