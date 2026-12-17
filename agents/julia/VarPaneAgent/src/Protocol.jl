"""
The Env vieweR wire protocol for the Julia agent: the framing and a blocking client connection.
The specification is protocol/types.ts and protocol/README.md.

    u32 frame_len | u32 header_len | header (UTF-8 JSON object) | payload

Little-endian. frame_len counts the bytes after itself. Encoders add spaces to the header, so that the
payload starts at a multiple of 8 from the start of the frame.
"""
module Protocol

using Sockets
using ..MiniJSON: parse_json, write_json, JSONError

export PROTOCOL_VERSION, MAX_FRAME_LEN, MAX_HANDSHAKE_FRAME_LEN, PAYLOAD_ALIGN,
    FramingError, Frame, FrameDecoder, feed!, finish!, encode_frame,
    Connection, ConnectionClosed, HandshakeRejected, connect_agent, send_frame, recv_frame,
    make_hello, handshake

const PROTOCOL_VERSION = 1
const MAX_FRAME_LEN = 64 * 1024 * 1024
const MAX_HANDSHAKE_FRAME_LEN = 64 * 1024
const PAYLOAD_ALIGN = 8

"""An incorrect frame. `kind` is one of the kinds in protocol/framing.ts (FramingErrorKind)."""
struct FramingError <: Exception
    kind::String
    msg::String
end
Base.showerror(io::IO, e::FramingError) = print(io, "FramingError(", e.kind, "): ", e.msg)

struct Frame
    header::Dict{String,Any}
    payload::Vector{UInt8}
end

@inline read_u32(b::AbstractVector{UInt8}, i::Int) =
    UInt32(b[i]) | (UInt32(b[i+1]) << 8) | (UInt32(b[i+2]) << 16) | (UInt32(b[i+3]) << 24)

@inline function write_u32!(b::Vector{UInt8}, i::Int, x::Integer)
    v = UInt32(x)
    b[i] = v % UInt8
    b[i+1] = (v >> 8) % UInt8
    b[i+2] = (v >> 16) % UInt8
    b[i+3] = (v >> 24) % UInt8
    b
end

"""
    encode_frame(header, payload=UInt8[]) -> Vector{UInt8}

`header` is any object that `write_json` accepts as an object (a Dict or NamedTuple). `payload` is a
byte vector or a vector of byte vectors, which the encoder joins.
"""
function encode_frame(header, payload::AbstractVector{UInt8}=UInt8[])
    encode_frame(header, (payload,))
end

function encode_frame(header, parts::Union{Tuple,AbstractVector{<:AbstractVector{UInt8}}})
    io = IOBuffer()
    write_json(io, header)
    body = take!(io)
    payload_len = sum(length, parts; init=0)
    pad = payload_len > 0 ? mod(-(8 + length(body)), PAYLOAD_ALIGN) : 0
    header_len = length(body) + pad
    frame_len = 4 + header_len + payload_len
    frame_len <= typemax(UInt32) || throw(ArgumentError("frame of $frame_len bytes is too large to encode"))
    out = Vector{UInt8}(undef, 4 + frame_len)
    write_u32!(out, 1, frame_len)
    write_u32!(out, 5, header_len)
    copyto!(out, 9, body, 1, length(body))
    fill!(view(out, 9+length(body):8+header_len), 0x20)
    o = 9 + header_len
    for p in parts
        copyto!(out, o, p, 1, length(p))
        o += length(p)
    end
    out
end

"""
An incremental decoder: `feed!(d, bytes)` returns the complete frames. After a FramingError, the stream
cannot be used. When an incorrect frame follows correct frames in one chunk, `feed!` returns the correct
frames and throws at the next call. `d.error` holds the error immediately.
"""
mutable struct FrameDecoder
    max_frame_len::Int
    buf::Vector{UInt8}
    error::Union{Nothing,FramingError}
end
FrameDecoder(max_frame_len::Integer=MAX_FRAME_LEN) = FrameDecoder(Int(max_frame_len), UInt8[], nothing)

isidle(d::FrameDecoder) = isempty(d.buf)

function parse_header(bytes::AbstractVector{UInt8})
    raw = Vector{UInt8}(bytes)
    isvalid(String, raw) || throw(FramingError("bad_utf8", "header is not valid UTF-8"))
    h = try
        parse_json(raw)
    catch e
        e isa JSONError || rethrow()
        throw(FramingError("bad_json", "header is not valid JSON: $(e.msg)"))
    end
    h isa Dict{String,Any} || throw(FramingError("not_object", "header is not a JSON object"))
    h
end

