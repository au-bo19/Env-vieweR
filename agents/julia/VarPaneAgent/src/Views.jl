# Open table views: get_page, get_cell, close_view, and the stale state (view_stale).
#
# The view holds a mutable value (DataFrame, Vector) of a variable or of a container through a WeakRef, so that
# Julia can free a frame that the user deletes or gives a new value, also while its tab is open. The view holds
# immutable and derived values through a strong reference. The Source also holds no reference to the table.
#
# The stale state (checked at idle events, and before the first page of each generation):
# - the object was collected                   -> "removed", requests get STALE;
# - the same object, a new shape or new element types -> "shape_changed", requests get STALE;
# - the path now gives a different object      -> "data_changed". Pages continue to come from the old object.
# Julia frees objects at the GC, not at a new binding: `df = nothing` first gives data_changed, then removed after a GC.
# For a table in a container (d["train"], obj.df) the path tells more than the old object: "data_changed" when it
# gives a different table, also if the old one was collected, and "removed" when it gives no table.
# A derived value (a column of a table, lookup in Paths.jl) can be a new object at each lookup: only its shape is
# compared.
#
# A view also has a sort and a filter. Its ViewState holds the visible rows (idx, else perm, else all rows). One
# atomic assignment replaces it, so that a page always reads a consistent state. While a sort job shows its first
# screen, the pages of the first rows come from it at the provisional version, and the pages after it wait for the job.
# A command can change values in place. The filter then runs again in the next sort, not after each command.
#
# new_version! gives each version at the moment when the rows change, so versions never go down. A newer job
# reverts the first screen of the job that it replaces when it starts (begin_job!). The old job can end much later,
# and then it changes nothing.

"""The content of a view: its sort and filter, and the visible rows."""
struct ViewState
    version::Int
    nrows::Int
    keys::Vector{Any}
    perm::Union{Nothing,Vector{Int32}}
    filters::Vector{Any}
    search::Any                         # Dict or nothing
    mask::Union{Nothing,BitVector}
    count::Int
    idx::Union{Nothing,Vector{Int32}}
    mask_gen::Int                       # the generation (the commands of the user) of the values that made the mask
end
ViewState(version::Int, nrows::Int) = ViewState(version, nrows, Any[], nothing, Any[], nothing, nothing, nrows, nothing, -1)
state_rows(st::ViewState) = st.idx !== nothing ? st.idx : st.perm
state_nvisible(st::ViewState) = st.idx !== nothing ? length(st.idx) : st.nrows
"""The same content at a different version."""
at_version(st::ViewState, version::Int) = ViewState(version, st.nrows, st.keys, st.perm, st.filters, st.search, st.mask, st.count, st.idx, st.mask_gen)

mutable struct View
    id::String
    path::Vector{Any}
    ref::Any            # WeakRef, or a RefValue{Any} (strong)
    derived::Bool       # can be a new object at each lookup: compared only by shape key
    source::Source
    fp::Any
    stale::Union{Nothing,String}
    notified::Union{Nothing,String}
    checked_gen::Int
    vlock::ReentrantLock   # guards last_version, changes of state and job, the first screen of the job, and profiles
    last_version::Int
    @atomic state::ViewState
    @atomic job::Union{Nothing,Job}
    refused::Union{Nothing,Tuple{String,Float64}}   # TOO_SLOW, then the same request confirms
    profiles::Dict{Any,Any}   # (column, kind, generation) => result (with vlock held)
end

function View(id::String, path::Vector{Any}, @nospecialize(x), source::Source, derived::Bool)
    ref = !derived && ismutable(x) ? WeakRef(x) : Ref{Any}(x)
    fp = derived ? src_shape_key(source, x) : src_fingerprint(source, x)
    View(id, path, ref, derived, source, fp, nothing, nothing, -1, ReentrantLock(), 1, ViewState(1, src_nrows(source)), nothing, nothing, Dict{Any,Any}())
end

view_version(v::View) = (@atomic v.state).version

"""The next view_version (with vlock held). Versions are never used again and never go down."""
new_version!(v::View) = (v.last_version += 1)

view_obj(v::View) = v.ref isa WeakRef ? v.ref.value : v.ref[]

