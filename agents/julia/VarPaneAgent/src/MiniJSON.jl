"""
A small strict JSON (RFC 8259) reader and writer, so that the agent needs no packages.

- `parse_json(bytes_or_string)`: objects → `Dict{String,Any}`, arrays → `Vector{Any}`,
  integers → `Int64` (`Float64` when out of range), other numbers → `Float64`, `null` → `nothing`.
  The input must already be valid UTF-8. Refuses NaN, Infinity, comments, trailing commas,
  raw control characters, lone surrogate escapes and data after the value.
- `write_json(io, x)` / `json_string(x)`: dicts and named tuples (String or Symbol keys),
  vectors and tuples, strings, symbols, booleans, integers, finite floats, `nothing`, `missing`.
"""
module MiniJSON

export parse_json, write_json, json_string, JSONError

struct JSONError <: Exception
    msg::String
end
Base.showerror(io::IO, e::JSONError) = print(io, "JSONError: ", e.msg)

const MAX_DEPTH = 512

mutable struct Parser
    b::Vector{UInt8}
    i::Int
    n::Int
    depth::Int
end

parse_json(s::AbstractString) = parse_json(Vector{UInt8}(codeunits(String(s))))

function parse_json(b::AbstractVector{UInt8})
    p = Parser(b isa Vector{UInt8} ? b : Vector{UInt8}(b), 1, length(b), 0)
    skipws!(p)
    v = parse_value!(p)
    skipws!(p)
    p.i <= p.n && fail(p, "unexpected data after the value")
    return v
end

@noinline fail(p::Parser, msg) = throw(JSONError("$msg at byte $(p.i)"))

@inline function skipws!(p::Parser)
    while p.i <= p.n
        c = @inbounds p.b[p.i]
        (c == 0x20 || c == 0x09 || c == 0x0a || c == 0x0d) || break
        p.i += 1
    end
end

function parse_value!(p::Parser)
    p.i > p.n && fail(p, "unexpected end of input")
    c = @inbounds p.b[p.i]
    if c == UInt8('{')
        return parse_object!(p)
    elseif c == UInt8('[')
        return parse_array!(p)
    elseif c == UInt8('"')
        return parse_string!(p)
    elseif c == UInt8('-') || UInt8('0') <= c <= UInt8('9')
        return parse_number!(p)
    elseif c == UInt8('t')
        return literal!(p, "true", true)
    elseif c == UInt8('f')
        return literal!(p, "false", false)
    elseif c == UInt8('n')
        return literal!(p, "null", nothing)
    end
    fail(p, "unexpected character")
end

function literal!(p::Parser, word::String, value)
    w = codeunits(word)
    p.i + length(w) - 1 <= p.n || fail(p, "unexpected end of input")
    for k in 1:length(w)
        @inbounds p.b[p.i + k - 1] == w[k] || fail(p, "invalid literal")
    end
    p.i += length(w)
    return value
end

function enter!(p::Parser)
    p.depth += 1
    p.depth > MAX_DEPTH && fail(p, "nesting deeper than $MAX_DEPTH")
    p.i += 1
end

function parse_object!(p::Parser)
    enter!(p)
    d = Dict{String,Any}()
    skipws!(p)
    if p.i <= p.n && p.b[p.i] == UInt8('}')
        p.i += 1
        p.depth -= 1
        return d
    end
    while true
        skipws!(p)
        (p.i <= p.n && p.b[p.i] == UInt8('"')) || fail(p, "expected a string key")
        k = parse_string!(p)
        skipws!(p)
        (p.i <= p.n && p.b[p.i] == UInt8(':')) || fail(p, "expected ':'")
        p.i += 1
        skipws!(p)
        d[k] = parse_value!(p)
        skipws!(p)
        p.i > p.n && fail(p, "unclosed object")
        c = p.b[p.i]
        p.i += 1
        c == UInt8('}') && break
        c == UInt8(',') || fail(p, "expected ',' or '}'")
    end
    p.depth -= 1
    return d
