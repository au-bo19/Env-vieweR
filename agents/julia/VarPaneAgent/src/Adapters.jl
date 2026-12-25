# Adapters: tables and viewable arrays.
#
#   adapter_matches(a, T)::Bool           at the type level only
#   adapter_info(a, x)::Dict              kind, summary, shape, size_bytes, ... O(1) or O(ncols)
#   adapter_children(a, x, off, lim)      the columns as (name, elem, value) and the total
#   adapter_child(a, x, elem)             finds {entry: j}
#   adapter_open(a, x)::Source            O(ncols): only the schema. The Source holds no reference to x
#
# Package adapters exist only while their package is loaded (Packages.jl). Tests add more adapters with
# register_adapter!, before the built-in adapters.

abstract type Adapter end
abstract type Source end

const ADAPTERS = Adapter[]
const EXTRA_ADAPTERS = Adapter[]

function register_adapter!(a::Adapter)
    lock(CACHE_LOCK) do
        pushfirst!(EXTRA_ADAPTERS, a)
        TYPE_CACHE.world = 0  # make the cache refresh
    end
    nothing
end

function refresh_adapters!()
    empty!(ADAPTERS)
    append!(ADAPTERS, EXTRA_ADAPTERS)
    df = loaded(PKG_DATAFRAMES)
    df === nothing || push!(ADAPTERS, DataFrameAdapter(df, getglobal(df, :AbstractDataFrame)))
    push!(ADAPTERS, ArrayAdapter(), NamedTupleTableAdapter(), RowVectorAdapter())
    tb = loaded(PKG_TABLES)
    tb === nothing || push!(ADAPTERS, TablesAdapter(tb))
    nothing
end

function find_adapter(@nospecialize(T))
    for a in lock(() -> copy(ADAPTERS), CACHE_LOCK)
        ok = try
            adapter_matches(a, T)
        catch err
            log_exception("adapter_matches failed", err)
            false
        end
        ok && return a
    end
    nothing
end

adapter_kind(a::Adapter, @nospecialize(T)) = "table"
adapter_summary(a::Adapter, @nospecialize(x), top::Bool) = adapter_info(a, x)["summary"]
adapter_child(a::Adapter, @nospecialize(x), elem) = throw(not_found())
fmt_count(n::Integer) = string(n)

# ---------------------------------------------------------------------------------------------
# A source over column vectors
# ---------------------------------------------------------------------------------------------

mutable struct ColumnsSource <: Source
    nrows::Int
    columns::Vector{Any}        # ColumnInfo
    plans::Vector{ColPlan}
    dicts::Vector{Union{Nothing,DictState}}
    getcol::Any                 # (x, j) -> AbstractVector, j from 1. It captures no table
    shape::Any                  # x -> (nrows, names, eltypes)
end

function ColumnsSource(nrows::Int, names::Vector{String}, cols::Vector{Any}, getcol, shape)
    plans = ColPlan[]
    infos = Any[]
    dicts = Union{Nothing,DictState}[]
    for (j, v) in enumerate(cols)
        plan, info = column_plan(names[j], v)
        push!(plans, plan)
        push!(infos, info)
        push!(dicts, plan.kind === :dict ? DictState() : nothing)
    end
    ColumnsSource(nrows, infos, plans, dicts, getcol, shape)
end

src_nrows(s::ColumnsSource) = s.nrows
src_columns(s::ColumnsSource) = s.columns
src_fingerprint(s::ColumnsSource, @nospecialize(x)) = (objectid(x), s.shape(x))
src_shape_key(s::ColumnsSource, @nospecialize(x)) = s.shape(x)
src_write!(s::ColumnsSource, @nospecialize(x), w::PageWriter, col0::Int, start0::Int, dk::Dict{String,Any}) =
    encode_column!(w, col0, s.plans[col0 + 1], s.getcol(x, col0 + 1), start0, s.dicts[col0 + 1], dk)
src_cell(s::ColumnsSource, @nospecialize(x), row0::Int, col0::Int) =
    column_cell_text(s.plans[col0 + 1], s.getcol(x, col0 + 1), row0)
# The rows of a sorted or filtered view (row numbers from 1, in display order), through a view of the column:
# the encoders for each cell read it as any vector.
src_write_rows!(s::ColumnsSource, @nospecialize(x), w::PageWriter, col0::Int, rows::AbstractVector{Int32}, dk::Dict{String,Any}) =
    encode_column!(w, col0, s.plans[col0 + 1], view(s.getcol(x, col0 + 1), rows), 0, s.dicts[col0 + 1], dk)
