# Column plans and the page encoding of one column.
# The agent selects a plan one time for each view, from the element type of the column. Each page reads exactly
# the requested rows: contiguous bits columns are one memcpy. Other columns are read cell by cell, one page at most.

const DATE_EPOCH_DAYS = 719_163               # Dates.value(Date(1970))
const DATETIME_EPOCH_MS = 62_135_683_200_000  # Dates.value(DateTime(1970))

const NUMERIC_LOGICAL = Dict{DataType,String}(
    Int8 => "int8", Int16 => "int16", Int32 => "int32", Int64 => "int64",
    UInt8 => "uint8", UInt16 => "uint16", UInt32 => "uint32", UInt64 => "uint64",
    Float32 => "float32", Float64 => "float64",
)

struct ColPlan
    kind::Symbol   # :num :bool :utf8 :dict :date :datetime :zdt :time :duration :object
    enc::String    # the page encoding (numeric kinds)
    elT::Any       # the element type without Missing
end

mutable struct DictState
    key::Any
    version::Int
    levels::Vector{String}
    remap::Vector{Int32}  # pool index - offset + 1 → code (-1: missing)
    offset::Int
    too_many::Bool
end
DictState() = DictState(nothing, 0, String[], Int32[], 0, false)

"""The DataAPI ref pool of a vector that is similar to a categorical (CategoricalArray, PooledArray, Arrow DictEncoded), or nothing."""
function ref_pool(@nospecialize(v))
    DA = loaded(PKG_DATAAPI)
    DA === nothing && return nothing
    getglobal(DA, :refpool)(v)
end
ref_array(@nospecialize(v)) = getglobal(loaded(PKG_DATAAPI)::Module, :refarray)(v)

function dates_type(name::Symbol)
    D = loaded(PKG_DATES)
    D === nothing ? nothing : getglobal(D, name)
end

"""The ColumnInfo and the plan for a column vector."""
function column_plan(name::AbstractString, @nospecialize(v::AbstractVector))
    E = eltype(v)
    S = Base.nonmissingtype(E)
    nullable = E !== S || E === Any
    info = Dict{String,Any}("name" => String(name), "type_name" => type_string(E), "nullable" => nullable,
        "sortable" => false, "filterable" => false)
    plan = if ref_pool(v) !== nothing
        info["logical_type"] = "categorical"
        ordered = pkg_global(PKG_CATEGORICAL, :isordered)
        info["ordered"] = ordered !== nothing && root_name(typeof(v)) === :CategoricalArrays ? Bool(ordered(v)) : false
        ColPlan(:dict, "dict32", S)
    elseif S isa DataType && haskey(NUMERIC_ENCODING, S)
        info["logical_type"] = NUMERIC_LOGICAL[S]
        ColPlan(:num, NUMERIC_ENCODING[S], S)
    elseif S === Float16
        info["logical_type"] = "float32"
        ColPlan(:num, "f32", S)
    elseif S === Bool
        info["logical_type"] = "bool"
        ColPlan(:bool, "bool", S)
    elseif S !== Union{} && (S <: AbstractString || S === Symbol || S === Char)
        info["logical_type"] = "string"
        ColPlan(:utf8, "utf8", S)
    elseif S !== Union{} && S === dates_type(:Date)
        info["logical_type"] = "date"
        ColPlan(:date, "i32", S)
    elseif S !== Union{} && S === dates_type(:DateTime)
        info["logical_type"] = "datetime"
        info["unit"] = "ms"
        ColPlan(:datetime, "i64", S)
    elseif S !== Union{} && S === dates_type(:Time)
        info["logical_type"] = "time"
        info["unit"] = "ns"
        ColPlan(:time, "i64", S)
    elseif S !== Union{} && (u = duration_unit(S)) !== nothing
        info["logical_type"] = "duration"
        info["unit"] = u
        ColPlan(:duration, "i64", S)
    elseif S isa DataType && root_name(S) === :TimeZones && nameof(S) === :ZonedDateTime
        info["logical_type"] = "datetime"
        info["unit"] = "ms"
        tz = first_zone(v)
        tz === nothing || (info["tz"] = tz)
        ColPlan(:zdt, "i64", S)
    else
        info["logical_type"] = "object"
        ColPlan(:object, "utf8", S)
    end
    # The columns that the engine sorts and filters (Engine.jl). Never :object columns: a comparison would
    # run the isless of the user.
    ok = plan.kind !== :object
    if plan.kind === :dict && root_name(typeof(v)) !== :CategoricalArrays
        # pools are ranked by value (Engine.jl): only values that Env vieweR compares itself
        ok = S !== Union{} && (S <: Real || S <: AbstractString || S === Symbol || S === Char)
    end
    info["sortable"] = ok
    info["filterable"] = ok
    plan, info