mutable struct Views
    views::Dict{String,View}
    next::Int
end
Views() = Views(Dict{String,View}(), 1)
function Base.empty!(vs::Views)
    for v in values(vs.views)
        j = @atomic v.job
        j === nothing || cancel!(j, "The connection closed.")
    end
    empty!(vs.views)
    vs
end

function open_view!(vs::Views, path::Vector{Any}, @nospecialize(x), a::Adapter, derived::Bool)
    source = adapter_open(a, x)
    id = "v$(vs.next)"
    vs.next += 1
    v = View(id, path, x, source, derived)
    vs.views[id] = v
    Dict{String,Any}("view_id" => id, "view_version" => view_version(v), "nrows" => src_nrows(source),
        "ncols" => length(src_columns(source)), "columns" => src_columns(source))
end

function get_view(vs::Views, p::Dict{String,Any})
    id = get(p, "view_id", nothing)
    id isa String || throw(bad_request("view_id must be a string"))
    v = get(vs.views, id, nothing)
    v === nothing && throw(not_found("No view $(brief(id; quoted=false))."))
    v
end

function close_view!(vs::Views, p::Dict{String,Any})
    v = get_view(vs, p)
    j = @atomic v.job
    j === nothing || cancel!(j, "The view was closed.")
    delete!(vs.views, v.id)
    nothing
end

# ---- staleness ------------------------------------------------------------------------------

"""
Checks one view again. Returns a new reason to send in view_stale, or nothing. Requests check with
notify=false: they send no event, so the reason stays new for the check at the idle event, which sends it. (A
request that found the table freed used it before, and no view_stale came.)
"""
function check_view!(v::View, resolve_path, generation::Int; notify::Bool=true)
    v.checked_gen = generation
    reason = nothing
    if v.derived
        cur = try
            resolve_path(v.path)
        catch
            NO_VALUE
        end
        if cur === NO_VALUE
            reason = "removed"
            v.stale = reason
        else
            fp = try
                src_shape_key(v.source, cur)
            catch
                nothing
            end
            fp != v.fp && (v.stale = reason = "shape_changed")
        end
    elseif length(v.path) > 1
        reason = check_entry!(v, view_obj(v), resolve_path)
    else
        obj = view_obj(v)
        if obj === nothing
            v.stale = reason = "removed"
        else
            fp = try
                src_fingerprint(v.source, obj)
            catch
                nothing
            end
            if fp != v.fp
                v.stale = reason = "shape_changed"
            else
                cur = try
                    resolve_path(v.path)
                catch
                    NO_VALUE
                end
                cur !== obj && (reason = "data_changed")
            end
        end
    end
    if reason !== nothing && reason != v.notified
        notify && (v.notified = reason)
        return reason
    end
    nothing
end

"""The reason for a table in a container."""
function check_entry!(v::View, @nospecialize(obj), resolve_path)
    if obj !== nothing && changed(v, obj)
        return v.stale = "shape_changed"
    end
    cur = try
        resolve_path(v.path)
    catch err
        # TOO_SLOW: the lookup did not get to the entry, which tells nothing about the table
        obj !== nothing && err isa ProtoError && err.code != "NOT_FOUND" && return nothing
        NO_VALUE
    end
    obj !== nothing && cur === obj && return nothing
    table = classify(typeof(cur)).adapter !== nothing
    if obj === nothing
        v.stale = table ? "replaced" : "removed"
    elseif haskey(v.path[end], "entry")
        # The path has the position of the entry. A delete before it moves the table, but does not change it.
        moved = try
            holds(resolve_path(v.path[1:end-1]), obj)
        catch
            false
        end
        moved && return nothing
    end
    table ? "data_changed" : "removed"
end

function check_all!(vs::Views, resolve_path, generation::Int)
    out = Tuple{String,String}[]
    for v in collect(values(vs.views))
        r = try
            check_view!(v, resolve_path, generation)
        catch err
            log_exception("staleness check of $(v.id) failed", err)
            nothing
        end
        r === nothing || push!(out, (v.id, r))
    end
    out
end

function changed(v::View, @nospecialize(obj))
    fp = try
        v.derived ? src_shape_key(v.source, obj) : src_fingerprint(v.source, obj)
    catch
        return true
    end
    fp != v.fp
