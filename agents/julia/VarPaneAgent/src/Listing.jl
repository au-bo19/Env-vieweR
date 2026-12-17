# VarInfo for values, and list_variables with differences (safety rule 3: O(1) work for each variable).
# The agent makes each VarInfo again at each list and compares it with the last VarInfo that it sent. Nothing
# is cached by object identity (a cached row list hid changes of values only).

const HIDDEN_NAMES = Set{Symbol}([:ans, :err, :include, :eval, :Base, :Core, :Main, :VarPaneAgent])

is_hidden_name(s::Symbol) = s in HIDDEN_NAMES || occursin('#', String(s))

"""The VarInfo of one value. Never throws: a failure gives a minimal entry."""
function var_info(name::String, path::Vector{Any}, @nospecialize(x))::Dict{String,Any}
    v = Dict{String,Any}("name" => name, "path" => path)
    if x isa UndefField
        v["type_name"] = "#undef"
        v["kind"] = "other"
        v["summary"] = "#undef"
        v["has_children"] = false
        v["viewable"] = false
        return v
    end
    ti = try
        classify(typeof(x))
    catch
        TypeInfo("other", :none, nothing, "?", false)
    end
    v["type_name"] = ti.type_name
    try
        if ti.adapter !== nothing
            a = adapter_info(ti.adapter, x)
            v["kind"] = a["kind"]
            v["summary"] = first(String(a["summary"]), CONFIG.summary_max_chars)
            haskey(a, "shape") && (v["shape"] = a["shape"])
            if haskey(a, "size_bytes")
                v["size_bytes"] = a["size_bytes"]
                get(a, "size_is_lower_bound", false) === true && (v["size_is_lower_bound"] = true)
            end
            haskey(a, "type_name") && (v["type_name"] = a["type_name"])
            v["has_children"] = a["has_children"] === true
            v["viewable"] = a["viewable"] === true
            return v
        end
        v["kind"] = ti.kind
        v["summary"] = summarize(x)
        c = ti.container
        if c === :array
            v["shape"] = collect(Int, size(x))
        elseif c === :dict || c === :set
            v["shape"] = [length(x)]
        elseif c === :tuple || c === :namedtuple
            v["shape"] = [nfields(x)]
        end
        if x isa String
            v["size_bytes"] = sizeof(x)
        elseif isbits(x) && ti.kind == "scalar"
            v["size_bytes"] = sizeof(x)
        elseif x isa Array
            v["size_bytes"] = sizeof(x)
            v["size_is_lower_bound"] = true
        end
        v["has_children"] = has_children_of(x, ti)
        v["viewable"] = false
    catch err
        log_exception("var_info failed for $(ti.type_name)", err)
        get!(v, "kind", "other")
        v["summary"] = "<" * ti.type_name * ">"
        get!(v, "has_children", false)
        get!(v, "viewable", false)
    end
    v
end

_diff_key(v::Dict{String,Any}) = (v["type_name"], v["kind"], v["summary"], get(v, "shape", nothing), get(v, "size_bytes", nothing),
    get(v, "size_is_lower_bound", false), v["has_children"], v["viewable"])

mutable struct Listing
    gen::Int
    keys::Union{Nothing,Dict{String,Any}}
end
Listing() = Listing(-1, nothing)
reset!(l::Listing) = (l.gen = -1; l.keys = nothing; l)

"""The list result: the differences when `since` is the generation of the last snapshot sent, else the full list."""
function list!(l::Listing, items, generation::Int, since, busy::Bool)
    infos = Dict{String,Any}[]
    keys = Dict{String,Any}()
    for (name, x) in items
        v = var_info(name, Any[Dict{String,Any}("name" => name)], x)
        push!(infos, v)
        keys[name] = _diff_key(v)
    end
    result = if l.keys !== nothing && since isa Int && since == l.gen
        prev = l.keys
        changed = Any[v for v in infos if get(prev, v["name"], nothing) != keys[v["name"]]]
        removed = Any[k for k in Base.keys(prev) if !haskey(keys, k)]
        Dict{String,Any}("generation" => generation, "busy" => busy, "full" => false, "vars" => changed, "removed" => removed)
    else
        Dict{String,Any}("generation" => generation, "busy" => busy, "full" => true, "vars" => Any[infos...], "removed" => Any[])
    end
    l.gen = generation
    l.keys = keys
    result
end
