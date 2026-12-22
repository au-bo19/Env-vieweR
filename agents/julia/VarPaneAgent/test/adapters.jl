# Adapter tests: real DataFrames, CategoricalArrays, PooledArrays, Tables, Arrow, TimeZones,
# OrderedCollections and SentinelArrays tables, made from the standard-v1 generator and compared page
# by page, cell by cell. scripts/test-julia.mjs runs them in the scratch environment
# .cache/julia-depot/environments/varpane-test (npm run jl:env), never in the depot of the user.
using Test
using VarPaneAgent       # loaded before the data packages, as in a session
using Dates, Random
using DataFrames, CategoricalArrays, PooledArrays, Tables, Arrow, TimeZones, OrderedCollections, SentinelArrays

include(joinpath(@__DIR__, "support", "Fixture.jl"))
include(joinpath(@__DIR__, "support", "PageDecode.jl"))
const V = VarPaneAgent
const F = VarPaneFixture

name_path(n) = Any[Dict{String,Any}("name" => n)]
req(s, method; kw...) = V.handle(s, method, Dict{String,Any}(String(k) => v for (k, v) in kw))
function page(s, vid, start, count, cols; dk=Dict{String,Any}(), dicts=Dict{Int,Vector{String}}())
    h, parts = req(s, "get_page"; view_id=vid, row_start=start, row_count=count, columns=Any[cols...], dicts_known=dk)
    c, cut = PageDecode.decode(h, parts; dicts=dicts)
    h, c, cut
end

const NY = tz"America/New_York"
"""A real standard-v1 table (nrows × ncols) in Julia types: the reference DataFrame."""
function real_table(nrows::Int, ncols::Int)
    t = F.standard(nrows, ncols)
    df = DataFrame()
    for c in 0:ncols-1
        kind = t.kinds[c+1]
        cells = [F.cell(kind, r, c) for r in 0:nrows-1]
        col = if kind === :dt_tz
            [astimezone(ZonedDateTime(DateTime(1970) + Millisecond(div(ns, 1_000_000)), tz"UTC"), NY) for ns in cells]
        elseif kind === :cat
            categorical(Union{Missing,String}[v === nothing ? missing : F.CATEGORIES[v+1] for v in cells]; levels=F.CATEGORIES)
        elseif kind === :date
            [Date(1970) + Day(v) for v in cells]
        elseif kind in (:str_hi, :str_lo, :i64_null)
            [v === nothing ? missing : v for v in cells]
        else
            identity.(cells)
        end
        df[!, t.names[c+1]] = col
    end
    df, t
end

"""The value that a decoded cell must have (dates as day numbers, datetimes as ms, categoricals as levels)."""
function expected(t, r, c)
    kind = t.kinds[c+1]
    v = F.cell(kind, r, c)
    v === nothing && return missing
    kind === :dt_tz && return div(v, 1_000_000)
    kind === :cat && return F.CATEGORIES[v+1]
    kind in (:str_hi, :str_lo) && ncodeunits(v) > 512 && return String(codeunits(v)[1:V.cut_utf8(codeunits(v), 512)])
    v
end
same(a, b) = (a isa AbstractFloat && b isa AbstractFloat && isnan(a) && isnan(b)) || isequal(a, b)