end

function live(v::View)
    if v.stale !== nothing
        throw(stale_error(v.stale == "removed" ? "The variable was removed." :
                          v.stale == "replaced" ? "The table was replaced; reopen it." : "The table changed shape; reopen it."))
    end
    obj = view_obj(v)
    if obj === nothing
        v.stale = "removed"
        throw(stale_error("The variable was removed."))
    end
    obj
end

# ---- requests ---------------------------------------------------------------------------------

# Integers in headers stay below 2^53 (protocol/README.md): a row_start of 2^53 was sent back in the page
# header, which then broke the schema (found by a fuzz test).
_int(x, what::String; lo::Int=0, hi::Int=MAX_SAFE_INT) = (x isa Int && lo <= x <= hi) ? x : throw(bad_request(what))

"""
(rows, version, nvisible) for a request, or DEFERRED when it waits for a sort job after its first screen
(`within(first)` tells if the first screen covers it. `answer` makes the reply later).
"""
function view_rows(v::View, within, ctx, answer)
    Base.@lock v.vlock begin
        j = @atomic v.job
        st = @atomic v.state
        if j !== nothing && j.first !== nothing
            first = j.first::Vector{Int32}
            (within(first) || length(first) >= j.first_nvisible) && return first, j.first_version, j.first_nvisible
            if ctx !== nothing
                lock(() -> push!(j.waiting, (ctx, answer)), j.plock)
                return DEFERRED
            end
        end
        return state_rows(st), st.version, state_nvisible(st)
    end
end

function get_page(v::View, p::Dict{String,Any}, ctx=nothing)
    start = _int(get(p, "row_start", nothing), "row_start must be a non-negative integer")
    count = _int(get(p, "row_count", nothing), "row_count must be an integer from 0 to $(CONFIG.page_max_rows)"; hi=CONFIG.page_max_rows)
    cols = get(p, "columns", nothing)
    ncols = length(src_columns(v.source))
    (cols isa AbstractVector && all(c -> c isa Int && 0 <= c < ncols, cols)) || throw(bad_request("columns must be valid column indices"))
    dk = get(p, "dicts_known", nothing)
    dk === nothing && (dk = Dict{String,Any}())
    dk isa Dict{String,Any} || throw(bad_request("dicts_known must be an object"))
    r = view_rows(v, first -> start + count <= length(first), ctx, () -> get_page(v, p, nothing))
    r === DEFERRED && return DEFERRED
    rows, version, nvisible = r
    obj = live(v)
    avail = rows === nothing ? nvisible : min(nvisible, length(rows))
    n = max(0, min(count, avail - start))
    ids = rows === nothing || n == 0 ? nothing : rows[start+1:start+n]
    w = n > 0 ? _write_page(v, obj, cols, start, n, dk, ids) : PageWriter(0)
    n == 0 && for c in cols
        empty_column!(w, c)
    end
    header = Dict{String,Any}("view_id" => v.id, "view_version" => version, "row_start" => start,
        "row_count" => n, "nrows_visible" => nvisible, "columns" => w.columns)
    if rows !== nothing
        ref, buf = alloc!(w, 4 * n)
        n > 0 && GC.@preserve buf ids unsafe_copyto!(Ptr{Int32}(pointer(buf)), pointer(Int32[r - 1 for r in ids]), n)
        header["row_ids"] = Dict{String,Any}("encoding" => "i32", "values" => ref)
    end
    header, w.parts
end

"""
Writes the page. A user thread can change the table during the read: then the reply is STALE, not INTERNAL.
After a failure with an unchanged fingerprint, the function tries one more time (the table can have changed and
changed back, for example shorter and then longer again). A BoundsError that stays means that the data is
shorter than the view knows, which is also STALE.
"""
function _write_page(v::View, @nospecialize(obj), cols, start::Int, n::Int, dk::Dict{String,Any}, ids=nothing)
    for attempt in 1:2
        w = PageWriter(n)
        try
            for c in cols
                ids === nothing ? src_write!(v.source, obj, w, c, start, dk) : src_write_rows!(v.source, obj, w, c, ids, dk)
            end
            return w
        catch err
            err isa ProtoError && rethrow()
            if changed(v, obj) || (attempt == 2 && err isa BoundsError)
                v.stale = "shape_changed"
                throw(stale_error("The table changed while it was being read; reopen it."))
            end
            attempt == 2 && rethrow()
            log_info("a page of $(v.id) failed ($(typeof(err))) with an unchanged table; retrying once")
        end
    end
    error("unreachable")
