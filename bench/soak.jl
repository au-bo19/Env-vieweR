# The session part of the soak test (src/dev/soak.ts), the Julia equivalent of bench/soak.py. The driver includes
# this file one time into Main, then types one line for each action: `Soak.<helper>(...)`. Base only. The tables are
# DataFrames that the session made (ref_df, ij_df), used through generic indexing. The helpers never throw: if an
# exception reaches the session, the driver did not cause it. Julia cannot delete a global, so "delete" gives the
# value `nothing`. The names of the driver are sk_*.
module Soak

const BASE_SMALL = (:sk_x, :sk_t, :sk_d, :sk_l)
const HELPER_ERRORS = String[]

setg(name::Symbol, v) = Core.eval(Main, :($name = $v))
getg(name::Symbol) = isdefined(Main, name) ? getfield(Main, name) : nothing

function small()
    setg(:sk_x, 1)
    setg(:sk_t, (1, 2, 3))
    setg(:sk_d, Dict("a" => [1, 2, 3], "b" => Dict("c" => "text")))
    setg(:sk_l, collect(1:50))
    nothing
end

note(e) = (length(HELPER_ERRORS) < 20 && push!(HELPER_ERRORS, first(sprint(showerror, e), 300)); nothing)

"""sk_tab from a table: the same shape class (200,000 rows), a different shape (1,000 rows), or different columns."""
function rebind(src::Symbol, how::Symbol)
    t = getg(src)
    t === nothing && return nothing
    try
        n = size(t, 1)
        if how === :same
            setg(:sk_tab, t[1:min(n, 200_000), :])
        elseif how === :shape
            setg(:sk_tab, t[1:min(n, 1000), :])
        else
            setg(:sk_tab, t[1:min(n, 100_000), 2:min(size(t, 2), 6)])
        end
    catch e
        note(e)
    end
    nothing
end

"""Changes values in place: one cell of sk_tab, or an item of sk_l."""
function change(name::Symbol=:sk_tab)
    t = getg(name)
    try
        if t === nothing
            l = getg(:sk_l)
            l isa Vector{Int} && !isempty(l) && (l[1] += 1)
        elseif size(t, 1) >= 2
            t[1, 2] = t[2, 2]
        end
    catch e
        note(e)
    end
    nothing
end

delete(name::Symbol) = (startswith(String(name), "sk_") && isdefined(Main, name) && setg(name, nothing); nothing)

bulk(n::Int=1000) = (for i in 0:n-1; setg(Symbol("sk_v", i), i); end; nothing)
unbulk(n::Int=1000) = (for i in 0:n-1; isdefined(Main, Symbol("sk_v", i)) && setg(Symbol("sk_v", i), nothing); end; nothing)

"""User code that keeps the session busy: a loop that does not yield, a loop that allocates, or a sleep."""
function busy(kind::Symbol, seconds::Real)
    t_end = time() + seconds
    if kind === :spin
        n = 0
        while time() < t_end
            n += 1
        end
    elseif kind === :alloc
        while time() < t_end
            a = ones(32 * 1024 * 1024) # 256 MB
            a .*= 2.0
            a = nothing
        end
    else
        sleep(seconds)
    end
    nothing
end

"""The checkpoint state: sk_* other than the small ones get `nothing`, the small ones get their values again, and a garbage collection."""
function reset()
    for s in names(Main; all=true)
        str = String(s)
        startswith(str, "sk_") && !(s in BASE_SMALL) && getg(s) !== nothing && setg(s, nothing)
    end
    empty!(HELPER_ERRORS)
    small()
    GC.gc()
    nothing
end

"""The one-line liveness probe: the session itself writes the data that the driver examines to `path`. `live=` is
the heap in use after the last collection (after `reset`, a full collection): the memory check uses it for Julia,
because the private bytes of Julia keep the memory that the collector freed."""
function probe(path::AbstractString)
    e = isdefined(Main, :err) ? getfield(Main, :err) : nothing
    last = e === nothing ? "" : replace(first(sprint(show, e), 500), '\n' => ' ', '\r' => ' ')
    io = IOBuffer()
    println(io, "pid=", getpid())
    println(io, "last=", last)
    println(io, "live=", Base.gc_live_bytes())
    for h in HELPER_ERRORS
        println(io, "helper=", replace(h, '\n' => ' '))
    end
    write(path * ".tmp", take!(io))
    mv(path * ".tmp", path; force=true)
    # Reported one time: the next probe sees only the errors after this probe.
    e === nothing || Core.eval(Main, :(err = nothing))
    empty!(HELPER_ERRORS)
    nothing
end

end # module Soak
nothing