# The engine copy of one column (Engine.jl), made on the worker while the session is idle.
function src_snapshot(s::ColumnsSource, @nospecialize(x), col0::Int)
    info = s.columns[col0 + 1]
    get(info, "sortable", false) === true || throw(unsortable_error(info))
    snapshot(s.getcol(x, col0 + 1), s.plans[col0 + 1], info)
end
src_snapshot(s::Source, @nospecialize(x), col0::Int) = throw(unsortable_error(src_columns(s)[col0 + 1]))

# Not specialized on the column types. A comprehension over columns of one type has a concrete type, so Julia would
# compile this function again for each new combination of column types (about 30 ms each).
function shape_of(nrows::Int, @nospecialize(names), @nospecialize(cols))
    ns = Any[String(n) for n in names]
    ts = Any[eltype(c) for c in cols]
    (nrows, ns, ts)
end

"""Entries similar to VarInfo for the columns of a table, as children {entry: j}."""
function column_children(names, getcol, @nospecialize(x), off::Int, lim::Int)
    total = length(names)
    items = Tuple{String,Dict{String,Any},Any}[]
    for j in (off + 1):min(total, off + lim)
        push!(items, (String(names[j]), Dict{String,Any}("entry" => j - 1), getcol(x, j)))
    end
    items, total
end

# ---------------------------------------------------------------------------------------------
# Base arrays: vectors and matrices of numbers, strings, dates, categoricals
# ---------------------------------------------------------------------------------------------

struct ArrayAdapter <: Adapter end

adapter_matches(::ArrayAdapter, @nospecialize(T)) =
    T isa DataType && T <: AbstractArray && known_array(T) && cell_type_ok(eltype(T))
adapter_kind(::ArrayAdapter, @nospecialize(T)) = "array"

function array_size_bytes(@nospecialize(x))
    x isa Array || return nothing, false
    sizeof(x), !isbitstype(eltype(x))
end

function adapter_info(::ArrayAdapter, @nospecialize(x))
    sz = size(x)
    d = Dict{String,Any}("kind" => "array", "shape" => collect(Int, sz), "has_children" => false,
        "viewable" => length(sz) <= 2)
    b, lower = array_size_bytes(x)
    if b !== nothing
        d["size_bytes"] = b
        lower && (d["size_is_lower_bound"] = true)
    end
    d["summary"] = bounded_text(io -> _fmt_container(io, x, classify_plain(typeof(x)), 0, IdSet{Any}(), true),
        CONFIG.summary_max_chars)
    d["summary"] === nothing && (d["summary"] = type_string(typeof(x)))
    d
end
adapter_summary(::ArrayAdapter, @nospecialize(x), top::Bool) =
    something(bounded_text(io -> _fmt_container(io, x, classify_plain(typeof(x)), top ? 0 : 1, IdSet{Any}(), top),
        CONFIG.summary_max_chars), type_string(typeof(x)))
adapter_children(::ArrayAdapter, @nospecialize(x), off::Int, lim::Int) = (Tuple{String,Dict{String,Any},Any}[], 0)

"""A TypeInfo to format arrays as containers, without their adapter."""
classify_plain(@nospecialize(T)) = TypeInfo("collection", :array, nothing, type_string(T), true)

array_shape(@nospecialize(x)) = x isa AbstractVector ?
    (length(x), ("value",), (eltype(x),)) :
    (size(x, 1), Tuple(string(j) for j in 1:size(x, 2)), (eltype(x),))

function adapter_open(::ArrayAdapter, @nospecialize(x))
    ndims(x) <= 2 || throw(unsupported("Arrays with more than 2 dimensions cannot be shown as a table yet."))
    if x isa AbstractVector
        return ColumnsSource(length(x), ["value"], Any[x], (t, j) -> t, array_shape)
    end
    m = size(x, 2)
    getcol = (t, j) -> view(t, :, j)
    ColumnsSource(size(x, 1), [string(j) for j in 1:m], Any[getcol(x, j) for j in 1:m], getcol, array_shape)
end

# ---------------------------------------------------------------------------------------------
# NamedTuple of equal-length vectors
# ---------------------------------------------------------------------------------------------

struct NamedTupleTableAdapter <: Adapter end

function adapter_matches(::NamedTupleTableAdapter, @nospecialize(T))
    T isa DataType && T <: NamedTuple && fieldcount(T) > 0 || return false
    all(i -> (F = fieldtype(T, i); F isa DataType && F <: AbstractVector && known_array(F)), 1:fieldcount(T))
end

nt_lengths_equal(@nospecialize(x)) = all(i -> length(getfield(x, i)) == length(getfield(x, 1)), 1:nfields(x))