end

function get_cell(v::View, p::Dict{String,Any}, ctx=nothing)
    row = _int(get(p, "row", nothing), "row must be a non-negative integer")
    col = _int(get(p, "col", nothing), "col out of range"; hi=length(src_columns(v.source)) - 1)
    mb = _int(get(p, "max_bytes", nothing), "max_bytes must be a positive integer"; lo=1)
    r = view_rows(v, first -> row < length(first), ctx, () -> (get_cell(v, p, nothing), nothing))
    r === DEFERRED && return DEFERRED
    rows, _, nvisible = r
    row < nvisible || throw(bad_request("row out of range"))
    obj = live(v)
    text = src_cell(v.source, obj, rows === nothing ? row : Int(rows[row+1]) - 1, col)
    text === nothing && (text = "missing")
    limit = min(mb, CONFIG.get_cell_max_bytes)
    ncodeunits(text) <= limit && return Dict{String,Any}("text" => text, "truncated" => false)
    k = cut_utf8(codeunits(text), limit)
    Dict{String,Any}("text" => String(codeunits(text)[1:k]), "truncated" => true)
end

# ---------------------------------------------------------------------------------------------------
# set_sort, set_filter and column_profile as jobs
# ---------------------------------------------------------------------------------------------------

"""Validates the sort keys: [(col0, desc, nulls_last)]."""
function parse_keys(columns::Vector{Any}, keys)
    keys isa AbstractVector || throw(bad_request("keys must be an array"))
    out = Tuple{Int,Bool,Bool}[]
    seen = Set{Int}()
    for k in keys
        k isa Dict || throw(bad_request("each sort key must be an object"))
        c = get(k, "col", nothing)
        (c isa Int && 0 <= c < length(columns)) || throw(bad_request("no column $(brief(c))"))
        d, nl = get(k, "desc", nothing), get(k, "nulls_last", nothing)
        (d isa Bool && nl isa Bool) || throw(bad_request("desc and nulls_last must be booleans"))
        c in seen && throw(bad_request("column $(brief(c)) is a sort key twice"))
        push!(seen, c)
        get(columns[c+1], "sortable", false) === true || throw(unsortable_error(columns[c+1]))
        push!(out, (c, d, nl))
    end
    out
end

"""Validates a filter set against the columns (as the reference engine does)."""
function check_filters(columns::Vector{Any}, filters, search)
    filters isa AbstractVector || throw(bad_request("filters must be an array"))
    (search === nothing || (search isa Dict && get(search, "text", nothing) isa String)) || throw(bad_request("search.text must be a string"))
    for f in filters
        f isa Dict || throw(bad_request("each filter must be an object"))
        c = get(f, "col", nothing)
        (c isa Int && 0 <= c < length(columns)) || throw(bad_request("no column $(brief(c))"))
        info = columns[c+1]
        lt = get(info, "logical_type", "object")
        get(info, "filterable", false) === true || throw(ProtoError("UNSUPPORTED", "This column can't be filtered: $(get(info, "name", "?")) holds mixed values."))
        op = get(f, "op", nothing)
        wrong = bad_request("a $(brief(op; quoted=false)) filter does not apply to $(get(info, "name", "?")) ($lt)")
        if op == "range"
            lt in RANGE_TYPES || throw(wrong)
            for b in ("min", "max")
                x = get(f, b, nothing)
                x === nothing || parse_number(x) !== nothing || throw(bad_request("range bounds must be numbers or decimal strings"))
            end
        elseif op == "in"
            get(f, "values", nothing) isa AbstractVector || throw(bad_request("values must be an array"))
            (lt in RANGE_TYPES || lt in ("string", "categorical", "bool")) || throw(wrong)
        elseif op in ("contains", "starts_with", "equals", "regex")
            lt in ("string", "categorical") || throw(wrong)
            get(f, "text", nothing) isa String || throw(bad_request("text must be a string"))
            op == "regex" && text_matcher("regex", f["text"], get(f, "case_sensitive", false) === true)
        elseif op in ("is_missing", "not_missing")
        elseif op in ("is_true", "is_false")
            lt == "bool" || throw(wrong)
        else
            throw(bad_request("unknown filter op $(brief(op))"))
        end
    end
    nothing
