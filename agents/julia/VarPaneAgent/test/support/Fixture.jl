# The session conformance fixture "standard-v1" for the Julia agent (protocol/README.md).
#
# mix() and cell() make exactly the same values as agents/mock/table.ts: UInt32 arithmetic (where `*` wraps as
# Math.imul does), `>>` on UInt32 for `>>>`, and `% Int32` for `| 0`. `big` (30,000,000 × 30) and `small` are
# virtual tables, served through a test-only adapter whose source calculates each page on request and writes
# it with the real PageWriter of the agent. bench/conformance_real.jl makes a real 30M × 30 DataFrame.
#
# In a REPL:  include(".../Fixture.jl"); VarPaneFixture.install()
module VarPaneFixture

const V = Base.loaded_modules[Base.PkgId(Base.UUID("370917b8-0573-44bd-a6dc-d8fdacce4469"), "VarPaneAgent")]

@inline u32(x::Integer) = x % UInt32

"""A 32-bit integer hash of (a, b). The same as mix() in agents/mock/table.ts."""
function mix(a::Integer, b::Integer)::UInt32
    h = ((u32(a) ⊻ 0x9e3779b9) * 0x85ebca6b) ⊻ (u32(b + 0x632be5ab) * 0xc2b2ae35)
    h ⊻= h >> 16
    h *= 0x7feb352d
    h ⊻= h >> 15
    h *= 0x846ca68b
    h ⊻= h >> 16
    h
end

const SYL = ["ka", "lo", "mi", "ne", "ru", "ta", "vo", "si", "an", "el", "or", "um", "zen", "qua", "by", "dé", "ü", "漢"]
const CATEGORIES = ["red", "green", "blue", "cyan", "magenta", "yellow", "black", "white", "orange", "purple"]
const WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliett",
    "kilo", "lima", "mike", "november", "oscar", "papa", "quebec", "romeo", "sierra", "tango"]
const CATEGORY_DICT_VERSION = 1
const TZ = "America/New_York"
const CYCLE = [:f64, :str_hi, :i64, :dt_tz, :cat, :bool, :i64_null, :date, :str_lo, :i32]

# ---- sf: the cases that sorts and filters get wrong (sfTable() in agents/mock/table.ts) ----
const CATEGORIES_SF = ["low", "medium", "high", "critical"]
const WORDS_LO_SF = ["pear", "apple", "fig", "kiwi", "Apple", "banana"]
const WORDS_SF = ["é", "É", "éclair", "Éclair", "eclair", "Eclair", "漢字", "漢", "😀", "ｚ", "z", "a", "a b", "ab", "abc",
    "abcdefgh", "abcdefghi", "abcdefgh2", "ÉCLAIR", "ÉCLAIRS"]
const F64N_SPECIAL = (NaN, 0.0, -0.0, Inf, -Inf, 3.14159, 0.1)
const SF_ROWS = 10_000
const SF_KINDS = [:id, :f64n, :i64x, :i32n, :str_sf, :str_lo2, :cat2, :bool, :date, :dt_tz, :g10, :obj]
const SF_NAMES = ["id", "f", "big", "i32n", "s", "lo", "cat", "b", "d", "ts", "g", "o"]
const SF_SEED = 100
levels_of(kind::Symbol) = kind === :cat2 ? CATEGORIES_SF : CATEGORIES

const INFO = Dict{Symbol,Dict{String,Any}}(
    :id => Dict("logical_type" => "int64", "type_name" => "Int64", "nullable" => false),
    :f64 => Dict("logical_type" => "float64", "type_name" => "Float64", "nullable" => false),
    :str_hi => Dict("logical_type" => "string", "type_name" => "String", "nullable" => true),
    :i64 => Dict("logical_type" => "int64", "type_name" => "Int64", "nullable" => false),
    :dt_tz => Dict("logical_type" => "datetime", "type_name" => "DateTime[ns, $TZ]", "unit" => "ns", "tz" => TZ, "nullable" => false),
    :cat => Dict("logical_type" => "categorical", "type_name" => "Categorical", "ordered" => false, "nullable" => true),
    :bool => Dict("logical_type" => "bool", "type_name" => "Bool", "nullable" => false),
    :i64_null => Dict("logical_type" => "int64", "type_name" => "Int64?", "nullable" => true),
    :date => Dict("logical_type" => "date", "type_name" => "Date", "nullable" => false),
    :str_lo => Dict("logical_type" => "string", "type_name" => "String", "nullable" => true),
    :i32 => Dict("logical_type" => "int32", "type_name" => "Int32", "nullable" => false),
    :f64n => Dict("logical_type" => "float64", "type_name" => "Float64?", "nullable" => true),
    :i64x => Dict("logical_type" => "int64", "type_name" => "Int64", "nullable" => false),
    :i32n => Dict("logical_type" => "int32", "type_name" => "Int32?", "nullable" => true),
    :str_sf => Dict("logical_type" => "string", "type_name" => "String", "nullable" => true),
    :str_lo2 => Dict("logical_type" => "string", "type_name" => "String", "nullable" => true),
    :cat2 => Dict("logical_type" => "categorical", "type_name" => "Categorical", "ordered" => false, "nullable" => true),
    :g10 => Dict("logical_type" => "int64", "type_name" => "Int64", "nullable" => false),
    :obj => Dict("logical_type" => "object", "type_name" => "Any", "nullable" => false),
)

