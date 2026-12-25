# Accessor paths and children (safety rules 6 and 10). Paths are lists of {name}, {key}, {index}, {attr} and
# {entry}. The agent finds their values with getfield and the lookups of the known containers. It never parses
# or evaluates them.

"""The namespace that a Service lists: a Module (Main), or a Dict for tests and the precompile workload."""
ns_names(m::Module) = names(m; all=true, imported=false)
ns_names(d::AbstractDict{Symbol}) = collect(keys(d))
ns_has(m::Module, s::Symbol) = isdefined(m, s)
ns_has(d::AbstractDict{Symbol}, s::Symbol) = haskey(d, s)
ns_get(m::Module, s::Symbol) = getglobal(m, s)
ns_get(d::AbstractDict{Symbol}, s::Symbol) = d[s]

"""A struct field that is not set (#undef), shown as a child."""
struct UndefField end

const NO_VALUE = UndefField()
const MAX_SAFE_INT = 2^53 - 1

_elem_name(elem) = elem isa AbstractDict ? first(keys(elem)) : nothing

"""
The Symbol for a name or a field from a request. No binding or field has a NUL in its name, and no name is longer than 1
KB. (Symbol() throws on a NUL. A fuzz test found this through an INTERNAL reply.) Symbol() interns names permanently, so
the function refuses names that cannot exist before Symbol() interns them.
"""
function name_symbol(s::String)
    (ncodeunits(s) > 1024 || occursin('\0', s)) && throw(not_found())
    Symbol(s)
end

"""
True when a lookup in a value of this type gives the object that it holds, the same one (===) until user code replaces
it. This is true for fields, tuples, the dicts and sets of Classify.jl, an Array, and the usual views of an Array. The
columns of a table (an adapter) and the elements of other arrays (Transpose, Arrow) can be new objects each time.
"""
holds_children(@nospecialize(T), ti::TypeInfo) =
    ti.adapter === nothing && (ti.container === :array ? stores_elements(T) : ti.container !== :none)

stores_elements(@nospecialize(T)) = T <: Array ||
    (T <: Union{SubArray,Base.ReshapedArray,PermutedDimsArray} && stores_elements(fieldtype(T, :parent)))

resolve(ns, path) = lookup(ns, path)[1]

"""(value, derived). A derived value can be a new object at each lookup (see holds_children)."""
function lookup(ns, path)
    path isa AbstractVector && !isempty(path) || throw(bad_request("path must be a non-empty list"))
    length(path) > CONFIG.path_max_depth && throw(bad_request("path is deeper than $(CONFIG.path_max_depth)"))
    head = path[1]
    (head isa AbstractDict && length(head) == 1 && haskey(head, "name") && head["name"] isa String) ||
        throw(bad_request("a path starts with {name}"))
    s = name_symbol(head["name"])
    ns_has(ns, s) || throw(not_found())
    x = ns_get(ns, s)
    derived = false
    for i in 2:length(path)
        derived |= !holds_children(typeof(x), classify(typeof(x)))
        x = step(x, path[i])
    end
    x, derived
end

"""True when a dict or a set holds this object, at any position."""
function holds(@nospecialize(c), @nospecialize(x))
    kind = classify(typeof(c)).container
    kind === :dict || kind === :set || return false
    for e in c
        (kind === :dict ? e[2] : e) === x && return true
    end
    false
end

function step(@nospecialize(x), elem)
    (elem isa AbstractDict && length(elem) == 1) || throw(bad_request("each path element has one key"))
    ti = classify(typeof(x))
    if ti.adapter !== nothing
        haskey(elem, "entry") || throw(not_found())
        return adapter_child(ti.adapter, x, elem)
    end
    c = ti.container
    if haskey(elem, "key")
        c === :dict || throw(not_found())
        k = json_to_key(x, elem["key"])
        v = get(x, k, NO_VALUE)
        v === NO_VALUE && throw(not_found())
        return v
    elseif haskey(elem, "index")
        i = elem["index"]
        i isa Int && i >= 0 || throw(bad_request("index must be a non-negative integer"))
        if c === :array
            i < length(x) || throw(not_found())
            isassigned(x, i + 1) || throw(not_found())
            return x[i + 1]
        elseif c === :tuple || c === :namedtuple
            i < nfields(x) || throw(not_found())
            return getfield(x, i + 1)
        end
        throw(not_found())
    elseif haskey(elem, "attr")
        a = elem["attr"]
        a isa String || throw(bad_request("attr must be a string"))
        (c === :struct || c === :namedtuple || c === :pair) || throw(not_found())
        s = name_symbol(a)
        hasfield(typeof(x), s) && isdefined(x, s) || throw(not_found())
        return getfield(x, s)
    elseif haskey(elem, "entry")
        n = elem["entry"]
        n isa Int && n >= 0 || throw(bad_request("entry must be a non-negative integer"))
        if c === :dict
            return nth_entry(x, n)[2]
        elseif c === :set
            return nth_entry(x, n)
        end
        throw(not_found())
    elseif haskey(elem, "name")
        throw(bad_request("{name} is only allowed first"))
    end
    throw(bad_request("unknown path element"))
