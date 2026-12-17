# Protocol errors that request handlers raise and that become `error` responses.

struct ProtoError <: Exception
    code::String
    message::String
    detail::Union{Nothing,Dict{String,Any}}
end
ProtoError(code::AbstractString, message::AbstractString) = ProtoError(String(code), String(message), nothing)
Base.showerror(io::IO, e::ProtoError) = print(io, "ProtoError(", e.code, "): ", e.message)

function error_json(e::ProtoError)
    d = Dict{String,Any}("code" => e.code, "message" => e.message)
    e.detail === nothing || (d["detail"] = e.detail)
    d
end

"""
A value from a request, for an error message, with a limit in size and in time. (The fuzz test sent an array
of 20,000 elements as a filter op. Its `repr` took 5 s on the REPL thread and made a message of 720 KB.)
Strings are cut at 40 characters (`quoted=false` omits the quotes). Arrays and objects are described,
never printed.
"""
function brief(x; quoted::Bool=true)
    if x isa AbstractString
        s = length(x) <= 40 ? String(x) : first(x, 40) * "…"
        return quoted ? repr(s) : s
    end
    if x isa Union{Integer,AbstractFloat,Bool,Nothing}
        s = repr(x)
        return length(s) <= 40 ? s : first(s, 40) * "…"
    end
    x isa AbstractVector && return "an array of $(length(x)) items"
    x isa AbstractDict && return "an object"
    "a value"
end

bad_request(what::AbstractString) = ProtoError("BAD_REQUEST", "Invalid params: $what.")
not_found(msg::AbstractString="That variable no longer exists.") = ProtoError("NOT_FOUND", msg)
busy_error() = ProtoError("BUSY", "The session is running code.")
cancelled_error() = ProtoError("CANCELLED", "Cancelled.")
unsupported(msg::AbstractString) = ProtoError("UNSUPPORTED", msg)
stale_error(msg::AbstractString) = ProtoError("STALE", msg)
