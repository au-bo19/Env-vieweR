# The sort, filter, search and profile engine.
#
# Snapshots. Julia jobs never read the user's vectors: a concurrent push! or resize! cannot be made safe. The worker (on
# the REPL thread, while the session is idle) copies what a job needs, on the :default threads, while it waits for them
# without a yield. So user code cannot start during the copy:
# - numbers, booleans, dates and times: UInt64 keys whose unsigned order is the value order. Floats use the sign trick,
#   with -0.0 as 0.0 and NaN as one key above +Inf. The units are those of the protocol (dates in days since 1970,
#   datetimes in ms since 1970). A column that can hold missing values also gets a missing bitmask (BitVector).
# - strings: a copy of the vector of String references (8 B/row). The strings are immutable.
# - categoricals: the rank of the level of each row (CategoricalArrays: the level order. PooledArray and
#   Arrow: the rank of the pool value), 0 for missing.
# The sort compares these keys, never `isless` on user types: :object columns cannot be sorted.
#
# The order (the same in all agents): ascending. `desc` inverts only the keys of values. NaN after numbers, then missing
# values (`nulls_last`), else in the opposite order. Ties keep their row order in both directions. Strings by bytes
# (code points). More than one key: lexicographic.

# ---- keys --------------------------------------------------------------------------------------

@inline key64(x::Float64) = (x = x == 0.0 ? 0.0 : x; u = reinterpret(UInt64, x); (u >> 63) == 1 ? ~u : u | 0x8000000000000000)
@inline key64(x::Union{Float32,Float16}) = key64(Float64(x))
@inline key64(x::Signed) = reinterpret(UInt64, Int64(x)) ⊻ 0x8000000000000000
@inline key64(x::Unsigned) = UInt64(x)
@inline key64(x::Bool) = UInt64(x)
const KEY_NAN = 0xfff8000000000000          # above key64(Inf) = 0xfff0000000000000
@inline unkey_float(k::UInt64) = (k >> 63) == 1 ? reinterpret(Float64, k ⊻ 0x8000000000000000) : reinterpret(Float64, ~k)
@inline unkey_int(k::UInt64) = reinterpret(Int64, k ⊻ 0x8000000000000000)

abstract type Snap end

"""The keys of a column of numbers, in the domain of the protocol (dates in days since 1970, datetimes in ms)."""
struct NumSnap <: Snap
    keys::Vector{UInt64}
    miss::Union{Nothing,BitVector}
    isfloat::Bool
    unsigned::Bool
    info::Dict{String,Any}
end

"""A string column: a copy of its references (missing values are allowed)."""
struct StrSnap{V<:AbstractVector} <: Snap
    v::V
    info::Dict{String,Any}
end

"""A categorical column: for each row, 1 + the rank of its level (0 = missing). The levels in rank order."""
struct CatSnap <: Snap
    ranks::Vector{UInt32}
    levels::Vector{String}
    info::Dict{String,Any}
end

snap_n(s::NumSnap) = length(s.keys)
snap_n(s::StrSnap) = length(s.v)
snap_n(s::CatSnap) = length(s.ranks)
snap_bytes(s::NumSnap) = sizeof(s.keys) + (s.miss === nothing ? 0 : length(s.miss) >> 3)
snap_bytes(s::StrSnap) = 8 * length(s.v)
snap_bytes(s::CatSnap) = sizeof(s.ranks)

unsortable_error(info, doing::AbstractString="sorted") =
    ProtoError("UNSUPPORTED", "This column can't be $doing: $(get(info, "name", "?")) holds mixed values.")

"""
The bytes that `snapshot` allocates for a column, for the memory check before it: 8 for each row and the missing
bitmask, 4 for the ranks of a categorical (and about 100 for each level). Some columns make a new String for each row
(SubString, Symbol, the lists of Arrow): the mean size of these comes from a sample of the rows.
"""
function snapshot_bytes(@nospecialize(v::AbstractVector), plan::ColPlan)
    n = length(v)
    plan.kind === :dict && return 4n + 100 * length(ref_pool(v))
    plan.kind === :utf8 || return 8n + (eltype(v) === plan.elT ? 0 : cld(n, 8))
    (n == 0 || (plan.elT === String && v isa Vector)) && return 8n
    k = min(n, 256)
    rows = view(v, [1 + (i * n) ÷ k for i in 0:k-1])
    a, b = (_copy_as_strings!(Vector{Union{Missing,String}}(undef, k), rows) for _ in 1:2)
    # The same String at two reads: the column holds it, and the snapshot copies only the reference.
    # A new String has 16 bytes for its header and length, and a NUL. Its allocation is a multiple of 16
    size(x, y) = x === missing || pointer(x) == pointer(y) ? 0 : cld(ncodeunits(x) + 17, 16) * 16
    8n + cld(n * sum(size.(a, b)), k)
end

"""Fills out[i] = f(i) for i in 1:n on the :default threads. This (REPL) thread waits without a yield, so user code
cannot start during this time. GC safepoints prevent a stop of the garbage collection. User threads can still run: `f`
reads the user's vector with bounds checks (never @inbounds). So a vector that becomes shorter in the meantime throws a
BoundsError (the reply is STALE, take_snapshot in Views.jl), and the function does not read past its end."""
function fill_waiting!(f::F, n::Int) where {F}
    sp = spans(n, 1 << 16)
    next = Threads.Atomic{Int}(1)
    err = Ref{Any}(nothing)
    if job_threads_free() <= 0 || length(sp) <= 1
        # the same worker function as the threads run (so that the precompile workload with one thread compiles it)
        left = Threads.Atomic{Int}(1)
        _fill_worker(f, sp, next, left, err)
    else
        left = Threads.Atomic{Int}(min(job_threads_free(), length(sp)))
        for _ in 1:left[]
            Threads.@spawn :default _fill_worker(f, sp, next, left, err)
        end
        while left[] > 0
            GC.safepoint()  # a busy loop: no yield, so no user code runs on this thread during this time
        end
    end
    err[] === nothing || throw(err[])
    nothing
end

function _fill_worker(f::F, sp::Vector{UnitRange{Int}}, next::Threads.Atomic{Int}, left::Threads.Atomic{Int}, err::Base.RefValue{Any}) where {F}
    try
        while true
            c = Threads.atomic_add!(next, 1)
            c > length(sp) && break
            for i in sp[c]
                f(i)
            end
            GC.safepoint()
        end
    catch e
        err[] = e
    finally
        Threads.atomic_sub!(left, 1)
    end
    nothing
end

"""The snapshot of a column vector for its plan (on the worker, while the session is idle). Throws UNSUPPORTED
for the columns that Env vieweR cannot compare (:object, pools of unknown element types)."""
function snapshot(@nospecialize(v::AbstractVector), plan::ColPlan, info::Dict{String,Any})
    k = plan.kind
    n = length(v)
    if k === :num || k === :bool || k === :date || k === :datetime || k === :zdt || k === :time || k === :duration
        return _num_snapshot(v, plan, info, n)
    elseif k === :utf8
        return _str_snapshot(v, info)
    elseif k === :dict
        return _cat_snapshot(v, info)
    end
    throw(unsortable_error(info))
end

function _num_snapshot(@nospecialize(v::AbstractVector), plan::ColPlan, info::Dict{String,Any}, n::Int)
    keys = Vector{UInt64}(undef, n)
    nullable = eltype(v) !== plan.elT
    miss = nullable ? falses(n) : nothing
    _fill_keys!(keys, miss, v, plan.kind)
    NumSnap(keys, miss, plan.elT <: AbstractFloat, plan.elT <: Unsigned, info)
