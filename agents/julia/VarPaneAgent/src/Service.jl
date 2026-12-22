# The request handlers. No I/O and no tasks here: Agent.jl calls `handle` on the worker task (through
# invokelatest, so that package methods defined after the agent loaded are visible), and tests call it
# directly. Each handler returns (result, payload parts or nothing) or throws ProtoError.

mutable struct Service
    ns::Any                 # Main, or a Dict{Symbol,Any}
    hidden::Any             # (name::Symbol, value) -> Bool
    listing::Listing
    views::Views
    generation::Int
    # The reply channel of the current request (Agent.jl sets it), the busy flag of the session for jobs, the
    # function that runs code on the worker while the session is idle (snapshots for search), and the jobs in progress by request ID.
    ctx::ReqCtx
    busy::Any
    on_worker::Any
    inflight::Dict{Int,Job}
    ilock::ReentrantLock
    is_cancelled::Any       # (request ID) -> Bool: a cancel came for it (Agent.jl sets it)
end

Service(ns=Main; hidden=(s, x) -> false) = Service(ns, hidden, Listing(), Views(), 0, ReqCtx(), () -> false, f -> f(),
    Dict{Int,Job}(), ReentrantLock(), rid -> false)

"""A new connection: no baseline for differences, no views."""
function reset!(s::Service)
    reset!(s.listing)
    empty!(s.views)
    # Profiles and size estimates belong to no view. The new connection can use their request IDs again.
    jobs = lock(s.ilock) do
        js = collect(values(s.inflight))
        empty!(s.inflight)
        js
    end
    foreach(j -> cancel!(j, "The connection closed."), jobs)
    s
end

function service_items(s::Service)
    out = Tuple{String,Any}[]
    ns = s.ns
    for sym in ns_names(ns)
        is_hidden_name(sym) && continue
        ns_has(ns, sym) || continue
        x = ns_get(ns, sym)
        s.hidden(sym, x) && continue
        x isa Module && (x === Base || x === Core || x === Main) && continue
        push!(out, (String(sym), x))
    end
    sort!(out; by=first)
    out
end

service_resolve(s::Service, path) = resolve(s.ns, path)

stale_views!(s::Service) = check_all!(s.views, p -> service_resolve(s, p), s.generation)

function handle(s::Service, method, p; refresh::Bool=true)
    p isa Dict{String,Any} || throw(bad_request("params must be an object"))
    method isa String || throw(unsupported("Unknown method."))
    refresh && refresh_type_cache!()  # only on the REPL thread. The warm-up task gives refresh=false
    if method == "list_variables"
        return m_list_variables(s, p)
    elseif method == "get_children"
        return m_get_children(s, p)
    elseif method == "get_value_preview"
        return m_get_value_preview(s, p)
    elseif method == "open_view"
        return m_open_view(s, p)
    elseif method == "get_page"
        return m_get_page(s, p)
    elseif method == "get_cell"
        r = get_cell(get_view(s.views, p), p, s.ctx)
        return r === DEFERRED ? (DEFERRED, nothing) : (r, nothing)
    elseif method == "close_view"
        close_view!(s.views, p)
        return Dict{String,Any}(), nothing
    elseif method == "cancel"
        i = get(p, "id", nothing)
        (i isa Int && i >= 1) || throw(bad_request("id must be a positive integer"))
        service_cancel!(s, i)
        return Dict{String,Any}(), nothing
    elseif method == "set_sort"
        return m_set_sort(s, p)
    elseif method == "set_filter"
        return m_set_filter(s, p)
    elseif method == "column_profile"
        return m_column_profile(s, p)
    elseif method == "estimate_size"
        return m_estimate_size(s, p)
    end
    throw(unsupported("Unknown method $(brief(method; quoted=false))."))
end

function m_list_variables(s::Service, p::Dict{String,Any}; busy::Bool=false)
    since = get(p, "since_generation", nothing)
    since === nothing || (since isa Int && since >= 0) || throw(bad_request("since_generation must be a non-negative integer"))
    list!(s.listing, service_items(s), s.generation, since, busy), nothing
end

function m_get_children(s::Service, p::Dict{String,Any})
    off, lim = get(p, "offset", nothing), get(p, "limit", nothing)
    (off isa Int && off >= 0) || throw(bad_request("offset must be a non-negative integer"))
    (lim isa Int && 0 <= lim <= CONFIG.max_children) || throw(bad_request("limit must be an integer from 0 to $(CONFIG.max_children)"))
    path = get(p, "path", nothing)
    x = service_resolve(s, path)
    kids, total = children_of(x, off, lim)
    items = Any[var_info(name, Any[path..., elem], val) for (name, elem, val) in kids]
    Dict{String,Any}("items" => items, "total" => total), nothing
end