function feed!(d::FrameDecoder, data::AbstractVector{UInt8})
    d.error === nothing || throw(d.error)
    append!(d.buf, data)
    frames = Frame[]
    buf = d.buf
    pos = 0  # the bytes used
    try
        while length(buf) - pos >= 4
            frame_len = Int(read_u32(buf, pos + 1))
            frame_len < 4 && throw(FramingError("frame_too_short", "frame_len $frame_len < 4"))
            frame_len > d.max_frame_len && throw(FramingError("frame_too_large", "frame_len $frame_len exceeds the limit of $(d.max_frame_len)"))
            stop = pos + 4 + frame_len
            length(buf) < stop && break
            header_len = Int(read_u32(buf, pos + 5))
            header_len > frame_len - 4 && throw(FramingError("header_too_long", "header_len $header_len > frame_len - 4 ($(frame_len - 4))"))
            header = parse_header(view(buf, pos+9:pos+8+header_len))
            push!(frames, Frame(header, buf[pos+9+header_len:stop]))
            pos = stop
        end
    catch e
        e isa FramingError || rethrow()
        d.error = e
        isempty(frames) && throw(e)
    finally
        pos > 0 && deleteat!(buf, 1:pos)
    end
    frames
end

"""Call at the end of the stream. Throws `truncated` when the decoder holds a part of a frame."""
function finish!(d::FrameDecoder)
    d.error === nothing || throw(d.error)
    if !isempty(d.buf)
        d.error = FramingError("truncated", "stream ended inside a frame")
        throw(d.error)
    end
    nothing
end

# ---------------------------------------------------------------------------------------------
# Connection (blocking)
# ---------------------------------------------------------------------------------------------

struct ConnectionClosed <: Exception
    msg::String
end

struct HandshakeRejected <: Exception
    reject::Dict{String,Any}
end
Base.showerror(io::IO, e::HandshakeRejected) = print(io, "HandshakeRejected: ", get(e.reject, "message", ""))

mutable struct Connection
    io::IO
    decoder::FrameDecoder
    pending::Vector{Frame}
    write_lock::ReentrantLock
end

"""Connects to the socket of the extension: a named pipe on Windows, a Unix socket in other systems."""
connect_agent(path::AbstractString) = Connection(Sockets.connect(path), FrameDecoder(MAX_HANDSHAKE_FRAME_LEN), Frame[], ReentrantLock())

function send_frame(c::Connection, header, payload=UInt8[])
    bytes = encode_frame(header, payload)
    lock(c.write_lock) do
        try
            write(c.io, bytes)
            flush(c.io)
        catch e
            e isa Union{Base.IOError,EOFError,ArgumentError} || rethrow()
            throw(ConnectionClosed(sprint(showerror, e)))
        end
    end
    nothing
end

"""Waits until a full frame arrives. Throws ConnectionClosed at the end of the stream."""
function recv_frame(c::Connection)
    while isempty(c.pending)
        chunk = try
            eof(c.io) ? UInt8[] : readavailable(c.io)
        catch e
            e isa Union{Base.IOError,EOFError} || rethrow()
            UInt8[]
        end
        if isempty(chunk)
            finish!(c.decoder)
            throw(ConnectionClosed("connection closed by the extension"))
        end
        append!(c.pending, feed!(c.decoder, chunk))
    end
    popfirst!(c.pending)
end

Base.close(c::Connection) = try close(c.io) catch end

function getppid_safe()
    try
        Int(ccall(:uv_os_getppid, Cint, ()))
    catch
        nothing
    end
end

"""A hello header for this Julia process. Keyword arguments add fields or replace them."""
function make_hello(token::AbstractString, kind::AbstractString, label::AbstractString; extra...)
    h = Dict{String,Any}(
        "type" => "hello",
        "protocol" => PROTOCOL_VERSION,
        "token" => String(token),
        "language" => "julia",
        "language_version" => string(VERSION),
        "agent_version" => "0.0.1",
        "kind" => String(kind),
        "label" => String(label),
        "pid" => getpid(),
        "cwd" => pwd(),
        "capabilities" => String["filter.regex"],
    )
    ppid = getppid_safe()
    ppid === nothing || (h["ppid"] = ppid)
    for (k, v) in extra
        h[String(k)] = v
    end
    h
end

"""Sends hello and returns the welcome header. Throws HandshakeRejected or ConnectionClosed."""
function handshake(c::Connection, hello::AbstractDict)
    send_frame(c, hello)
    reply = recv_frame(c).header
    t = get(reply, "type", nothing)
    if t == "welcome"
        c.decoder.max_frame_len = MAX_FRAME_LEN
        return reply
    elseif t == "reject"
        throw(HandshakeRejected(reply))
    end
    throw(ConnectionClosed("unexpected handshake reply $(repr(t))"))
end

end # module
