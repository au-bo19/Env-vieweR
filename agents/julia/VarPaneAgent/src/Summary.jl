# One-line summaries (safety rule 5), the cell text for get_cell, and the `show` of the user with a time limit.
#
# The formatter of the agent writes the summaries for known types, never the `show` of a value. All output goes
# through a BoundedIO, whose writes throw after a byte limit or a time limit, so that also a very long type name
# or a deeply nested container stops at the limit.

struct BoundExceeded <: Exception end

mutable struct BoundedIO <: IO
    buf::IOBuffer
    limit::Int         # bytes
    deadline::UInt64   # time_ns(); 0 = none
    hit::Bool
end
BoundedIO(limit::Integer, deadline::Integer=0) = BoundedIO(IOBuffer(), Int(limit), UInt64(deadline), false)

function _room(io::BoundedIO, n::Int)
    if io.deadline != 0 && time_ns() > io.deadline
        io.hit = true
        throw(BoundExceeded())
    end
    io.limit - io.buf.size
end

function Base.write(io::BoundedIO, b::UInt8)
    if _room(io, 1) < 1
        io.hit = true
        throw(BoundExceeded())
    end
    write(io.buf, b)
end

function Base.unsafe_write(io::BoundedIO, p::Ptr{UInt8}, n::UInt)
    room = _room(io, Int(n))
    if n > room
        room > 0 && unsafe_write(io.buf, p, UInt(room))
        io.hit = true
        throw(BoundExceeded())
    end
    unsafe_write(io.buf, p, n)
end
Base.isopen(::BoundedIO) = true
Base.flush(::BoundedIO) = nothing
Base.displaysize(::BoundedIO) = (10, 80)

"""Runs `f(io)` into a BoundedIO. Returns the text (cut at `limit` bytes on a character boundary), or nothing
when `f` threw an exception other than the limit."""
function bounded_text(f, limit::Integer; deadline::Integer=0)
    io = BoundedIO(limit * 4, deadline)
    try
        f(io)
    catch err
        err isa BoundExceeded || return nothing
    end
    s = String(take!(io.buf))
    length(s) > limit ? first(s, limit) : (isvalid(s) ? s : first(s, length(s)))
end

# ---------------------------------------------------------------------------------------------
# The formatter
# ---------------------------------------------------------------------------------------------

"""The plain value of a categorical element (CategoricalValue → its level), else x itself."""
function unwrap_value(@nospecialize(x))
    root_name(typeof(x)) === :CategoricalArrays || return x
    DA = loaded(PKG_DATAAPI)
    (DA !== nothing && isdefined(DA, :unwrap)) || return x
    getglobal(DA, :unwrap)(x)
end

const COMPACT = (:compact => true, :limit => true)

"""Writes a short text in Julia style for x. `top`: the VarInfo summary of a variable itself."""
function fmt(io::IO, @nospecialize(x), depth::Int, seen::IdSet{Any}; top::Bool=false)
    T = typeof(x)
    if x === nothing
        print(io, "nothing")
    elseif x === missing
        print(io, "missing")
    elseif x isa Bool
        print(io, x ? "true" : "false")
    elseif x isa BigInt
        nb = ndigits(x; base=2)
        nb > CONFIG.bigint_max_bits ? print(io, "BigInt (", nb, " bits)") : print(io, x)
    elseif x isa Union{Int8,Int16,Int32,Int64,Int128,UInt8,UInt16,UInt32,UInt64,UInt128}
        show(io, x)
    elseif x isa Union{Float16,Float32,Float64,BigFloat}
        show(IOContext(io, COMPACT...), x)
    elseif x isa Union{Char,Symbol}
        show(io, x)
    elseif x isa AbstractString
        _fmt_string(io, x)
    elseif x isa Enum
        print(io, Symbol(x))
    elseif is_dates_type(T)
        print(io, x)
    elseif root_name(T) === :CategoricalArrays
        y = unwrap_value(x)
        y === x ? print(io, type_string(T)) : fmt(io, y, depth, seen)
    else
        ti = classify(T)
        _fmt_other(io, x, ti, depth, seen, top)
    end
    nothing
end

function _fmt_string(io::IO, s::AbstractString)
    if !(s isa String || s isa SubString{String})
        print(io, type_string(typeof(s)))
        return
    end
    n = CONFIG.summary_max_chars
    if ncodeunits(s) > 4n
        show(io, first(s, n))
        print(io, "…")
    else
        show(io, s)
    end
end

function _fmt_other(io::IO, @nospecialize(x), ti::TypeInfo, depth::Int, seen::IdSet{Any}, top::Bool)
    if ti.adapter !== nothing
        print(io, adapter_summary(ti.adapter, x, top))
        return
    end
    k = ti.kind
    if k == "scalar"
        ti.safe ? show(IOContext(io, COMPACT...), x) : print(io, ti.type_name)
    elseif k == "lazy"
        print(io, ti.type_name, " (not evaluated)")
    elseif k == "function"
        _fmt_function(io, x)
    elseif k == "module"
        print(io, "module ", nameof(x))
    elseif ti.container !== :none && ti.container !== :struct
        if ismutable(x)
            if x in seen
                print(io, "#= circular reference =#")
                return
            end
            push!(seen, x)
        end
        try
            _fmt_container(io, x, ti, depth, seen, top)
        finally
            ismutable(x) && delete!(seen, x)
        end
    else
        print(io, ti.type_name)
    end