function m_get_value_preview(s::Service, p::Dict{String,Any})
    mc = get(p, "max_chars", nothing)
    (mc isa Int && mc >= 1) || throw(bad_request("max_chars must be a positive integer"))
    mc = min(mc, CONFIG.preview_max_chars)
    x = service_resolve(s, get(p, "path", nothing))
    ti = classify(typeof(x))
    text = if x isa Union{String,SubString{String}}
        first(x, mc + 1)
    elseif ti.safe || ti.kind == "lazy"
        summarize(x; limit=mc + 1)
    else
        t = user_show(x, mc + 1)   # refer to user_show in Config.jl
        t !== nothing ? t : ti.container === :struct ? structural_preview(x, mc + 1) : "<" * ti.type_name * ">"
    end
    truncated = length(text) > mc
    Dict{String,Any}("text" => first(text, mc), "truncated" => truncated), nothing
end

function m_open_view(s::Service, p::Dict{String,Any})
    path = get(p, "path", nothing)
    x, derived = lookup(s.ns, path)
    ti = classify(typeof(x))
    a = ti.adapter
    if a === nothing || adapter_info(a, x)["viewable"] !== true
        throw(unsupported("A $(ti.type_name) cannot be shown as a table."))
    end
    open_view!(s.views, Any[path...], x, a, derived), nothing
end

function m_get_page(s::Service, p::Dict{String,Any})
    v = get_view(s.views, p)
    v.checked_gen != s.generation && check_view!(v, q -> service_resolve(s, q), s.generation; notify=false)
    r = get_page(v, p, s.ctx)
    r === DEFERRED ? (DEFERRED, nothing) : r
end

# ---- sorts, filters and the warm-up ------------------------------------------------------------

"""
The warm-up and the precompile workload: one request on the own objects of the agent. It waits (with sleep,
which also lets a cooperative job run) for a deferred reply. Returns the result, or nothing.
"""
function handle_wait(s::Service, method::String, p::Dict{String,Any}; timeout::Float64=30.0, refresh::Bool=true)
    ctx = ReqCtx(0)
    s.ctx = ctx
    r, _ = handle(s, method, p; refresh)
    r === DEFERRED || return r
    t0 = time()
    while isempty(ctx.replies) && time() - t0 < timeout
        sleep(0.001)
    end
    isempty(ctx.replies) ? nothing : ctx.replies[1][1]
end

"""The name of a request and the logical type of its first column, for the log of the warm-up ("set_sort string")."""
function piece_label(method::String, p::Dict{String,Any}, columns::Vector{Any})
    c = get(p, "col", nothing)
    for k in ("keys", "filters")
        c === nothing || break
        xs = get(p, k, Any[])
        isempty(xs) || (c = get(xs[1], "col", nothing))
    end
    lt = c isa Int && 0 <= c < length(columns) ? get(columns[c+1], "logical_type", "") : ""
    haskey(p, "search") && (lt = "search")
    isempty(lt) ? method : string(method, " ", lt)
end

"""
Sorts, filters, searches and profiles each column of view `vid` (the warm-up and the workload).
`between(label)` runs before each request (the pause of the warm-up, Warmup.jl).
"""
function exercise_engine(s::Service, vid::String, columns::Vector{Any}; refresh::Bool=true, between=_ -> nothing)
    w(m, p) = (between(piece_label(m, p, columns)); handle_wait(s, m, merge(Dict{String,Any}("view_id" => vid), p); refresh))
    for (c0, info) in enumerate(columns)
        c = c0 - 1
        get(info, "sortable", false) === true || continue
        lt = get(info, "logical_type", "")
        # sorted without a filter, then filtered, then sorted with the mask of the filter. The filter is cleared
        # again, so that the next column also sorts without one (a different specialization)
        w("set_sort", Dict{String,Any}("keys" => Any[Dict{String,Any}("col" => c, "desc" => false, "nulls_last" => true)]))
        f = lt in RANGE_TYPES ? Dict{String,Any}("col" => c, "op" => "range", "min" => 0) :
            lt in ("string", "categorical") ? Dict{String,Any}("col" => c, "op" => "contains", "text" => "a") :
            Dict{String,Any}("col" => c, "op" => "not_missing")
        w("set_filter", Dict{String,Any}("filters" => Any[f]))
        w("set_sort", Dict{String,Any}("keys" => Any[Dict{String,Any}("col" => c, "desc" => true, "nulls_last" => false)]))
        w("set_filter", Dict{String,Any}("filters" => Any[]))
        w("column_profile", Dict{String,Any}("col" => c, "kind" => lt in RANGE_TYPES ? "range" : lt in ("string", "categorical", "bool") ? "levels" : "range"))
    end
    length(columns) >= 2 && w("set_sort", Dict{String,Any}("keys" => Any[Dict{String,Any}("col" => 1, "desc" => false, "nulls_last" => true),
        Dict{String,Any}("col" => 0, "desc" => true, "nulls_last" => true)]))
    w("set_filter", Dict{String,Any}("filters" => Any[], "search" => Dict{String,Any}("text" => "1")))
    w("set_filter", Dict{String,Any}("filters" => Any[], "search" => Dict{String,Any}("text" => "a")))
    w("get_page", Dict{String,Any}("row_start" => 0, "row_count" => 2, "columns" => Any[0:length(columns)-1...], "dicts_known" => Dict{String,Any}()))
    w("set_filter", Dict{String,Any}("filters" => Any[]))
    w("set_sort", Dict{String,Any}("keys" => Any[]))
    nothing