end

function _fill_keys!(keys::Vector{UInt64}, miss, v::V, kind::Symbol) where {V}
    n = length(keys)
    if miss === nothing
        fill_waiting!(i -> (local x = v[i]; @inbounds keys[i] = _key_of(x, kind)), n)
    else
        # 64 rows share each BitVector word: chunks of 64k rows never share a word.
        fill_waiting!(n) do i
            local x = v[i]  # with a bounds check: the user's vector
            if x === missing
                @inbounds keys[i] = 0
                @inbounds miss[i] = true
            else
                @inbounds keys[i] = _key_of(x, kind)
            end
        end
    end
    nothing
end

@inline function _key_of(x, kind::Symbol)
    x isa AbstractFloat && return isnan(x) ? KEY_NAN : key64(x)
    x isa Union{Signed,Unsigned,Bool} && return key64(x)
    kind === :date && return key64(reinterpret(Int64, x) - DATE_EPOCH_DAYS)
    kind === :datetime && return key64(reinterpret(Int64, x) - DATETIME_EPOCH_MS)
    kind === :zdt && return key64(reinterpret(Int64, getfield(x, :utc_datetime)) - DATETIME_EPOCH_MS)
    key64(reinterpret(Int64, x))  # :time (ns since midnight), :duration (its unit)
end

function _str_snapshot(@nospecialize(v::AbstractVector), info::Dict{String,Any})
    E = eltype(v)
    if E === String || E === Union{Missing,String}
        out = Vector{E}(undef, length(v))
        _copy_refs!(out, v)  # a function barrier: the two types are concrete in the loop
        return StrSnap(out, info)
    end
    # SubString, Symbol, Char and other AbstractStrings: their String (allocated)
    out = Vector{Union{Missing,String}}(undef, length(v))
    _copy_as_strings!(out, v)
    StrSnap(out, info)
end

_copy_refs!(out::O, v::V) where {O,V} = fill_waiting!(i -> (local x = v[i]; @inbounds out[i] = x), length(out))

function _copy_as_strings!(out::Vector{Union{Missing,String}}, v::V) where {V}
    for i in eachindex(out)
        x = isassigned(v, i) ? v[i] : missing
        out[i] = x === missing || x === nothing ? missing : x isa AbstractString ? String(x) : string(x)
    end
    out
end

function _cat_snapshot(@nospecialize(v::AbstractVector), info::Dict{String,Any})
    pool = ref_pool(v)
    refs = ref_array(v)
    ax = axes(pool, 1)
    off = first(ax)
    # Not a comprehension over ax: the pool of Arrow 3 has the axis 0:n-1, and then the result needs OffsetArrays.
    vals = Vector{Any}(undef, length(ax))
    for (j, k) in enumerate(ax)
        vals[j] = pool[k]
    end
    # The rank of each pool slot: CategoricalArrays in level order (its pool), other types by value.
    isca = root_name(typeof(v)) === :CategoricalArrays
    ordered_slots = if isca
        collect(1:length(vals))
    else
        present = [j for j in eachindex(vals) if vals[j] !== missing]
        T = isempty(present) ? Any : mapreduce(j -> typeof(unwrap_value(vals[j])), typejoin, present)
        (T <: Real || T <: AbstractString || T === Symbol || T === Char) || throw(unsortable_error(info))
        sort(present; by=j -> unwrap_value(vals[j]), lt=(a, b) -> a isa AbstractString ? cmp(String(a), String(b)) < 0 : isless(a, b))
    end
    rankof = zeros(UInt32, length(vals))
    levels = String[]
    for j in ordered_slots
        x = vals[j]
        x === missing && continue
        push!(levels, something(cell_string(unwrap_value(x)), ""))
        rankof[j] = UInt32(length(levels))
    end
    ranks = Vector{UInt32}(undef, length(v))
    _fill_ranks!(ranks, refs, rankof, off)  # a function barrier: the type of refs is concrete in the loop
    CatSnap(ranks, levels, info)
end

function _fill_ranks!(ranks::Vector{UInt32}, refs::R, rankof::Vector{UInt32}, off::Int) where {R}
    fill_waiting!(length(ranks)) do i
        local r = Int(refs[i]) - off + 1  # with a bounds check: the user's vector
        @inbounds ranks[i] = 1 <= r <= length(rankof) ? rankof[r] : UInt32(0)
    end
end

# ---- key functions ---------------------------------------------------------------------------------
# kf(row) -> (class, key): class 0 is a value, 1 is NaN, 2 is missing. The keys of values are inverted for descending.

struct NumKF <: Function
    keys::Vector{UInt64}
    miss::Union{Nothing,BitVector}
    isfloat::Bool
    inv::UInt64
end
@inline function (f::NumKF)(row::Integer)
    m = f.miss
    m !== nothing && (@inbounds m[row]) && return (2, UInt64(0))
    k = @inbounds f.keys[row]
    (f.isfloat && k == KEY_NAN) && return (1, UInt64(0))
    (0, k ⊻ f.inv)
end

struct CatKF <: Function
    ranks::Vector{UInt32}
    inv::UInt64
end
@inline function (f::CatKF)(row::Integer)
    r = @inbounds f.ranks[row]
    r == 0 ? (2, UInt64(0)) : (0, UInt64(r) ⊻ f.inv)
end

"""Bytes [off+1, off+8] of s as a big-endian UInt64, with zero padding."""
@inline function skey_at(s::String, off::Int)
    n = ncodeunits(s)
    off >= n && return UInt64(0)
    n - off >= 8 && return GC.@preserve s bswap(unsafe_load(Ptr{UInt64}(pointer(s) + off)))
    k = UInt64(0)
    @inbounds for i in 1:8
        k = (k << 8) | (off + i <= n ? UInt64(codeunit(s, off + i)) : UInt64(0))
    end
    k
end

struct StrKF{V} <: Function
    v::V
    off::Int
    inv::UInt64
end
@inline function (f::StrKF)(row::Integer)
    x = @inbounds f.v[row]
    x === missing ? (2, UInt64(0)) : (0, skey_at(x::String, f.off) ⊻ f.inv)
end

struct KeySpec
    snap::Snap
    desc::Bool
    nulls_last::Bool
end

keyfn(s::KeySpec, off::Int=0) = keyfn(s.snap, s.desc, off)
keyfn(s::NumSnap, desc::Bool, off::Int) = NumKF(s.keys, s.miss, s.isfloat, desc ? typemax(UInt64) : UInt64(0))
keyfn(s::CatSnap, desc::Bool, off::Int) = CatKF(s.ranks, desc ? typemax(UInt64) : UInt64(0))
keyfn(s::StrSnap, desc::Bool, off::Int) = StrKF(s.v, off, desc ? typemax(UInt64) : UInt64(0))

@inline classrank(c::Int, nulls_last::Bool) = nulls_last ? c : 2 - c

# ---- the lean sample sort ---------------------------------------------------------------------------

const HAS_SCRATCH = hasmethod(sortperm!, Tuple{Vector{Int32},Vector{UInt64}}, (:scratch,))

@inline _sortperm_scratch!(p, k, sc) = HAS_SCRATCH ? sortperm!(p, k; scratch=sc) : sortperm!(p, k)

