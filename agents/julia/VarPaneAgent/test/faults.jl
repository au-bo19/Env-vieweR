# The fault-injection tests, the part in this process. At least one case for each safety rule. The end-to-end
# part (a real REPL that the startup line loads, with the same hostile values) is test/julia-faults.test.ts.
using Sockets

include(joinpath(@__DIR__, "support", "Hostile.jl"))
const H = Hostile

exec(s, method; kw...) = VarPaneAgent.execute(s, method, Dict{String,Any}(String(k) => v for (k, v) in kw))
code(r) = r[3] === nothing ? "OK" : r[3].code
np(n) = Any[Dict{String,Any}("name" => String(n))]
calls(k) = get(H.CALLS, k, 0)
"""Progress on stderr when VARPANE_TEST_TRACE is set (to find a hang)."""
trace(msg) = haskey(ENV, "VARPANE_TEST_TRACE") && (println(stderr, "[faults] ", msg); flush(stderr))

struct Boom
    x::Int
end
struct BoomAdapter <: VarPaneAgent.Adapter
    what::Symbol
end
const VA = VarPaneAgent
VA.adapter_matches(a::BoomAdapter, T) = T === Boom
VA.adapter_info(a::BoomAdapter, x) = a.what === :info ? error("info failed") :
    Dict{String,Any}("kind" => "table", "summary" => "Boom", "shape" => [1, 1], "has_children" => true, "viewable" => true)
VA.adapter_children(a::BoomAdapter, x, o, l) = error("children failed")
VA.adapter_open(a::BoomAdapter, x) = a.what === :open ? error("open failed") : BoomSource(a.what)
struct BoomSource <: VA.Source
    what::Symbol
end
VA.src_nrows(::BoomSource) = 10
VA.src_columns(::BoomSource) = Any[Dict{String,Any}("name" => "a", "logical_type" => "int64", "type_name" => "Int64", "nullable" => false, "sortable" => false, "filterable" => false)]
VA.src_fingerprint(::BoomSource, x) = 1
VA.src_shape_key(::BoomSource, x) = 1
VA.src_write!(b::BoomSource, x, w, c, s, dk) = error("write failed")
VA.src_cell(b::BoomSource, x, r, c) = error("cell failed")

function with_adapter(f, a)
    VA.register_adapter!(a)
    try
        f()
    finally
        filter!(x -> x !== a, VA.EXTRA_ADAPTERS)
        VA.TYPE_CACHE.world = 0
    end
end

# A fake extension on a real pipe: it accepts the agent, replies to hello, and sends requests.
mutable struct FakeExt
    server::Any
    sock::Any
    dec::VA.Protocol.FrameDecoder
    inbox::Vector{Any}
    stash::Dict{Int,Any}   # the responses that arrived during the wait for a different ID
end
pipe_name() = Sys.iswindows() ? "\\\\.\\pipe\\varpane-jltest-$(rand(UInt32))" : joinpath(tempdir(), "varpane-jltest-$(rand(UInt32)).sock")
function fx_next(fx; timeout=10.0)
    # eof and readavailable wait until data arrives: a timer closes the socket, so that a frame that does not
    # come fails the test, and the tests do not hang.
    timedout = Ref(false)
    sock = fx.sock
    t = Timer(_ -> (timedout[] = true; try close(sock) catch end), timeout)
    try
        while isempty(fx.inbox)
            (timedout[] || eof(sock)) && error(timedout[] ? "no frame within $timeout s" : "the agent closed the connection")
            append!(fx.inbox, VA.Protocol.feed!(fx.dec, readavailable(sock)))
        end
    finally
        close(t)
    end
    timedout[] && isempty(fx.inbox) && error("no frame within $timeout s")
    popfirst!(fx.inbox)
end
"""accept with a timeout: a connection that never comes fails the test, and the tests do not hang."""
function fx_accept_sock(server; timeout=20.0)
    ch = Channel{Any}(1)
    t = @async try put!(ch, accept(server)) catch e put!(ch, e) end
    timer = Timer(_ -> isready(ch) || put!(ch, ErrorException("no agent connected within $timeout s")), timeout)
    r = take!(ch)
    close(timer)
    r isa Exception && throw(r)
    r
