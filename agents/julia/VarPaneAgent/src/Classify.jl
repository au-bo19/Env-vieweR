# Type → kind, from the type alone (safety rule 3): typeof, isa, <:, parentmodule, fieldcount and the type
# traits of Base. Never length, size, iterate, getproperty or show on a value of an unknown type.

struct TypeInfo
    kind::String          # VarKind
    container::Symbol     # :none :dict :set :array :tuple :namedtuple :pair :struct
    adapter::Any          # an Adapter (tables, viewable arrays) or nothing
    type_name::String
    safe::Bool            # the formatter of the agent can summarize it without a call to user code
end

mutable struct TypeCache
    world::UInt
    nloaded::Int
    infos::IdDict{Any,TypeInfo}
end
const TYPE_CACHE = TypeCache(0, 0, IdDict{Any,TypeInfo}())

"""Clears the cache when methods were defined or packages loaded since it was filled."""
# Protects the caches of the agent (types, type names, adapters): the warm-up task runs on a different thread.
const CACHE_LOCK = ReentrantLock()

"""Only on the REPL thread (it reads Base.loaded_modules)."""
function refresh_type_cache!()
    refresh_loaded!()
    w = Base.get_world_counter()
    n = LOADED_COUNT[]
    lock(CACHE_LOCK) do
        if w != TYPE_CACHE.world || n != TYPE_CACHE.nloaded
            empty!(TYPE_CACHE.infos)
            TYPE_CACHE.world = w
            TYPE_CACHE.nloaded = n
            refresh_adapters!()
        end
    end
    nothing
end

function classify(@nospecialize(T))::TypeInfo
    lock(CACHE_LOCK) do
        ti = get(TYPE_CACHE.infos, T, nothing)
        ti === nothing || return ti
        ti = try
            _classify(T)
        catch err
            log_exception("classify failed for a type", err)
            TypeInfo("other", :none, nothing, "?", false)
        end
        TYPE_CACHE.infos[T] = ti
        ti
    end
end

const SAFE_SCALARS = Union{Bool,Char,Nothing,Missing,Symbol,
    Int8,Int16,Int32,Int64,Int128,UInt8,UInt16,UInt32,UInt64,UInt128,BigInt,
    Float16,Float32,Float64,BigFloat}

is_lazy_type(@nospecialize(T)) = T isa DataType && (
    T <: Base.Generator || parentmodule(T) === Base.Iterators || T <: Channel || T <: Task ||
    T <: Base.EachLine || T <: Base.SkipMissing || T <: Base.AsyncGenerator)

is_dates_type(@nospecialize(T)) = T isa DataType && root_name(T) === :Dates
is_dict_type(@nospecialize(T)) = T <: Dict || T <: IdDict || T <: Base.ImmutableDict ||
    (T isa DataType && root_name(T) === :OrderedCollections && T <: AbstractDict)
is_set_type(@nospecialize(T)) = T <: Set || T <: BitSet ||
    (T isa DataType && root_name(T) === :OrderedCollections && T <: AbstractSet)

"""An array whose size and getindex are library code (Base, stdlib or a trusted package), with the
wrappers (SubArray, ReshapedArray, Transpose, Adjoint, PermutedDimsArray) of such arrays."""
function known_array(@nospecialize(T))
    T isa DataType && T <: AbstractArray || return false
    trusted_type(T) || return false
    if hasfield(T, :parent)
        P = fieldtype(T, :parent)
        return P isa DataType && known_array(P)
    end
    true
end

"""An element type that the page encoder handles directly (numbers, Bool, strings, dates, categoricals)."""
function cell_type_ok(@nospecialize(E))
    S = Base.nonmissingtype(E)
    S === Union{} && return false
    S isa DataType || return false
    S <: SAFE_SCALARS && return S !== Nothing
    S <: AbstractString && return trusted_type(S)
    S <: Number && return trusted_type(S)
    is_dates_type(S) && return true
    root_name(S) in (:TimeZones, :CategoricalArrays) && return true
    false
end

function _classify(@nospecialize(T))::TypeInfo
    name = type_string(T)
    a = find_adapter(T)
    a === nothing || return TypeInfo(adapter_kind(a, T), :none, a, name, true)
    is_lazy_type(T) && return TypeInfo("lazy", :none, nothing, name, true)
    T <: Function && return TypeInfo("function", :none, nothing, name, true)
    T <: Type && return TypeInfo("function", :none, nothing, name, true)
    T === Module && return TypeInfo("module", :none, nothing, name, true)
    T <: AbstractString && return TypeInfo("string", :none, nothing, name, T === String || T <: SubString{String})
    if T <: SAFE_SCALARS || is_dates_type(T) || T <: Enum
        return TypeInfo("scalar", :none, nothing, name, true)
    end
    if T <: Number
        safe = trusted_type(T) && all(p -> !(p isa Type) || p <: SAFE_SCALARS || p <: Number && trusted_type(p), T isa DataType ? T.parameters : ())
        return TypeInfo("scalar", :none, nothing, name, safe)
    end
    is_dict_type(T) && return TypeInfo("collection", :dict, nothing, name, true)
    is_set_type(T) && return TypeInfo("collection", :set, nothing, name, true)
    T <: NamedTuple && return TypeInfo("collection", :namedtuple, nothing, name, true)
    T <: Tuple && return TypeInfo("collection", :tuple, nothing, name, true)
    T <: Pair && return TypeInfo("collection", :pair, nothing, name, true)
    T <: AbstractArray && known_array(T) && return TypeInfo("collection", :array, nothing, name, true)
    # Unknown arrays and dicts: never sized or iterated.
    (T <: AbstractArray || T <: AbstractDict || T <: AbstractSet) && return TypeInfo("other", :none, nothing, name, false)
    if T isa DataType && isstructtype(T) && fieldcount(T) > 0
        return TypeInfo("other", :struct, nothing, name, false)
    end
    TypeInfo("other", :none, nothing, name, false)
end

const TYPE_NAMES = IdDict{Any,String}()

"""The name of the type as Julia prints it, type_name_max_chars at most. Cached: the print of a type searches
modules for type aliases (`Vector{Int64}`), which costs approximately 100 µs each time."""
function type_string(@nospecialize(T))
    lock(CACHE_LOCK) do
        s = get(TYPE_NAMES, T, nothing)
        s === nothing || return s
        t = bounded_text(io -> show(io, T), CONFIG.type_name_max_chars)
        s = t === nothing ? "?" : t
        length(TYPE_NAMES) > 100_000 && empty!(TYPE_NAMES)
        TYPE_NAMES[T] = s
        s
    end
end