"""
    lean_sort_rows!(j, perm, rows, kf, nulls_last)

A stable sort of `rows` (Int32 row numbers in their tie order. `nothing` means 1:length(perm)) by kf into
`perm` (the same length. It can be a view. It must not alias `rows`). Class 1 (NaN) and 2 (missing) rows go
after the values (nulls_last) or before them, in the opposite order, each in row order. Memory: the result,
2 bytes for each row of bucket IDs, and one set of scratch memory for each task, sized for the largest bucket.
"""
function lean_sort_rows!(j::Job, perm::AbstractVector{Int32}, rows, kf::F, nulls_last::Bool;
        nspl::Int=clamp(length(perm) >> 15, 126, 30000)) where {F}
    n = length(perm)
    n == 0 && return perm
    rng = Random_Xoshiro(12345)
    smp = UInt64[]
    for _ in 1:min(n, 32nspl)
        local r = Int(rand_u64(rng) % UInt64(n)) + 1
        local c, k = kf(rows === nothing ? r : @inbounds rows[r])
        c == 0 && push!(smp, k)
    end
    sort!(unique!(smp))
    spl = length(smp) > nspl ? unique(smp[round.(Int, range(1, length(smp), length=nspl + 2))[2:end-1]]) : smp
    m = length(spl)
    nb = 2m + 3            # 2m+1 value buckets, then NaN, then missing
    sp = spans(n, 1 << 16)
    bid = Vector{UInt16}(undef, n)
    cnt = zeros(Int32, nb, length(sp))
    jmap(j, length(sp)) do c
        @inbounds for i in sp[c]
            local cl, k = kf(rows === nothing ? i : rows[i])
            local b = if cl == 0
                local q = searchsortedfirst(spl, k)
                2 * (q - 1) + (q <= m && spl[q] == k ? 1 : 0)
            else
                2m + cl
            end
            bid[i] = b
            cnt[b+1, c] += Int32(1)
        end
        GC.safepoint()
        nothing
    end
    tot = vec(sum(cnt; dims=2))
    # The bucket layout: values, NaN, missing. Or: missing, NaN, values.
    order = nulls_last ? collect(1:nb) : [nb; nb - 1; collect(1:2m+1)]
    bstart = zeros(Int, nb)
    acc = 0
    for b in order
        bstart[b] = acc
        acc += tot[b]
    end
    jmap(j, length(sp)) do c
        local d = zeros(Int, nb)
        for b in 1:nb
            d[b] = bstart[b] + sum(@view cnt[b, 1:c-1]; init=0)
        end
        @inbounds for i in sp[c]
            local b = bid[i] + 1
            d[b] += 1
            perm[d[b]] = rows === nothing ? Int32(i) : rows[i]
        end
        nothing
    end
    resize!(bid, 0); sizehint!(bid, 0)  # freed without a new binding: closures capture `bid`
    maxb = m == 0 ? 0 : Int(maximum(tot[1:2:2m+1]))
    maxb < 2 && return perm
    next = Threads.Atomic{Int}(1)
    ntask = j.coop ? 1 : max(1, min(job_threads_free(), m + 1))
    jmap(j, ntask) do _
        # one set of scratch memory for each task, sized for the largest bucket: no garbage for each bucket
        local kv = Vector{UInt64}(undef, maxb); local p = Vector{Int32}(undef, maxb)
        local tmp = Vector{Int32}(undef, maxb); local sc = Vector{Int32}(undef, maxb)
        while true
            local b = Threads.atomic_add!(next, 2)   # 1, 3, 5, ...: the range buckets
            b > 2m + 1 && break
            local s, e = bstart[b] + 1, bstart[b] + tot[b]
            e - s < 1 && continue
            local L = e - s + 1
            @inbounds for q in 1:L
                kv[q] = kf(perm[s+q-1])[2]
            end
            _sortperm_scratch!(view(p, 1:L), view(kv, 1:L), sc)  # stable
            @inbounds for q in 1:L
                tmp[q] = perm[s+p[q]-1]
            end
            copyto!(perm, s, tmp, 1, L)
            check(j)
        end
        nothing
    end
    perm
end

# A small xorshift (Random is a stdlib, but it is not a dependency of the agent).
mutable struct Random_Xoshiro
    s::UInt64
end
@inline function rand_u64(r::Random_Xoshiro)
    x = r.s
    x ⊻= x << 13; x ⊻= x >> 7; x ⊻= x << 17
    r.s = x
    x
end

# ---- comparison of rows by more than one key (small tie runs) -------------------------------------

"""lt over the rows a, b by specs[i:end] with a full string comparison. Ties go by row number."""
struct FullLt <: Function
    specs::Vector{KeySpec}
    i::Int
end
function (f::FullLt)(a::Integer, b::Integer)
    for q in f.i:length(f.specs)
        c = _cmp_rows(f.specs[q], a, b)
        c != 0 && return c < 0
    end
    a < b
end

"""lt over the rows a, b of present strings (one key, the last): by bytes, then by row number."""
struct StrLt{V} <: Function
    v::V
    desc::Bool
end
@inline function (f::StrLt)(a::Integer, b::Integer)
    c = cmp(f.v[a]::String, f.v[b]::String)
    c != 0 && return f.desc ? c > 0 : c < 0
    a < b
end

function _cmp_rows(s::KeySpec, a::Integer, b::Integer)
    kf = keyfn(s)
    ca, ka = kf(a)
    cb, kb = kf(b)
    if ca != cb
        return classrank(ca, s.nulls_last) - classrank(cb, s.nulls_last)
    end
    ca != 0 && return 0
    if s.snap isa StrSnap
        c = cmp(s.snap.v[a]::String, s.snap.v[b]::String)
        return s.desc ? -c : c
    end
    ka < kb ? -1 : ka > kb ? 1 : 0
end

# ---- refinement of tie runs ---------------------------------------------------------------------------

const SMALL_FULL = 4096
const BIG_RUN = 1 << 16

"""
One parallel pass over perm[r] (sorted by kf). Each task finds the tie runs of its chunk and sorts the small runs in
place with `lt`. The chunk boundaries move past runs, so no run is split. The function returns the runs that are larger
than `small_full` rows and that `needs` more work.
"""
function refine_chunks!(j::Job, perm, r::UnitRange{Int}, kf::F, needs::G, lt::L, small_full::Int) where {F,G,L}
    isempty(r) && return UnitRange{Int}[]
    step = 1 << 16
    cuts = collect(first(r):step:last(r))
    push!(cuts, last(r) + 1)
    for t in 2:length(cuts)-1
        x = max(cuts[t], cuts[t-1])
        while x <= last(r) && x > first(r) && kf(perm[x]) == kf(perm[x-1])
            x += 1
        end
        cuts[t] = x
    end
    parts = jmap(j, length(cuts) - 1) do t
        local bigs = UnitRange{Int}[]
        local i, stop = cuts[t], cuts[t+1] - 1
        @inbounds while i < stop
            local c1, k1 = kf(perm[i])
            local q = i
            while q < stop
                local c2, k2 = kf(perm[q+1])
                (c1 == c2 && k1 == k2) || break
                q += 1
            end
            if q > i && needs(perm, i:q, c1)
                q - i + 1 <= small_full ? sort!(view(perm, i:q); lt) : push!(bigs, i:q)
            end
            i = q + 1
        end
        GC.safepoint()
        bigs
    end
    out = UnitRange{Int}[]  # typed (jmap returns a Vector{Any}): no run-time dispatch to compile later
    for p in parts
        append!(out, p::Vector{UnitRange{Int}})
    end
    out
end