@testset "adapters" begin
    df, t = real_table(200_000, 30)
    pa = PooledArray(["x", "y", "x", missing, "z"])
    ns = Dict{Symbol,Any}(:df => df, :sub => @view(df[1000:1999, [1, 3, 6]]), :pa => pa,
        :nt => (a=collect(1:5), p=pa), :rows => [(a=i, b=string(i)) for i in 1:5],
        :od => OrderedDict("z" => 1, "a" => 2), :chained => ChainedVector([[1, 2], [3, 4, 5]]))
    s = V.Service(ns)

    @testset "listing" begin
        r, _ = req(s, "list_variables")
        by = Dict(v["name"] => v for v in r["vars"])
        @test by["df"]["kind"] == "table" && by["df"]["summary"] == "200000×30 DataFrame" && by["df"]["shape"] == [200000, 30]
        @test by["df"]["viewable"] && by["df"]["has_children"] && by["df"]["size_bytes"] > 0
        @test by["sub"]["kind"] == "table" && by["sub"]["shape"] == [1000, 3]
        @test by["pa"]["kind"] == "array" && by["pa"]["viewable"]
        @test by["chained"]["kind"] == "array" && by["chained"]["viewable"]
        @test by["od"]["kind"] == "collection"
        c, _ = req(s, "get_children"; path=name_path("od"), offset=0, limit=10)
        @test [it["name"] for it in c["items"]] == ["\"z\"", "\"a\""]   # insertion order
        c, _ = req(s, "get_children"; path=name_path("df"), offset=28, limit=100)
        @test c["total"] == 30 && length(c["items"]) == 2 && c["items"][1]["kind"] == "array"
    end

    @testset "DataFrame pages match the generator cell for cell" begin
        o, _ = req(s, "open_view"; path=name_path("df"))
        cols = o["columns"]
        @test [c["logical_type"] for c in cols[1:11]] ==
              ["int64", "float64", "string", "int64", "datetime", "categorical", "bool", "int64", "date", "string", "int32"]
        @test cols[5]["unit"] == "ms" && cols[5]["tz"] == "America/New_York"
        @test cols[3]["nullable"] && !cols[1]["nullable"] && cols[6]["ordered"] == false
        rng = Xoshiro(7)
        dicts = Dict{Int,Vector{String}}()
        for start in [0, 1, 99_900, 199_950, rand(rng, 0:199_000, 20)...]
            h, got, cut = page(s, o["view_id"], start, 100, 0:29; dicts=dicts)
            n = h["row_count"]
            bad = 0
            for c in 0:29, i in 1:n
                same(got[c][i], expected(t, start + i - 1, c)) || (bad += 1)
            end
            @test bad == 0
            # the truncated flags exactly for the long strings
            for c in 0:29, i in 1:n
                v = F.cell(t.kinds[c+1], start + i - 1, c)
                long = v isa String && ncodeunits(v) > 512
                @test long == ((i, c) in cut)
            end
        end
        r = findfirst(r -> (v = F.cell(:str_hi, r, 2); v isa String && ncodeunits(v) > 512), 0:199_999) - 1
        g, _ = req(s, "get_cell"; view_id=o["view_id"], row=r, col=2, max_bytes=1_000_000)
        @test g["text"] == F.cell(:str_hi, r, 2) && !g["truncated"]
        @test req(s, "get_cell"; view_id=o["view_id"], row=0, col=4, max_bytes=1000)[1]["text"] == string(df[1, 5])
        @test req(s, "get_cell"; view_id=o["view_id"], row=0, col=8, max_bytes=1000)[1]["text"] == string(df[1, 9])
    end

    @testset "dictionaries: sent only when unknown; a new level bumps the version" begin
        cat = categorical(["a", "b", "a"])
        s2 = V.Service(Dict{Symbol,Any}(:d => DataFrame((c=cat,); copycols=false)))
        o, _ = req(s2, "open_view"; path=name_path("d"))
        dicts = Dict{Int,Vector{String}}()
        h, _, _ = page(s2, o["view_id"], 0, 3, [0]; dicts=dicts)
        c = h["columns"][1]
        @test c["encoding"] == "dict32" && c["dict"]["count"] == 2
        v1 = c["dict_version"]
        h, _, _ = page(s2, o["view_id"], 0, 3, [0]; dk=Dict{String,Any}("0" => v1), dicts=dicts)
        @test !haskey(h["columns"][1], "dict") && h["columns"][1]["dict_version"] == v1
        levels!(cat, ["a", "b", "c"])
        h, got, _ = page(s2, o["view_id"], 0, 3, [0]; dk=Dict{String,Any}("0" => v1), dicts=dicts)
        @test h["columns"][1]["dict_version"] > v1 && h["columns"][1]["dict"]["count"] == 3 && got[0] == ["a", "b", "a"]
        # a PooledArray with missing in its pool
        o, _ = req(s, "open_view"; path=name_path("pa"))
        h, got, _ = page(s, o["view_id"], 0, 5, [0])
        @test h["columns"][1]["encoding"] == "dict32" && isequal(got[0], ["x", "y", "x", missing, "z"])
        # an ordered categorical
        s3 = V.Service(Dict{Symbol,Any}(:oc => categorical(["lo", "hi"]; ordered=true)))
        o, _ = req(s3, "open_view"; path=name_path("oc"))
        @test o["columns"][1]["ordered"] == true
    end

    @testset "SubDataFrame, NamedTuple with a pooled column, row vectors, ChainedVector" begin
        o, _ = req(s, "open_view"; path=name_path("sub"))
        _, got, _ = page(s, o["view_id"], 10, 3, [0, 1, 2])
        @test got[0] == [1009, 1010, 1011]
        @test all(same(got[1][i], expected(t, 1008 + i, 2)) for i in 1:3)
        o, _ = req(s, "open_view"; path=name_path("nt"))
        _, got, _ = page(s, o["view_id"], 0, 5, [0, 1])
        @test got[0] == 1:5 && isequal(got[1], ["x", "y", "x", missing, "z"])
        o, _ = req(s, "open_view"; path=name_path("chained"))
        _, got, _ = page(s, o["view_id"], 1, 3, [0])
        @test got[0] == [2, 3, 4]
    end

    @testset "Arrow.Table read back from a file" begin
        small = df[1:5000, [1, 2, 3, 6, 7, 9, 11]]
        file = tempname() * ".arrow"
        Arrow.write(file, small)
        at = Arrow.Table(file)
        s4 = V.Service(Dict{Symbol,Any}(:at => at))
        r, _ = req(s4, "list_variables")
        @test r["vars"][1]["kind"] == "table" && r["vars"][1]["shape"] == [5000, 7]
        o, _ = req(s4, "open_view"; path=name_path("at"))
        @test [c["logical_type"] for c in o["columns"]] == ["int64", "float64", "string", "categorical", "bool", "date", "int32"]
        _, got, _ = page(s4, o["view_id"], 4000, 50, 0:6)
        src = [0, 1, 2, 5, 6, 8, 10]
        @test all(same(got[j][i], expected(t, 3999 + i, src[j+1])) for j in 0:6, i in 1:50)
    end

    @testset "sort, filter, search and profiles on package columns" begin
        # The reference compares Julia values: categoricals by level order (CategoricalArrays) or by value
        # (PooledArray, Arrow), zoned datetimes by instant, -0.0 as 0.0. NaN after numbers, then missing values.
        rk(x) = x isa CategoricalValue ? levelcode(x) : x isa ZonedDateTime ? DateTime(x, UTC) : x isa AbstractFloat && x == 0 ? 0.0 : x
        rcls(x) = x === missing ? 2 : (x isa AbstractFloat && isnan(x)) ? 1 : 0
        function rorder(cols, keys, rows=1:length(cols[1]))
            sort!(collect(rows); lt=(a, b) -> begin
                for (c, d, nl) in keys
                    x, y = cols[c][a], cols[c][b]
                    ca, cb = rcls(x), rcls(y)
                    ca != cb && return (nl ? ca : 2 - ca) < (nl ? cb : 2 - cb)
                    ca != 0 && continue
                    p, q = rk(x), rk(y)
                    r = p isa AbstractString ? cmp(String(p), String(q)) : (p == q ? 0 : p < q ? -1 : 1)
                    r == 0 && continue
                    return d ? r > 0 : r < 0
                end
                a < b
            end)
        end
        function wait_reply(svc, method; kw...)
            ctx = V.ReqCtx(7)
            svc.ctx = ctx
            r = try
                first(req(svc, method; kw...))
            catch e
                e isa V.ProtoError || rethrow()
                return (:error, e.code)
            end
            r === V.DEFERRED || return r
            t0 = time()
            while isempty(ctx.replies) && time() - t0 < 120
                sleep(0.002)
            end
            res, err, _ = ctx.replies[1]
            err === nothing ? res : (:error, err.code)
        end
        rows_of(svc, vid) = (st = @atomic svc.views.views[vid].state; r = V.state_rows(st); r === nothing ? collect(1:st.nrows) : Int.(r))
        K(ks) = Any[Dict{String,Any}("col" => c - 1, "desc" => d, "nulls_last" => nl) for (c, d, nl) in ks]

        d2 = df[1:30_000, 1:11]
        d2.pool = PooledArray(Union{Missing,String}[r % 7 == 0 ? missing : F.WORDS[(r * 7919) % 20 + 1] for r in 1:30_000])
        d2.sub = [SubString(w, 1, min(3, ncodeunits(w))) for w in coalesce.(d2[!, 10], "zz")]
        d2.tm = [Time(0) + Nanosecond(F.mix(r, 1) % 86_400_000_000_000) for r in 1:30_000]
        d2.dur = [Millisecond(Int(F.mix(r, 2) % 100_000) - 50_000) for r in 1:30_000]
        s5 = V.Service(Dict{Symbol,Any}(:d2 => d2))
        o, _ = req(s5, "open_view"; path=name_path("d2"))
        vid = o["view_id"]
        @test all(c -> c["sortable"] && c["filterable"], o["columns"])
        cols = [d2[!, c] for c in 1:ncol(d2)]
        for ks in ([(2, false, true)], [(3, true, false)], [(5, false, true)], [(5, true, true)], [(6, false, true)], [(6, true, false)],
                   [(7, false, true), (6, true, true)], [(8, false, false)], [(9, true, true)], [(12, false, true)], [(12, true, false), (1, true, true)],
                   [(13, false, true), (4, true, true)], [(14, true, true)], [(15, false, true)], [(10, false, false), (2, true, true)])
            r = wait_reply(s5, "set_sort"; view_id=vid, keys=K(ks))
            ok = r isa Dict && rows_of(s5, vid) == rorder(cols, ks)
            ok || @info "package column sort mismatch" ks r
            @test ok
        end
        # pages through the sorted view: the cells in the visible order
        @test wait_reply(s5, "set_sort"; view_id=vid, keys=K([(6, true, true)])) isa Dict
        h, got, _ = page(s5, vid, 0, 50, [0, 5]; dicts=Dict{Int,Vector{String}}())
        want = rorder(cols, [(6, true, true)])[1:50]
        @test got[0] == want .- 1 && isequal(got[5], [x === missing ? missing : String(x) for x in d2[want, 6]])
        @test h["row_ids"] isa Dict
        # filters: categorical levels, pooled strings, zoned datetimes and dates by range
        z0 = d2[100, 5]
        flts = [
            (Dict{String,Any}("col" => 5, "op" => "in", "values" => Any["red", "blue", nothing]), x -> x === missing || String(x) in ("red", "blue"), 6),
            (Dict{String,Any}("col" => 11, "op" => "contains", "text" => "AL"), x -> x !== missing && occursin("al", x), 12),
            (Dict{String,Any}("col" => 4, "op" => "range", "min" => string(Dates.value(DateTime(z0, UTC)) - V.DATETIME_EPOCH_MS)),
                x -> DateTime(x, UTC) >= DateTime(z0, UTC), 5),
            (Dict{String,Any}("col" => 8, "op" => "range", "min" => Dates.value(Date(2010)) - V.DATE_EPOCH_DAYS, "max" => Dates.value(Date(2015)) - V.DATE_EPOCH_DAYS),
                x -> Date(2010) <= x <= Date(2015), 9),
            (Dict{String,Any}("col" => 12, "op" => "starts_with", "text" => "ali", "case_sensitive" => true), x -> startswith(x, "ali"), 13),
        ]
        for (f, pred, c) in flts
            r = wait_reply(s5, "set_filter"; view_id=vid, filters=Any[f])
            ok = r isa Dict && rows_of(s5, vid) == filter(i -> pred(d2[i, c]), rorder(cols, [(6, true, true)]))
            ok || @info "package column filter mismatch" f r
            @test ok
        end
        # search a date: the zoned column by its local day in its zone (TimeZones is loaded here)
        day = Date(z0)
        r = wait_reply(s5, "set_filter"; view_id=vid, filters=Any[], search=Dict{String,Any}("text" => string(day)))
        @test r isa Dict
        @test rows_of(s5, vid) == filter(i -> Date(d2[i, 5]) == day || d2[i, 9] == day, rorder(cols, [(6, true, true)]))
        # clock changes at midnight: the day starts at its first instant. Skipped midnights (Sao Paulo and Havana in
        # spring, a full day in Apia), a midnight that occurs two times (Havana in autumn), 23:00 two times (Sao Paulo)
        for (zone, day) in (("America/Sao_Paulo", Date(2018, 11, 4)), ("America/Sao_Paulo", Date(2018, 2, 18)), ("America/Havana", Date(2018, 3, 11)),
                ("America/Havana", Date(2018, 11, 4)), ("Pacific/Apia", Date(2011, 12, 30)), ("America/New_York", Date(2018, 11, 4)), ("UTC", Date(2018, 11, 4)))
            # each quarter of an hour, and 1 ms before it
            zs = [ZonedDateTime(DateTime(day) + Minute(m) - Millisecond(e), TimeZone(zone); from_utc=true) for m in -4320:15:4320 for e in (1, 0)]
            sz = V.Service(Dict{Symbol,Any}(:z => DataFrame(z=zs)))
            zid = req(sz, "open_view"; path=name_path("z"))[1]["view_id"]
            for d in day-Day(2):Day(1):day+Day(2)
                r = wait_reply(sz, "set_filter"; view_id=zid, filters=Any[], search=Dict{String,Any}("text" => string(d)))
                want = findall(z -> Date(z) == d, zs)
                ok = r isa Dict && r["nrows_visible"] == length(want) && rows_of(sz, zid) == want
                ok || @info "day search mismatch" zone d r length(want)
                @test ok
            end
        end
        # profiles: the level order and counts. The zoned range in UTC ms
        p = wait_reply(s5, "column_profile"; view_id=vid, col=5, kind="levels")
        @test [l["value"] for l in p["levels"]] == F.CATEGORIES
        @test [l["count"] for l in p["levels"]] == [count(x -> x !== missing && String(x) == c, d2[!, 6]) for c in F.CATEGORIES]
        @test p["missing"] == count(ismissing, d2[!, 6])
        p = wait_reply(s5, "column_profile"; view_id=vid, col=4, kind="range")
        @test p["min"] == string(minimum(x -> Dates.value(DateTime(x, UTC)), d2[!, 5]) - V.DATETIME_EPOCH_MS)
        p = wait_reply(s5, "column_profile"; view_id=vid, col=11, kind="levels")
        @test [l["value"] for l in p["levels"]] == sort(unique(skipmissing(d2.pool)))
        # the dictionary-encoded column of an Arrow table sorts by value
        file = tempname() * ".arrow"
        Arrow.write(file, (c=PooledArray(["kiwi", "apple", "fig", "apple", missing]), x=[5, 4, 3, 2, 1]))
        at = Arrow.Table(file)
        s6 = V.Service(Dict{Symbol,Any}(:at => at))
        o, _ = req(s6, "open_view"; path=name_path("at"))
        @test o["columns"][1]["logical_type"] == "categorical"
        @test wait_reply(s6, "set_sort"; view_id=o["view_id"], keys=K([(1, false, true)])) isa Dict
        @test rows_of(s6, o["view_id"]) == [2, 4, 3, 1, 5]
        # Vector{Any} and a struct column: they cannot be sorted, and no code of the user runs
        s7 = V.Service(Dict{Symbol,Any}(:va => DataFrame(a=Any[3, "a", 1.5]), :dd => DataFrame(p=[1 => 2, 3 => 4])))
        o, _ = req(s7, "open_view"; path=name_path("va"))
        @test o["columns"][1]["sortable"] == false
        @test wait_reply(s7, "set_sort"; view_id=o["view_id"], keys=K([(1, false, true)])) == (:error, "UNSUPPORTED")
        o, _ = req(s7, "open_view"; path=name_path("dd"))
        @test wait_reply(s7, "set_filter"; view_id=o["view_id"], filters=Any[Dict{String,Any}("col" => 0, "op" => "is_missing")]) == (:error, "UNSUPPORTED")
    end

    @testset "the warm-up builds its own frame and runs every request on it" begin
        V.refresh_loaded!()
        @test V.warm_dataframes(; engine=true) === true
        # in pieces of approximately one column of one request each, for the two parts
        labels = first.(V.LAST_WARMUP[])
        @test "column s" in labels && "get_children 0" in labels && "get_page 0" in labels && "get_cell 0" in labels
        @test any(startswith("set_sort"), first.(V.LAST_ENGINE_WARMUP[]))
        @test length(V.LAST_WARMUP[]) > 50 && length(V.LAST_ENGINE_WARMUP[]) > 50
        # part 2 waits until a table is opened, and runs one time
        V.ENGINE_ASKED[] = false; V.ENGINE_STARTED[] = false; V.WARM_STATE[] = nothing
        @test V.warm_dataframes() === true
        @test !V.ENGINE_STARTED[] && V.WARM_STATE[] !== nothing
        V.LAST_ENGINE_WARMUP[] = Pair{String,Float64}[]
        V.table_opened!()
        @test V.ENGINE_STARTED[]
        t0 = time()
        while !any(startswith("set_sort"), first.(V.LAST_ENGINE_WARMUP[])) && time() - t0 < 120
            sleep(0.05)
        end
        @test any(startswith("set_sort"), first.(V.LAST_ENGINE_WARMUP[]))
        V.table_opened!()  # a second open starts nothing
        # quiet: a piece waits while the session is busy or was active a short time ago
        V.touch_activity!()
        @test !V.warm_quiet(() -> false)
        V.LAST_ACTIVITY[] = time() - 2
        @test V.warm_quiet(() -> false) && !V.warm_quiet(() -> true)
        V.LAST_ACTIVITY[] = 0.0
    end

    @testset "no data package is imported by the agent" begin
        # This test file loaded all packages above, before or after the agent. The dependency list of the agent
        # itself is only Sockets.
        deps = Base.parsed_toml(joinpath(pkgdir(V), "Project.toml"))["deps"]
        @test collect(keys(deps)) == ["Sockets"]
    end
end