function adapter_info(::NamedTupleTableAdapter, @nospecialize(x))
    k = nfields(x)
    if !nt_lengths_equal(x)
        return Dict{String,Any}("kind" => "collection", "has_children" => true, "viewable" => false, "shape" => [k],
            "summary" => something(bounded_text(io -> _fmt_container(io, x, TypeInfo("collection", :namedtuple, nothing, "", true), 0, IdSet{Any}(), true), CONFIG.summary_max_chars), "NamedTuple"))
    end
    n = length(getfield(x, 1))
    Dict{String,Any}("kind" => "table", "summary" => "$(n)×$(k) NamedTuple", "shape" => [n, k],
        "has_children" => true, "viewable" => true)
end

nt_getcol(t, j) = getfield(t, j)
nt_shape(t) = shape_of(length(getfield(t, 1)), map(string, fieldnames(typeof(t))), Any[getfield(t, i) for i in 1:nfields(t)])

adapter_children(::NamedTupleTableAdapter, @nospecialize(x), off::Int, lim::Int) =
    column_children(map(string, fieldnames(typeof(x))), nt_getcol, x, off, lim)

function adapter_child(::NamedTupleTableAdapter, @nospecialize(x), elem)
    j = get(elem, "entry", nothing)
    j isa Int && 0 <= j < nfields(x) || throw(not_found())
    getfield(x, j + 1)
end

function adapter_open(::NamedTupleTableAdapter, @nospecialize(x))
    nt_lengths_equal(x) || throw(unsupported("The columns of this NamedTuple have different lengths."))
    names = [string(n) for n in fieldnames(typeof(x))]
    ColumnsSource(length(getfield(x, 1)), names, Any[getfield(x, i) for i in 1:nfields(x)], nt_getcol, nt_shape)
end

# ---------------------------------------------------------------------------------------------
# A vector of NamedTuples (a row table): paged row by row, never materialized
# ---------------------------------------------------------------------------------------------

struct RowVectorAdapter <: Adapter end

function adapter_matches(::RowVectorAdapter, @nospecialize(T))
    T isa DataType && T <: AbstractVector && known_array(T) || return false
    E = eltype(T)
    E isa DataType && E <: NamedTuple && isconcretetype(E) && fieldcount(E) > 0
end

"""Column j of a row table, as a lazy vector (the agent reads one page at a time from it)."""
struct FieldColumn{T,V} <: AbstractVector{T}
    rows::V
    j::Int
end
FieldColumn(rows::AbstractVector, j::Int) = FieldColumn{fieldtype(eltype(rows), j),typeof(rows)}(rows, j)
Base.size(c::FieldColumn) = size(c.rows)
Base.getindex(c::FieldColumn, i::Int) = getfield(c.rows[i], c.j)
Base.IndexStyle(::Type{<:FieldColumn}) = IndexLinear()

rv_getcol(t, j) = FieldColumn(t, j)
rv_shape(t) = (length(t), map(string, fieldnames(eltype(t))), Tuple(fieldtypes(eltype(t))))

function adapter_info(::RowVectorAdapter, @nospecialize(x))
    n, k = length(x), fieldcount(eltype(x))
    Dict{String,Any}("kind" => "table", "summary" => "$(n)-element $(type_string(typeof(x)))", "shape" => [n, k],
        "has_children" => true, "viewable" => true)
end
adapter_children(::RowVectorAdapter, @nospecialize(x), off::Int, lim::Int) =
    column_children(map(string, fieldnames(eltype(x))), rv_getcol, x, off, lim)
function adapter_child(::RowVectorAdapter, @nospecialize(x), elem)
    j = get(elem, "entry", nothing)
    j isa Int && 0 <= j < fieldcount(eltype(x)) || throw(not_found())
    FieldColumn(x, j + 1)
end
function adapter_open(::RowVectorAdapter, @nospecialize(x))
    names = [string(n) for n in fieldnames(eltype(x))]
    ColumnsSource(length(x), names, Any[FieldColumn(x, j) for j in eachindex(names)], rv_getcol, rv_shape)
end

# ---------------------------------------------------------------------------------------------
# DataFrames.jl: the columns are the user's vectors. The adapter reads them without a copy
# ---------------------------------------------------------------------------------------------

struct DataFrameAdapter <: Adapter
    mod::Module
    abstract_df::Any
end

adapter_matches(a::DataFrameAdapter, @nospecialize(T)) = T isa DataType && T <: a.abstract_df

df_names(a::DataFrameAdapter, @nospecialize(x)) = getglobal(a.mod, :names)(x)::Vector{String}
df_nrow(a::DataFrameAdapter, @nospecialize(x)) = Int(getglobal(a.mod, :nrow)(x))
df_ncol(a::DataFrameAdapter, @nospecialize(x)) = Int(getglobal(a.mod, :ncol)(x))
df_getcol(t, j) = t[!, j]