end

function _fmt_function(io::IO, @nospecialize(f))
    if f isa Type
        print(io, f isa DataType && isstructtype(f) ? (ismutabletype(f) ? "mutable struct " : "struct ") : "type ")
        print(io, type_string(f))
    elseif f isa Function
        n = try
            length(methods(f))
        catch
            -1
        end
        print(io, nameof(f))
        n >= 0 && print(io, " (generic function with ", n, n == 1 ? " method)" : " methods)")
    else
        print(io, type_string(typeof(f)))
    end
end

"""The dims prefix of Julia: "3-element", "2×3"."""
dims_text(sz::Tuple) = length(sz) == 1 ? "$(sz[1])-element" : join(sz, "×")

function _fmt_container(io::IO, @nospecialize(x), ti::TypeInfo, depth::Int, seen::IdSet{Any}, top::Bool)
    c = ti.container
    deep = depth >= CONFIG.summary_depth
    lim = CONFIG.summary_items
    if c === :array
        n = length(x)
        if top
            print(io, dims_text(size(x)), " ", ti.type_name, n > 0 ? ": " : "")
            _fmt_elements(io, x, depth, seen, n; sep=", ")
        else
            print(io, "[")
            deep ? (n > 0 && print(io, "…")) : _fmt_elements(io, x, depth, seen, n)
            print(io, "]")
        end
    elseif c === :dict
        print(io, nameof(typeof(x)), "(")
        if deep
            length(x) > 0 && print(io, "…")
        else
            k = 0
            for (key, val) in x
                k >= lim && (print(io, ", …"); break)
                k > 0 && print(io, ", ")
                fmt(io, key, depth + 1, seen)
                print(io, " => ")
                fmt(io, val, depth + 1, seen)
                k += 1
            end
        end
        print(io, ")")
    elseif c === :set
        print(io, nameof(typeof(x)), "([")
        if deep
            length(x) > 0 && print(io, "…")
        else
            k = 0
            for v in x
                k >= lim && (print(io, ", …"); break)
                k > 0 && print(io, ", ")
                fmt(io, v, depth + 1, seen)
                k += 1
            end
        end
        print(io, "])")
    elseif c === :tuple
        n = nfields(x)
        print(io, "(")
        if deep
            n > 0 && print(io, "…")
        else
            for i in 1:min(n, lim)
                i > 1 && print(io, ", ")
                fmt(io, getfield(x, i), depth + 1, seen)
            end
            n > lim && print(io, ", …")
            n == 1 && print(io, ",")
        end
        print(io, ")")
    elseif c === :namedtuple
        n = nfields(x)
        names = fieldnames(typeof(x))
        print(io, "(")
        if deep
            n > 0 && print(io, "…")
        else
            for i in 1:min(n, lim)
                i > 1 && print(io, ", ")
                print(io, names[i], " = ")
                fmt(io, getfield(x, i), depth + 1, seen)
            end
            n > lim && print(io, ", …")
            n == 1 && print(io, ",")
        end
        print(io, ")")
    elseif c === :pair
        fmt(io, getfield(x, 1), depth + 1, seen)
        print(io, " => ")
        fmt(io, getfield(x, 2), depth + 1, seen)
    else
        print(io, ti.type_name)
    end
end

"""The first elements of a known array, by index (never an iteration of the full array)."""
function _fmt_elements(io::IO, @nospecialize(a), depth::Int, seen::IdSet{Any}, n::Int; sep=", ")
    lim = top_items(depth)
    k = 0
    for i in 1:min(n, lim)
        i > 1 && print(io, sep)
        isassigned(a, i) ? fmt(io, a[i], depth + 1, seen) : print(io, "#undef")
        k += 1
    end
    n > k && print(io, k > 0 ? ", …" : "…")
end
top_items(depth::Int) = depth == 0 ? 3 : CONFIG.summary_items

"""A struct shown from its fields, `Point(x = 1, y = 2.0)`, through getfield: never user code."""
function fmt_struct(io::IO, @nospecialize(x), depth::Int, seen::IdSet{Any})
    T = typeof(x)
    print(io, type_string(T), "(")
    n = fieldcount(T)
    if depth >= CONFIG.summary_depth
        n > 0 && print(io, "…")
    else
        if ismutable(x)
            x in seen && (print(io, "#= circular reference =#)"); return)
            push!(seen, x)
        end
        lim = CONFIG.summary_items
        for i in 1:min(n, lim)
            i > 1 && print(io, ", ")
            print(io, fieldname(T, i), " = ")
            if isdefined(x, i)
                v = getfield(x, i)
                ti = classify(typeof(v))
                ti.container === :struct ? fmt_struct(io, v, depth + 1, seen) : fmt(io, v, depth + 1, seen)
            else
                print(io, "#undef")
            end
        end
        n > lim && print(io, ", …")
        ismutable(x) && delete!(seen, x)
    end
    print(io, ")")