end

"""
The engine snapshot of column c (on the worker). A user thread can resize the table in the meantime: the copy
reads it with bounds checks, and a failure with a changed table is STALE, as for pages (_write_page).
"""
function take_snapshot(v::View, @nospecialize(obj), c::Int)
    try
        s = src_snapshot(v.source, obj, c)
        # The engine indexes snapshots by the row numbers of the view without bounds checks: a table whose
        # length changed after the view opened must never get to the engine.
        if snap_n(s) != src_nrows(v.source) || changed(v, obj)
            v.stale = "shape_changed"
            throw(stale_error("The table changed while it was being read; reopen it."))
        end
        return s
    catch err
        err isa ProtoError && rethrow()
        if changed(v, obj) || err isa BoundsError
            v.stale = "shape_changed"
            throw(stale_error("The table changed while it was being read; reopen it."))
        end
        rethrow()
    end
end

"""The bytes that take_snapshot allocates for column c. When the table changed, take_snapshot replies STALE."""
function snapshot_need(v::View, @nospecialize(obj), c::Int)
    s = v.source
    try
        s isa ColumnsSource && return snapshot_bytes(s.getcol(obj, c + 1), s.plans[c+1])
    catch
    end
    8 * src_nrows(s)
end

request_key(kind::String, a, b=nothing) = kind * "|" * json_string(Any[a, b])

function confirmed!(v::View, key::String)
    r = v.refused
    if r !== nothing && r[1] == key && time() - r[2] < CONFIRM_S
        v.refused = nothing
        return true
    end
    false
end

"""Removes the first screen of a job: the old rows come back at a new version (with vlock held)."""
function revert!(v::View, j::Job)
    j.first === nothing && return
    j.first = nothing
    @atomic v.state = at_version((@atomic v.state), new_version!(v))
    nothing
end

"""
Makes j the job of the view, in place of the running one. Returns the state that the job starts from: after
this, only j can change it.
"""
function begin_job!(v::View, j::Job)
    Base.@lock v.vlock begin
        old = @atomic v.job
        if old !== nothing
            cancel!(old, "Replaced by a newer request.")
            revert!(v, old)
        end
        @atomic v.job = j
        return @atomic v.state
    end
end

function show_first!(v::View, j::Job, rows::Vector{Int32}, nvisible::Int)
    Base.@lock v.vlock begin
        j.cancelled[] && throw(Cancelled(j.reason))  # a newer job can be the job of the view now
        j.first_version = new_version!(v)
        j.first_nvisible = nvisible
        j.first = rows
    end
    nothing
end

"""Commits or reverts the job, replies to the request, and releases the requests that wait for the job."""
function finish_view_job!(v::View, j::Job, ctx, result, err, est::Int, verb::String)
    local waiting::Vector{Any}
    Base.@lock v.vlock begin
        j.cancelled[] && err === nothing && (err = Cancelled(j.reason))
        if err === nothing
            result = at_version(result::ViewState, j.first !== nothing ? j.first_version : new_version!(v))
            @atomic v.state = result
            j.first = nothing
        else
            revert!(v, j)
        end
        (@atomic v.job) === j && (@atomic v.job = nothing)
        waiting = lock(j.plock) do
            w = copy(j.waiting)
            empty!(j.waiting)
            w
        end
    end
    if err isa OutOfMemoryError
        Base.invokelatest(COLLECT_AFTER_JOB[], true)  # on the worker, never on this job thread (Jobs.jl)
        err = out_of_memory_error(max(est, 1), verb)
        log_warn("$(j.kind) on $(v.id): OutOfMemoryError, answered TOO_LARGE")
    end
    for (wctx, f) in waiting
        wctx.later(f)
    end
    if err === nothing
        st = result::ViewState
        ctx.reply(; result=Dict{String,Any}("view_version" => st.version, "nrows_visible" => state_nvisible(st), "nrows_total" => st.nrows))
    elseif err isa Cancelled
        ctx.reply(; error=cancelled_error())
    elseif err isa ProtoError
        ctx.reply(; error=err)
    else
        log_exception("$(j.kind) on $(v.id) failed", err)
        ctx.reply(; error=ProtoError("INTERNAL", "The agent failed: $(nameof(typeof(err))).", nothing))
    end
    nothing