"""Sorts perm[r], which ties on the keys specs[1:i-1] (and on the first `off` bytes of key i for strings),
by the keys i… in place."""
function refine!(j::Job, perm::Vector{Int32}, r::UnitRange{Int}, specs::Vector{KeySpec}, i::Int, off::Int)
    s = specs[i]
    s.snap isa StrSnap && return _refine_str!(j, perm, r, specs, i, off, s.snap.v)  # a function barrier: v is concrete
    i == length(specs) && return nothing
    needs = (p, rr, c) -> true
    for x in refine_chunks!(j, perm, r, keyfn(s), needs, FullLt(specs, i), SMALL_FULL)
        _refine_next!(j, perm, x, specs, i)
    end
    nothing
end

function _refine_str!(j::Job, perm::Vector{Int32}, r::UnitRange{Int}, specs::Vector{KeySpec}, i::Int, off::Int, v::V) where {V}
    s = specs[i]
    last_key = i == length(specs)
    # a run needs work in three cases: a string continues after the compared bytes, the lengths differ ("a" and "a\0"
    # tie on all keys), or later keys must order the same strings
    needs = (p, rr, c) -> begin
        c != 0 && return !last_key
        L = ncodeunits(v[p[first(rr)]]::String)
        !last_key || any(t -> (m = ncodeunits(v[p[t]]::String); m > off + 8 || m != L), rr)
    end
    # small runs: with no later key, a typed string comparison (FullLt dispatches at each call)
    runs = last_key ? refine_chunks!(j, perm, r, keyfn(s, off), needs, StrLt{V}(v, s.desc), SMALL_FULL) :
        refine_chunks!(j, perm, r, keyfn(s, off), needs, FullLt(specs, i), SMALL_FULL)
    for x in runs
        c1, _ = keyfn(s, off)(perm[first(x)])
        if c1 != 0  # a NaN/missing group: these rows tie for this key
            _refine_next!(j, perm, x, specs, i)
            continue
        end
        if !any(t -> ncodeunits(v[perm[t]]::String) > off + 8, x)
            _finish_ended!(j, perm, x, specs, i, v)
            continue
        end
        seg = perm[x]
        lean_sort_rows!(j, view(perm, x), seg, keyfn(s, off + 8), s.nulls_last)
        refine!(j, perm, x, specs, i, off + 8)
    end
    nothing
end

"""
A large tie run whose strings all ended within the compared bytes, so they are equal up to NULs at the end. Shorter
strings go first (longer first for descending), stable. Then each run of equal strings by the next keys (a lean sort for
large runs). A comparison sort over the full run with FullLt took minutes at 30M rows (bool, then str_lo with 20 words,
then i32).
"""
function _finish_ended!(j::Job, perm::Vector{Int32}, x::UnitRange{Int}, specs::Vector{KeySpec}, i::Int, v::V) where {V}
    desc = specs[i].desc
    L1 = ncodeunits(v[perm[first(x)]]::String)
    if any(t -> ncodeunits(v[perm[t]]::String) != L1, x)
        sort!(view(perm, x); by=r -> ncodeunits(v[r]::String), rev=desc, alg=Base.Sort.DEFAULT_STABLE)
    end
    i == length(specs) && return nothing
    a = first(x)
    while a <= last(x)
        L = ncodeunits(v[perm[a]]::String)
        b = a
        while b < last(x) && ncodeunits(v[perm[b+1]]::String) == L
            b += 1
        end
        if b > a
            b - a + 1 <= SMALL_FULL ? sort!(view(perm, a:b); lt=FullLt(specs, i + 1)) : _refine_next!(j, perm, a:b, specs, i)
        end
        check(j)
        a = b + 1
    end
    nothing
end

"""A large run that ties on key i: sort it by key i+1 and refine it."""
function _refine_next!(j::Job, perm::Vector{Int32}, x::UnitRange{Int}, specs::Vector{KeySpec}, i::Int)
    i == length(specs) && return nothing
    seg = perm[x]
    s2 = specs[i+1]
    base = s2.snap isa StrSnap ? 0 : 0
    lean_sort_rows!(j, view(perm, x), seg, keyfn(s2, base), s2.nulls_last)
    refine!(j, perm, x, specs, i + 1, base)
end

"""The bytes that all present strings share (a minimum value), from a sample, then checked on all rows."""
function common_prefix(j::Job, v::AbstractVector)
    n = length(v)
    n == 0 && return 0
    rng = Random_Xoshiro(99)
    ref = ""
    found = false
    p = typemax(Int)
    for t in 1:min(n, 4096) + 2
        local i = t == 1 ? 1 : t == 2 ? n : Int(rand_u64(rng) % UInt64(n)) + 1
        local x = v[i]
        x === missing && continue
        if !found
            ref = x::String
            found = true
        end
        p = min(p, _lcp(ref, x::String))
    end
    (!found || p < 8) && return 0
    r0 = ref
    best = Threads.Atomic{Int}(p)
    sp = spans(n, 1 << 16)
    jmap(j, length(sp)) do c
        @inbounds for i in sp[c]
            local x = v[i]
            x === missing && continue
            local q = best[]
            (ncodeunits(x::String) >= q && GC.@preserve x r0 ccall(:memcmp, Cint, (Ptr{UInt8}, Ptr{UInt8}, Csize_t), pointer(x), pointer(r0), q) == 0) && continue
            Threads.atomic_min!(best, _lcp(r0, x::String))
        end
        nothing
    end
    best[]
end

_lcp(a::String, b::String) = (n = min(ncodeunits(a), ncodeunits(b)); i = 0; @inbounds while i < n && codeunit(a, i + 1) == codeunit(b, i + 1); i += 1; end; i)

"""The rows (all rows by default) sorted by the keys, as an Int32 permutation."""
function order_rows(j::Job, specs::Vector{KeySpec}, rows::Union{Nothing,Vector{Int32}}, n::Int)
    m = rows === nothing ? n : length(rows)
    perm = Vector{Int32}(undef, m)
    s = specs[1]
    base = s.snap isa StrSnap ? common_prefix(j, s.snap.v) : 0
    set_progress!(j, 0, m, "sort")
    lean_sort_rows!(j, perm, rows, keyfn(s, base), s.nulls_last)
    set_progress!(j, m ÷ 2, m, "refine")
    refine!(j, perm, 1:m, specs, 1, base)
    perm
end

# ---- top-k: the first screen --------------------------------------------------------------------------

const FIRST_SCREEN = 512
const MAX_CANDIDATES = 1 << 16

"""
The first k rows of the final order (of the visible rows, when `mask` is given), or nothing when the first
key has too many ties for a fast top-k. Candidates: the k best (class rank, key) of each chunk. Then all rows
that tie with the k-th row, sorted fully.
"""
function top_k(j::Job, specs::Vector{KeySpec}, mask::Union{Nothing,BitVector}, n::Int, k::Int=FIRST_SCREEN)
    s = specs[1]
    lenf = s.snap isa StrSnap ? StrLen(s.snap.v) : nothing
    # a function barrier: kf is concrete there
    c = _top_candidates(j, keyfn(s, 0), s.nulls_last, mask, n, k, length(specs) == 1, lenf)
    c === nothing && return nothing
    cand, eq = c
    perm = isempty(cand) ? cand : order_rows(j, specs, cand, n)
    eq === nothing || (perm = vcat(perm, eq))
    perm[1:min(k, length(perm))]
end

"""The lengths of present strings (top-k: are the rows that tie at the k-th key the same?)."""
struct StrLen{V}
    v::V
end
@inline (f::StrLen)(row::Integer) = ncodeunits((@inbounds f.v[row])::String)