end

function duration_unit(@nospecialize(S))
    for (n, u) in ((:Nanosecond, "ns"), (:Microsecond, "us"), (:Millisecond, "ms"), (:Second, "s"))
        S === dates_type(n) && return u
    end
    nothing
end

"""The zone name of the first element of a ZonedDateTime column (O(1))."""
function first_zone(@nospecialize(v))
    isempty(v) && return nothing
    i = firstindex(v)
    isassigned(v, i) || return nothing
    z = v[i]
    z === missing && return nothing
    tz = getfield(z, :timezone)
    hasfield(typeof(tz), :name) || return nothing
    n = getfield(tz, :name)
    n isa AbstractString ? String(n) : string(n)
end

@inline function _get(@nospecialize(v), i::Int)
    isassigned(v, i) || return missing
    v[i]
end

"""Encodes the rows start0+1 … start0+n of column vector `v` (column `col` in the page, from 0)."""
function encode_column!(w::PageWriter, col::Int, plan::ColPlan, @nospecialize(v::AbstractVector), start0::Int,
        ds::Union{Nothing,DictState}, dk::Dict{String,Any})
    n = w.n
    n > 0 && checkbounds(v, start0 + 1:start0 + n)
    k = plan.kind
    if k === :num
        _encode_numeric!(w, col, plan, v, start0)
    elseif k === :bool
        vals = Vector{Bool}(undef, n)
        present = Vector{Bool}(undef, n)
        for i in 1:n
            x = _get(v, start0 + i)
            present[i] = x !== missing
            vals[i] = x === true
        end
        bool!(w, col, vals, present)
    elseif k === :utf8 || k === :object
        cells = Vector{Any}(undef, n)
        for i in 1:n
            x = _get(v, start0 + i)
            cells[i] = x === missing || x === nothing && k === :utf8 ? nothing :
                       x isa Union{String,SubString{String}} ? x :
                       x isa Union{Symbol,Char} ? string(x) :
                       k === :utf8 && x isa AbstractString ? String(x) : cell_string(x)
        end
        utf8!(w, col, cells)
    elseif k === :dict
        _encode_dict!(w, col, v, start0, ds::DictState, dk)
    else
        _encode_time!(w, col, plan, v, start0)
    end
    nothing
end

function _encode_numeric!(w::PageWriter, col::Int, plan::ColPlan, @nospecialize(v::AbstractVector), start0::Int)
    S = plan.elT
    if S isa DataType && isbitstype(S) && eltype(v) === S && v isa StridedVector && stride(v, 1) == 1 && S !== Float16
        return numeric_slice!(w, col, plan.enc, v, start0)
    end
    _encode_numeric_cells!(w, col, plan.enc, S === Float16 ? Float32 : S, v, start0)
end

function _encode_numeric_cells!(w::PageWriter, col::Int, enc::String, ::Type{T}, @nospecialize(v::AbstractVector), start0::Int) where {T}
    n = w.n
    vals = Vector{T}(undef, n)
    present = Vector{Bool}(undef, n)
    anymissing = false
    for i in 1:n
        x = _get(v, start0 + i)
        if x === missing
            vals[i] = zero(T)
            present[i] = false
            anymissing = true
        else
            vals[i] = convert(T, x)
            present[i] = true
        end
    end
    numeric!(w, col, enc, vals, anymissing ? present : nothing)