end

const SEARCH_TYPES = Set(["string", "categorical", "int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64",
    "float32", "float64", "date", "datetime"])

"""A filter set and the columns that its evaluation reads."""
struct FilterPlan
    filters::Vector{Any}
    search::Any                         # Dict or nothing
    fcols::Vector{Int}
    scols::Vector{Int}
end

function plan_filter(cols::Vector{Any}, filters::Vector{Any}, search)
    fcols = sort!(unique(Int[f["col"] for f in filters]))
    # search columns: strings and categoricals always. Numbers and dates only for a number or a date query
    scols = Int[]
    if search !== nothing
        q = search["text"]
        num = parse_number_query(q) !== nothing
        day = parse_date_query(q) !== nothing
        for (c, info) in enumerate(cols)
            get(info, "filterable", false) === true || continue
            lt = get(info, "logical_type", "")
            lt in SEARCH_TYPES || continue
            (lt in ("string", "categorical") || (num && (lt in INT_TYPES || lt in ("float32", "float64"))) || (day && lt in ("date", "datetime"))) || continue
            push!(scols, c - 1)
        end
    end
    FilterPlan(filters, search, fcols, scols)
end

"""
The bytes that the filter needs. The snapshots of the filter columns (without those in `have`) stay until the end
of the job, the search has one at a time.
"""
function filter_need(v::View, @nospecialize(obj), plan::FilterPlan, n::Int, have=())
    need(c) = snapshot_need(v, obj, c)
    3 * n + 4 * n + sum(need, setdiff(plan.fcols, have); init=0) + maximum(need, plan.scols; init=0)
end

filter_ms(plan::FilterPlan, n::Int) = estimate_ms(:filter, n) * max(1, length(plan.fcols) + length(plan.scols))

"""Runs the filters and the search in a job, over all rows or over `rows` (a narrower filter). Returns (mask, count)."""
function run_filter(j::Job, v::View, @nospecialize(obj), plan::FilterPlan, snaps::Dict{Int,Snap}, n::Int,
        rows::Union{Nothing,Vector{Int32}}, on_worker)
    search = plan.search
    preds = RowPred[filter_pred(snaps[f["col"]], f) for f in plan.filters]
    mask, count = evaluate(j, preds, n, rows, isempty(preds) && search !== nothing ? "search" : "filter")
    search === nothing && return mask, count
    # one column at a time: the worker takes its snapshot, the job uses it, and then removes it
    cand = isempty(preds) && rows === nothing ? nothing : visible_rows(j, mask, count, nothing)
    hit = falses(n)
    cs = get(search, "case_sensitive", false) === true
    for c in plan.scols
        check(j)
        set_progress!(j, 0, n, "snapshot")
        snap = on_worker(() -> take_snapshot(v, obj, c))
        sp = search_pred(Snap[snap], search["text"], cs)
        isempty(sp.preds) && continue
        m2, _ = evaluate(j, RowPred[sp], n, cand, "search")
        hit .|= m2
    end
    mask .&= hit
    mask, sum(mask)
end