function hi_string(r::Integer, c::Integer)
    x = mix(r, c)
    n = 1 + Int(x % 6)
    io = IOBuffer()
    for k in 0:n-1
        print(io, SYL[Int(x % length(SYL)) + 1])
        x = mix(x, k + 1)
    end
    s = String(take!(io))
    mix(r, c + 1000) % 97 == 0 ? s^60 : s
end

"""One cell: Int64, Float64, Bool, String, Int32, or `nothing` for missing. Categoricals give their code."""
function cell(kind::Symbol, r::Integer, c::Integer)
    h = mix(r, c)
    kind === :id && return Int64(r)
    kind === :f64 && return h % 37 == 0 ? NaN : (Float64(h) / 4294967296 - 0.5) * 10.0^Int(h % 9)
    kind === :str_hi && return mix(r, c + 2000) % 33 == 0 ? nothing : hi_string(r, c)
    kind === :i64 && return Int64(Int128(h) * 2147483647 - 4611686018427387904)
    kind === :dt_tz && return 1_500_000_000_000_000_000 + Int64(h) * 100_000_000
    kind === :cat && return mix(r, c + 3000) % 20 == 0 ? nothing : Int(h % length(CATEGORIES))
    kind === :bool && return (h & 0x1) == 0x1
    kind === :i64_null && return mix(r, c + 4000) % 20 == 0 ? nothing : Int64(h % 2000001) - 1000000
    kind === :date && return Int32(10957 + h % 9000)
    kind === :str_lo && return mix(r, c + 5000) % 20 == 0 ? nothing : WORDS[Int(h % length(WORDS)) + 1]
    kind === :i32 && return reinterpret(Int32, h)
    # ---- sf ----
    if kind === :f64n
        k = Int(h % 20)
        k == 0 && return nothing
        return k <= 7 ? F64N_SPECIAL[k] : (Int((h >> 8) % 200) - 100) / 4
    elseif kind === :i64x
        k = h % 4
        x = Int64(h >> 8)
        k == 0 && return typemax(Int64) - x % 5
        k == 1 && return typemin(Int64) + x % 5
        k == 2 && return 9007199254740992 + x % 7
        return x % 1000 - 500
    elseif kind === :i32n
        return h % 10 == 0 ? nothing : Int32(Int((h >> 4) % 201) - 100)
    elseif kind === :str_sf
        h % 25 == 0 && return nothing
        h % 25 == 1 && return ""
        x = h >> 5
        m = x % 4
        m == 0 && return "https://example.com/items/$(x % 37)"
        m == 1 && return WORDS_SF[Int(x % length(WORDS_SF)) + 1]
        m == 2 && return "prefix_shared_" * WORDS_SF[Int((x >> 3) % length(WORDS_SF)) + 1]
        return WORDS_SF[Int(x % length(WORDS_SF)) + 1] * WORDS_SF[Int((x >> 5) % length(WORDS_SF)) + 1]
    elseif kind === :str_lo2
        return h % 10 == 0 ? nothing : WORDS_LO_SF[Int((h >> 4) % length(WORDS_LO_SF)) + 1]
    elseif kind === :cat2
        return h % 12 == 0 ? nothing : Int((h >> 4) % length(CATEGORIES_SF))
    elseif kind === :g10
        return Int64((h >> 4) % 10)
    elseif kind === :obj
        return iseven(r) ? Int64(r) : string(r)  # mixed values: the column cannot be sorted or filtered
    end
    error("unknown kind $kind")
end

"""A deterministic table whose cells are calculated on request (mutable, so that views hold it through a weak reference)."""
mutable struct VirtualTable
    nrows::Int
    kinds::Vector{Symbol}
    names::Vector{String}
    seed::Int