"""
(cand, nothing): the rows whose (class rank, first 8 key bytes) are at most those of the k-th smallest, at most
MAX_CANDIDATES, to sort fully. (lt, eq): with one key (`single`), when more rows tie at the k-th key and the tied values
are the same. These are the rows below it (fewer than k, to sort) and the first rows equal to it, in row order. For
numbers and categoricals, equal keys are equal values. Strings (`lenf`) also need one length of 8 bytes at most.
Otherwise, nothing.
"""
function _top_candidates(j::Job, kf::F, nl::Bool, mask::Union{Nothing,BitVector}, n::Int, k::Int, single::Bool=false,
        lenf::L=nothing) where {F,L}
    sp = spans(n, max(1 << 16, cld(n, 4 * max(1, job_threads_free()))))
    best = jmap(j, length(sp)) do c
        local bk = Tuple{Int,UInt64,Int32}[]
        sizehint!(bk, k + 1)
        @inbounds for i in sp[c]
            mask !== nothing && !mask[i] && continue
            local cl, key = kf(i)
            local t = (classrank(cl, nl), cl == 0 ? key : UInt64(0), Int32(i))
            if length(bk) < k
                insert!(bk, searchsortedfirst(bk, t), t)
            elseif t < bk[end]
                insert!(bk, searchsortedfirst(bk, t), t); pop!(bk)
            end
        end
        bk
    end
    # jmap returns a Vector{Any}: assert the types, else the comparison of each row with t below dispatches
    # at run time. With the types, inference reaches vcat and sort! (precompilation does not keep a call with run-time dispatch)
    allc = Tuple{Int,UInt64,Int32}[]
    for b in best
        append!(allc, b::Vector{Tuple{Int,UInt64,Int32}})
    end
    sort!(allc)
    length(allc) < k && return nothing
    t = allc[k]::Tuple{Int,UInt64,Int32}
    tk = (t[1], t[2])
    # The rows with (rank, key) below the k-th row and equal to it, counted first. For strings, the shortest and
    # the longest lengths of the tied strings
    cnt = jmap(j, length(sp)) do c
        local qlt = 0
        local qeq = 0
        local lo = typemax(Int)
        local hi = -1
        @inbounds for i in sp[c]
            mask !== nothing && !mask[i] && continue
            local cl, key = kf(i)
            local x = (classrank(cl, nl), cl == 0 ? key : UInt64(0))
            if x < tk
                qlt += 1
            elseif x == tk
                qeq += 1
                if lenf !== nothing && cl == 0
                    local m = lenf(i)
                    lo = min(lo, m); hi = max(hi, m)
                end
            end
        end
        (qlt, qeq, lo, hi)
    end
    nlt = 0; neq = 0; lo = typemax(Int); hi = -1
    for x in cnt
        a, b, l, h = x::Tuple{Int,Int,Int,Int}
        nlt += a; neq += b; lo = min(lo, l); hi = max(hi, h)
    end
    if nlt + neq <= MAX_CANDIDATES
        cand = Vector{Int32}(undef, nlt + neq)
        o = 0
        for c in eachindex(sp)
            for i in sp[c]
                mask !== nothing && !mask[i] && continue
                cl, key = kf(i)
                if (classrank(cl, nl), cl == 0 ? key : UInt64(0)) <= tk
                    o += 1
                    cand[o] = Int32(i)
                end
            end
        end
        return cand, nothing
    end
    single || return nothing
    # Missing/NaN groups tie as a class: their rows also keep their row order. Strings: the same only when the
    # 8 bytes cover them and their lengths agree ("a" and "a\0" share a key).
    lenf !== nothing && t[1] == 0 && (lo != hi || hi > 8) && return nothing
    lt = Vector{Int32}(undef, nlt)
    eq = Vector{Int32}(undef, k - nlt)
    o = 0; e = 0
    for c in eachindex(sp)
        for i in sp[c]
            mask !== nothing && !mask[i] && continue
            cl, key = kf(i)
            x = (classrank(cl, nl), cl == 0 ? key : UInt64(0))
            if x < tk
                o += 1
                lt[o] = Int32(i)
            elseif x == tk && e < length(eq)
                e += 1
                eq[e] = Int32(i)
            end
        end
        o == nlt && e == length(eq) && break  # all rows below t are in. No more tied rows are needed
    end
    lt, eq
end

# ---- filters -----------------------------------------------------------------------------------------

const RANGE_TYPES = Set(["int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64", "float32", "float64",
    "date", "datetime", "duration", "time"])
const INT_TYPES = Set(["int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64"])
const NUMBER_RE = r"^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$"

"""A bound or value from params: Int128 (exact), Float64, or nothing."""
function parse_number(x)
    x isa Bool && return nothing
    x isa Integer && return Int128(x)
    x isa AbstractFloat && return isnan(x) ? nothing : Float64(x)
    x isa AbstractString || return nothing
    s = strip(x)
    s in ("Infinity", "+Infinity") && return Inf
    s == "-Infinity" && return -Inf
    if occursin(r"^[+-]?\d+$", s)
        i = tryparse(Int128, s)
        i === nothing || return i  # past Int128: the nearest Float64, which is also past all integer columns
    end
    occursin(NUMBER_RE, s) ? _nearest_float(s) : nothing
end

"""The nearest Float64 of a decimal string, or nothing. The Float64 parse of Julia refuses "1e309" and "1e-400":
as JavaScript and Python do, these are Inf and 0.0."""
function _nearest_float(s::AbstractString)
    x = tryparse(Float64, s)
    x === nothing || return x
    b = tryparse(BigFloat, s)
    b === nothing ? nothing : Float64(b)
end

"""
The (first, last) key of the values from `lo` to `hi` (nothing: no bound) in the protocol domain of a column. A
range without a value is NO_KEYS: a bound past all values of the type never becomes the nearest value.
"""
function range_keys(s::NumSnap, lo, hi)
    if s.isfloat
        # NaN never matches: the last key is below the NaN key
        return lo === nothing ? UInt64(0) : key64(Float64(lo)), hi === nothing ? KEY_NAN - 1 : key64(Float64(hi))
    end
    tmin, tmax = s.unsigned ? (Int128(0), Int128(typemax(UInt64))) : (Int128(typemin(Int64)), Int128(typemax(Int64)))
    a = lo === nothing ? tmin : max(tmin, _int_bound(lo, ceil))
    b = hi === nothing ? tmax : min(tmax, _int_bound(hi, floor))
    a > b && return NO_KEYS
    s.unsigned ? (UInt64(a), UInt64(b)) : (key64(Int64(a)), key64(Int64(b)))
end
const NO_KEYS = (UInt64(1), UInt64(0))

"""A bound of an integer column: fractions are rounded inward (`round`). The values from 2^64 can also be past
Int128 (a minimum of 1e308 threw InexactError in a fuzz test)."""
_int_bound(x::Int128, round) = x
_int_bound(x::Float64, round) = abs(x) >= 2.0^64 ? (x > 0 ? typemax(Int128) : typemin(Int128)) : Int128(round(x))

"""The key of the values equal to x in an integer column, or nothing when no value can be equal to x."""
function exact_key(s::NumSnap, x)
    a, b = range_keys(s, x, x)
    a == b ? a : nothing
end

abstract type RowPred end

struct RangePred <: RowPred
    s::NumSnap
    lo::UInt64
    hi::UInt64
    with_missing::Bool
end
@inline function (p::RangePred)(i::Int)
    m = p.s.miss
    m !== nothing && (@inbounds m[i]) && return p.with_missing
    k = @inbounds p.s.keys[i]
    (p.s.isfloat && k == KEY_NAN) && return false
    p.lo <= k <= p.hi
end

struct KeySetPred <: RowPred
    s::NumSnap
    keys::Set{UInt64}
    with_missing::Bool
