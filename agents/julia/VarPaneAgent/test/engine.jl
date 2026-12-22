# Engine tests: the sort, filter, search and profile engine against a simple reference (the sort of Julia with an
# `lt` over (class rank, value, row)), seeded property tests, the allocations of the lean paths (approximately
# 7 B/row for a sort, nothing for each bucket), the jobs (versions, revert, TOO_SLOW and its confirmation,
# TOO_LARGE, pauses at busy events), and the cooperative mode (-t 1) in a child process. The conformance cases
# (protocol/conformance/session) cover the exact behavior on `sf`. Package columns are in adapters.jl.
using Dates, Random
const E = VarPaneAgent

# ---- the reference --------------------------------------------------------------------------------

rclass(x) = x === missing ? 2 : (x isa AbstractFloat && isnan(x)) ? 1 : 0
rval(x::AbstractFloat) = x == 0 ? 0.0 : Float64(x)
rval(x::Date) = Dates.value(x)
rval(x::Bool) = Int(x)
rval(x) = x
rcmp(a::AbstractString, b::AbstractString) = cmp(String(a), String(b))  # bytes, that is code points
rcmp(a, b) = a == b ? 0 : a < b ? -1 : 1

"""The reference order of the rows 1:n by the keys [(col, desc, nulls_last)] over column vectors."""
function ref_order(cols, keys, rows=1:length(cols[1]))
    lt = (a, b) -> begin
        for (c, d, nl) in keys
            x, y = cols[c][a], cols[c][b]
            ca, cb = rclass(x), rclass(y)
            if ca != cb
                ra, rb = nl ? ca : 2 - ca, nl ? cb : 2 - cb
                return ra < rb
            end
            ca != 0 && continue
            r = rcmp(rval(x), rval(y))
            r == 0 && continue
            return d ? r > 0 : r < 0
        end
        a < b
    end
    sort!(collect(Int, rows); lt)
end

const VOCAB = ["", "a", "a\0", "a\0\0", "ab", "abc", "abcdefgh", "abcdefgh\0", "abcdefghi", "abcdefgh2", "B", "b",
    "é", "É", "éclair", "Éclair", "eclair", "漢", "漢字", "😀", "ｚ", "z",
    "https://example.com/items/shared/long/path/1", "https://example.com/items/shared/long/path/10",
    "https://example.com/items/shared/long/path/1\0", "https://example.com/items/shared/long/path/2",
    "prefix_shared_" * "x"^40, "prefix_shared_" * "x"^41, "prefix_shared_" * "x"^40 * "y"]

"""A seeded random table as a NamedTuple of vectors (the adapter of the agent opens it)."""
function rand_table(rng, n::Int; nstr::Int=length(VOCAB))
    f = Union{Missing,Float64}[(k = rand(rng, 1:20); k == 1 ? missing : k == 2 ? NaN : k == 3 ? -0.0 : k == 4 ? 0.0 :
        k == 5 ? Inf : k == 6 ? -Inf : round(randn(rng) * 10; digits=1)) for _ in 1:n]
    i = Int64[(k = rand(rng, 1:4); k == 1 ? typemax(Int64) - rand(rng, 0:3) : k == 2 ? typemin(Int64) + rand(rng, 0:3) :
        k == 3 ? 9007199254740992 + rand(rng, 0:5) : rand(rng, -50:50)) for _ in 1:n]
    u = UInt64[rand(rng, Bool) ? typemax(UInt64) - rand(rng, UInt64(0):UInt64(3)) : rand(rng, UInt64(0):UInt64(20)) for _ in 1:n]
    s = Union{Missing,String}[(k = rand(rng, 1:12); k == 1 ? missing : VOCAB[rand(rng, 1:nstr)]) for _ in 1:n]
    b = Bool[rand(rng, Bool) for _ in 1:n]
    d = Date[Date(2000) + Day(rand(rng, -400:400)) for _ in 1:n]
    g = Int32[rand(rng, 0:4) for _ in 1:n]
    s2 = String[rand(rng, VOCAB) for _ in 1:n]
    f32 = Float32[rand(rng, Bool) ? NaN32 : Float32(rand(rng, -3:3)) for _ in 1:n]
    (f=f, i=i, u=u, s=s, b=b, d=d, g=g, s2=s2, f32=f32)
end

# ---- operate the Service ----------------------------------------------------------------------------

const NS6 = Dict{Symbol,Any}()
const S6 = E.Service(NS6)
const RID = Ref(1000)

"""A request. The test waits for a deferred request. Returns the result, or (:error, code)."""
function call6(method, p; svc=S6, timeout=120)
    RID[] += 1
    ctx = E.ReqCtx(RID[])
    svc.ctx = ctx
    r = try
        first(E.handle(svc, method, Dict{String,Any}(p)))
    catch e
        e isa E.ProtoError && return (:error, e.code)
        rethrow()
    end
    r === E.DEFERRED || return r
    t0 = time()
    while isempty(ctx.replies)
        time() - t0 > timeout && error("no reply to $method")
        sleep(0.002)
    end
    res, err, _ = ctx.replies[1]
    err === nothing ? res : (:error, err.code)
end