end

function standard(nrows::Int, ncols::Int, seed::Int=0)
    kinds = [:id; [CYCLE[mod1(c, length(CYCLE))] for c in 1:ncols-1]]
    names = [c == 1 ? "id" : "$(kinds[c])_$(c - 1)" for c in 1:ncols]
    VirtualTable(nrows, kinds, names, seed)
end

struct VirtualColumn
    table::VirtualTable
    col::Int  # from 0
end

function cell_text(t::VirtualTable, r::Integer, c::Integer)
    kind = t.kinds[c + 1]
    v = cell(kind, r, c + t.seed)
    v === nothing && return nothing
    (kind === :cat || kind === :cat2) && return levels_of(kind)[v + 1]
    kind === :date && return string(v)  # days since 1970-01-01 (Dates is not necessary here)
    kind === :dt_tz && return "$v ns ($TZ)"
    kind === :bool && return v ? "true" : "false"
    string(v)
end

# ---- the test-only adapters -------------------------------------------------------------------

table_of(x) = x isa VirtualColumn ? x.table : x

struct VSource <: V.Source
    cols::Vector{Int}   # view column -> table column (from 0)
    nrows::Int
    columns::Vector{Any}
end

function VSource(t::VirtualTable, cols::Vector{Int})
    infos = Any[merge(Dict{String,Any}("name" => t.names[c + 1], "sortable" => t.kinds[c + 1] !== :obj,
        "filterable" => t.kinds[c + 1] !== :obj), INFO[t.kinds[c + 1]]) for c in cols]
    VSource(cols, t.nrows, infos)
end

V.src_nrows(s::VSource) = s.nrows
V.src_columns(s::VSource) = s.columns
V.src_fingerprint(s::VSource, x) = (t = table_of(x); (t.nrows, Tuple(t.kinds)))
V.src_shape_key(s::VSource, x) = V.src_fingerprint(s, x)
V.src_cell(s::VSource, x, row0::Int, col0::Int) = cell_text(table_of(x), row0, s.cols[col0 + 1])

V.src_write!(s::VSource, x, w::V.PageWriter, col::Int, start0::Int, dk::Dict{String,Any}) =
    _write_rows!(s, x, w, col, start0:start0+w.n-1, dk)
V.src_write_rows!(s::VSource, x, w::V.PageWriter, col::Int, rows::AbstractVector{Int32}, dk::Dict{String,Any}) =
    _write_rows!(s, x, w, col, (Int(r) - 1 for r in rows), dk)

"""Writes the cells of the rows (from 0) of view column `col`."""
function _write_rows!(s::VSource, x, w::V.PageWriter, col::Int, rows, dk::Dict{String,Any})
    t = table_of(x)
    tc = s.cols[col + 1]
    kind = t.kinds[tc + 1]
    hc = tc + t.seed
    vals = Any[cell(kind, r, hc) for r in rows]
    present = any(v -> v === nothing, vals) ? Bool[v !== nothing for v in vals] : nothing
    if kind in (:id, :i64, :dt_tz, :i64x, :g10)
        V.numeric!(w, col, "i64", Int64[v for v in vals])
    elseif kind === :i64_null
        V.numeric!(w, col, "i64", Int64[v === nothing ? 0 : v for v in vals], Bool[v !== nothing for v in vals])
    elseif kind in (:f64, :f64n)
        present === nothing ? V.numeric!(w, col, "f64", Float64[v for v in vals]) :
            V.numeric!(w, col, "f64", Float64[v === nothing ? 0.0 : v for v in vals], present)
    elseif kind in (:date, :i32, :i32n)
        present === nothing ? V.numeric!(w, col, "i32", Int32[v for v in vals]) :
            V.numeric!(w, col, "i32", Int32[v === nothing ? 0 : v for v in vals], present)
    elseif kind === :bool
        V.bool!(w, col, Bool[v for v in vals])
    elseif kind in (:str_hi, :str_lo, :str_sf, :str_lo2)
        V.utf8!(w, col, vals)
    elseif kind === :obj
        V.utf8!(w, col, Any[v isa String ? "'$v'" : string(v) for v in vals])
    elseif kind === :cat || kind === :cat2
        known = get(dk, string(col), nothing) == CATEGORY_DICT_VERSION
        V.dict32!(w, col, Int32[v === nothing ? -1 : v for v in vals], CATEGORY_DICT_VERSION, known ? nothing : levels_of(kind))
    end
    nothing
end