end

"""Cancels a job, or a request that waits for a job (from any thread). True when something was cancelled."""
function service_cancel!(s::Service, rid::Int)
    j = lock(() -> get(s.inflight, rid, nothing), s.ilock)
    if j !== nothing
        cancel!(j)
        return true
    end
    for v in collect(values(s.views.views))
        jj = @atomic v.job
        jj === nothing && continue
        hit = lock(jj.plock) do
            k = findfirst(e -> e[1].rid == rid, jj.waiting)
            k === nothing ? nothing : (e = jj.waiting[k]; deleteat!(jj.waiting, k); e)
        end
        if hit !== nothing
            hit[1].reply(; error=cancelled_error())
            return true
        end
    end
    false
end

"""Registers the job of the current request, before the job starts."""
function track!(s::Service, j::Job)
    rid = s.ctx.rid
    lock(() -> (s.inflight[rid] = j), s.ilock)
    on_finish!(j, () -> lock(() -> (get(s.inflight, rid, nothing) === j && delete!(s.inflight, rid)), s.ilock))
    # A cancel that came while the handler prepared the job did not find it. The reader adds the ID first and
    # then looks for the job, so one of the two sees the other.
    s.is_cancelled(rid) && cancel!(j)
    nothing
end

function view_and_obj(s::Service, p::Dict{String,Any})
    v = get_view(s.views, p)
    v.checked_gen != s.generation && check_view!(v, q -> service_resolve(s, q), s.generation; notify=false)
    v, live(v)
end

function m_set_sort(s::Service, p::Dict{String,Any})
    v, obj = view_and_obj(s, p)
    keys = parse_keys(src_columns(v.source), get(p, "keys", nothing))
    start_sort!(v, obj, keys, get(p, "keys", nothing), s.ctx, s.busy, s.on_worker, j -> track!(s, j))
    DEFERRED, nothing
end

function m_set_filter(s::Service, p::Dict{String,Any})
    v, obj = view_and_obj(s, p)
    filters, search = get(p, "filters", nothing), get(p, "search", nothing)
    check_filters(src_columns(v.source), filters, search)
    start_filter!(v, obj, Any[filters...], search, s.ctx, s.busy, s.on_worker, j -> track!(s, j))
    DEFERRED, nothing
end

function m_column_profile(s::Service, p::Dict{String,Any})
    v, obj = view_and_obj(s, p)
    c, kind = get(p, "col", nothing), get(p, "kind", nothing)
    (c isa Int && 0 <= c < length(src_columns(v.source))) || throw(bad_request("col out of range"))
    kind in ("range", "levels") || throw(bad_request("kind must be \"range\" or \"levels\""))
    # A command of the user can change values in place: a profile is used again only before the next command
    hit = lock(() -> get(v.profiles, (c, kind, v.checked_gen), nothing), v.vlock)
    hit === nothing || return hit, nothing
    start_profile!(v, obj, c, kind, s.ctx, s.busy, j -> track!(s, j))
    DEFERRED, nothing
end

"""estimate_size: the deep size, walked on the worker in slices (it reads user objects, so never on a
different thread), with a yield between slices. Arrays of bits types by sizeof, strings by their sizes."""
function m_estimate_size(s::Service, p::Dict{String,Any})
    x = service_resolve(s, get(p, "path", nothing))
    ctx = s.ctx
    j = Job(:estimate_size; busy=s.busy, send_progress=ctx.progress, coop=true)
    track!(s, j)
    run_job!(j, j -> deep_size(j, x), (r, e) -> begin
        if e === nothing && !j.cancelled[]
            ctx.reply(; result=Dict{String,Any}("bytes" => r[1], "is_lower_bound" => r[2]))
        elseif e === nothing || e isa Cancelled
            ctx.reply(; error=cancelled_error())
        else
            log_exception("estimate_size failed", e)
            ctx.reply(; error=ProtoError("INTERNAL", "The agent failed: $(nameof(typeof(e))).", nothing))
        end
    end)
    DEFERRED, nothing
end

function deep_size(j::Job, @nospecialize(x))
    if x isa AbstractArray && isbitstype(eltype(x)) && x isa Array
        return sizeof(x), false
    elseif x isa Array && (eltype(x) <: Union{Missing,AbstractString})
        total = sizeof(x)
        for (k, y) in enumerate(x)
            k % 65536 == 0 && check(j)
            y isa String && (total += sizeof(y) + 8)
        end
        return total, false
    end
    df = loaded(PKG_DATAFRAMES)
    if df !== nothing && x isa getglobal(df, :AbstractDataFrame)
        total = 0
        lower = false
        for c in 1:Base.invokelatest(getglobal(df, :ncol), x)
            b, l = deep_size(j, x[!, c])
            total += b
            lower |= l
        end
        return total, lower
    end
    check(j)
    Base.summarysize(x), true
end