end

function parse_array!(p::Parser)
    enter!(p)
    a = Any[]
    skipws!(p)
    if p.i <= p.n && p.b[p.i] == UInt8(']')
        p.i += 1
        p.depth -= 1
        return a
    end
    while true
        skipws!(p)
        push!(a, parse_value!(p))
        skipws!(p)
        p.i > p.n && fail(p, "unclosed array")
        c = p.b[p.i]
        p.i += 1
        c == UInt8(']') && break
        c == UInt8(',') || fail(p, "expected ',' or ']'")
    end
    p.depth -= 1
    return a
end

function hex4!(p::Parser)
    p.i + 3 <= p.n || fail(p, "short \\u escape")
    v = UInt32(0)
    for _ in 1:4
        c = p.b[p.i]
        d = UInt8('0') <= c <= UInt8('9') ? c - UInt8('0') :
            UInt8('a') <= c <= UInt8('f') ? c - UInt8('a') + 10 :
            UInt8('A') <= c <= UInt8('F') ? c - UInt8('A') + 10 : fail(p, "bad hex digit in \\u escape")
        v = (v << 4) | d
        p.i += 1
    end
    return v
end

function parse_string!(p::Parser)
    p.i += 1  # the opening quote
    start = p.i
    # Fast path: no escapes.
    while p.i <= p.n
        c = @inbounds p.b[p.i]
        if c == UInt8('"')
            s = String(p.b[start:p.i-1])
            p.i += 1
            return s
        elseif c == UInt8('\\')
            break
        elseif c < 0x20
            fail(p, "raw control character in string")
        end
        p.i += 1
    end
    io = IOBuffer()
    write(io, view(p.b, start:p.i-1))
    while true
        p.i > p.n && fail(p, "unterminated string")
        c = p.b[p.i]
        if c == UInt8('"')
            p.i += 1
            return String(take!(io))
        elseif c < 0x20
            fail(p, "raw control character in string")
        elseif c != UInt8('\\')
            write(io, c)
            p.i += 1
            continue
        end
        p.i += 1
        p.i > p.n && fail(p, "unterminated escape")
        e = p.b[p.i]
        p.i += 1
        if e == UInt8('"') || e == UInt8('\\') || e == UInt8('/')
            write(io, e)
        elseif e == UInt8('b'); write(io, 0x08)
        elseif e == UInt8('f'); write(io, 0x0c)
        elseif e == UInt8('n'); write(io, 0x0a)
        elseif e == UInt8('r'); write(io, 0x0d)
        elseif e == UInt8('t'); write(io, 0x09)
        elseif e == UInt8('u')
            u = hex4!(p)
            if 0xd800 <= u <= 0xdbff
                (p.i + 1 <= p.n && p.b[p.i] == UInt8('\\') && p.b[p.i+1] == UInt8('u')) || fail(p, "lone surrogate escape")
                p.i += 2
                lo = hex4!(p)
                0xdc00 <= lo <= 0xdfff || fail(p, "lone surrogate escape")
                u = 0x10000 + ((u - 0xd800) << 10) + (lo - 0xdc00)
            elseif 0xdc00 <= u <= 0xdfff
                fail(p, "lone surrogate escape")
            end
            print(io, Char(u))
        else
            fail(p, "invalid escape")
        end
    end
end

isdigitbyte(c::UInt8) = UInt8('0') <= c <= UInt8('9')