open6(name) = call6("open_view", Dict("path" => Any[Dict{String,Any}("name" => name)]))["view_id"]
keys6(ks) = Any[Dict{String,Any}("col" => c - 1, "desc" => d, "nulls_last" => nl) for (c, d, nl) in ks]
sort6(vid, ks; kw...) = call6("set_sort", Dict("view_id" => vid, "keys" => keys6(ks)); kw...)
state6(vid; svc=S6) = @atomic svc.views.views[vid].state
"""The visible rows, from 1, in order."""
function visible6(vid; svc=S6)
    st = state6(vid; svc)
    r = E.state_rows(st)
    r === nothing ? collect(1:st.nrows) : Int.(r)
end

# ---- the reference filter ---------------------------------------------------------------------------

function ref_filter(cols, f)
    c = f["col"] + 1
    v = cols[c]
    op = f["op"]
    if op == "range"
        lo, hi = E.parse_number(get(f, "min", nothing)), E.parse_number(get(f, "max", nothing))
        return [x === missing ? get(f, "include_missing", false) : (x isa AbstractFloat && isnan(x)) ? false :
                (lo === nothing || rval(x) >= lo) && (hi === nothing || rval(x) <= hi) for x in v]
    elseif op == "contains"
        t = f["text"]
        cs = get(f, "case_sensitive", false)
        return [x !== missing && (cs ? occursin(t, x) : occursin(lowercase(t), lowercase(x))) for x in v]
    elseif op == "starts_with"
        return [x !== missing && startswith(x, f["text"]) for x in v]
    elseif op == "in"
        want = f["values"]
        return [x === missing ? (nothing in want) : x in want for x in v]
    elseif op == "is_missing"
        return [x === missing for x in v]
    end
    error(op)
end