end
@inline function (p::KeySetPred)(i::Int)
    m = p.s.miss
    m !== nothing && (@inbounds m[i]) && return p.with_missing
    (@inbounds p.s.keys[i]) in p.keys
end

struct MissingPred{S} <: RowPred
    s::S
    want::Bool
end
@inline (p::MissingPred{NumSnap})(i::Int) = (p.s.miss !== nothing && @inbounds p.s.miss[i]) == p.want
@inline (p::MissingPred{CatSnap})(i::Int) = ((@inbounds p.s.ranks[i]) == 0) == p.want
@inline (p::MissingPred{S})(i::Int) where {S<:StrSnap} = ((@inbounds p.s.v[i]) === missing) == p.want

struct LutPred <: RowPred
    s::CatSnap
    lut::BitVector    # by rank + 1 (index 1: missing)
end
@inline (p::LutPred)(i::Int) = @inbounds p.lut[Int(p.s.ranks[i]) + 1]

struct StrPred{S,F} <: RowPred
    s::S
    f::F
    with_missing::Bool
end
@inline function (p::StrPred)(i::Int)
    x = @inbounds p.s.v[i]
    x === missing ? p.with_missing : p.f(x::String)
end

struct AnyPred <: RowPred
    preds::Vector{RowPred}
end
(p::AnyPred)(i::Int) = any(q -> q(i), p.preds)

"""A text matcher: contains / starts_with / equals / regex, not case-sensitive unless cs is true (the caseless
match of PCRE. No allocation for each row)."""
function text_matcher(op::AbstractString, text::String, cs::Bool)
    if op == "regex"
        rx = try
            Regex(text, cs ? "" : "i")
        catch e
            throw(ProtoError("BAD_REQUEST", "Invalid regular expression: $(first(split(sprint(showerror, e), '\n')))"))
        end
        return RxMatcher(rx)
    end
    if cs
        op == "contains" && return s -> occursin(text, s)
        op == "starts_with" && return s -> startswith(s, text)
        return s -> s == text
    end
    q = _regex_escape(text)
    rx = op == "contains" ? Regex(q, "i") : op == "starts_with" ? Regex("^" * q, "i") : Regex("^" * q * "\\z", "i")
    s -> occursin(rx, s)
end

"""
A regular expression of the user. PCRE stops a match after its match limit (about 25 ms of backtracking, for example
`(a+)+\$`) with an error: that is the engine that refuses the pattern, so BAD_REQUEST, not INTERNAL.
"""
struct RxMatcher <: Function
    rx::Regex
end
function (m::RxMatcher)(s::AbstractString)
    try
        return occursin(m.rx, s)
    catch e
        if e isa ErrorException && occursin("match limit", e.msg)
            throw(ProtoError("BAD_REQUEST", "The regular expression takes too long to match (PCRE's match limit)."))
        end
        rethrow()
    end
end

_regex_escape(s::String) = replace(s, r"([\\^$.|?*+()\[\]{}])" => s"\\\1")

function _level_lut(s::CatSnap, match, with_missing::Bool)
    lut = falses(length(s.levels) + 1)
    lut[1] = with_missing
    for (r, lv) in enumerate(s.levels)
        lut[r+1] = match(lv)
    end
    lut
end

"""The predicate of one validated filter over the snapshot of its column."""
function filter_pred(snap::Snap, f::Dict{String,Any})
    op = f["op"]
    if op == "is_missing" || op == "not_missing"
        return MissingPred(snap, op == "is_missing")
    elseif op == "is_true" || op == "is_false"
        s = snap::NumSnap
        return KeySetPred(s, Set{UInt64}([UInt64(op == "is_true")]), false)
    elseif op == "range"
        s = snap::NumSnap
        lo, hi = range_keys(s, parse_number(get(f, "min", nothing)), parse_number(get(f, "max", nothing)))
        return RangePred(s, lo, hi, get(f, "include_missing", false) === true)
    elseif op == "in"
        vals = f["values"]
        wm = any(x -> x === nothing, vals)
        if snap isa CatSnap
            want = Set{String}(x for x in vals if x isa AbstractString)
            return LutPred(snap, _level_lut(snap, lv -> lv in want, wm))
        elseif snap isa StrSnap
            want = Set{String}(x for x in vals if x isa AbstractString)
            return StrPred(snap, s -> s in want, wm)
        end
        s = snap::NumSnap
        keys = Set{UInt64}()
        for x in vals
            x === nothing && continue
            if get(s.info, "logical_type", "") == "bool"
                x isa Bool && push!(keys, UInt64(x))
                continue
            end
            y = parse_number(x)
            y === nothing && continue
            if s.isfloat
                push!(keys, key64(Float64(y)))
            else
                k = exact_key(s, y)
                k === nothing || push!(keys, k)
            end
        end
        return KeySetPred(s, keys, wm)
    end
    m = text_matcher(op, f["text"]::String, get(f, "case_sensitive", false) === true)
    snap isa CatSnap && return LutPred(snap, _level_lut(snap, m, false))
    StrPred(snap, m, false)
end

const PER_SECOND = Dict("s" => 1, "ms" => 1000, "us" => 1_000_000, "ns" => 1_000_000_000)

"""A number query: (value, the integer that it is equal to or nothing, the half width at its precision)."""
function parse_number_query(text::AbstractString)
    s = strip(text)
    occursin(NUMBER_RE, s) || return nothing
    q = _nearest_float(s)
    (q === nothing || isinf(q)) && return nothing
    m = match(r"[eE]([+-]?\d+)$", s)
    ex = m === nothing ? 0 : Int(clamp(parse(BigInt, m.captures[1]), -10_000, 10_000))
    mant = m === nothing ? s : s[1:m.offset-1]
    dot = findfirst('.', mant)
    frac = dot === nothing ? 0 : length(mant) - dot
    d = max(0, frac - ex)
    i = if dot === nothing && m === nothing
        tryparse(Int128, s)
    elseif isinteger(q) && abs(q) < 2.0^63
        Int128(q)
    else
        nothing
    end
    (q, i, 0.5 / exp10(d))
end

"""The days since 1970 of an ISO date query, or nothing."""
function parse_date_query(text::AbstractString)
    m = match(r"^(\d{4})-(\d{2})-(\d{2})$", strip(text))
    m === nothing && return nothing
    y, mo, d = parse(Int, m[1]), parse(Int, m[2]), parse(Int, m[3])
    (1 <= mo <= 12 && 1 <= d <= 31) || return nothing
    days = _days_from_civil(y, mo, d)
    _civil_from_days(days) == (y, mo, d) || return nothing
    days
end

function _days_from_civil(y::Int, m::Int, d::Int)
    y -= m <= 2 ? 1 : 0
    era = fld(y, 400)
    yoe = y - era * 400
    doy = fld(153 * (m + (m > 2 ? -3 : 9)) + 2, 5) + d - 1
    doe = yoe * 365 + fld(yoe, 4) - fld(yoe, 100) + doy
    era * 146097 + doe - 719468
end
function _civil_from_days(z::Int)
    z += 719468
    era = fld(z, 146097)
    doe = z - era * 146097
    yoe = fld(doe - fld(doe, 1460) + fld(doe, 36524) - fld(doe, 146096), 365)
    y = yoe + era * 400
    doy = doe - (365 * yoe + fld(yoe, 4) - fld(yoe, 100))
    mp = fld(5 * doy + 2, 153)
    d = doy - fld(153 * mp + 2, 5) + 1
    m = mp + (mp < 10 ? 3 : -9)
    (y + (m <= 2 ? 1 : 0), m, d)