"""The engine snapshot of a column, from its cells (in the units of the column: dates in days, datetimes in ns)."""
function V.src_snapshot(s::VSource, x, col::Int)
    info = s.columns[col + 1]
    info["sortable"] === true || throw(V.unsortable_error(info))
    t = table_of(x)
    tc = s.cols[col + 1]
    kind = t.kinds[tc + 1]
    hc = tc + t.seed
    vals = Any[cell(kind, r, hc) for r in 0:t.nrows-1]
    if kind in (:str_hi, :str_lo, :str_sf, :str_lo2)
        return V.StrSnap(Union{Missing,String}[v === nothing ? missing : v for v in vals], info)
    elseif kind === :cat || kind === :cat2
        return V.CatSnap(UInt32[v === nothing ? 0 : v + 1 for v in vals], copy(levels_of(kind)), info)
    end
    miss = any(v -> v === nothing, vals) ? BitVector([v === nothing for v in vals]) : nothing
    isfloat = kind in (:f64, :f64n)
    keys = UInt64[v === nothing ? UInt64(0) : (v isa Float64 && isnan(v)) ? V.KEY_NAN : V.key64(v) for v in vals]
    V.NumSnap(keys, miss, isfloat, false, info)
end

struct TableAdapter <: V.Adapter end
V.adapter_matches(::TableAdapter, T) = T === VirtualTable
V.adapter_info(::TableAdapter, t) = Dict{String,Any}("kind" => "table", "summary" => "$(t.nrows)×$(length(t.kinds)) VirtualTable",
    "shape" => [t.nrows, length(t.kinds)], "size_bytes" => t.nrows * length(t.kinds) * 8, "size_is_lower_bound" => true,
    "has_children" => true, "viewable" => true, "type_name" => "VirtualTable")
function V.adapter_children(::TableAdapter, t, off::Int, lim::Int)
    n = length(t.kinds)
    items = Tuple{String,Dict{String,Any},Any}[(t.names[j + 1], Dict{String,Any}("entry" => j), VirtualColumn(t, j)) for j in off:min(n, off + lim)-1]
    items, n
end
function V.adapter_child(::TableAdapter, t, elem)
    j = get(elem, "entry", nothing)
    j isa Int && 0 <= j < length(t.kinds) || throw(V.not_found())
    VirtualColumn(t, j)
end
V.adapter_open(::TableAdapter, t) = VSource(t, collect(0:length(t.kinds)-1))

struct ColumnAdapter <: V.Adapter end
V.adapter_matches(::ColumnAdapter, T) = T === VirtualColumn
V.adapter_kind(::ColumnAdapter, T) = "array"
function V.adapter_info(::ColumnAdapter, c)
    t = c.table
    tn = INFO[t.kinds[c.col + 1]]["type_name"]
    first3 = join((something(cell_text(t, r, c.col), "missing") for r in 0:min(3, t.nrows)-1), ", ")
    Dict{String,Any}("kind" => "array", "summary" => first("$(t.nrows)-element $tn: $first3, …", 200), "shape" => [t.nrows],
        "has_children" => false, "viewable" => true, "type_name" => tn)
end
V.adapter_children(::ColumnAdapter, c, off::Int, lim::Int) = (Tuple{String,Dict{String,Any},Any}[], 0)
V.adapter_open(::ColumnAdapter, c) = VSource(c.table, [c.col])

function register()
    V.register_adapter!(ColumnAdapter())
    V.register_adapter!(TableAdapter())
end

f(x, y=2) = x + y

"""The standard-v1 variables, defined in `mod` (Main in a REPL)."""
function install(mod::Module=Main)
    register()
    small = VirtualTable(1000, [:id, :f64, :str_lo], ["id", "value", "word"], 7)
    # The Dict order is the hash order. The cases need fixed positions, and an ImmutableDict iterates newest first.
    cfg = Base.ImmutableDict(Base.ImmutableDict{Any,Any}(), ("a", 1) => Any[1, 2, 3])
    cfg = Base.ImmutableDict(cfg, true => nothing)
    cfg = Base.ImmutableDict(cfg, 2 => "two")
    cfg = Base.ImmutableDict(cfg, "alpha" => 1)
    sf = VirtualTable(SF_ROWS, copy(SF_KINDS), copy(SF_NAMES), SF_SEED)
    vals = (big=standard(30_000_000, 30), small=small, sf=sf, cfg=cfg, s="hello, VarPane", x=3.14159, lz=(i for i in 1:10), f=f)
    for (k, v) in pairs(vals)
        Core.eval(mod, :(global $k = $v))
    end
    nothing
end

end # module
