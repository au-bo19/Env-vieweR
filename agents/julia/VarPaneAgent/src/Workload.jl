# The precompile workload: it runs only while the package is precompiled (jl_generating_output), so that the
# first list and the first pages in a session have no compile delay. It uses a Dict namespace, because an
# evaluation into a different module is not permitted during precompilation.

function precompile_workload()
    try
        ns = Dict{Symbol,Any}(
            :x => 3.14159, :n => 42, :s => "hello", :b => true, :c => 'c', :sym => :a, :z => nothing,
            :v => collect(1.0:100.0), :vi => collect(1:100), :vi32 => Int32.(1:100), :vb => [true, false],
            :bv => trues(10), :vs => ["a", "bb", "ccc"], :vm => Union{Missing,Float64}[1.0, missing],
            :vmi => Union{Missing,Int64}[1, missing], :vms => Union{Missing,String}["a", missing],
            :m => reshape(collect(1.0:6.0), 2, 3), :d => Dict{Any,Any}("a" => 1, 2 => [1, 2]),
            :t => (1, "a"), :nt => (a=[1, 2], b=["x", "y"]), :rows => [(a=1, b="x"), (a=2, b="y")],
            :set => Set([1, 2]), :anyv => Any[1, "a", nothing], :g => (i for i in 1:3), :f => sin,
            :r => 1:10, :big => big(2)^300, :u8 => UInt8[1, 2],
        )
        s = Service(ns)
        refresh_type_cache!()
        r, _ = handle(s, "list_variables", Dict{String,Any}())
        handle(s, "list_variables", Dict{String,Any}("since_generation" => r["generation"]))
        for name in ("d", "nt", "t", "anyv", "rows")
            handle(s, "get_children", Dict{String,Any}("path" => Any[Dict{String,Any}("name" => name)], "offset" => 0, "limit" => 100))
        end
        handle(s, "get_value_preview", Dict{String,Any}("path" => Any[Dict{String,Any}("name" => "s")], "max_chars" => 10))
        for name in ("v", "vi", "vi32", "vb", "bv", "vs", "vm", "vmi", "vms", "m", "nt", "rows", "u8", "r")
            o, _ = handle(s, "open_view", Dict{String,Any}("path" => Any[Dict{String,Any}("name" => name)]))
            ncols = o["ncols"]
            h, parts = handle(s, "get_page", Dict{String,Any}("view_id" => o["view_id"], "row_start" => 0, "row_count" => 2,
                "columns" => Any[0:ncols-1...], "dicts_known" => Dict{String,Any}()))
            Protocol.encode_frame(Dict{String,Any}("type" => "response", "id" => 1, "result" => h), parts)
            handle(s, "get_cell", Dict{String,Any}("view_id" => o["view_id"], "row" => 0, "col" => 0, "max_bytes" => 100))
            handle(s, "close_view", Dict{String,Any}("view_id" => o["view_id"]))
        end
        # A table in a container, and its check at the idle event: no change, a new table, no table
        handle(s, "open_view", Dict{String,Any}("path" => Any[Dict{String,Any}("name" => "d"), Dict{String,Any}("key" => 2)]))
        for change in (d -> nothing, d -> (d[2] = [1, 2]), d -> delete!(d, 2))
            change(ns[:d])
            s.generation += 1
            stale_views!(s)
        end
        # Sort, filter, search and profile the usual column types (3,000 rows: the first-screen path also runs.
        # Jobs run cooperatively here, because precompilation has one thread).
        n6 = 3000
        ns[:sf6] = (f=[isodd(i) ? i / 7 : NaN for i in 1:n6], s=["w$(i % 97)" for i in 1:n6], i=collect(Int64, 1:n6),
            mf=Union{Missing,Float64}[i % 5 == 0 ? missing : -i for i in 1:n6], ms=Union{Missing,String}[i % 5 == 0 ? missing : "v$i" for i in 1:n6],
            i32=Int32[i % 11 for i in 1:n6], b=[iseven(i) for i in 1:n6], u8=UInt8[i % 200 for i in 1:n6])
        o6, _ = handle(s, "open_view", Dict{String,Any}("path" => Any[Dict{String,Any}("name" => "sf6")]))
        exercise_engine(s, o6["view_id"], o6["columns"])
        handle(s, "close_view", Dict{String,Any}("view_id" => o6["view_id"]))
        # A REPL lists Main, a Module: cover that path with this module itself.
        ms = Service(@__MODULE__)
        handle(ms, "list_variables", Dict{String,Any}())
        cfg = Base.ImmutableDict(Base.ImmutableDict{Any,Any}(), "a" => Any[1, 2])
        ns[:cfg] = cfg
        handle(s, "get_children", Dict{String,Any}("path" => Any[Dict{String,Any}("name" => "cfg")], "offset" => 0, "limit" => 100))
        handle(s, "list_variables", Dict{String,Any}("since_generation" => 0))
        bytes = Protocol.encode_frame(Dict{String,Any}("type" => "request", "id" => 1, "method" => "list_variables", "params" => Dict{String,Any}()))
        Protocol.feed!(Protocol.FrameDecoder(), bytes)
        summarize(ns)
        # Nothing from this process can stay in the package image.
        empty!(TYPE_CACHE.infos)
        TYPE_CACHE.world = 0
        empty!(ADAPTERS)
        empty!(TYPE_NAMES)
        LOADED[] = Dict{PkgId,Module}()
        LOADED_COUNT[] = -1
    catch err
        # A failed workload must never break precompilation. It only costs compile time later.
        Core.println("VarPaneAgent precompile workload failed: ", sprint(showerror, err))
    end
    # the stale check compares the fingerprints of ColumnsSource through Any
    FP = Tuple{UInt64,Tuple{Int,Vector{Any},Vector{Any}}}
    precompile(!=, (FP, FP))
    precompile(start, ())
    precompile(io_main, (Agent,))
    precompile(worker_main, (Agent,))
    precompile(on_prompt, ())
    precompile(on_ast, (Any,))
    precompile(install_repl_hooks, (Any,))
    nothing
end