end

"""The UTC ms of the first instant of day `days` in zone `tz` (TimeZones, when the session loaded it), or nothing.
Without a zone, UTC midnight. A clock change can skip the local midnight (the day starts where the gap ends) or
repeat it (the first one). ZonedDateTime(local, zone) throws for these, so this function reads the wall time of
UTC instants, which is always defined."""
function local_midnight_ms(days::Int, tz)
    tz === nothing && return days * 86_400_000
    TZ = loaded(PKG_TIMEZONES)
    D = loaded(PKG_DATES)
    (TZ === nothing || D === nothing) && return nothing
    try
        zone = Base.invokelatest(getglobal(TZ, :TimeZone), String(tz))
        DT = getglobal(D, :DateTime)
        midnight = days * 86_400_000 + DATETIME_EPOCH_MS
        # the first instant with a wall time from midnight. All offsets are less than 24 hours
        lo, hi = midnight - 86_400_000, midnight + 86_400_000
        while hi - lo > 1
            mid = (lo + hi) >> 1
            z = Base.invokelatest(getglobal(TZ, :ZonedDateTime), reinterpret(DT, mid), zone; from_utc=true)
            reinterpret(Int64, Base.invokelatest(DT, z)) >= midnight ? (hi = mid) : (lo = mid)
        end
        return hi - DATETIME_EPOCH_MS
    catch
        return nothing
    end
end

"""The search predicate over the snapshots of all searchable columns."""
function search_pred(snaps::Vector{Snap}, text::String, cs::Bool)
    preds = RowPred[]
    num = parse_number_query(text)
    day = parse_date_query(text)
    m = text_matcher("contains", text, cs)
    for s in snaps
        lt = get(s.info, "logical_type", "")
        if s isa CatSnap
            push!(preds, LutPred(s, _level_lut(s, m, false)))
        elseif s isa StrSnap
            push!(preds, StrPred(s, m, false))
        elseif s isa NumSnap && num !== nothing && lt in INT_TYPES
            num[2] === nothing && continue
            k = exact_key(s, num[2])
            k === nothing && continue
            push!(preds, KeySetPred(s, Set{UInt64}([k]), false))
        elseif s isa NumSnap && num !== nothing && s.isfloat
            lo, hi = num[1] - num[3], num[1] + num[3]
            # [lo, hi): the key immediately below the key of hi
            push!(preds, RangePred(s, key64(lo), key64(hi) - 1, false))
        elseif s isa NumSnap && day !== nothing && lt == "date"
            push!(preds, KeySetPred(s, Set{UInt64}([key64(Int64(day))]), false))
        elseif s isa NumSnap && day !== nothing && lt == "datetime"
            a = local_midnight_ms(day, get(s.info, "tz", nothing))
            b = local_midnight_ms(day + 1, get(s.info, "tz", nothing))
            (a === nothing || b === nothing) && continue
            # the keys are in the column's unit (the datetimes of Julia: ms)
            per = Int128(get(PER_SECOND, get(s.info, "unit", "ms"), 1000))
            ka, kb = Int128(a) * per ÷ 1000, Int128(b) * per ÷ 1000
            (typemin(Int64) <= ka && kb <= typemax(Int64)) || continue
            push!(preds, RangePred(s, key64(Int64(ka)), key64(Int64(kb)) - 1, false))
        end
    end
    AnyPred(preds)
end

"""
Evaluates the predicates (AND) over all rows into a BitVector, or over `rows` (a narrower filter: ascending
row numbers. The other rows do not pass). Returns (mask, count).
"""
function evaluate(j::Job, preds::Vector{RowPred}, n::Int, rows::Union{Nothing,Vector{Int32}}, phase::String)
    mask = falses(n)
    if isempty(preds)
        if rows === nothing
            fill!(mask, true)
        else
            @inbounds for r in rows
                mask[r] = true
            end
        end
        return mask, count(mask)
    end
    # One pass for each predicate: the first pass sets the bits, and later passes clear them. Each pass goes through a
    # function barrier, so that the type of the predicate is concrete in the loop. A call through RowPred would box the
    # argument of each row (measured: about 64 B per row).
    for (q, p) in enumerate(preds)
        _pass!(j, _unwrap(p), mask, n, rows, q == 1, phase, (q - 1) / length(preds))
    end
    mask, count(mask)
end

_unwrap(p::RowPred) = p
_unwrap(p::AnyPred) = length(p.preds) == 1 ? p.preds[1] : p

# A regular expression can take up to about 25 ms for each row: smaller chunks let a cancel stop it.
_chunk(p) = 1 << 16
_chunk(p::StrPred) = p.f isa RxMatcher ? 1 << 10 : 1 << 16

function _pass!(j::Job, p::P, mask::BitVector, n::Int, rows::Union{Nothing,Vector{Int32}}, first::Bool, phase::String, frac::Float64) where {P}
    if rows === nothing
        sp = spans(n, _chunk(p))  # multiples of 64: tasks never share a word of the BitVector
        jmap(j, length(sp)) do c
            @inbounds for i in sp[c]
                if first
                    p(i) && (mask[i] = true)
                elseif mask[i] && !p(i)
                    mask[i] = false
                end
            end
            set_progress!(j, round(Int, n * frac) + last(sp[c]) ÷ 2, n, phase)
            nothing
        end
        return nothing
    end
    # A narrower filter: only the rows that the old filter kept (ascending, so a chunk of them can touch a word that the
    # next chunk also touches: the bits are set in a row, from flags computed in parallel). (These names are not the
    # ones in the branch above, because Julia boxes a variable that is assigned twice and captured by a closure.)
    m = length(rows)
    flags = Vector{Bool}(undef, m)
    rsp = spans(m, _chunk(p))
    jmap(j, length(rsp)) do c
        @inbounds for t in rsp[c]
            local i = Int(rows[t])
            flags[t] = first ? p(i) : (mask[i] && p(i))
        end
        nothing
    end
    @inbounds for t in 1:m
        mask[rows[t]] = flags[t]
    end
    nothing
end

"""
The rows that pass, in sort order (perm) or in row order: each chunk is counted, then filled from its offset, in
parallel. Without perm, the function reads one word of the mask at a time (count_ones, then trailing_zeros for each set
bit). To read 30M bits one by one on one thread took about 90 ms of a 120 ms filter.
"""
function visible_rows(j::Job, mask::BitVector, count::Int, perm::Union{Nothing,Vector{Int32}})
    out = Vector{Int32}(undef, count)
    perm === nothing ? _rows_from_words!(j, out, mask.chunks) : _rows_in_perm!(j, out, mask, perm)
    out
end

function _rows_from_words!(j::Job, out::Vector{Int32}, words::Vector{UInt64})
    sp = spans(length(words), 1 << 10)  # 64k rows for each item
    cnts = jmap(j, length(sp)) do c
        local q = 0
        @inbounds for w in sp[c]
            q += count_ones(words[w])
        end
        q
    end
    offs = _offsets(cnts)
    jmap(j, length(sp)) do c
        local o = offs[c]
        @inbounds for w in sp[c]
            local x = words[w]
            local base = (w - 1) << 6
            while x != 0
                o += 1
                out[o] = Int32(base + trailing_zeros(x) + 1)
                x &= x - one(UInt64)
            end
        end
        nothing
    end
    nothing
end