end

"""The text of get_value_preview for a type that the formatter does not know: its fields."""
structural_preview(@nospecialize(x), limit::Int) =
    something(bounded_text(io -> fmt_struct(io, x, 0, IdSet{Any}()), limit), "<" * type_string(typeof(x)) * ">")

"""The VarInfo summary of a value: summary_max_chars characters at most."""
function summarize(@nospecialize(x); limit::Int=CONFIG.summary_max_chars, top::Bool=true)
    s = bounded_text(io -> fmt(io, x, 0, IdSet{Any}(); top=top), limit)
    s === nothing ? "<" * type_string(typeof(x)) * ">" : s
end

# ---------------------------------------------------------------------------------------------
# Cell text (get_cell, object columns)
# ---------------------------------------------------------------------------------------------

"""The full text of one cell, or nothing for missing. Strings in full. Numbers at full precision."""
function cell_string(@nospecialize(x))::Union{Nothing,String}
    x === missing && return nothing
    x isa String && return x
    x isa AbstractString && return trusted_type(typeof(x)) ? String(x) : summarize(x)
    x isa Symbol && return String(x)
    x isa Char && return string(x)
    x isa Union{Bool,Base.BitInteger,Float16,Float32,Float64} && return repr(x)
    x isa Union{BigInt,BigFloat} && return summarize(x; limit=CONFIG.get_cell_max_bytes)
    T = typeof(x)
    is_dates_type(T) && return string(x)
    root_name(T) === :TimeZones && return string(x)
    if root_name(T) === :CategoricalArrays
        y = unwrap_value(x)
        return y === x ? type_string(T) : cell_string(y)
    end
    summarize(x; limit=CONFIG.max_cell_bytes, top=false)
end

# ---------------------------------------------------------------------------------------------
# The `show` of the user, only on request (get_value_preview)
# ---------------------------------------------------------------------------------------------

const SHOW_BLOCKLIST = IdSet{Any}()   # the types whose show did not complete within one second
const SHOW_PENDING = IdSet{Any}()     # the types with a show task that still runs

"""
True when a thread other than the thread of the REPL can run a `show` of the user: only when the thread of the
REPL is in the :interactive pool. When the thread of the REPL is in :default (Julia 1.10 and 1.11 started with
`-t N`, no interactive thread), the scheduler can run a :default task on the thread of the REPL, and a `show` of
the user that loops then holds the REPL. Previews then come from the fields, as when user show is off.
`julia -t N,1` gives 1.10 an interactive thread.
"""
can_run_user_show() = Threads.threadpool() === :interactive && Threads.nthreads(:default) >= 1

"""
Runs `show(IOContext(io, :limit, :compact, :displaysize => (10, 80)), x)` on a :default thread into a
BoundedIO, and waits show_timeout_ms at most. Returns the text, or nothing when it failed, was late or is not
permitted. A `show` that continues to print stops itself at the size limit. A Julia task cannot be interrupted:
if a `show` still runs one second later (a loop without a write), the agent abandons it and blocks its type for
the session. While one `show` of a type is pending, no other `show` of that type starts. Only the REPL thread
touches these sets.

The limit is by size only, never by time: in the fault tests, a time limit inside the writes of a show crashed
the process (exit 139) after a looping show had stopped the GC. A size limit did not.
"""
function user_show(@nospecialize(x), max_chars::Int)
    CONFIG.user_show || return nothing
    T = typeof(x)
    (T in SHOW_BLOCKLIST || T in SHOW_PENDING) && return nothing
    can_run_user_show() || return nothing
    budget_s = CONFIG.show_timeout_ms / 1000
    result = Ref{Any}(nothing)
    done = Threads.Atomic{Bool}(false)
    push!(SHOW_PENDING, T)
    Threads.@spawn :default begin
        try
            io = BoundedIO(4 * max_chars)
            try
                show(IOContext(io, :limit => true, :compact => true, :displaysize => (10, 80)), x)
            catch err
                err isa BoundExceeded || throw(err)
            end
            s = String(take!(io.buf))
            result[] = isvalid(s) ? first(s, max_chars) : nothing
        catch
        end
        done[] = true
    end
    status = timedwait(() -> done[], budget_s; pollint=0.001)
    if status === :ok
        delete!(SHOW_PENDING, T)
        r = result[]
        return r isa String ? r : nothing
    end
    # Late: the agent discards the result. Decide about the type after the task ended, or after one second.
    @async begin
        timedwait(() -> done[], 1.0; pollint=0.05)
        delete!(SHOW_PENDING, T)
        if !done[]
            push!(SHOW_BLOCKLIST, T)
            log_warn("show for $(type_string(T)) was still running after 1 s; its task was abandoned and the type is blocklisted")
        end
    end
    nothing
end
