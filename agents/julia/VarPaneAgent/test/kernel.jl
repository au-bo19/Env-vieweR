# Kernel mode: start(:kernel) with a fake IJulia module, which has the hook lists and push/pop functions of IJulia 1.34.
# The tests cover the events of the hooks and their safety, the new link, and the detection of an IJulia kernel launch
# in load.jl. Uses the FakeExt helpers from faults.jl.

module FakeIJulia
const _preexecute_hooks = Function[]
const _postexecute_hooks = Function[]
const _posterror_hooks = Function[]
_pop!(f, v) = (i = findlast(isequal(f), v); i === nothing ? error("Could not find hook: $f") : splice!(v, i))
push_preexecute_hook(f::Function) = push!(_preexecute_hooks, f)
push_postexecute_hook(f::Function) = push!(_postexecute_hooks, f)
push_posterror_hook(f::Function) = push!(_posterror_hooks, f)
pop_preexecute_hook(f::Function) = _pop!(f, _preexecute_hooks)
pop_postexecute_hook(f::Function) = _pop!(f, _postexecute_hooks)
pop_posterror_hook(f::Function) = _pop!(f, _posterror_hooks)
"""As execute_request of IJulia runs them: through invokelatest. An error in a hook would reach the cell."""
run_hooks(v) = foreach(invokelatest, v)
end

"""
Waits until the agent read the welcome. fx_accept! returns after it wrote the welcome. The agent discards the events
that it queued before its reader set its connection. This is by design, because the extension gets the list when a
session connects. So a hook that fired earlier would send nothing.
"""
function wait_welcomed(a; timeout=10.0)
    timedwait(() -> a.welcomed[], timeout; pollint=0.005) === :ok || error("the agent was not welcomed within $timeout s")
end

"""The next event frame with this method (the test skips responses and other events)."""
function fx_event(fx, method; timeout=10.0)
    t0 = time()
    while true
        f = fx_next(fx; timeout=max(0.1, timeout - (time() - t0)))
        f.header["type"] == "event" && f.header["method"] == method && return f.header
    end
end