function adapter_info(a::DataFrameAdapter, @nospecialize(x))
    n, k = df_nrow(a, x), df_ncol(a, x)
    d = Dict{String,Any}("kind" => "table", "summary" => "$(n)×$(k) $(nameof(typeof(x)))", "shape" => [n, k],
        "has_children" => k > 0, "viewable" => true, "type_name" => type_string(typeof(x)))
    bytes = 0
    lower = false
    for j in 1:k
        c = df_getcol(x, j)
        if c isa Array
            bytes += sizeof(c)
            isbitstype(eltype(c)) || (lower = true)
        else
            lower = true
        end
    end
    d["size_bytes"] = bytes
    lower && (d["size_is_lower_bound"] = true)
    d
end

adapter_children(a::DataFrameAdapter, @nospecialize(x), off::Int, lim::Int) =
    column_children(df_names(a, x), df_getcol, x, off, lim)

function adapter_child(a::DataFrameAdapter, @nospecialize(x), elem)
    j = get(elem, "entry", nothing)
    j isa Int && 0 <= j < df_ncol(a, x) || throw(not_found())
    df_getcol(x, j + 1)
end

function adapter_open(a::DataFrameAdapter, @nospecialize(x))
    names = df_names(a, x)
    cols = Any[df_getcol(x, j) for j in eachindex(names)]
    mod = a.mod
    shape = t -> shape_of(Int(getglobal(mod, :nrow)(t)), getglobal(mod, :names)(t),
        Any[t[!, j] for j in 1:Int(getglobal(mod, :ncol)(t))])
    ColumnsSource(df_nrow(a, x), names, cols, df_getcol, shape)
end

# ---------------------------------------------------------------------------------------------
# Any Tables.jl source with column access (Arrow.Table, CSV.File, ...)
# ---------------------------------------------------------------------------------------------

struct TablesAdapter <: Adapter
    mod::Module
end

function adapter_matches(a::TablesAdapter, @nospecialize(T))
    T isa DataType || return false
    (T <: AbstractArray || T <: AbstractDict || T <: NamedTuple || T <: Tuple) && return false
    getglobal(a.mod, :istable)(T) === true
end
adapter_kind(a::TablesAdapter, @nospecialize(T)) = getglobal(a.mod, :columnaccess)(T) === true ? "table" : "lazy"

function tb_names(a::TablesAdapter, @nospecialize(x))
    cols = getglobal(a.mod, :columns)(x)
    [string(n) for n in getglobal(a.mod, :columnnames)(cols)]
end

function adapter_info(a::TablesAdapter, @nospecialize(x))
    if adapter_kind(a, typeof(x)) == "lazy"
        return Dict{String,Any}("kind" => "lazy", "summary" => "$(type_string(typeof(x))) (rows, not evaluated)",
            "has_children" => false, "viewable" => false)
    end
    getcol = tb_getcol(a)
    names = tb_names(a, x)
    n = isempty(names) ? 0 : length(getcol(x, 1))
    Dict{String,Any}("kind" => "table", "summary" => "$(n)×$(length(names)) $(nameof(typeof(x)))",
        "shape" => [n, length(names)], "has_children" => !isempty(names), "viewable" => true)
end

function tb_getcol(a::TablesAdapter)
    mod = a.mod
    (t, j) -> getglobal(mod, :getcolumn)(getglobal(mod, :columns)(t), j)
end

function adapter_children(a::TablesAdapter, @nospecialize(x), off::Int, lim::Int)
    adapter_kind(a, typeof(x)) == "lazy" && return (Tuple{String,Dict{String,Any},Any}[], 0)
    column_children(tb_names(a, x), tb_getcol(a), x, off, lim)
end

function adapter_child(a::TablesAdapter, @nospecialize(x), elem)
    j = get(elem, "entry", nothing)
    names = tb_names(a, x)
    j isa Int && 0 <= j < length(names) || throw(not_found())
    tb_getcol(a)(x, j + 1)
end

function adapter_open(a::TablesAdapter, @nospecialize(x))
    adapter_kind(a, typeof(x)) == "lazy" && throw(unsupported("This table can only be read row by row, so it is not evaluated."))
    names = tb_names(a, x)
    getcol = tb_getcol(a)
    cols = Any[getcol(x, j) for j in eachindex(names)]
    n = isempty(cols) ? 0 : length(cols[1])
    shape = t -> (nn = tb_names(a, t); cs = Any[getcol(t, j) for j in eachindex(nn)];
        shape_of(isempty(cs) ? 0 : length(cs[1]), nn, cs))
    ColumnsSource(n, names, cols, getcol, shape)
end