function parse_number!(p::Parser)
    start = p.i
    b = p.b
    isfloat = false
    p.i <= p.n && b[p.i] == UInt8('-') && (p.i += 1)
    (p.i <= p.n && isdigitbyte(b[p.i])) || fail(p, "invalid number")
    if b[p.i] == UInt8('0')
        p.i += 1
        p.i <= p.n && isdigitbyte(b[p.i]) && fail(p, "leading zero in number")
    else
        while p.i <= p.n && isdigitbyte(b[p.i]); p.i += 1; end
    end
    if p.i <= p.n && b[p.i] == UInt8('.')
        isfloat = true
        p.i += 1
        (p.i <= p.n && isdigitbyte(b[p.i])) || fail(p, "digit expected after '.'")
        while p.i <= p.n && isdigitbyte(b[p.i]); p.i += 1; end
    end
    if p.i <= p.n && (b[p.i] == UInt8('e') || b[p.i] == UInt8('E'))
        isfloat = true
        p.i += 1
        p.i <= p.n && (b[p.i] == UInt8('+') || b[p.i] == UInt8('-')) && (p.i += 1)
        (p.i <= p.n && isdigitbyte(b[p.i])) || fail(p, "digit expected in exponent")
        while p.i <= p.n && isdigitbyte(b[p.i]); p.i += 1; end
    end
    s = String(b[start:p.i-1])
    if !isfloat
        v = tryparse(Int64, s)
        v === nothing || return v
    end
    f = tryparse(Float64, s)
    f === nothing || return f
    # Valid JSON that the Float64 parse refuses: out of range ("1e309", "1e-400"). As JavaScript and Python do,
    # read it as the nearest Float64 (±Inf, ±0.0). A fuzz test found this: an ArgumentError here went out of
    # the frame decoder.
    return Float64(parse(BigFloat, s))
end

# ---------------------------------------------------------------------------------------------
# Writer
# ---------------------------------------------------------------------------------------------

json_string(x) = (io = IOBuffer(); write_json(io, x); String(take!(io)))

const HEXDIGITS = b"0123456789abcdef"

function write_json(io::IO, s::AbstractString)
    s = String(s)
    isvalid(s) || throw(JSONError("string is not valid UTF-8"))
    write(io, UInt8('"'))
    # Explicit bytes: it is easy to make errors with backslashes in b"..." literals.
    BS = UInt8('\\')
    for c in codeunits(s)
        if c == UInt8('"') || c == BS
            write(io, BS, c)
        elseif c == 0x0a
            write(io, BS, UInt8('n'))
        elseif c == 0x0d
            write(io, BS, UInt8('r'))
        elseif c == 0x09
            write(io, BS, UInt8('t'))
        elseif c < 0x20
            write(io, BS, UInt8('u'), UInt8('0'), UInt8('0'), HEXDIGITS[(c >> 4) + 1], HEXDIGITS[(c & 0x0f) + 1])
        else
            write(io, c)
        end
    end
    write(io, UInt8('"'))
    nothing
end

write_json(io::IO, s::Symbol) = write_json(io, String(s))
write_json(io::IO, ::Nothing) = (write(io, "null"); nothing)
write_json(io::IO, ::Missing) = (write(io, "null"); nothing)
write_json(io::IO, b::Bool) = (write(io, b ? "true" : "false"); nothing)
write_json(io::IO, x::Integer) = (print(io, x); nothing)

function write_json(io::IO, x::AbstractFloat)
    isfinite(x) || throw(JSONError("$x is not valid JSON"))
    print(io, Float64(x))  # Float64 prints valid JSON ("1.0", "1.0e-5"); Float32 would print "1.0f0"
    nothing
end

function write_json(io::IO, d::Union{AbstractDict,NamedTuple})
    write(io, UInt8('{'))
    first = true
    for (k, v) in pairs(d)
        first || write(io, UInt8(','))
        first = false
        k isa Union{AbstractString,Symbol} || throw(JSONError("object keys must be strings, got $(typeof(k))"))
        write_json(io, k)
        write(io, UInt8(':'))
        write_json(io, v)
    end
    write(io, UInt8('}'))
    nothing
end

function write_json(io::IO, a::Union{AbstractVector,Tuple})
    write(io, UInt8('['))
    for (i, v) in enumerate(a)
        i > 1 && write(io, UInt8(','))
        write_json(io, v)
    end
    write(io, UInt8(']'))
    nothing
end

write_json(io::IO, x) = throw(JSONError("cannot write a $(typeof(x)) as JSON"))

end # module