@testset "engine: jobs, sort, filter, profiles" begin
    @testset "keys order like the values" begin
        xs = [-Inf, -1e300, -1.0, -5e-324, 0.0, 5e-324, 1.0, 1e300, Inf]
        @test issorted(E.key64.(xs))
        @test E.key64(-0.0) == E.key64(0.0)
        @test E.key64(Inf) < E.KEY_NAN
        @test issorted(E.key64.(Int64[typemin(Int64), -1, 0, 1, typemax(Int64)]))
        @test all(E.unkey_float(E.key64(x)) === x for x in xs)
        @test E.skey_at("abcdefghij", 0) == 0x6162636465666768
        @test E.skey_at("abcdefghij", 8) == 0x696a000000000000
        @test E.skey_at("ab", 8) == 0
        # sortperm!(…; scratch) also exists in the minimum version (examined on 1.10.14 and 1.13). It is not
        # documented, so the fallback (plain sortperm!) stays.
        @test E.HAS_SCRATCH
        let k = rand(UInt64, 1000), p = Vector{Int32}(undef, 1000)
            E._sortperm_scratch!(p, k, similar(p))
            @test issorted(view(k, p))
        end
    end

    @testset "sorts match the reference (seeded, $n rows)" for (seed, n) in ((1, 3_000), (2, 3_000), (3, 40_000))
        rng = Xoshiro(seed)
        t = rand_table(rng, n)
        NS6[:t] = t
        vid = open6("t")
        cols = collect(values(t))
        ks_list = [[(1, false, true)], [(1, true, false)], [(2, false, true)], [(3, true, true)], [(4, false, true)],
            [(4, true, false)], [(5, false, true)], [(6, true, true)], [(9, false, false)], [(8, true, true)],
            [(7, false, true), (4, true, true)], [(4, false, false), (1, true, true)], [(5, true, true), (7, false, true), (2, true, false)],
            [(8, false, true), (7, true, true)]]
        for _ in 1:4
            k = randperm(rng, length(cols))[1:rand(rng, 1:3)]
            push!(ks_list, [(c, rand(rng, Bool), rand(rng, Bool)) for c in k])
        end
        for ks in ks_list
            r = sort6(vid, ks)
            ok = r isa Dict && visible6(vid) == ref_order(cols, ks)
            ok || @info "sort mismatch" seed n ks r
            @test ok
        end
        delete!(NS6, :t)
    end

    @testset "big tie runs: shared prefixes, long equal strings, many keys" begin
        # Runs above SMALL_FULL (4096) rows go through the lean sort again, 8 bytes further in each round.
        rng = Xoshiro(7)
        n = 120_000
        base = "https://example.com/very/long/shared/path/that/goes/on/"
        s = String[(k = rand(rng, 1:10); k <= 6 ? base * string(rand(rng, 1:30)) : k <= 8 ? base : k == 9 ? base * "\0" : "z") for _ in 1:n]
        g = Int64[rand(rng, 1:3) for _ in 1:n]
        f = Float64[rand(rng, Bool) ? NaN : rand(rng, 1:2) for _ in 1:n]
        NS6[:tb] = (s=s, g=g, f=f)
        vid = open6("tb")
        cols = [s, g, f]
        for ks in ([(1, false, true)], [(1, true, true)], [(1, false, true), (2, true, true)], [(3, false, false), (1, true, true), (2, false, true)],
                   [(2, false, true), (3, true, true)])
            @test sort6(vid, ks) isa Dict
            @test visible6(vid) == ref_order(cols, ks)
        end
        delete!(NS6, :tb)
    end

    @testset "big runs of short equal strings, then later keys (fast, and in order)" begin
        # On real tables, bool ↓, str_lo ↑ (20 words), i32 ↑ took 178 s at 30M rows: a comparison sort with FullLt
        # completed the runs of equal strings. Strings that are equal up to NULs at the end ("w", "w\0") are put
        # in order by length, then each run of equal strings by the later keys.
        rng = Xoshiro(17)
        words = ["alpha", "bravo", "november", "w", "w\0", "w\0\0", "zulu", ""]
        n = 200_000
        w = Union{Missing,String}[rand(rng, 1:25) == 1 ? missing : rand(rng, words) for _ in 1:n]
        b = Bool[rand(rng, Bool) for _ in 1:n]
        i = Int32[rand(rng, -3:3) for _ in 1:n]
        NS6[:tw] = (b=b, w=w, i=i)
        vid = open6("tw")
        cols = [b, w, i]
        for ks in ([(1, true, true), (2, false, true), (3, false, true)], [(2, true, true), (3, true, false)], [(2, false, false), (1, false, true)])
            @test sort6(vid, ks) isa Dict
            @test visible6(vid) == ref_order(cols, ks)
        end
        delete!(NS6, :tw)
        # 3M rows: seconds now, minutes before the correction. The test examines adjacent pairs, not the reference
        n = 3_000_000
        w3 = String[words[1 + (k * 7919) % 7] for k in 1:n]
        b3 = Bool[isodd(k * 31 ÷ 7) for k in 1:n]
        i3 = Int32[(k * 104729) % 1000 for k in 1:n]
        NS6[:tw3] = (b=b3, w=w3, i=i3)
        vid = open6("tw3")
        t = @elapsed r = sort6(vid, [(1, true, true), (2, false, true), (3, false, true)])
        @test r isa Dict
        @test t < 15
        p = visible6(vid)
        key(q) = (!b3[q], w3[q], i3[q], q)
        @test sort(p) == 1:n
        @test all(key(p[k]) < key(p[k+1]) for k in 1:n-1)
        delete!(NS6, :tw3)
    end

    @testset "top-k first screen equals the final order's first rows" begin
        rng = Xoshiro(11)
        for (n, mk) in ((50_000, false), (50_000, true))
            t = rand_table(rng, n)
            cols = collect(values(t))
            snaps = E.Snap[E.snapshot(c, E.column_plan("c", c)...) for c in cols]
            mask = mk ? BitVector(rand(rng, Bool, n)) : nothing
            for ks in ([(1, false, true)], [(4, true, false)], [(7, false, true), (1, true, true)], [(5, true, true)])
                specs = [E.KeySpec(snaps[c], d, nl) for (c, d, nl) in ks]
                fs = E.top_k(E.Job(:t), specs, mask, n)
                rows = mask === nothing ? (1:n) : findall(mask)
                want = ref_order(cols, ks, rows)
                if fs === nothing
                    # permitted only when the first key has too many ties
                    @test count(r -> rclass(cols[ks[1][1]][r]) == rclass(cols[ks[1][1]][want[1]]) &&
                        isequal(cols[ks[1][1]][r], cols[ks[1][1]][want[1]]), rows) > 0
                else
                    @test Int.(fs) == want[1:length(fs)]
                end
            end
        end
    end

    @testset "top-k with heavy ties: one key, identical tied values" begin
        # More rows tie at the k-th key than MAX_CANDIDATES: with one key and the same tied values, the first
        # screen is the rows below it and the first tied rows in row order. Strings that are equal only up to NULs
        # at the end ("w", "w\0") or that are longer than the 8 bytes of the key are not the same: nothing.
        rng = Xoshiro(29)
        n = 200_000
        ints = Union{Missing,Int64}[rand(rng, 1:50) == 1 ? missing : rand(rng, 0:3) for _ in 1:n]
        bools = Bool[rand(rng, Bool) for _ in 1:n]
        words = Union{Missing,String}[rand(rng, 1:30) == 1 ? missing : rand(rng, ["pear", "apple", "fig", "kiwi"]) for _ in 1:n]
        nul = String[rand(rng, ["w", "w\0", "x"]) for _ in 1:n]
        long = String[rand(rng, ["abcdefghij", "abcdefghik"]) for _ in 1:n]
        cols = Any[ints, bools, words, nul, long]
        snaps = E.Snap[E.snapshot(c, E.column_plan("c", c)...) for c in cols]
        mask = BitVector(rand(rng, Bool, n))
        for (c, cheap) in ((1, true), (2, true), (3, true), (4, false), (5, false)), d in (false, true), m in (nothing, mask)
            fs = E.top_k(E.Job(:t), [E.KeySpec(snaps[c], d, true)], m, n)
            rows = m === nothing ? (1:n) : findall(m)
            want = ref_order(cols, [(c, d, true)], rows)
            cheap && @test fs !== nothing
            fs === nothing || @test Int.(fs) == want[1:length(fs)]
        end
        # a second key needs all tied rows: nothing (the full sort shows the first screen)
        @test E.top_k(E.Job(:t), [E.KeySpec(snaps[2], false, true), E.KeySpec(snaps[1], false, true)], nothing, n) === nothing
    end

    @testset "filters and narrowing match the reference" begin
        rng = Xoshiro(21)
        n = 20_000
        t = rand_table(rng, n)
        NS6[:tf] = t
        vid = open6("tf")
        cols = collect(values(t))
        fl = [
            Dict{String,Any}("col" => 0, "op" => "range", "min" => -5, "max" => 5.5),
            Dict{String,Any}("col" => 0, "op" => "range", "min" => 0, "include_missing" => true),
            Dict{String,Any}("col" => 0, "op" => "range", "min" => "-Infinity", "max" => "Infinity"),
            Dict{String,Any}("col" => 1, "op" => "range", "min" => "9007199254740993", "max" => "9223372036854775806"),
            Dict{String,Any}("col" => 2, "op" => "range", "min" => "18446744073709551613"),
            # bounds past Int128 (found by a fuzz test: a minimum of 1e308 threw InexactError)
            Dict{String,Any}("col" => 1, "op" => "range", "min" => 1e308, "max" => 7.5),
            Dict{String,Any}("col" => 1, "op" => "range", "min" => -1e308, "max" => 1e308),
            Dict{String,Any}("col" => 2, "op" => "range", "min" => -1e308, "max" => 1e300),
            Dict{String,Any}("col" => 6, "op" => "range", "min" => -1.7e308, "max" => 3),
            Dict{String,Any}("col" => 3, "op" => "contains", "text" => "ab"),
            Dict{String,Any}("col" => 3, "op" => "contains", "text" => "AB"),
            Dict{String,Any}("col" => 3, "op" => "contains", "text" => "AB", "case_sensitive" => true),
            Dict{String,Any}("col" => 3, "op" => "starts_with", "text" => "https://", "case_sensitive" => true),
            Dict{String,Any}("col" => 3, "op" => "in", "values" => Any["a", "z", nothing]),
            Dict{String,Any}("col" => 3, "op" => "is_missing"),
            Dict{String,Any}("col" => 6, "op" => "in", "values" => Any[1, 3]),
        ]
        for f in fl
            r = call6("set_filter", Dict("view_id" => vid, "filters" => Any[f]))
            want = findall(ref_filter(cols, f))
            ok = r isa Dict && r["nrows_visible"] == length(want) && visible6(vid) == want
            ok || @info "filter mismatch" f r length(want)
            @test ok
        end
        # row_start stays below 2^53, as all header integers do (found by a fuzz test: 2^53 was sent back)
        for rs in (9007199254740992, typemax(Int))
            @test call6("get_page", Dict("view_id" => vid, "row_start" => rs, "row_count" => 5, "columns" => Any[0])) == (:error, "BAD_REQUEST")
        end
        @test call6("get_page", Dict("view_id" => vid, "row_start" => 9007199254740991, "row_count" => 5, "columns" => Any[0])) isa Dict
        # narrower filters step by step on a sorted view, then a wider filter: the same rows as from the start
        @test sort6(vid, [(1, true, true)]) isa Dict
        perm = ref_order(cols, [(1, true, true)])
        steps = [Any[Dict{String,Any}("col" => 3, "op" => "contains", "text" => "a")],
            Any[Dict{String,Any}("col" => 3, "op" => "contains", "text" => "ab")],
            Any[Dict{String,Any}("col" => 3, "op" => "contains", "text" => "abc"), Dict{String,Any}("col" => 0, "op" => "range", "min" => 0)],
            Any[Dict{String,Any}("col" => 3, "op" => "contains", "text" => "a")]]
        for fs in steps
            @test call6("set_filter", Dict("view_id" => vid, "filters" => fs)) isa Dict
            keep = reduce(.&, (ref_filter(cols, f) for f in fs))
            @test visible6(vid) == filter(r -> keep[r], perm)
        end
        # search: strings by contains, integers by value, floats at the precision of the query
        for q in ("abc", "ÉCLAIR", "3", "-0.0", "2000-01-01")
            r = call6("set_filter", Dict("view_id" => vid, "filters" => Any[], "search" => Dict{String,Any}("text" => q)))
            @test r isa Dict
            num = E.parse_number_query(q)
            day = E.parse_date_query(q)
            isint = num !== nothing && num[2] !== nothing
            infl(x) = x !== missing && !isnan(x) && num[1] - num[3] <= Float64(x) < num[1] + num[3]
            hit(rw) = any((
                cols[4][rw] !== missing && occursin(lowercase(q), lowercase(cols[4][rw])),   # s
                occursin(lowercase(q), lowercase(cols[8][rw])),                               # s2
                isint && Int128(cols[2][rw]) == num[2],                                       # i
                isint && Int128(cols[3][rw]) == num[2],                                       # u
                isint && Int128(cols[7][rw]) == num[2],                                       # g
                num !== nothing && infl(cols[1][rw]),                                         # f
                num !== nothing && infl(cols[9][rw]),                                         # f32
                day !== nothing && Dates.value(cols[6][rw]) - E.DATE_EPOCH_DAYS == day))     # d
            @test visible6(vid) == filter(hit, perm)
        end
        delete!(NS6, :tf)
    end

    @testset "a search that the user types gradually is equal to the direct search" begin
        NS6[:tg] = (s=Union{Missing,String}["a31", "3", missing, "x", "2024-01-01", "ab"], i=Int64[1, 3, 31, 31, 5, 6],
            f=Union{Missing,Float64}[31.2, NaN, 3.0, missing, 3.14, 7], d=[Date(2024, 1, k) for k in 1:6],
            t=[DateTime(2024, 1, 1, 12) - Day(k) for k in 0:5])
        vid = open6("tg")
        search(q) = call6("set_filter", Dict("view_id" => vid, "filters" => Any[], "search" => Dict{String,Any}("text" => q)))
        for (texts, want) in ((["3", "31"], [1, 3, 4]), (["3", "3.", "3.1"], [5]), (["2024-01-0", "2024-01-01"], [1, 5]), (["a", "ab"], [6]))
            for q in texts
                @test search(q) isa Dict
            end
            @test visible6(vid) == want
            @test call6("set_filter", Dict("view_id" => vid, "filters" => Any[])) isa Dict
            @test search(last(texts)) isa Dict
            @test visible6(vid) == want
        end
        delete!(NS6, :tg)
    end

    @testset "narrows: true only when each new row is also an old row" begin
        S(t, cs=false) = Dict{String,Any}("text" => t, "case_sensitive" => cs)
        F(c, op, kv...) = Dict{String,Any}("col" => c, "op" => op, kv...)
        nar(old, new, a=false, b=false) = E.narrows(Any[], S(old, a), Any[], S(new, b))
        for (old, new) in (("a", "ab"), ("b", "ab"), ("3", "3a"), ("3", "3 a"), ("2024-01-01", "2024-01-01T"), ("a", "a"),
                # the same value as before: only the text part changes
                ("3", "3"), ("3", " 3"), ("2024-01-01", "2024-01-01 "))
            @test nar(old, new)
        end
        for (old, new) in (("ab", "a"), ("a", "b"), ("a", ""), ("", "a"),
                # the new text finds other numbers or dates
                ("3", "31"), ("1", "31"), ("3", "3.1"), ("3", "3.0"), ("-", "-5"), ("e", "1e3"), (" ", " 3"), ("2024-01-0", "2024-01-01"))
            @test !nar(old, new)
        end
        @test nar("a", "ab", false, true)
        @test !nar("a", "ab", true, false)
        f0 = F(0, "range", "min" => 0)
        @test E.narrows(Any[], S("3"), Any[f0], S("3"))      # a filter in addition to a number search
        @test !E.narrows(Any[f0], S("3"), Any[f0], nothing)
        @test !E.narrows(Any[f0], nothing, Any[], S("a"))
        @test E.narrows(Any[f0], nothing, Any[f0], S("31"))  # no search before

        # All pairs over a table with a column of each type that a filter or the search treats differently.
        rng = Xoshiro(41)
        n = 720
        pick(T, xs) = T[rand(rng, xs) for _ in 1:n]
        nums = [missing, 0, 1, 3, 31, 314, -5, 1000]
        cols = Any[
            pick(Union{Missing,String}, [missing, "", "3", "31", "a31", "3.14", "2024-01-01", "x 2024-01-01T", "Éa", "éA", "ab", "true", "-5", "1e3", " 3 "]),
            pick(Union{Missing,Int64}, nums),
            pick(Union{Missing,Float64}, [missing, NaN, Inf, -Inf, -0.0, 3.0, 3.1, 3.14159, 31.0, 31.4, -5.0, 1000.0]),
            pick(Union{Missing,Date}, [missing, Date(2023, 12, 31), Date(2024, 1, 1), Date(2024, 1, 2)]),
            pick(Union{Missing,DateTime}, [missing, DateTime(2024, 1, 1), DateTime(2023, 12, 31, 23), DateTime(2024, 1, 2)]),
            pick(Union{Missing,Bool}, [missing, true, false])]
        snaps = E.Snap[E.snapshot(c, E.column_plan("c", c)...) for c in cols]
        rows_of(p) = BitVector(p(r) for r in 1:n)
        """The number of pairs that narrow, and the pairs of them that are not subsets."""
        function pairs_of(specs, rows)
            got, bad = 0, Any[]
            for (o, old) in zip(specs, rows), (w, new) in zip(specs, rows)
                E.narrows(o..., w...) || continue
                got += 1
                all(new .<= old) || push!(bad, (o, w))
            end
            got, bad
        end
        texts = ["", " ", "-", "3", " 3", "3 ", "3a", "31", "31.", "3.", "3.0", "3.1", "3.14", ".1", "1", "a31", "-5", "+3", "1e", "1e3", "e3", "e",
            "2024", "2024-01-0", "2024-01-01", " 2024-01-01", "2024-01-01T", "2024-01-011", "2024-02-31", "É", "é", "éa", "ÉA", "a", "A", "ab",
            "true", "Infinity", "nan"]
        specs = [(Any[], S(t, cs)) for t in texts for cs in (false, true)]
        got, bad = pairs_of(specs, [rows_of(E.search_pred(snaps[1:5], s["text"], s["case_sensitive"])) for (_, s) in specs])
        @test bad == []
        @test got > 100  # the common cases still narrow

        fs = Any[F(0, op, "text" => t, "case_sensitive" => cs) for op in ("contains", "starts_with", "equals", "regex")
            for t in ("", "3", "31", "a", "É", "éa", "[^a]") for cs in (false, true)]
        for c in (1, 2, 3), m in (false, true), b in ((), ("min" => 3,), ("min" => "3.5",), ("max" => 31,), ("min" => 3, "max" => 31),
                ("min" => "-Infinity",), ("max" => "Infinity",))
            push!(fs, F(c, "range", "include_missing" => m, b...))
        end
        for c in (0, 1, 2, 5), v in (Any[], Any[nothing], Any[3], Any["3"], Any["3", nothing], Any[3, 31], Any[0], Any[1], Any[false], Any[true], Any[true, false])
            push!(fs, F(c, "in", "values" => v))
        end
        append!(fs, [F(c, op) for c in 0:5 for op in ("is_missing", "not_missing")])
        append!(fs, [F(5, op) for op in ("is_true", "is_false")])
        got, bad = pairs_of([(Any[f], nothing) for f in fs], [rows_of(E.filter_pred(snaps[f["col"]+1], f)) for f in fs])
        @test bad == []
        @test got > length(fs)  # more than each filter with itself
    end

    @testset "profiles" begin
        t = (f=Union{Missing,Float64}[1.5, NaN, missing, -0.0, Inf], i=Int64[typemin(Int64), 5, 0, typemax(Int64), 1],
            s=Union{Missing,String}["b", "a", missing, "a", "é"], b=Bool[true, false, true, true, false])
        NS6[:tp] = t
        vid = open6("tp")
        p(c, k) = call6("column_profile", Dict("view_id" => vid, "col" => c, "kind" => k))
        @test p(0, "range") == Dict("kind" => "range", "min" => 0, "max" => "Infinity", "missing" => 1, "nan" => 1)
        @test p(1, "range") == Dict("kind" => "range", "min" => "-9223372036854775808", "max" => "9223372036854775807", "missing" => 0)
        @test p(2, "levels") == Dict("kind" => "levels", "complete" => true, "missing" => 1, "levels" => Any[
            Dict("value" => "a", "count" => 2), Dict("value" => "b", "count" => 1), Dict("value" => "é", "count" => 1)])
        @test p(3, "levels")["levels"] == Any[Dict("value" => false, "count" => 2), Dict("value" => true, "count" => 3)]
        @test p(2, "range") == (:error, "BAD_REQUEST")
        many = [string(k) for k in 1:1500]
        NS6[:tp2] = (s=many,)
        vid2 = open6("tp2")
        r = call6("column_profile", Dict("view_id" => vid2, "col" => 0, "kind" => "levels"))
        @test r["complete"] == false && length(r["levels"]) == E.MAX_LEVELS
        vals = [l["value"] for l in r["levels"]]
        @test vals == many[1:E.MAX_LEVELS]  # not complete: the first 1,000 found, without counts (the reference)
        @test !haskey(r["levels"][1], "count")
        delete!(NS6, :tp); delete!(NS6, :tp2)
    end

    @testset "allocations of the lean paths (approximately 7 B/row)" begin
        n = 2_000_000
        rng = Xoshiro(5)
        x = rand(rng, n)
        sx = E.snapshot(x, E.column_plan("x", x)...)
        strs = ["https://example.com/items/" * string(rand(rng, UInt32) % 100_000) for _ in 1:n ÷ 2]
        ss = E.snapshot(strs, E.column_plan("s", strs)...)
        j = E.Job(:t)
        E.order_rows(j, [E.KeySpec(sx, false, true)], nothing, 10_000)  # compile
        E.order_rows(j, [E.KeySpec(ss, false, true)], nothing, 10_000)
        E.order_rows(j, [E.KeySpec(sx, false, true)], nothing, n)
        a = @allocated E.order_rows(j, [E.KeySpec(sx, false, true)], nothing, n)
        @info "numeric sort allocated $(round(a / n; digits=2)) B/row"
        @test a < 7 * n + (8 << 20)
        m = length(strs)
        E.order_rows(j, [E.KeySpec(ss, true, true)], nothing, m)
        a = @allocated E.order_rows(j, [E.KeySpec(ss, true, true)], nothing, m)
        @info "string sort (shared prefix) allocated $(round(a / m; digits=2)) B/row"
        @test a < 12 * m + (8 << 20)
        mask = BitVector(rand(rng, Bool, n))
        a = @allocated E.top_k(j, [E.KeySpec(sx, false, true)], mask, n)
        @test a < (8 << 20)
        pred = E.RangePred(sx, E.key64(0.25), E.key64(0.75), false)
        E.evaluate(j, E.RowPred[pred], n, nothing, "filter")
        a = @allocated E.evaluate(j, E.RowPred[pred], n, nothing, "filter")
        @test a < n ÷ 8 + (1 << 20)  # the mask
    end

    @testset "cooperative jobs give the same order" begin
        rng = Xoshiro(9)
        t = rand_table(rng, 30_000)
        cols = collect(values(t))
        snaps = [E.snapshot(c, E.column_plan("c", c)...) for c in cols]
        for ks in ([(4, false, true)], [(1, true, false), (7, false, true)], [(8, true, true)])
            specs = [E.KeySpec(snaps[c], d, nl) for (c, d, nl) in ks]
            a = E.order_rows(E.Job(:t; coop=true), specs, nothing, 30_000)
            b = E.order_rows(E.Job(:t; coop=false), specs, nothing, 30_000)
            @test a == b == ref_order(cols, ks)
        end
    end

    @testset "jobs: versions, first screen, cancel and revert, replace" begin
        n = 3_000_000
        NS6[:tj] = (x=rand(Xoshiro(3), n), s=[string(k % 1000) for k in 1:n])
        vid = open6("tj")
        v0 = state6(vid).version
        r = sort6(vid, [(1, false, true)])
        @test r["view_version"] == v0 + 1  # the version of the first screen: the completion does not add one (protocol/README.md)
        @test issorted(NS6[:tj].x[visible6(vid)])
        # a cancelled sort reverts with a new version, and keeps the old order
        before = visible6(vid)
        RID[] += 1
        ctx = E.ReqCtx(RID[])
        S6.ctx = ctx
        E.handle(S6, "set_sort", Dict{String,Any}("view_id" => vid, "keys" => keys6([(2, true, true)])))
        sleep(0.01)
        E.service_cancel!(S6, RID[])
        t0 = time()
        while isempty(ctx.replies) && time() - t0 < 30
            sleep(0.002)
        end
        @test ctx.replies[1][2].code == "CANCELLED"
        st = state6(vid)
        @test visible6(vid) == before
        @test st.version >= r["view_version"]  # one more if the cancelled job showed a first screen
        # pages after a first screen wait for the job, then come in the final order
        RID[] += 1
        c1 = E.ReqCtx(RID[])
        S6.ctx = c1
        E.handle(S6, "set_sort", Dict{String,Any}("view_id" => vid, "keys" => keys6([(1, true, true)])))
        t0 = time()
        local fsv = nothing
        while time() - t0 < 30
            j = @atomic S6.views.views[vid].job
            (j === nothing || j.first !== nothing || !isempty(c1.replies)) && break
            sleep(0.0005)
        end
        RID[] += 1
        c2 = E.ReqCtx(RID[])
        S6.ctx = c2
        h = E.handle(S6, "get_page", Dict{String,Any}("view_id" => vid, "row_start" => 2_000_000, "row_count" => 10, "columns" => Any[0]))
        while (isempty(c1.replies) || (first(h) === E.DEFERRED && isempty(c2.replies))) && time() - t0 < 30
            sleep(0.002)
        end
        @test c1.replies[1][2] === nothing
        hdr = first(h) === E.DEFERRED ? c2.replies[1][1] : first(h)
        @test hdr["view_version"] == c1.replies[1][1]["view_version"]
        delete!(NS6, :tj)
    end

    @testset "TOO_SLOW, the confirmation, TOO_LARGE, OutOfMemoryError" begin
        NS6[:tc] = (x=rand(Xoshiro(4), 200_000),)
        vid = open6("tc")
        E.reset_rates!()
        lock(() -> (E.RATES[:sort_num] = 1e6), E.RATES_LOCK)  # 1 ms for each row
        @test sort6(vid, [(1, false, true)]) == (:error, "TOO_SLOW")
        @test sort6(vid, [(1, true, true)]) == (:error, "TOO_SLOW")   # a different request
        @test sort6(vid, [(1, true, true)]) isa Dict                  # the same request confirms
        @test sort6(vid, [(1, false, true)]) == (:error, "TOO_SLOW")  # each confirmation applies one time
        E.reset_rates!()
        @test sort6(vid, [(1, false, true)]) isa Dict
        # the calibration: the first sort over 4M rows measures 1M rows of its own snapshot
        @test E.needs_calibration(:sort_num, 5_000_000) && !E.needs_calibration(:sort_num, 4_000_000)
        E.reset_rates!()
        E.calibrated!(:sort_num, 1_000_000, 0.05)
        @test !E.needs_calibration(:sort_num, 5_000_000)
        @test E.estimate_ms(:sort_num, 1_000_000) ≈ 50 rtol = 0.01
        E.reset_rates!()
        # TOO_LARGE from the budget, before anything is allocated
        E.MEMORY_OVERRIDE[] = () -> (16 << 30, (1 << 30) + 1_000_000)
        try
            @test sort6(vid, [(1, true, true)]) == (:error, "TOO_LARGE")
            @test call6("set_filter", Dict("view_id" => vid, "filters" => Any[Dict{String,Any}("col" => 0, "op" => "range", "min" => 0.5)])) == (:error, "TOO_LARGE")
        finally
            E.MEMORY_OVERRIDE[] = nothing
        end
        # an OutOfMemoryError in a job becomes TOO_LARGE, and the view keeps its state
        st = state6(vid)
        j = E.Job(:sort)
        ctx = E.ReqCtx(1)
        E.finish_view_job!(S6.views.views[vid], j, ctx, nothing, OutOfMemoryError(), 10^9, "Sorting")
        @test ctx.replies[1][2].code == "TOO_LARGE"
        # the value of the budget was incorrect: no available_bytes (the grid shows "needs more memory than is available")
        @test ctx.replies[1][2].detail == Dict{String,Any}("needed_bytes" => 10^9)
        @test state6(vid) === st
        # the two settings
        C = E.CONFIG
        try
            E.load_settings!(C, Dict{String,String}())
            @test (C.memory_reserve_bytes, C.too_slow_ms) == (0, 30_000.0)
            E.MEMORY_OVERRIDE[] = () -> (64 << 30, 10 << 30)
            @test E.memory_budget()[2] == round(Int, 0.1 * (64 << 30))  # automatic: the larger of 1 GB and 10%
            E.load_settings!(C, Dict("VARPANE_MEMORY_RESERVE_MB" => "2048", "VARPANE_TOO_SLOW_S" => "5"))
            @test E.memory_budget() == (8 << 30, 2 << 30)
            @test C.too_slow_ms == 5000.0
            E.load_settings!(C, Dict("VARPANE_MEMORY_RESERVE_MB" => "10", "VARPANE_TOO_SLOW_S" => "0"))
            @test (C.memory_reserve_bytes, C.too_slow_ms) == (256 << 20, 1000.0)  # limited
            E.load_settings!(C, Dict("VARPANE_MEMORY_RESERVE_MB" => "lots", "VARPANE_TOO_SLOW_S" => "NaN"))
            @test (C.memory_reserve_bytes, C.too_slow_ms) == (0, 30_000.0)        # not numbers: the defaults
            # the attach file supplies the values that the environment does not have
            E.load_settings!(C, Dict("VARPANE_TOO_SLOW_S" => "7"), Dict("memory_reserve_mb" => "512", "too_slow_s" => "99"))
            @test (C.memory_reserve_bytes, C.too_slow_ms) == (512 << 20, 7000.0)
            # TOO_SLOW uses this limit
            E.MEMORY_OVERRIDE[] = nothing
            E.load_settings!(C, Dict("VARPANE_TOO_SLOW_S" => "86400"))
            lock(() -> (E.RATES[:sort_num] = 1e6), E.RATES_LOCK)
            @test sort6(vid, [(1, false, false)]) isa Dict  # 200 s estimated, less than one day
        finally
            E.MEMORY_OVERRIDE[] = nothing
            E.load_settings!(C, Dict{String,String}())
            E.reset_rates!()
        end
        delete!(NS6, :tc)
    end

    @testset "jobs pause while the session is busy" begin
        busy = Threads.Atomic{Bool}(false)
        svc = E.Service(NS6)
        svc.busy = () -> busy[]
        NS6[:tq] = (x=rand(Xoshiro(8), 4_000_000),)
        vid = call6("open_view", Dict("path" => Any[Dict{String,Any}("name" => "tq")]); svc)["view_id"]
        busy[] = true
        t = @async call6("set_sort", Dict("view_id" => vid, "keys" => keys6([(1, false, true)])); svc)
        sleep(0.5)
        @test !istaskdone(t)
        busy[] = false
        @test fetch(t) isa Dict
        delete!(NS6, :tq)
    end

    @testset "unsortable columns, validation" begin
        NS6[:tu] = (o=Any[1, "a", 2.0], x=[1, 2, 3])
        vid = open6("tu")
        @test sort6(vid, [(1, false, true)]) == (:error, "UNSUPPORTED")
        @test call6("set_filter", Dict("view_id" => vid, "filters" => Any[Dict{String,Any}("col" => 0, "op" => "is_missing")])) == (:error, "UNSUPPORTED")
        @test call6("set_sort", Dict("view_id" => vid, "keys" => Any[Dict{String,Any}("col" => 5, "desc" => false, "nulls_last" => true)])) == (:error, "BAD_REQUEST")
        @test call6("set_filter", Dict("view_id" => vid, "filters" => Any[Dict{String,Any}("col" => 1, "op" => "contains", "text" => "x")])) == (:error, "BAD_REQUEST")
        NS6[:tr] = (s=["a", "b"],)
        vid2 = open6("tr")
        @test call6("set_filter", Dict("view_id" => vid2, "filters" => Any[Dict{String,Any}("col" => 0, "op" => "regex", "text" => "(")])) == (:error, "BAD_REQUEST")
        delete!(NS6, :tu); delete!(NS6, :tr)
    end

    @testset "cooperative mode (-t 1), in a child process" begin
        code = """
        using VarPaneAgent, Test
        const E = VarPaneAgent
        @assert E.job_threads_free() == 0
        ns = Dict{Symbol,Any}(:x => rand(2_000_000), :s => [string(k % 977) for k in 1:500_000])
        s = E.Service(ns)
        function call(m, p)
            ctx = E.ReqCtx(1); s.ctx = ctx
            r = first(E.handle(s, m, p))
            r === E.DEFERRED || return r
            ticks = 0
            while isempty(ctx.replies); sleep(0.001); ticks += 1; end
            ctx.replies[1][2] === nothing || error(ctx.replies[1][2])
            ctx.replies[1][1], ticks
        end
        vid = call("open_view", Dict{String,Any}("path" => Any[Dict{String,Any}("name" => "x")]))["view_id"]
        r, ticks = call("set_sort", Dict{String,Any}("view_id" => vid, "keys" => Any[Dict{String,Any}("col" => 0, "desc" => true, "nulls_last" => true)]))
        st = @atomic s.views.views[vid].state
        @test issorted(ns[:x][st.perm]; rev=true)
        @test ticks >= 3   # the REPL task kept running while the job worked (without yields: 1)
        vid = call("open_view", Dict{String,Any}("path" => Any[Dict{String,Any}("name" => "s")]))["view_id"]
        r, _ = call("set_sort", Dict{String,Any}("view_id" => vid, "keys" => Any[Dict{String,Any}("col" => 0, "desc" => false, "nulls_last" => true)]))
        st = @atomic s.views.views[vid].state
        @test st.perm == sortperm(ns[:s]; alg=MergeSort)
        r, _ = call("set_filter", Dict{String,Any}("view_id" => vid, "filters" => Any[], "search" => Dict{String,Any}("text" => "97")))
        @test r["nrows_visible"] == count(x -> occursin("97", x), ns[:s])
        println("COOP OK")
        """
        cmd = `$(Base.julia_cmd()) --startup-file=no --threads=1 --project=$(pkgdir(VarPaneAgent)) -e $code`
        out = read(ignorestatus(cmd), String)
        ok = occursin("COOP OK", out) && !occursin("Fail", out) && !occursin("Error", out)
        ok || println(out)
        @test ok
    end
end