end
function fx_accept!(fx, token)
    fx.sock = fx_accept_sock(fx.server)
    fx.dec = VA.Protocol.FrameDecoder()
    fx.inbox = Any[]
    empty!(fx.stash)
    hello = fx_next(fx).header
    @assert hello["type"] == "hello" && hello["token"] == token
    write(fx.sock, VA.Protocol.encode_frame(Dict("type" => "welcome", "protocol" => 1, "session_id" => "s-test", "extension_version" => "test")))
    hello
end
fx_send(fx, id, method, params) = write(fx.sock, VA.Protocol.encode_frame(Dict("type" => "request", "id" => id, "method" => method, "params" => params)))
function fx_response(fx, id; timeout=10.0)
    haskey(fx.stash, id) && return pop!(fx.stash, id)
    while true
        f = fx_next(fx; timeout=timeout)
        f.header["type"] == "response" || continue
        f.header["id"] == id && return f
        fx.stash[f.header["id"]] = f
    end
end

@testset "fault injection (in process)" begin
    vals = H.values()
    before_counts = copy(H.CALLS)
    s = VA.Service(vals)

    @testset "rule 1: every entry point catches everything" begin
        trace("rule 1: every entry point catches everything")
        for what in (:info, :open, :write)
            with_adapter(BoomAdapter(what)) do
                s1 = VA.Service(Dict{Symbol,Any}(:b => Boom(1)))
                r = exec(s1, "list_variables")
                @test code(r) == "OK" && r[1]["vars"][1]["name"] == "b"
                @test code(exec(s1, "get_children"; path=np(:b), offset=0, limit=10)) == "INTERNAL"
                if what === :info
                    @test r[1]["vars"][1]["summary"] == "<Boom>"
                elseif what === :open
                    @test code(exec(s1, "open_view"; path=np(:b))) == "INTERNAL"
                else
                    o = exec(s1, "open_view"; path=np(:b))
                    @test code(o) == "OK"
                    vid = o[1]["view_id"]
                    @test code(exec(s1, "get_page"; view_id=vid, row_start=0, row_count=2, columns=Any[0])) == "INTERNAL"
                    @test code(exec(s1, "get_cell"; view_id=vid, row=0, col=0, max_bytes=10)) == "INTERNAL"
                end
            end
        end
        # incorrect params, for each method
        for (m, p) in (("list_variables", Dict("since_generation" => "x")), ("get_children", Dict("path" => "x", "offset" => 0, "limit" => 1)),
                ("get_children", Dict("path" => np(:show_ok), "offset" => -1, "limit" => 1)), ("get_value_preview", Dict("path" => np(:show_ok), "max_chars" => 0)),
                ("open_view", Dict("path" => Any[Dict("nme" => "x")])), ("get_page", Dict("view_id" => 3)), ("get_cell", Dict("view_id" => nothing)),
                ("close_view", Dict()), ("cancel", Dict("id" => 0)), ("get_children", Dict("path" => Any[Dict("name" => "show_ok", "attr" => "v")], "offset" => 0, "limit" => 1)))
            @test code(VA.execute(s, m, Dict{String,Any}(p))) == "BAD_REQUEST"
        end
        @test code(VA.execute(s, "list_variables", Any[])) == "BAD_REQUEST"
        # a log directory that cannot be written
        saved = (VA.LOG.path, VA.LOG.io, VA.LOG.failed)
        try
            VA.LOG.io = nothing
            VA.LOG.failed = false
            VA.LOG.path = joinpath(@__FILE__, "not-a-dir", "x.log")
            VA.log_warn("this goes nowhere")
            @test VA.LOG.failed
        finally
            VA.LOG.path, VA.LOG.io, VA.LOG.failed = saved
        end
        # the hooks never throw and never change the input
        @test VA.on_ast(:(x = 1)) == :(x = 1)
        @test VA.PrefixHook(() -> "julia> ")() == "julia> "
        @test VA.PrefixHook("julia> ")() == "julia> "
    end

    @testset "rule 3: O(1) listing; unknown length, size, getproperty never called" begin
        trace("rule 3: O(1) listing; unknown length, size, getproperty never called")
        r = exec(s, "list_variables")
        @test code(r) == "OK"
        by = Dict(v["name"] => v for v in r[1]["vars"])
        @test by["bad_vec"]["kind"] == "other" && by["hang_vec"]["kind"] == "other" && by["bad_dict"]["kind"] == "other"
        @test by["bad_props"]["kind"] == "other"
        for name in ("bad_vec", "hang_vec", "bad_props", "bad_dict", "many_bad")
            exec(s, "get_children"; path=np(name), offset=0, limit=100)
            exec(s, "open_view"; path=np(name))
        end
        for k in (:size, :length, :getindex, :hang_size, :getproperty, :propertynames, :dict_length, :dict_iterate)
            @test calls(k) == 0
        end
        # 1,000 hostile variables give a list in less than 20 ms (warm)
        many = Dict{Symbol,Any}(Symbol("h$i") => (i % 2 == 0 ? H.BadVector() : H.BadProps(i)) for i in 1:1000)
        sm = VA.Service(many)
        exec(sm, "list_variables")
        t = minimum(@elapsed(exec(sm, "list_variables")) for _ in 1:5) * 1000
        @test t < 20
        @test calls(:size) == 0 && calls(:getproperty) == 0
    end

    @testset "rule 4: lazy objects are never advanced" begin
        trace("rule 4: lazy objects are never advanced")
        c0 = copy(H.CALLS)
        for name in (:gen, :imap, :ifilter, :countfrom, :stateful, :chan)
            r = exec(s, "list_variables")
            @test Dict(v["name"] => v["kind"] for v in r[1]["vars"])[String(name)] == "lazy"
            exec(s, "get_children"; path=np(name), offset=0, limit=100)
            exec(s, "get_value_preview"; path=np(name), max_chars=200)
            @test code(exec(s, "open_view"; path=np(name))) == "UNSUPPORTED"
        end
        for k in (:gen, :imap, :ifilter, :stateful_src, :channel_put)
            @test get(H.CALLS, k, 0) == get(c0, k, 0)
        end
    end

    @testset "rule 5: safe previews" begin
        trace("rule 5: safe previews")
        exec(s, "list_variables")
        exec(s, "get_children"; path=np(:cyc), offset=0, limit=10)
        @test all(calls(k) == 0 for k in (:show_throws, :show_loops, :show_spins, :show_huge))   # never during a list
        p(name, n=200) = exec(s, "get_value_preview"; path=np(name), max_chars=n)
        # User show is on by default: on a :default thread, with a size limit, and late results are discarded. A
        # show that still runs after one second is abandoned, and its type is blocked.
        @test VA.CONFIG.user_show
        if !VA.can_run_user_show()
            # The thread of the REPL is in :default (Julia 1.10 or 1.11 with -t N): a user show could run on it,
            # so none runs. Previews come from the fields.
            @test Threads.threadpool() === :default
            @test p(:show_ok)[1]["text"] in ("Main.Hostile.ShowOK(v = 7)", "Hostile.ShowOK(v = 7)")
            t = @elapsed(r = p(:show_spins))
            @test code(r) == "OK" && t < 0.5
            @test all(calls(k) == 0 for k in (:show_ok, :show_spins))
        else
        p(:show_ok)                      # the first call can be late: the compilation of a user show takes time
        sleep(1.2)
        @test p(:show_ok)[1]["text"] == "ShowOK<7>"
        @test occursin("ShowThrows", p(:show_throws)[1]["text"])   # failed: the fields are shown instead
        r = p(:show_loops, 50)
        @test code(r) == "OK" && length(r[1]["text"]) <= 50       # the size limit stopped it
        t = @elapsed(r = p(:show_spins))
        @test code(r) == "OK" && occursin("ShowSpins", r[1]["text"]) && t < 0.5
        @test calls(:show_spins) == 1
        sleep(1.2)                       # still in a loop after one second: blocked
        p(:show_spins)
        @test calls(:show_spins) == 1    # never called again
        sleep(2.0)                       # the abandoned show ends (it loops for 3 s)
        t = @elapsed(r = p(:show_huge, 100))
        @test code(r) == "OK" && length(r[1]["text"]) <= 100 && t < 1.0
        # Off: previews come only from the fields, and no user show runs.
        VA.CONFIG.user_show = false
        try
            n0 = calls(:show_ok)
            @test p(:show_ok)[1]["text"] in ("Main.Hostile.ShowOK(v = 7)", "Hostile.ShowOK(v = 7)")
            @test calls(:show_ok) == n0
        finally
            VA.CONFIG.user_show = true
        end
        end
    end

    @testset "rule 6: depth limits and cycles" begin
        trace("rule 6: depth limits and cycles")
        r = exec(s, "list_variables")
        by = Dict(v["name"] => v for v in r[1]["vars"])
        @test occursin("circular", by["self_list"]["summary"])
        @test length(by["deep"]["summary"]) <= 200
        c = exec(s, "get_children"; path=np(:cyc), offset=0, limit=10)
        @test code(c) == "OK" && c[1]["items"][1]["summary"] == "Main.Hostile.Cyc" || c[1]["items"][1]["summary"] == "Hostile.Cyc"
        path = np(:deep)
        for _ in 1:63
            push!(path, Dict{String,Any}("key" => "x"))
        end
        @test code(exec(s, "get_children"; path=path, offset=0, limit=10)) == "OK"
        push!(path, Dict{String,Any}("key" => "x"))
        @test code(exec(s, "get_children"; path=path, offset=0, limit=10)) == "BAD_REQUEST"
    end

    @testset "rule 7: requests stay within 20 ms (warm)" begin
        trace("rule 7: requests stay within 20 ms (warm)")
        big = (a=rand(1_000_000), b=[string(i) for i in 1:1_000_000], c=rand(Int32, 1_000_000), d=Union{Missing,Float64}[isodd(i) ? missing : 1.0 for i in 1:1_000_000])
        sb = VA.Service(Dict{Symbol,Any}(:big => big, :m => rand(1000, 50)))
        o = exec(sb, "open_view"; path=np(:big))[1]
        om = exec(sb, "open_view"; path=np(:m))[1]
        run_all() = (exec(sb, "list_variables"); for start in (0, 500_000, 999_744)
            exec(sb, "get_page"; view_id=o["view_id"], row_start=start, row_count=256, columns=Any[0, 1, 2, 3])
            exec(sb, "get_page"; view_id=om["view_id"], row_start=start % 744, row_count=256, columns=Any[0:31...])
        end)
        run_all()                        # warm up: the first call of each path compiles
        worst = maximum(@elapsed(run_all()) / 7 for _ in 1:3)
        worst = max(worst, maximum(@elapsed(exec(sb, "get_page"; view_id=o["view_id"], row_start=rand(0:999_000), row_count=256, columns=Any[0, 1, 2, 3])) for _ in 1:20))
        @test worst * 1000 < 20
    end

    @testset "rule 10: paths are never code" begin
        trace("rule 10: paths are never code")
        @test code(exec(s, "get_children"; path=Any[Dict{String,Any}("name" => "run(`calc`)")], offset=0, limit=1)) == "NOT_FOUND"
        @test code(exec(s, "get_children"; path=Any[np(:show_ok)..., Dict{String,Any}("attr" => "eval")], offset=0, limit=1)) == "NOT_FOUND"
    end

    @testset "rule 11: no package is loaded" begin
        trace("rule 11: no package is loaded")
        n0 = length(Base.loaded_modules)
        for m in ("list_variables", "get_children", "get_value_preview", "open_view")
            for name in keys(vals)
                VA.execute(s, m, Dict{String,Any}("path" => np(name), "offset" => 0, "limit" => 10, "max_chars" => 50))
            end
        end
        @test length(Base.loaded_modules) == n0
    end

    @testset "mutation from a user thread while paging: consistent or STALE" begin
        trace("mutation from a user thread while paging: consistent or STALE")
        v = rand(200_000)
        tbl = (x=v,)
        sm = VA.Service(Dict{Symbol,Any}(:t => tbl, :v => v))
        ov = exec(sm, "open_view"; path=np(:v))[1]["view_id"]
        stop = Threads.Atomic{Bool}(false)
        task = Threads.@spawn :default begin
            while !stop[]
                append!(v, rand(10_000))
                deleteat!(v, 1:10_000)
                resize!(v, 150_000)
                append!(v, rand(50_000))
            end
        end
        outcomes = Dict{String,Int}()
        for i in 1:2000
            r = exec(sm, "get_page"; view_id=ov, row_start=mod(i * 7919, 190_000), row_count=256, columns=Any[0])
            outcomes[code(r)] = get(outcomes, code(r), 0) + 1
            code(r) == "STALE" && (ov = exec(sm, "open_view"; path=np(:v))[1]["view_id"])
        end
        stop[] = true
        wait(task)
        @test issubset(keys(outcomes), Set(["OK", "STALE"]))
        @test get(outcomes, "OK", 0) > 0
    end

    @testset "the agent's tasks: BUSY, cancel, a socket dropped mid-page, reconnect" begin
        trace("the agent's tasks: BUSY, cancel, a socket dropped mid-page, reconnect")
        path = pipe_name()
        token = "t" * string(rand(UInt64))
        server = listen(path)
        fx = FakeExt(server, nothing, VA.Protocol.FrameDecoder(), Any[], Dict{Int,Any}())
        ns = Dict{Symbol,Any}(:m => rand(10_000, 380), :x => 1)
        saved = copy(VA.CONFIG.reconnect_delays_s)
        VA.CONFIG.reconnect_delays_s = [0.05, 0.1]
        trace("  step: a = VA.start(:none; ns=ns, ipc=path, tok")
        a = VA.start(:none; ns=ns, ipc=path, token=token, hooks=false)
        try
            @test a !== nothing
            trace("  step: hello = fx_accept!(fx, token)")
            hello = fx_accept!(fx, token)
            @test hello["language"] == "julia" && hello["kind"] == "repl"
            trace("  step: fx_send(fx, 1, list_variables, Dict())")
            fx_send(fx, 1, "list_variables", Dict())
            @test haskey(fx_response(fx, 1).header, "result")
            # BUSY immediately while the busy flag is set
            trace("  step: a.busy[] = true")
            a.busy[] = true
            trace("  step: fx_send(fx, 2, list_variables, Dict())")
            fx_send(fx, 2, "list_variables", Dict())
            trace("  step: @test fx_response(fx, 2).header[error]")
            @test fx_response(fx, 2).header["error"]["code"] == "BUSY"
            trace("  step: a.busy[] = false")
            a.busy[] = false
            # cancel a request in the queue: the worker is held for 300 ms first
            trace("  step: put!(a.q, (:call, () -> sleep(0.3)))")
            put!(a.q, (:call, () -> sleep(0.3)))
            trace("  step: fx_send(fx, 3, list_variables, Dict())")
            fx_send(fx, 3, "list_variables", Dict())
            trace("  step: fx_send(fx, 4, cancel, Dict(id => 3)")
            fx_send(fx, 4, "cancel", Dict("id" => 3))
            trace("  step: @test fx_response(fx, 4).header[result")
            @test fx_response(fx, 4).header["result"] == Dict()
            trace("  step: @test fx_response(fx, 3).header[error]")
            @test fx_response(fx, 3).header["error"]["code"] == "CANCELLED"
            # a page of 30 MB, and the socket drops while the agent writes it
            trace("  step: fx_send(fx, 5, open_view, Dict(path ")
            fx_send(fx, 5, "open_view", Dict("path" => np(:m)))
            trace("  step: vid = fx_response(fx, 5).header[result")
            vid = fx_response(fx, 5).header["result"]["view_id"]
            trace("  step: fx_send(fx, 6, get_page, Dict(view_id")
            fx_send(fx, 6, "get_page", Dict("view_id" => vid, "row_start" => 0, "row_count" => 10_000, "columns" => collect(0:379)))
            sleep(0.01)
            trace("  step: close(fx.sock)")
            close(fx.sock)
            # the agent reconnects; its views are gone
            trace("  step: fx_accept!(fx, token)")
            fx_accept!(fx, token)
            trace("  step: fx_send(fx, 7, get_page, Dict(view_id")
            fx_send(fx, 7, "get_page", Dict("view_id" => vid, "row_start" => 0, "row_count" => 1, "columns" => [0]))
            trace("  step: @test fx_response(fx, 7).header[error]")
            @test fx_response(fx, 7).header["error"]["code"] == "NOT_FOUND"
            trace("  step: fx_send(fx, 8, list_variables, Dict())")
            fx_send(fx, 8, "list_variables", Dict())
            @test length(fx_response(fx, 8).header["result"]["vars"]) == 2
            @test a.connects == 2
            @test a.stats["errors"][] == 0
        finally
            VA.CONFIG.reconnect_delays_s = saved
            trace("  step: VA.stop(test)")
            VA.stop("test")
            try close(fx.sock) catch end
            trace("  step: close(server)")
            close(server)
            trace("  step: server closed")
        end
    end

    include(joinpath(@__DIR__, "job_faults.jl"))
end
