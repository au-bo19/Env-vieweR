# Unit tests of the agent core: classification, summaries, list differences, children and paths, views, page
# encoding (support/PageDecode.jl decodes the pages separately), the stale state. Standard library only.
using Dates

include(joinpath(@__DIR__, "support", "PageDecode.jl"))
const V = VarPaneAgent

P(names...) = Any[Dict{String,Any}("name" => String(names[1])), Any[e for e in names[2:end]]...]
req(s, method; kw...) = V.handle(s, method, Dict{String,Any}(String(k) => v for (k, v) in kw))
name_path(n) = Any[Dict{String,Any}("name" => n)]
function page(s, vid, start, count, cols; dk=Dict{String,Any}())
    h, parts = req(s, "get_page"; view_id=vid, row_start=start, row_count=count, columns=Any[cols...], dicts_known=dk)
    h, PageDecode.decode(h, parts)...
end
proto_code(f) = try
    f()
    nothing
catch e
    e isa V.ProtoError ? e.code : rethrow()
end

struct Point
    x::Int
    y::Float64
end
mutable struct Node
    next::Any
    Node() = new()
end

@testset "agent core" begin
    @testset "classify and summaries" begin
        s = V.Service(Dict{Symbol,Any}(
            :x => 3.14159, :i => 42, :b => true, :str => "hello", :sym => :a, :n => nothing,
            :v => [1.5, 2.5, 3.5, 4.5], :vs => ["a", "b"], :m => [1 2; 3 4], :anyv => Any[1, "a"],
            :d => Dict("k" => 1), :t => (1, 2), :nt => (a=1, b="x"), :p => Point(1, 2.0), :g => (i for i in 1:3),
            :it => Iterators.countfrom(1), :f => sin, :T => Point, :bigi => big(2)^1000, :date => Date(2024, 1, 2),
            :tab => (a=[1, 2, 3], b=["x", "y", "z"]), :rows => [(a=1, b="x"), (a=2, b="y")], :r => 1:10,
            :arr3 => zeros(2, 2, 2), :ch => Channel{Int}(1),
        ))
        r, _ = req(s, "list_variables")
        byname = Dict(v["name"] => v for v in r["vars"])
        kind(n) = byname[n]["kind"]
        @test kind("x") == "scalar" && byname["x"]["summary"] == "3.14159"
        @test kind("str") == "string" && byname["str"]["summary"] == "\"hello\""
        @test kind("v") == "array" && byname["v"]["viewable"] && byname["v"]["shape"] == [4]
        @test startswith(byname["v"]["summary"], "4-element Vector{Float64}: 1.5, 2.5, 3.5, …")
        @test kind("m") == "array" && byname["m"]["shape"] == [2, 2]
        @test kind("anyv") == "collection" && !byname["anyv"]["viewable"] && byname["anyv"]["has_children"]
        @test kind("d") == "collection" && byname["d"]["summary"] == "Dict(\"k\" => 1)"
        @test kind("t") == "collection" && byname["t"]["summary"] == "(1, 2)"
        @test byname["nt"]["summary"] == "(a = 1, b = \"x\")"
        @test kind("p") == "other" && byname["p"]["summary"] == "Point" && byname["p"]["has_children"]
        @test kind("g") == "lazy" && kind("it") == "lazy" && kind("ch") == "lazy"
        @test kind("f") == "function" && startswith(byname["f"]["summary"], "sin (generic function")
        @test kind("T") == "function" && byname["T"]["summary"] == "struct Point"
        @test byname["bigi"]["summary"] == "BigInt (1001 bits)"
        @test byname["date"]["summary"] == "2024-01-02"
        @test kind("tab") == "table" && byname["tab"]["shape"] == [3, 2]
        @test kind("rows") == "table" && byname["rows"]["shape"] == [2, 2]
        @test kind("r") == "array"
        @test kind("arr3") == "array" && !byname["arr3"]["viewable"]
        @test all(length(v["summary"]) <= 200 for v in r["vars"])
        @test isempty(r["removed"]) && r["full"]
    end

    @testset "listing diffs" begin
        ns = Dict{Symbol,Any}(:a => 1, :b => "x", :c => [1, 2])
        s = V.Service(ns)
        r, _ = req(s, "list_variables")
        g = r["generation"]
        r2, _ = req(s, "list_variables"; since_generation=g)
        @test !r2["full"] && isempty(r2["vars"]) && isempty(r2["removed"])
        ns[:a] = 2               # only the value changes
        delete!(ns, :b)
        ns[:d] = 1.0
        push!(ns[:c], 3)         # in place, the shape changes
        s.generation += 1
        r3, _ = req(s, "list_variables"; since_generation=g)
        @test !r3["full"]
        @test sort([v["name"] for v in r3["vars"]]) == ["a", "c", "d"]
        @test r3["removed"] == ["b"]
        r4, _ = req(s, "list_variables"; since_generation=12345)
        @test r4["full"]
        # hidden names
        s2 = V.Service(Dict{Symbol,Any}(:ans => 1, :err => 2, Symbol("#1#2") => 3, :_x => 4, :include => 5))
        @test [v["name"] for v in req(s2, "list_variables")[1]["vars"]] == ["_x"]
    end

    @testset "children and paths" begin
        d = Dict{Any,Any}("s" => 1, 2 => "two", true => nothing, ("a", 1) => Any[1, 2, 3], 1.5 => :f, big(2)^60 => 0)
        sd = Dict(:alpha => 1)
        cyc = Any[1]
        push!(cyc, cyc)
        node = Node()
        s = V.Service(Dict{Symbol,Any}(:d => d, :sd => sd, :p => Point(1, 2.0), :t => (10, 20), :nt => (a=1,),
            :set => Set([5]), :cyc => cyc, :node => node, :v => Any[Point(3, 4.0)]))
        c, _ = req(s, "get_children"; path=name_path("d"), offset=0, limit=100)
        @test c["total"] == 6
        elems = [last(it["path"]) for it in c["items"]]
        @test Dict{String,Any}("key" => "s") in elems
        @test Dict{String,Any}("key" => 2) in elems
        @test Dict{String,Any}("key" => true) in elems
        @test count(e -> haskey(e, "entry"), elems) == 3   # the tuple, the Float64 and the very large BigInt keys
        for it in c["items"]   # each child path gives the same value again
            v, _ = req(s, "get_value_preview"; path=it["path"], max_chars=100)
            @test v["text"] isa String
        end
        c, _ = req(s, "get_children"; path=name_path("sd"), offset=0, limit=10)
        @test last(c["items"][1]["path"]) == Dict{String,Any}("key" => "alpha")
        @test req(s, "get_value_preview"; path=Any[name_path("sd")..., Dict{String,Any}("key" => "alpha")], max_chars=10)[1]["text"] == "1"
        c, _ = req(s, "get_children"; path=name_path("p"), offset=0, limit=10)
        @test [it["name"] for it in c["items"]] == [".x", ".y"]
        c, _ = req(s, "get_children"; path=name_path("t"), offset=1, limit=10)
        @test c["total"] == 2 && c["items"][1]["name"] == "[2]" && last(c["items"][1]["path"]) == Dict{String,Any}("index" => 1)
        c, _ = req(s, "get_children"; path=name_path("node"), offset=0, limit=10)
        @test c["items"][1]["type_name"] == "#undef"
        c, _ = req(s, "get_children"; path=name_path("cyc"), offset=0, limit=10)
        @test occursin("circular", c["items"][2]["summary"])
        @test proto_code(() -> req(s, "get_children"; path=name_path("nope"), offset=0, limit=10)) == "NOT_FOUND"
        @test proto_code(() -> req(s, "get_children"; path=Any[name_path("p")..., Dict{String,Any}("attr" => "z")], offset=0, limit=10)) == "NOT_FOUND"
        @test proto_code(() -> req(s, "get_children"; path=Any[Dict{String,Any}("name" => "d") for _ in 1:65], offset=0, limit=10)) == "BAD_REQUEST"
        @test proto_code(() -> req(s, "get_children"; path=name_path("d"), offset=0, limit=101)) == "BAD_REQUEST"
        # Paths are never code.
        @test proto_code(() -> req(s, "get_children"; path=Any[name_path("d")..., Dict{String,Any}("key" => "rm(\"x\")")], offset=0, limit=1)) == "NOT_FOUND"
        @test proto_code(() -> req(s, "get_children"; path=name_path("println(1)"), offset=0, limit=1)) == "NOT_FOUND"
    end

    @testset "views and pages" begin
        long = "é"^400  # 800 bytes
        vs = Union{Missing,String}["a", missing, long, "d"]
        tab = (i=Int64[1, 2, 3, 4], f=[1.5, NaN, 2.5, -1.0], s=vs, b=Bool[1, 0, 1, 0], m=Union{Missing,Int32}[1, missing, 3, 4],
            d=[Date(1970, 1, 1), Date(2000, 1, 1), Date(1969, 12, 31), Date(2024, 2, 29)],
            t=[DateTime(1970, 1, 1, 0, 0, 1), DateTime(2000), DateTime(1969, 12, 31, 23, 59, 59, 999), DateTime(2024)],
            bv=BitVector([1, 1, 0, 1]), sym=[:a, :b, :c, :d], o=Any[1, "x", Point(1, 1.0), nothing], h=Float16[1, 2, 3, 4])
        mat = [1.0 2.0; 3.0 4.0; 5.0 6.0]
        s = V.Service(Dict{Symbol,Any}(:tab => tab, :mat => mat, :rows => [(a=1, b="x"), (a=2, b="y")], :x => 1))
        o, _ = req(s, "open_view"; path=name_path("tab"))
        @test o["nrows"] == 4 && o["ncols"] == 11
        lt = [c["logical_type"] for c in o["columns"]]
        @test lt == ["int64", "float64", "string", "bool", "int32", "date", "datetime", "bool", "string", "object", "float32"]
        @test o["columns"][7]["unit"] == "ms" && o["columns"][3]["nullable"] && !o["columns"][1]["nullable"]
        h, cols, cut = page(s, o["view_id"], 0, 10, 0:10)
        @test h["row_count"] == 4 && h["nrows_visible"] == 4
        @test cols[0] == [1, 2, 3, 4]
        @test isnan(cols[1][2]) && cols[1][[1, 3, 4]] == [1.5, 2.5, -1.0]
        @test isequal(cols[2][[1, 2, 4]], ["a", missing, "d"]) && ncodeunits(cols[2][3]) == 512 && (3, 2) in cut
        @test cols[3] == [true, false, true, false]
        @test isequal(cols[4], [1, missing, 3, 4])
        @test cols[5] == [0, 10957, -1, 19782]
        @test cols[6] == [1000, 946684800000, -1, 1704067200000]
        @test cols[7] == [true, true, false, true]
        @test cols[8] == ["a", "b", "c", "d"]
        @test cols[9][1] == "1" && cols[9][2] == "x" && cols[9][3] == "Point"
        @test cols[10] == Float32[1, 2, 3, 4]
        h, cols, _ = page(s, o["view_id"], 2, 100, [3, 0])
        @test h["row_count"] == 2 && [c["col"] for c in h["columns"]] == [3, 0] && cols[0] == [3, 4]
        h, _, _ = page(s, o["view_id"], 4, 10, [0])
        @test h["row_count"] == 0
        c, _ = req(s, "get_cell"; view_id=o["view_id"], row=2, col=2, max_bytes=1_000_000)
        @test c["text"] == long && !c["truncated"]
        c, _ = req(s, "get_cell"; view_id=o["view_id"], row=2, col=2, max_bytes=11)
        @test ncodeunits(c["text"]) == 10 && c["truncated"]
        @test req(s, "get_cell"; view_id=o["view_id"], row=1, col=2, max_bytes=100)[1]["text"] == "missing"
        @test proto_code(() -> page(s, o["view_id"], -1, 1, [0])) == "BAD_REQUEST"
        @test proto_code(() -> page(s, o["view_id"], 0, 10_001, [0])) == "BAD_REQUEST"
        @test proto_code(() -> page(s, o["view_id"], 0, 1, [11])) == "BAD_REQUEST"
        @test proto_code(() -> req(s, "open_view"; path=name_path("x"))) == "UNSUPPORTED"
        o2, _ = req(s, "open_view"; path=name_path("mat"))
        @test [c["name"] for c in o2["columns"]] == ["1", "2"]
        _, cols, _ = page(s, o2["view_id"], 1, 2, [1])
        @test cols[1] == [4.0, 6.0]
        o3, _ = req(s, "open_view"; path=name_path("rows"))
        _, cols, _ = page(s, o3["view_id"], 0, 2, [0, 1])
        @test cols[0] == [1, 2] && cols[1] == ["x", "y"]
        # a column of a table, opened from the pane through a longer path
        o4, _ = req(s, "open_view"; path=Any[name_path("tab")..., Dict{String,Any}("entry" => 1)])
        _, cols, _ = page(s, o4["view_id"], 0, 2, [0])
        @test cols[0][1] == 1.5
        @test req(s, "close_view"; view_id=o4["view_id"])[1] == Dict{String,Any}()
        @test proto_code(() -> page(s, o4["view_id"], 0, 1, [0])) == "NOT_FOUND"
        # a page above the budget
        V.CONFIG.page_max_bytes = 64
        try
            @test proto_code(() -> page(s, o["view_id"], 0, 4, 0:10)) == "TOO_LARGE"
        finally
            V.CONFIG.page_max_bytes = 32 * 1024 * 1024
        end
    end

    @testset "categoricals through DataAPI-like pools are covered in adapters.jl" begin
        @test true
    end

    @testset "staleness: removed, shape_changed, data_changed" begin
        # Made in a function: values made inline in a testset body stay rooted until the testset ends.
        mkns() = Dict{Symbol,Any}(:v => collect(1.0:10.0), :w => collect(1:5))
        ns = mkns()
        s = V.Service(ns)
        o, _ = req(s, "open_view"; path=name_path("v"))
        ow, _ = req(s, "open_view"; path=name_path("w"))
        @test isempty(V.stale_views!(s))
        push!(ns[:v], 11.0)                       # the same object, a new length
        s.generation += 1
        @test ("v1", "shape_changed") in V.stale_views!(s)
        @test proto_code(() -> page(s, o["view_id"], 0, 1, [0])) == "STALE"
        # The name now holds a different object (in a function, so that no test-scope variable keeps it alive).
        function rebind!(ns, s)
            ns[:w] = [9, 9]
            s.generation += 1
            V.stale_views!(s)
        end
        @test (ow["view_id"], "data_changed") in rebind!(ns, s)
        _, cols, _ = page(s, ow["view_id"], 0, 5, [0])
        @test cols[0] == [1, 2, 3, 4, 5]           # pages continue to come from the old object
        cols = nothing
        GC.gc(); GC.gc()
        s.generation += 1
        @test (ow["view_id"], "removed") in V.stale_views!(s)  # freed: the view held it through a weak reference
        @test proto_code(() -> page(s, ow["view_id"], 0, 1, [0])) == "STALE"
        @test isempty(V.stale_views!(s))           # each reason goes out one time
        # A page request that finds the reason first replies with STALE but sends nothing: the check at the idle
        # event must still report it (before, the check of the request used it).
        function make_x!(ns)
            ns[:x] = collect(1:3)
            nothing
        end
        make_x!(ns)
        ox, _ = req(s, "open_view"; path=name_path("x"))
        s.generation += 1                          # the view has no check in this generation
        function rebind_x!(ns)
            ns[:x] = [0]
            nothing
        end
        rebind_x!(ns)
        GC.gc(); GC.gc()
        @test proto_code(() -> page(s, ox["view_id"], 0, 1, [0])) == "STALE"
        s.generation += 1
        @test (ox["view_id"], "removed") in V.stale_views!(s)
    end

    @testset "unknown methods and later features" begin
        s = V.Service(Dict{Symbol,Any}())
        @test proto_code(() -> req(s, "frobnicate")) == "UNSUPPORTED"
        # These methods exist: without their params, they are incorrect requests
        for m in ("set_sort", "set_filter", "column_profile", "estimate_size")
            @test proto_code(() -> req(s, m)) == "BAD_REQUEST"
        end
        @test proto_code(() -> V.handle(s, "list_variables", "nope")) == "BAD_REQUEST"
        @test proto_code(() -> req(s, "list_variables"; since_generation=-1)) == "BAD_REQUEST"
        @test req(s, "cancel"; id=3)[1] == Dict{String,Any}()
    end

    @testset "precompile workload leaves no state" begin
        @test isempty(V.EXTRA_ADAPTERS)
    end
end
