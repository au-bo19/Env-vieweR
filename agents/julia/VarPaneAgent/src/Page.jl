# The binary page encoder: the layout of protocol/page.ts (PageBuilder), made in Julia.
# Each buffer starts at a payload offset that is a multiple of 8 and has zero padding. Only little-endian hosts
# (all platforms that Julia supports today). start() checks ENDIAN_BOM.

mutable struct PageWriter
    n::Int
    parts::Vector{Vector{UInt8}}
    size::Int
    columns::Vector{Any}
    budget::Int
end

PageWriter(n::Integer) = PageWriter(Int(n), Vector{UInt8}[], 0, Any[], CONFIG.page_max_bytes)

const NUMERIC_ENCODING = Dict{DataType,String}(
    Int8 => "i8", Int16 => "i16", Int32 => "i32", Int64 => "i64",
    UInt8 => "u8", UInt16 => "u16", UInt32 => "u32", UInt64 => "u64",
    Float32 => "f32", Float64 => "f64",
)

too_large(needed::Integer, available::Integer) = ProtoError("TOO_LARGE", "The page is too large. Ask for fewer rows or columns.",
    Dict{String,Any}("needed_bytes" => Int(needed), "available_bytes" => Int(available)))

"""Reserves `nbytes` bytes set to zero (padded to 8). Returns the BufRef and the buffer to fill."""
function alloc!(w::PageWriter, nbytes::Integer)
    nbytes = Int(nbytes)
    padded = (nbytes + 7) & ~7
    w.size + padded > w.budget && throw(too_large(w.size + padded, w.budget))
    ref = Dict{String,Any}("offset" => w.size, "length" => nbytes)
    buf = zeros(UInt8, padded)
    padded > 0 && push!(w.parts, buf)
    w.size += padded
    ref, buf
end

"""A bitmap, LSB first. `nothing` when all flags are equal to `omit_if_all`."""
function bits!(w::PageWriter, flags::AbstractVector{Bool}, omit_if_all::Bool)
    n = w.n
    if omit_if_all
        all(flags) && return nothing
    else
        any(flags) || return nothing
    end
    ref, buf = alloc!(w, (n + 7) >> 3)
    @inbounds for i in 1:n
        flags[i] && (buf[((i - 1) >> 3) + 1] |= UInt8(1) << ((i - 1) & 7))
    end
    ref
end

function _column!(w::PageWriter, pc::Dict{String,Any}, present)
    if present !== nothing
        v = bits!(w, present, true)
        v === nothing || (pc["validity"] = v)
    end
    push!(w.columns, pc)
    nothing
end

"""A numeric column from a typed page buffer `vals` (exactly n values)."""
function numeric!(w::PageWriter, col::Integer, enc::String, vals::Vector{T}, present=nothing) where {T}
    length(vals) == w.n || throw(ArgumentError("column $col: $(length(vals)) values for $(w.n) rows"))
    ref, buf = alloc!(w, w.n * sizeof(T))
    w.n > 0 && GC.@preserve buf vals unsafe_copyto!(Ptr{T}(pointer(buf)), pointer(vals), w.n)
    _column!(w, Dict{String,Any}("col" => Int(col), "encoding" => enc, "values" => ref), present)
end

"""A numeric column directly from rows start0+1 … start0+n of a contiguous user vector: one copy."""
function numeric_slice!(w::PageWriter, col::Integer, enc::String, v::AbstractVector{T}, start0::Int) where {T}
    n = w.n
    n > 0 && checkbounds(v, start0 + 1:start0 + n)
    ref, buf = alloc!(w, n * sizeof(T))
    n > 0 && GC.@preserve buf v unsafe_copyto!(Ptr{T}(pointer(buf)), pointer(v, start0 + 1), n)
    _column!(w, Dict{String,Any}("col" => Int(col), "encoding" => enc, "values" => ref), nothing)
end