@testset "kernel mode" begin
    @testset "load.jl: an IJulia kernel launch keeps the startup line dormant" begin
        L = Base.include(Module(), joinpath(REPO, "agents", "julia", "load.jl"))
        @test L.is_kernel_launch(['e' => "import IJulia; IJulia.run_kernel()"], "")       # IJulia 1.24+ kernelspec
        @test L.is_kernel_launch(['E' => "using IJulia; IJulia.run_kernel()"], "")
        @test L.is_kernel_launch(Pair{Char,String}[], raw"C:\Users\me\.julia\packages\IJulia\abc\src\kernel.jl")  # older kernelspecs
        @test L.is_kernel_launch(Pair{Char,String}[], "/home/me/.julia/packages/IJulia/abc/src/kernel.jl")
        @test !L.is_kernel_launch(Pair{Char,String}[], "")
        @test !L.is_kernel_launch(['e' => "println(1)"], "")
        @test !L.is_kernel_launch(['L' => "IJulia.run_kernel()"], "")                      # a file to load, not the program
        @test !L.is_kernel_launch(Pair{Char,String}[], "/work/src/kernel.jl")
        @test !L.kernel_launch()                                                          # this test process
        @test !isdefined(Main, :load_agent) && !isdefined(Main, :note)                    # nothing defined in Main
    end

    @testset "start(:kernel): hooks, edges, relink, stop" begin
        path = pipe_name()
        token = "t" * string(rand(UInt64))
        server = listen(path)
        fx = FakeExt(server, nothing, VA.Protocol.FrameDecoder(), Any[], Dict{Int,Any}())
        ns = Dict{Symbol,Any}(:x => 1)
        IJ = FakeIJulia
        try
            trace("kernel mode: start(:kernel) without IJulia")
            @test VA.start(:kernel; ns=ns, ipc=path, token=token) === nothing   # IJulia is not loaded here: the agent stays off
            trace("  step: start(:kernel) a")
            a = VA.start(:kernel; ns=ns, ipc=path, token=token, ijulia=IJ, link_id="file:///c%3A/w/a.ipynb")
            @test a !== nothing
            trace("  step: accept a")
            hello = fx_accept!(fx, token)
            @test hello["kind"] == "kernel" && hello["frontend"] == "ijulia" && hello["link_id"] == "file:///c%3A/w/a.ipynb"
            @test hello["label"] == "Julia $(VERSION.major).$(VERSION.minor)"
            @test length(IJ._preexecute_hooks) == 1 && length(IJ._postexecute_hooks) == 1 && length(IJ._posterror_hooks) == 1
            # A cell: busy, then idle (success), and idle after an error (only the post-error hooks run).
            wait_welcomed(a)
            trace("  step: hooks, busy/idle events")
            IJ.run_hooks(IJ._preexecute_hooks)
            @test fx_event(fx, "busy")["params"]["exec_count"] == 1
            IJ.run_hooks(IJ._postexecute_hooks)
            g1 = fx_event(fx, "idle")["params"]["generation"]
            IJ.run_hooks(IJ._preexecute_hooks)
            fx_event(fx, "busy")
            IJ.run_hooks(IJ._posterror_hooks)
            @test fx_event(fx, "idle")["params"]["generation"] == g1 + 1
            trace("  step: list_variables")
            fx_send(fx, 1, "list_variables", Dict())
            @test [v["name"] for v in fx_response(fx, 1).header["result"]["vars"]] == ["x"]
            # The same link again: the same agent.
            @test VA.start(:kernel; ns=ns, ipc=path, token=token, ijulia=IJ, link_id="file:///c%3A/w/a.ipynb") === a
            # Hooks never throw, even when the agent's queues are gone.
            trace("  step: hooks with closed queues")
            close(a.q)
            close(a.events)
            @test (IJ.run_hooks(IJ._preexecute_hooks); IJ.run_hooks(IJ._postexecute_hooks); IJ.run_hooks(IJ._posterror_hooks); true)
            # A different link (a notebook with a new name): the agent is replaced, and its hooks also.
            trace("  step: start(:kernel) b (relink)")
            b = VA.start(:kernel; ns=ns, ipc=path, token=token, ijulia=IJ, link_id="file:///c%3A/w/b.ipynb")
            @test b !== nothing && b !== a && a.stopped[]
            @test length(IJ._preexecute_hooks) == 1 && length(IJ._postexecute_hooks) == 1 && length(IJ._posterror_hooks) == 1
            trace("  step: accept b")
            hello = fx_accept!(fx, token)
            @test hello["link_id"] == "file:///c%3A/w/b.ipynb"
            # The kernel agent replaces a :repl agent (from the startup line, if the launch detection did not see the kernel).
            trace("  step: stop b")
            VA.stop("test")
            @test isempty(IJ._preexecute_hooks) && isempty(IJ._postexecute_hooks) && isempty(IJ._posterror_hooks)
            trace("  step: start(:none) r, accept")
            r = VA.start(:none; ns=ns, ipc=path, token=token, hooks=false)
            fx_accept!(fx, token)
            trace("  step: start(:kernel) k replaces r, accept")
            k = VA.start(:kernel; ns=ns, ipc=path, token=token, ijulia=IJ, link_id="file:///c%3A/w/c.ipynb")
            @test k !== r && r.stopped[] && k.kind == "kernel"
            @test fx_accept!(fx, token)["kind"] == "kernel"
        finally
            trace("  step: stop, close(server)")
            VA.stop("test")
            try close(fx.sock) catch end
            close(server)
            trace("  step: done")
        end
    end

    @testset "jobs pause for a cell and resume at idle; cancel; nothing printed" begin
        path = pipe_name() * "-$(time_ns())"  # Test sets a new RNG seed for each testset: use a new name
        token = "t" * string(rand(UInt64))
        server = listen(path)
        fx = FakeExt(server, nothing, VA.Protocol.FrameDecoder(), Any[], Dict{Int,Any}())
        n = 3_000_000
        ns = Dict{Symbol,Any}(:df => (x=rand(n), s=["w$(i % 997)" for i in 1:n]))
        IJ = FakeIJulia
        out = tempname()
        try
            a = nothing
            open(out, "w") do io
                redirect_stdio(stdout=io, stderr=io) do
                    a = VA.start(:kernel; ns=ns, ipc=path, token=token, ijulia=IJ, link_id="file:///c%3A/w/p6.ipynb")
                    fx_accept!(fx, token)
                    wait_welcomed(a)
                    fx_send(fx, 1, "open_view", Dict("path" => np(:df)))
                    vid = fx_response(fx, 1).header["result"]["view_id"]
                    fx_send(fx, 2, "set_sort", Dict("view_id" => vid, "keys" => Any[Dict("col" => 0, "desc" => true, "nulls_last" => true)]))
                    t0 = time()
                    j = nothing
                    while time() - t0 < 20
                        j = lock(() -> get(a.service.inflight, 2, nothing), a.service.ilock)
                        (j !== nothing && (j.first !== nothing || j.done[])) && break
                        sleep(0.0005)
                    end
                    IJ.run_hooks(IJ._preexecute_hooks)      # a cell starts: the job stops at its next chunk
                    sleep(0.3)
                    @test j !== nothing && (j.done[] || j.paused_s >= 0.0)
                    paused = j !== nothing && !j.done[]
                    IJ.run_hooks(IJ._postexecute_hooks)     # idle: the job continues
                    r = fx_response(fx, 2; timeout=60).header
                    @test haskey(r, "result") && r["result"]["view_version"] >= 2
                    paused && @test j.paused_s >= 0.2
                    fx_send(fx, 3, "set_sort", Dict("view_id" => vid, "keys" => Any[Dict("col" => 1, "desc" => false, "nulls_last" => true)]))
                    sleep(0.02)
                    fx_send(fx, 4, "cancel", Dict("id" => 3))
                    h = fx_response(fx, 3; timeout=60).header
                    @test haskey(h, "result") || h["error"]["code"] == "CANCELLED"
                    fx_send(fx, 5, "set_filter", Dict("view_id" => vid, "filters" => Any[Dict("col" => 0, "op" => "range", "max" => 0.25)],
                        "search" => Dict("text" => "w99")))
                    h = fx_response(fx, 5; timeout=60).header
                    @test haskey(h, "result")
                    fx_send(fx, 6, "column_profile", Dict("view_id" => vid, "col" => 0, "kind" => "range"))
                    @test haskey(fx_response(fx, 6; timeout=60).header, "result")
                    fx_send(fx, 7, "get_page", Dict("view_id" => vid, "row_start" => 0, "row_count" => 50, "columns" => [0, 1]))
                    p = fx_response(fx, 7).header["result"]
                    @test haskey(p, "row_ids") && p["nrows_visible"] == h["result"]["nrows_visible"]
                    @test a.stats["errors"][] == 0
                end
            end
            @test read(out, String) == ""   # nothing reached the output of the cell
        finally
            VA.stop("test")
            try close(fx.sock) catch end
            close(server)
        end
    end
end