end

function _encode_time!(w::PageWriter, col::Int, plan::ColPlan, @nospecialize(v::AbstractVector), start0::Int)
    n = w.n
    k = plan.kind
    present = Vector{Bool}(undef, n)
    anymissing = false
    if k === :date
        vals32 = Vector{Int32}(undef, n)
        for i in 1:n
            x = _get(v, start0 + i)
            d = x === missing ? nothing : reinterpret(Int64, x) - DATE_EPOCH_DAYS
            if d === nothing || d < typemin(Int32) || d > typemax(Int32)
                vals32[i] = 0
                present[i] = false
                anymissing = true
            else
                vals32[i] = Int32(d)
                present[i] = true
            end
        end
        return numeric!(w, col, "i32", vals32, anymissing ? present : nothing)
    end
    vals = Vector{Int64}(undef, n)
    for i in 1:n
        x = _get(v, start0 + i)
        if x === missing
            vals[i] = 0
            present[i] = false
            anymissing = true
            continue
        end
        present[i] = true
        vals[i] = k === :datetime ? reinterpret(Int64, x) - DATETIME_EPOCH_MS :
                  k === :zdt ? reinterpret(Int64, getfield(x, :utc_datetime)) - DATETIME_EPOCH_MS :
                  reinterpret(Int64, x)  # :time (ns since midnight), :duration (its unit)
    end
    numeric!(w, col, "i64", vals, anymissing ? present : nothing)
end

"""Makes the dictionary again when the pool changed (identity or length). Increases its version."""
function refresh_dict!(ds::DictState, @nospecialize(v))
    pool = ref_pool(v)
    key = (objectid(pool), length(pool))
    key == ds.key && return ds
    levels = String[]
    index = Dict{String,Int32}()
    ax = axes(pool, 1)
    remap = Vector{Int32}(undef, length(ax))
    for (j, k) in enumerate(ax)
        val = pool[k]
        if val === missing
            remap[j] = -1
            continue
        end
        s = cell_string(unwrap_value(val))
        s === nothing && (remap[j] = -1; continue)
        remap[j] = get!(index, s) do
            push!(levels, s)
            Int32(length(levels) - 1)
        end
    end
    ds.key = key
    ds.version += 1
    ds.levels = levels
    ds.remap = remap
    ds.offset = first(ax)
    ds.too_many = length(levels) > CONFIG.max_dict_levels
    ds
end

function _encode_dict!(w::PageWriter, col::Int, @nospecialize(v::AbstractVector), start0::Int, ds::DictState, dk::Dict{String,Any})
    n = w.n
    refresh_dict!(ds, v)
    refs = ref_array(v)
    if ds.too_many
        cells = Vector{Any}(undef, n)
        for i in 1:n
            r = Int(refs[start0 + i]) - ds.offset + 1
            c = 1 <= r <= length(ds.remap) ? ds.remap[r] : Int32(-1)
            cells[i] = c < 0 ? nothing : ds.levels[c + 1]
        end
        return utf8!(w, col, cells)
    end
    codes = Vector{Int32}(undef, n)
    for i in 1:n
        r = Int(refs[start0 + i]) - ds.offset + 1
        codes[i] = 1 <= r <= length(ds.remap) ? ds.remap[r] : Int32(-1)
    end
    known = get(dk, string(col), nothing)
    dict32!(w, col, codes, ds.version, known == ds.version ? nothing : ds.levels)
end

"""The full text of one cell of a column (get_cell)."""
function column_cell_text(plan::ColPlan, @nospecialize(v::AbstractVector), row0::Int)
    x = _get(v, row0 + 1)
    x === missing && return nothing
    plan.kind === :dict && return cell_string(unwrap_value(x))
    cell_string(x)
end