function bool!(w::PageWriter, col::Integer, vals::AbstractVector{Bool}, present=nothing)
    ref, buf = alloc!(w, w.n)
    @inbounds for i in 1:w.n
        buf[i] = vals[i] ? 0x01 : 0x00
    end
    _column!(w, Dict{String,Any}("col" => Int(col), "encoding" => "bool", "values" => ref), present)
end

"""The number of bytes of `cu` to keep, so that `limit` bytes at most remain, on a character boundary."""
function cut_utf8(cu::AbstractVector{UInt8}, limit::Int)
    n = length(cu)
    n <= limit && return n
    e = limit
    @inbounds while e > 0 && (cu[e + 1] & 0xc0) == 0x80
        e -= 1
    end
    e
end

"""Strings for each cell (`nothing` = missing). Cut at max_cell_bytes, with a flag."""
function utf8!(w::PageWriter, col::Integer, cells::AbstractVector)
    n = w.n
    limit = CONFIG.max_cell_bytes
    lens = Vector{Int}(undef, n)
    present = trues(n)
    cut = falses(n)
    total = 0
    for i in 1:n
        s = cells[i]
        if s === nothing
            present[i] = false
            lens[i] = 0
            continue
        end
        k = ncodeunits(s)
        if k > limit
            k = cut_utf8(codeunits(s), limit)
            cut[i] = true
        end
        lens[i] = k
        total += k
    end
    oref, obuf = alloc!(w, 4 * (n + 1))
    dref, dbuf = alloc!(w, total)
    offs = reinterpret(Int32, obuf)
    o = 0
    for i in 1:n
        offs[i] = o
        k = lens[i]
        if k > 0
            s = cells[i]
            GC.@preserve s dbuf unsafe_copyto!(pointer(dbuf, o + 1), pointer(s), k)
            o += k
        end
    end
    offs[n + 1] = o
    pc = Dict{String,Any}("col" => Int(col), "encoding" => "utf8", "values" => oref, "data" => dref)
    v = bits!(w, present, true)
    v === nothing || (pc["validity"] = v)
    t = bits!(w, cut, false)
    t === nothing || (pc["truncated"] = t)
    push!(w.columns, pc)
    nothing
end

"""int32 codes (-1 = missing) and, when `levels` is given, the dictionary."""
function dict32!(w::PageWriter, col::Integer, codes::Vector{Int32}, version::Integer, levels::Union{Nothing,AbstractVector{String}})
    length(codes) == w.n || throw(ArgumentError("column $col: $(length(codes)) codes for $(w.n) rows"))
    ref, buf = alloc!(w, 4 * w.n)
    w.n > 0 && GC.@preserve buf codes unsafe_copyto!(Ptr{Int32}(pointer(buf)), pointer(codes), w.n)
    pc = Dict{String,Any}("col" => Int(col), "encoding" => "dict32", "values" => ref, "dict_version" => Int(version))
    v = bits!(w, map(c -> c >= 0, codes), true)
    v === nothing || (pc["validity"] = v)
    levels === nothing || (pc["dict"] = _dict!(w, levels, version))
    push!(w.columns, pc)
    nothing
end

function _dict!(w::PageWriter, levels::AbstractVector{String}, version::Integer)
    k = length(levels)
    total = sum(ncodeunits, levels; init=0)
    oref, obuf = alloc!(w, 4 * (k + 1))
    dref, dbuf = alloc!(w, total)
    offs = reinterpret(Int32, obuf)
    o = 0
    for i in 1:k
        offs[i] = o
        s = levels[i]
        m = ncodeunits(s)
        m > 0 && GC.@preserve s dbuf unsafe_copyto!(pointer(dbuf, o + 1), pointer(s), m)
        o += m
    end
    offs[k + 1] = o
    Dict{String,Any}("version" => Int(version), "count" => k, "offsets" => oref, "data" => dref)
end

"""An empty column (for a page without rows)."""
empty_column!(w::PageWriter, col::Integer) =
    push!(w.columns, Dict{String,Any}("col" => Int(col), "encoding" => "u8", "values" => Dict{String,Any}("offset" => 0, "length" => 0)))