"""
The checks of a sort from state st, and then its snapshots into `snaps` (on the worker, while the session is
idle). Returns (the plan of the filter when it must run again, or nothing, the bytes that the sort needs).
`ask`: refuse a slow sort. One question is for the sort and the filter together.
"""
function prepare_sort!(snaps::Dict{Int,Snap}, v::View, @nospecialize(obj), kcols::Vector{Int}, st::ViewState, kind::Symbol, key::String, ask::Bool)
    n = st.nrows
    plan = st.mask !== nothing && st.mask_gen != v.checked_gen ? plan_filter(src_columns(v.source), st.filters, st.search) : nothing
    # The snapshots of all keys stay until the end of the job. The job itself: the permutation, the bucket IDs, the
    # scratch memory and the visible rows (measured: 7 to 11 B/row in use, with and without ties)
    est = isempty(kcols) ? 0 : 12 * n + sum(c -> snapshot_need(v, obj, c), setdiff(kcols, keys(snaps)); init=0)
    plan === nothing || (est += filter_need(v, obj, plan, n, union(kcols, keys(snaps))))
    est == 0 || check_memory(est, "Sorting")  # a clear with a current mask only frees memory: never refused
    if ask
        ms = (isempty(kcols) ? 0.0 : estimate_ms(kind, n)) + (plan === nothing ? 0.0 : filter_ms(plan, n))
        if ms > CONFIG.too_slow_ms
            v.refused = (key, time())
            throw(too_slow_error(ms, "Sorting"))
        end
    end
    for c in (plan === nothing ? kcols : union(kcols, plan.fcols))
        haskey(snaps, c) || (snaps[c] = take_snapshot(v, obj, c))
    end
    plan, est
end

function start_sort!(v::View, @nospecialize(obj), keys::Vector{Tuple{Int,Bool,Bool}}, raw_keys, ctx, busy, on_worker, register)
    before = @atomic v.state
    n = before.nrows
    key = request_key("sort", raw_keys)
    confirmed = confirmed!(v, key)
    cols = src_columns(v.source)
    kcols = Int[k[1] for k in keys]
    kind = any(c -> get(cols[c+1], "logical_type", "") == "string", kcols) ? :sort_str : :sort_num
    calibrate = !confirmed && !isempty(keys) && needs_calibration(kind, n)
    ask = !confirmed && !calibrate
    snaps = Dict{Int,Snap}()
    prepared = prepare_sort!(snaps, v, obj, kcols, before, kind, key, ask)
    gen = v.checked_gen
    j = Job(:sort; busy, send_progress=ctx.progress)
    st = begin_job!(v, j)
    register(j)
    # A filter job can commit before begin_job!. Then the preparation was for an old filter.
    plan, est = try
        same = st.filters === before.filters && st.search === before.search && st.mask_gen == before.mask_gen
        same ? prepared : prepare_sort!(snaps, v, obj, kcols, st, kind, key, ask)
    catch e
        finish_view_job!(v, j, ctx, nothing, e, prepared[2], "Sorting")
        finish!(j)
        return nothing
    end
    body = j -> begin  # the version of its state is 0: finish_view_job! gives the real one
        specs = KeySpec[KeySpec(snaps[c], d, nl) for (c, d, nl) in keys]
        if calibrate
            local t1 = time()
            local pj = j.paused_s
            order_rows(j, specs, Int32[1:CALIBRATE_ROWS;], n)
            calibrated!(kind, CALIBRATE_ROWS, time() - t1 - (j.paused_s - pj))
            local ms = estimate_ms(kind, n) + (plan === nothing ? 0.0 : filter_ms(plan, n))
            if ms > CONFIG.too_slow_ms
                v.refused = (key, time())
                throw(too_slow_error(ms, "Sorting"))
            end
        end
        mask, count = plan === nothing ? (st.mask, st.count) : run_filter(j, v, obj, plan, snaps, n, nothing, on_worker)
        mask_gen = plan === nothing ? st.mask_gen : gen
        if isempty(keys)
            idx = mask === nothing ? nothing : visible_rows(j, mask, count, nothing)
            return ViewState(0, n, Any[], nothing, st.filters, st.search, mask, count, idx, mask_gen)
        end
        t0 = time()  # after the filter: its time must not change the rate of the sort
        p0 = j.paused_s
        if n > 4 * FIRST_SCREEN
            fs = top_k(j, specs, mask, n)
            if fs !== nothing
                show_first!(v, j, fs, count)
                ctx.progress(length(fs), count, "first_screen")
            end
        end
        perm = order_rows(j, specs, nothing, n)
        idx = mask === nothing ? nothing : visible_rows(j, mask, count, perm)
        observe!(kind, n, time() - t0 - (j.paused_s - p0))
        ViewState(0, n, Any[Dict{String,Any}("col" => c, "desc" => d, "nulls_last" => nl) for (c, d, nl) in keys],
            perm, st.filters, st.search, mask, count, idx, mask_gen)
    end
    run_job!(j, body, (r, e) -> finish_view_job!(v, j, ctx, r, e, est, "Sorting"))
    nothing
