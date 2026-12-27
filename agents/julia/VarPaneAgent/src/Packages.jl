# The packages that the agent knows, found at run time in Base.loaded_modules (safety rule 11: the agent never
# imports or loads a package). Only the REPL thread reads Base.loaded_modules. This is the same thread that
# loads packages, so the dict cannot change during the read.

const UUID = Base.UUID
const PkgId = Base.PkgId

const PKG_DATAFRAMES = PkgId(UUID("a93c6f00-e57d-5684-b7b6-d8193f3e46c0"), "DataFrames")
const PKG_TABLES = PkgId(UUID("bd369af6-aec1-5ad0-b16a-f7cc5008161c"), "Tables")
const PKG_DATAAPI = PkgId(UUID("9a962f9c-6df0-11e9-0e5d-c546b8b5ee8a"), "DataAPI")
const PKG_CATEGORICAL = PkgId(UUID("324d7699-5711-5eae-9e2f-1d82baa6b597"), "CategoricalArrays")
const PKG_POOLED = PkgId(UUID("2dfb63ee-cc39-5dd5-95bd-886bf059d720"), "PooledArrays")
const PKG_ARROW = PkgId(UUID("69666777-d1a9-59fb-9406-91d4454c9d45"), "Arrow")
const PKG_TIMEZONES = PkgId(UUID("f269a46b-ccf7-5d73-abea-4c690281aa53"), "TimeZones")
const PKG_DATES = PkgId(UUID("ade2ca70-3891-5945-98fb-dc099432e06a"), "Dates")
const PKG_ORDERED = PkgId(UUID("bac558e1-5e72-5ebc-8fee-abe8a469f55d"), "OrderedCollections")
const PKG_VSCODESERVER = PkgId(UUID("9f5989ce-84fe-42d4-91ec-6a7a8d53ed0f"), "VSCodeServer")
# Found only at run time (never `using`): the hooks of the kernel agent.
const PKG_IJULIA = PkgId(UUID("7073ff75-c697-5162-941a-fcdaad2a7d2a"), "IJulia")

const KNOWN_PKGS = [PKG_DATAFRAMES, PKG_TABLES, PKG_DATAAPI, PKG_CATEGORICAL, PKG_POOLED, PKG_ARROW, PKG_TIMEZONES,
    PKG_DATES, PKG_ORDERED, PKG_VSCODESERVER]

"""
The known packages that are loaded, as a snapshot: Base.loaded_modules is a Dict that package loading
changes, so only the REPL thread reads it (refresh_loaded!). Other threads (the warm-up) read the snapshot.
"""
const LOADED = Ref{Dict{PkgId,Module}}(Dict{PkgId,Module}())
const LOADED_COUNT = Ref(-1)

"""Reads Base.loaded_modules again when its size changed. Only on the REPL thread."""
function refresh_loaded!()
    n = length(Base.loaded_modules)
    n == LOADED_COUNT[] && return false
    d = Dict{PkgId,Module}()
    for id in KNOWN_PKGS
        m = get(Base.loaded_modules, id, nothing)
        m === nothing || (d[id] = m)
    end
    LOADED[] = d
    LOADED_COUNT[] = n
    true
end

"""The loaded module for `id`, or nothing (from the snapshot). Never loads anything."""
loaded(id::PkgId)::Union{Nothing,Module} = get(LOADED[], id, nothing)

"""A global of a loaded package, or nothing."""
function pkg_global(id::PkgId, name::Symbol)
    m = loaded(id)
    m === nothing && return nothing
    isdefined(m, name) ? getglobal(m, name) : nothing
end

"""The root modules whose array, number and string types are trusted: their size, getindex and length are
library code, not user code."""
const TRUSTED_ROOTS = Set{Symbol}([
    :Base, :Core, :LinearAlgebra, :SparseArrays, :Random, :Dates, :Statistics,
    :CategoricalArrays, :PooledArrays, :Arrow, :DataStrings, :SentinelArrays, :DataFrames, :InlineStrings,
    :WeakRefStrings, :TimeZones, :OrderedCollections, :DataStructures, :FixedPointNumbers,
])

root_name(m::Module) = nameof(Base.moduleroot(m))
root_name(@nospecialize(T::Type)) = T isa DataType ? root_name(parentmodule(T)) : :Unknown
trusted_type(@nospecialize(T::Type)) = root_name(T) in TRUSTED_ROOTS

"""The number of loaded modules: the agent checks adapters and type caches again when it changes."""
loaded_count() = length(Base.loaded_modules)