end

"""The dict key that a JSON key represents (see key_elem)."""
function json_to_key(@nospecialize(d), k)
    if k isa String
        return keytype(d) === Symbol ? name_symbol(k) : k
    elseif k isa Union{Bool,Int,Nothing}
        return k
    end
    throw(bad_request("key must be a string, integer, boolean or null"))
end

"""The path element for a dict key: {key} for JSON scalars that come back exactly, else {entry: i}."""
function key_elem(@nospecialize(d), @nospecialize(k), i::Int)
    if k isa String || k isa Bool || k === nothing
        return Dict{String,Any}("key" => k)
    elseif k isa Symbol && keytype(d) === Symbol
        return Dict{String,Any}("key" => String(k))
    elseif k isa Integer && !(k isa Bool) && -MAX_SAFE_INT <= k <= MAX_SAFE_INT
        return Dict{String,Any}("key" => Int(k))
    end
    Dict{String,Any}("entry" => i)
end

"""The n-th element (from 0) in iteration order, within the time budget of the entry scan."""
function nth_entry(@nospecialize(c), n::Int)
    n < length(c) || throw(not_found())
    deadline = time_ns() + round(UInt64, CONFIG.entry_scan_budget_ms * 1e6)
    i = 0
    for e in c
        i == n && return e
        i += 1
        (i & 0xffff) == 0 && time_ns() > deadline && throw(ProtoError("TOO_SLOW", "Finding that entry takes too long.",
            Dict{String,Any}("estimated_ms" => round(Int, CONFIG.entry_scan_budget_ms * n / i))))
    end
    throw(not_found())
end

"""A short display text for a dict key or a set element."""
key_text(@nospecialize(k)) = summarize(k; limit=60, top=false)

"""The children of a value: (display name, path element, value) items and the total (or nothing)."""
function children_of(@nospecialize(x), off::Int, lim::Int)
    items = Tuple{String,Dict{String,Any},Any}[]
    ti = classify(typeof(x))
    ti.adapter === nothing || return adapter_children(ti.adapter, x, off, lim)
    c = ti.container
    if c === :dict
        total = length(x)
        _scan(x, off, lim) do i, kv
            k, v = kv
            push!(items, (key_text(k), key_elem(x, k, i), v))
        end
        return items, total
    elseif c === :set
        _scan(x, off, lim) do i, v
            push!(items, (key_text(v), Dict{String,Any}("entry" => i), v))
        end
        return items, length(x)
    elseif c === :array
        n = length(x)
        for i in (off + 1):min(n, off + lim)
            v = isassigned(x, i) ? x[i] : NO_VALUE
            push!(items, ("[$i]", Dict{String,Any}("index" => i - 1), v))
        end
        return items, n
    elseif c === :tuple
        n = nfields(x)
        for i in (off + 1):min(n, off + lim)
            push!(items, ("[$i]", Dict{String,Any}("index" => i - 1), getfield(x, i)))
        end
        return items, n
    elseif c === :namedtuple || c === :pair || c === :struct
        T = typeof(x)
        n = fieldcount(T)
        for i in (off + 1):min(n, off + lim)
            f = fieldname(T, i)
            v = isdefined(x, i) ? getfield(x, i) : NO_VALUE
            push!(items, (".$f", Dict{String,Any}("attr" => String(f)), v))
        end
        return items, n
    end
    items, 0
end

"""Calls f(i, element) for the elements off … off+lim-1 in iteration order, within the entry-scan budget."""
function _scan(f, @nospecialize(c), off::Int, lim::Int)
    deadline = time_ns() + round(UInt64, CONFIG.entry_scan_budget_ms * 1e6)
    i = 0
    for e in c
        i >= off + lim && break
        i >= off && f(i, e)
        i += 1
        (i & 0xffff) == 0 && time_ns() > deadline && throw(ProtoError("TOO_SLOW", "Listing these children takes too long.",
            Dict{String,Any}("estimated_ms" => round(Int, CONFIG.entry_scan_budget_ms * (off + lim) / i))))
    end
    nothing
end

"""True when a value has children, in O(1)."""
function has_children_of(@nospecialize(x), ti::TypeInfo)
    c = ti.container
    c === :dict || c === :set || c === :array ? length(x) > 0 :
    c === :tuple || c === :namedtuple || c === :pair ? nfields(x) > 0 :
    c === :struct ? fieldcount(typeof(x)) > 0 : false
end