end

function start_filter!(v::View, @nospecialize(obj), filters::Vector{Any}, search_param, ctx, busy, on_worker, register)
    n = (@atomic v.state).nrows
    # (a new name, never given a new value: the closure of the job captures it)
    search = search_param === nothing || isempty(get(search_param, "text", "")) ? nothing : search_param
    plan = plan_filter(src_columns(v.source), filters, search)
    clear = isempty(filters) && search === nothing  # it only frees memory: never refused
    est = clear ? 0 : filter_need(v, obj, plan, n)
    clear || check_memory(est, "Filtering")
    key = request_key("filter", filters, search)
    confirmed = confirmed!(v, key)
    if !confirmed && !clear
        ms = filter_ms(plan, n)
        if ms > CONFIG.too_slow_ms
            v.refused = (key, time())
            throw(too_slow_error(ms, "Filtering"))
        end
    end
    fsnaps = Dict{Int,Snap}(c => take_snapshot(v, obj, c) for c in plan.fcols)
    gen = v.checked_gen
    j = Job(:filter; busy, send_progress=ctx.progress)
    st = begin_job!(v, j)
    register(j)
    body = j -> begin  # the version of its state is 0: finish_view_job! gives the real one
        t0 = time()
        if clear
            return ViewState(0, n, st.keys, st.perm, Any[], nothing, nothing, n, nothing, -1)
        end
        # Only for a mask from after the last command of the user: a command can change values in place
        rows = (st.mask !== nothing && st.mask_gen == gen && narrows(st.filters, st.search, filters, search)) ? rows_of_mask(st.mask, st.count) : nothing
        mask, count = run_filter(j, v, obj, plan, fsnaps, n, rows, on_worker)
        idx = visible_rows(j, mask, count, st.perm)
        observe!(:filter, rows === nothing ? n : length(rows), time() - t0 - j.paused_s)
        ViewState(0, n, st.keys, st.perm, filters, search, mask, count, idx, gen)
    end
    run_job!(j, body, (r, e) -> finish_view_job!(v, j, ctx, r, e, est, "Filtering"))
    nothing
end

function start_profile!(v::View, @nospecialize(obj), c::Int, kind::String, ctx, busy, register)
    info = src_columns(v.source)[c+1]
    lt = get(info, "logical_type", "object")
    get(info, "filterable", false) === true || throw(ProtoError("UNSUPPORTED", "This column can't be profiled: $(get(info, "name", "?")) holds mixed values."))
    if kind == "range"
        lt in RANGE_TYPES || throw(bad_request("a range profile does not apply to $(get(info, "name", "?")) ($lt)"))
    else
        lt in ("string", "categorical", "bool") || throw(bad_request("a levels profile does not apply to $(get(info, "name", "?")) ($lt)"))
    end
    est = snapshot_need(v, obj, c)
    check_memory(est, "The profile")
    snap = take_snapshot(v, obj, c)
    key = (c, kind, v.checked_gen)
    j = Job(:profile; busy, send_progress=ctx.progress)
    register(j)
    run_job!(j, j -> profile(j, snap, kind), (r, e) -> begin
        if e === nothing && !j.cancelled[]
            Base.@lock v.vlock begin
                filter!(p -> p.first[3] >= key[3], v.profiles)
                v.profiles[key] = r
            end
            ctx.reply(; result=r)
        elseif e isa ProtoError
            ctx.reply(; error=e)
        elseif e === nothing || e isa Cancelled
            ctx.reply(; error=cancelled_error())
        elseif e isa OutOfMemoryError
            Base.invokelatest(COLLECT_AFTER_JOB[], true)  # as finish_view_job!
            ctx.reply(; error=out_of_memory_error(max(est, 1), "The profile"))
        else
            log_exception("column_profile failed", e)
            ctx.reply(; error=ProtoError("INTERNAL", "The agent failed: $(nameof(typeof(e))).", nothing))
        end
    end)
    nothing
end