function _rows_in_perm!(j::Job, out::Vector{Int32}, mask::BitVector, perm::Vector{Int32})
    sp = spans(length(perm), 1 << 16)
    cnts = jmap(j, length(sp)) do c
        local q = 0
        @inbounds for t in sp[c]
            mask[perm[t]] && (q += 1)
        end
        q
    end
    offs = _offsets(cnts)
    jmap(j, length(sp)) do c
        local o = offs[c]
        @inbounds for t in sp[c]
            local r = perm[t]
            mask[r] && (o += 1; out[o] = r)
        end
        nothing
    end
    nothing
end

"""The exclusive prefix sums of the counts of jmap for each chunk (a Vector{Any}: typed here)."""
function _offsets(cnts::Vector{Any})
    offs = Vector{Int}(undef, length(cnts))
    acc = 0
    for c in eachindex(cnts)
        offs[c] = acc
        acc += cnts[c]::Int
    end
    offs
end

rows_of_mask(mask::BitVector, count::Int) = visible_rows(Job(:x), mask, count, nothing)

"""
True when the new filter set only removes rows that the old set kept (a narrower filter). A longer search text
finds fewer strings, but not fewer numbers or dates, which match by value ("31" finds the number 31, "3" does not).
"""
function narrows(old_f::Vector{Any}, old_s, new_f::Vector{Any}, new_s)
    ot = old_s === nothing ? "" : get(old_s, "text", "")
    nt = new_s === nothing ? "" : get(new_s, "text", "")
    (isempty(old_f) && isempty(ot)) && return false
    if !isempty(ot)
        (get(old_s, "case_sensitive", false) === true && get(something(new_s, Dict{String,Any}()), "case_sensitive", false) !== true) && return false
        occursin(ot, nt) || return false
        vals = _value_query(nt)
        vals == (nothing, nothing) || vals == _value_query(ot) || return false
    end
    all(f -> any(g -> _tighter(g, f), new_f), old_f)
end

"""What a search text finds in the columns that match by value (numbers and dates), from the parsers of the
search. (nothing, nothing) when it finds only text."""
_value_query(text::AbstractString) = (parse_number_query(text), parse_date_query(text))

# Equality with types: in Julia, 0 == false, but they are different values for a filter.
_same(a, b) = typeof(a) === typeof(b) && isequal(a, b)
_same(a::AbstractVector, b::AbstractVector) = length(a) == length(b) && all(i -> _same(a[i], b[i]), eachindex(a, b))
_same(a::AbstractDict, b::AbstractDict) = length(a) == length(b) && all(k -> haskey(b, k) && _same(a[k], b[k]), keys(a))

function _tighter(g, f)
    get(g, "col", -1) == get(f, "col", -2) || return false
    _same(g, f) && return true
    op = get(f, "op", "")
    get(g, "op", "") == op || return false
    if op == "range"
        (get(f, "include_missing", false) !== true && get(g, "include_missing", false) === true) && return false
        flo, fhi = parse_number(get(f, "min", nothing)), parse_number(get(f, "max", nothing))
        glo, ghi = parse_number(get(g, "min", nothing)), parse_number(get(g, "max", nothing))
        flo !== nothing && (glo === nothing || glo < flo) && return false
        fhi !== nothing && (ghi === nothing || ghi > fhi) && return false
        return true
    elseif op == "contains" || op == "starts_with"
        (get(f, "case_sensitive", false) === true) == (get(g, "case_sensitive", false) === true) || return false
        a, b = String(get(f, "text", "")), String(get(g, "text", ""))
        return op == "contains" ? occursin(a, b) : startswith(b, a)
    elseif op == "in"
        typed(d) = Set{Any}((typeof(x), x) for x in get(d, "values", Any[]))
        return issubset(typed(g), typed(f))
    end
    false
end

# ---- profiles -----------------------------------------------------------------------------------------

const MAX_LEVELS = 1000
const BIG_TYPES = Set(["int64", "uint64", "datetime", "duration", "time"])

function _json_bound(s::NumSnap, k::Union{Nothing,UInt64})
    k === nothing && return nothing
    lt = get(s.info, "logical_type", "")
    if s.isfloat
        x = unkey_float(k)
        isinf(x) && return x > 0 ? "Infinity" : "-Infinity"
        return x == 0 ? 0 : x
    end
    x = s.unsigned ? Int128(k) : Int128(unkey_int(k))
    lt in BIG_TYPES ? string(x) : (lt == "bool" ? Int(x) : Int(x))
end

function profile(j::Job, s::Snap, kind::String)
    n = snap_n(s)
    if kind == "range"
        sn = s::NumSnap
        sp = spans(n, 1 << 18)
        parts = jmap(j, length(sp)) do c
            local lo = typemax(UInt64)
            local hi = UInt64(0)
            local nm = 0
            local nn = 0
            local any_ = false
            @inbounds for i in sp[c]
                if sn.miss !== nothing && sn.miss[i]
                    nm += 1
                    continue
                end
                local k = sn.keys[i]
                if sn.isfloat && k == KEY_NAN
                    nn += 1
                    continue
                end
                any_ = true
                k < lo && (lo = k)
                k > hi && (hi = k)
            end
            set_progress!(j, last(sp[c]), n, "profile")
            (lo, hi, nm, nn, any_)
        end
        anyv = any(p -> p[5], parts)
        lo = anyv ? minimum(p -> p[5] ? p[1] : typemax(UInt64), parts) : nothing
        hi = anyv ? maximum(p -> p[5] ? p[2] : UInt64(0), parts) : nothing
        out = Dict{String,Any}("kind" => "range", "min" => _json_bound(sn, lo), "max" => _json_bound(sn, hi),
            "missing" => sum(p -> p[3], parts; init=0))
        sn.isfloat && (out["nan"] = sum(p -> p[4], parts; init=0))
        return out
    end
    if s isa CatSnap
        counts = zeros(Int, length(s.levels) + 1)
        @inbounds for i in 1:n
            counts[Int(s.ranks[i])+1] += 1
            i % 65536 == 0 && (check(j); set_progress!(j, i, n, "profile"))
        end
        return Dict{String,Any}("kind" => "levels", "complete" => true, "missing" => counts[1],
            "levels" => Any[Dict{String,Any}("value" => lv, "count" => counts[r+1]) for (r, lv) in enumerate(s.levels)])
    end
    if s isa NumSnap  # bool
        n1 = 0; nm = 0
        @inbounds for i in 1:n
            if s.miss !== nothing && s.miss[i]
                nm += 1
            elseif s.keys[i] == 1
                n1 += 1
            end
            i % 65536 == 0 && (check(j); set_progress!(j, i, n, "profile"))
        end
        return Dict{String,Any}("kind" => "levels", "complete" => true, "missing" => nm,
            "levels" => Any[Dict{String,Any}("value" => false, "count" => n - n1 - nm), Dict{String,Any}("value" => true, "count" => n1)])
    end
    sv = (s::StrSnap).v
    counts = Dict{String,Int}()
    order = String[]
    nm = 0
    for i in 1:n
        i % 65536 == 0 && (check(j); set_progress!(j, i, n, "profile"))
        x = sv[i]
        if x === missing
            nm += 1
            continue
        end
        c = get(counts, x, 0)
        if c == 0
            if length(counts) >= MAX_LEVELS
                return Dict{String,Any}("kind" => "levels", "complete" => false, "missing" => nm,
                    "levels" => Any[Dict{String,Any}("value" => v) for v in order])
            end
            push!(order, x)
        end
        counts[x] = c + 1
    end
    sort!(order)  # the isless of String: bytes, that is code points
    Dict{String,Any}("kind" => "levels", "complete" => true, "missing" => nm,
        "levels" => Any[Dict{String,Any}("value" => v, "count" => counts[v]) for v in order])
end
