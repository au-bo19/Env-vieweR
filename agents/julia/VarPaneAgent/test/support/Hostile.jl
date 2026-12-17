# Hostile values for the fault-injection tests (safety rules 1 to 11). Each method that the agent must never call
# increases a counter in CALLS. The methods that the agent can call on request operate incorrectly, but with a limit.
# In a REPL: include(".../Hostile.jl"); Hostile.install()
module Hostile

const CALLS = Dict{Symbol,Int}()
hit(k::Symbol) = (CALLS[k] = get(CALLS, k, 0) + 1)

# ---- rule 3: O(1) lists. length, size and getproperty are never called -----------------------
struct BadVector <: AbstractVector{Int} end
Base.size(::BadVector) = (hit(:size); error("size must not be called"))
Base.length(::BadVector) = (hit(:length); error("length must not be called"))
Base.getindex(::BadVector, i::Int) = (hit(:getindex); error("getindex must not be called"))

struct HangVector <: AbstractVector{Float64} end
Base.size(::HangVector) = (hit(:hang_size); sleep(10); (1,))
Base.getindex(::HangVector, i::Int) = (hit(:hang_getindex); 0.0)

struct BadProps
    a::Int
end
Base.getproperty(::BadProps, s::Symbol) = (hit(:getproperty); sleep(10); 0)
Base.propertynames(::BadProps) = (hit(:propertynames); error("propertynames must not be called"))

struct BadDict <: AbstractDict{Int,Int} end
Base.length(::BadDict) = (hit(:dict_length); error("never"))
Base.iterate(::BadDict, args...) = (hit(:dict_iterate); error("never"))

# ---- rule 5: safe previews ----------------------------------------------------------------------
struct ShowThrows end
Base.show(io::IO, ::ShowThrows) = (hit(:show_throws); error("show failed"))
struct ShowLoops end
Base.show(io::IO, ::ShowLoops) = (hit(:show_loops); while true; print(io, "x"); end)
struct ShowSpins end
function Base.show(io::IO, ::ShowSpins)
    hit(:show_spins)
    t = time()
    while time() - t < 3.0  # never writes, never yields: abandoned, and it ends later by itself
    end
end
struct ShowHuge end
Base.show(io::IO, ::ShowHuge) = (hit(:show_huge); write(io, repeat("y", 100_000_000)))
struct ShowOK
    v::Int
end
Base.show(io::IO, s::ShowOK) = print(io, "ShowOK<", s.v, ">")

# ---- rule 4: lazy objects never advance ------------------------------------------------------
gen_counter() = (i for i in (hit(:gen); 1:3))   # the counter changes only if the generator is iterated
lazy_map() = Iterators.map(x -> (hit(:imap); x), 1:3)
lazy_filter() = Iterators.filter(x -> (hit(:ifilter); true), 1:3)
stateful() = Iterators.Stateful((hit(:stateful_src); i) for i in 1:3)
function producer()
    Channel{Int}(0) do ch
        hit(:channel_producer_started)
        for i in 1:3
            put!(ch, i)
            hit(:channel_put)
        end
    end
end

# ---- rule 6: depth and cycles ------------------------------------------------------------------
mutable struct Cyc
    next::Any
end
function self_list()
    v = Any[1, 2]
    push!(v, v)
    v
end
function deep_dict(n)
    d = Dict{String,Any}("leaf" => 1)
    for _ in 1:n
        d = Dict{String,Any}("x" => d)
    end
    d
end

"""The hostile namespace, as a Dict (tests in this process) or installed as globals (REPL runs)."""
function values()
    c = Cyc(nothing)
    c.next = c
    Dict{Symbol,Any}(
        :bad_vec => BadVector(), :hang_vec => HangVector(), :bad_props => BadProps(1), :bad_dict => BadDict(),
        :show_throws => ShowThrows(), :show_loops => ShowLoops(), :show_spins => ShowSpins(), :show_huge => ShowHuge(),
        :show_ok => ShowOK(7), :gen => gen_counter(), :imap => lazy_map(), :ifilter => lazy_filter(),
        :countfrom => Iterators.countfrom(1), :stateful => stateful(), :chan => producer(),
        :cyc => c, :self_list => self_list(), :deep => deep_dict(10_000),
        :many_bad => [BadVector() for _ in 1:1000],
    )
end

function install(mod::Module=Main)
    for (k, v) in values()
        Core.eval(mod, :(global $k = $v))
    end
    nothing
end

end # module
