# The Julia runner of the frame decoder fuzz test (test/fuzz/frames.ts writes the inputs).
#
#   julia --startup-file=no fuzz_frames.jl <inputs.jsonl> <outputs.jsonl>
#
# Each input line is {"id", "hex", "max"}. Each output line is {"id", "out", "ms"}. It also has "problem" in these
# cases: the chunk plans did not agree, an exception other than a FramingError occurred, the decoder kept more than max
# + 8 bytes, or one decode allocated more than 64 × the input + 1 MiB (@allocated). The canonical result is the one that
# test/fuzz/frames.ts prints (canon there). Only MiniJSON and Protocol of the agent are loaded, into their own module,
# so that no package environment is needed.

module FuzzFrames

module Agent
include(joinpath(@__DIR__, "..", "src", "MiniJSON.jl"))
include(joinpath(@__DIR__, "..", "src", "Protocol.jl"))
end

using .Agent.MiniJSON: parse_json, json_string
using .Agent.Protocol: FrameDecoder, FramingError, feed!, finish!

const M64 = typemax(UInt64)

mutable struct Rng
    s::UInt64
end
function next64!(r::Rng)
    r.s += 0x9e3779b97f4a7c15
    z = r.s
    z = (z ⊻ (z >> 30)) * 0xbf58476d1ce4e5b9
    z = (z ⊻ (z >> 27)) * 0x94d049bb133111eb
    z ⊻ (z >> 31)
end
rrange!(r::Rng, lo::Int, hi::Int) = lo + floor(Int, Float64(next64!(r) >> 11) / 2.0^53 * (hi - lo + 1))

function num_canon(x::Real)
    f = Float64(x)
    f == 0 && return "0"
    isnan(f) && return "nan"
    isinf(f) && return f > 0 ? "inf" : "-inf"
    string(reinterpret(UInt64, f); base=16, pad=16)
end
u16hex(s::AbstractString) = join(string(u; base=16, pad=4) for u in transcode(UInt16, String(s)))

canon(::Nothing) = "n"
canon(b::Bool) = b ? "t" : "f"
canon(x::Real) = "#" * num_canon(x)
canon(s::AbstractString) = "s" * u16hex(s)
canon(v::AbstractVector) = "[" * join((canon(x) for x in v), ",") * "]"
function canon(d::AbstractDict)
    ks = sort!([(u16hex(k), k) for k in keys(d)])
    "{" * join((h * ":" * canon(d[k]) for (h, k) in ks), ",") * "}"
end

plans(n) = n <= 4096 ? Any[0, 1, 7, :random] : Any[0, 7, :random]

function decode_once(data::Vector{UInt8}, mx::Int, plan, id::Int)
    d = FrameDecoder(mx)
    parts = String[]
    r = Rng(UInt64(id))
    i = 1
    worst = 0
    try
        while i <= length(data)
            step = plan == 0 ? length(data) : plan === :random ? rrange!(r, 1, 300) : plan
            for f in feed!(d, view(data, i:min(i + step - 1, length(data))))
                push!(parts, "F" * canon(f.header) * "|" * bytes2hex(f.payload))
            end
            worst = max(worst, length(d.buf))
            i += step
        end
        finish!(d)
    catch e
        e isa FramingError && return join(parts, ";") * ";E" * e.kind, worst
        msg = first(sprint(showerror, e), 200)
        return join(parts, ";") * ";CRASH " * string(nameof(typeof(e))) * ": " * replace(msg, '\n' => ' '), worst
    end
    join(parts, ";") * ";OK", worst
end

"""Only the decoder, given the full input (for @allocated: no canonical strings)."""
function decode_only(data::Vector{UInt8}, mx::Int)
    d = FrameDecoder(mx)
    try
        feed!(d, data)
        finish!(d)
    catch
    end
    nothing
end

function main(src, dst)
    open(dst, "w") do out
        for line in eachline(src)
            inp = parse_json(line)
            data = hex2bytes(inp["hex"])
            mx = Int(inp["max"])
            id = Int(inp["id"])
            firstout = nothing
            ms = 0.0
            problem = nothing
            for plan in plans(length(data))
                t0 = time_ns()
                o, worst = decode_once(data, mx, plan, id)
                ms = max(ms, (time_ns() - t0) / 1e6)
                if occursin(";CRASH ", o) && problem === nothing
                    problem = "plan $plan: " * o[findfirst("CRASH", o)[1]:end]
                end
                if worst > mx + 8 && problem === nothing && !occursin(";E", o)
                    problem = "plan $plan: the decoder kept $worst bytes (limit $mx)"
                end
                if firstout === nothing
                    firstout = o
                elseif o != firstout && problem === nothing
                    problem = "plan $plan gave another outcome than plan 0"
                end
            end
            if id % 16 == 0
                decode_only(data, mx) # compiled first, so that @allocated counts only the decode
                a = @allocated decode_only(data, mx)
                if a > 64 * length(data) + (1 << 20) && problem === nothing
                    problem = "one decode allocated $a bytes for $(length(data)) bytes of input"
                end
            end
            res = Dict{String,Any}("id" => id, "out" => firstout, "ms" => round(ms; digits=3))
            problem === nothing || (res["problem"] = problem)
            println(out, json_string(res))
        end
    end
end

end # module

FuzzFrames.main(ARGS[1], ARGS[2])
