using Test
using VarPaneAgent
using VarPaneAgent.MiniJSON
using VarPaneAgent.Protocol

const REPO = normpath(joinpath(@__DIR__, "..", "..", "..", ".."))
const CASES = parse_json(read(joinpath(REPO, "protocol", "conformance", "framing", "cases.json")))

hex2bytes_(s) = isempty(s) ? UInt8[] : hex2bytes(s)

"Gives `data` in chunks of `size` (0 = complete). Returns (frames, error kind or nothing)."
function run_decoder(data::Vector{UInt8}, size::Int, max_len::Integer)
    d = FrameDecoder(max_len)
    frames = Frame[]
    try
        step = size == 0 ? max(1, length(data)) : size
        for i in 1:step:length(data)
            append!(frames, feed!(d, view(data, i:min(i + step - 1, length(data)))))
        end
        finish!(d)
    catch e
        e isa FramingError || rethrow()
        return frames, e.kind
    end
    frames, nothing
end

"JSON equality as the other runners see it: 1000 == 1000.0, the dict key order is ignored."
jsoneq(a, b) = a == b
jsoneq(a::AbstractDict, b::AbstractDict) = length(a) == length(b) && all(k -> haskey(b, k) && jsoneq(a[k], b[k]), keys(a))
jsoneq(a::AbstractVector, b::AbstractVector) = length(a) == length(b) && all(jsoneq(x, y) for (x, y) in zip(a, b))

@testset "VarPaneAgent" begin
    @testset "framing conformance: decode" begin
        for case in CASES["decode"], (mode, size) in (("whole", 0), ("bytewise", 1), ("7-byte chunks", 7))
            frames, err = run_decoder(hex2bytes_(case["input_hex"]), size, get(case, "max_frame_len", CASES["default_max_frame_len"]))
            expect = case["expect"]
            ok = err == get(expect, "error", nothing) &&
                 length(frames) == length(expect["frames"]) &&
                 all(jsoneq(f.header, w["header"]) && bytes2hex(f.payload) == w["payload_hex"] for (f, w) in zip(frames, expect["frames"]))
            ok || @info "failed" case = case["name"] mode err frames
            @test ok
        end
    end

    @testset "framing conformance: encode" begin
        for case in CASES["encode"]
            payload = hex2bytes_(case["payload_hex"])
            bytes = encode_frame(case["header"], payload)
            frame_len = Int(Protocol.read_u32(bytes, 1))
            header_len = Int(Protocol.read_u32(bytes, 5))
            @test frame_len == length(bytes) - 4
            @test frame_len == 4 + header_len + length(payload)
            isempty(payload) || @test mod(8 + header_len, 8) == 0
            frames, err = run_decoder(bytes, 0, CASES["default_max_frame_len"])
            @test err === nothing
            @test length(frames) == 1 && jsoneq(frames[1].header, case["header"]) && bytes2hex(frames[1].payload) == case["payload_hex"]
        end
        f, _ = run_decoder(encode_frame(Dict("a" => 1), [UInt8[1, 2], UInt8[3]]), 0, 1 << 20)
        @test f[1].payload == UInt8[1, 2, 3]
    end

    @testset "MiniJSON" begin
        @test parse_json("""{"a":[1,2.5,-3e2,true,false,null],"b":"x\\u00e9\\ud83d\\ude00"}""") ==
              Dict("a" => Any[1, 2.5, -300.0, true, false, nothing], "b" => "xé😀")
        @test parse_json("9223372036854775808") == 9.223372036854775808e18  # too large for Int64 → Float64
        @test_throws JSONError parse_json("\"\\ud800\"")
        @test_throws JSONError parse_json("[" ^ 600 * "]" ^ 600)
        @test json_string(Dict("k" => "a\"b\\c\n\u01")) == """{"k":"a\\"b\\\\c\\n\\u0001"}"""
        @test json_string((a = 1, b = [1.5f0, nothing], c = :sym, d = missing)) == """{"a":1,"b":[1.5,null],"c":"sym","d":null}"""
        @test_throws JSONError json_string(NaN)
        @test_throws JSONError json_string(Dict(1 => 2))
        for x in (0.1, 1e-300, 1.7976931348623157e308, -0.0, 123456789.25, 5e-324)
            @test parse_json(json_string(x)) === x
        end
        # Found by a fuzz test: numbers out of range threw ArgumentError out of the frame decoder. As in JavaScript
        # and Python, they are the nearest Float64.
        @test parse_json("1e309") === Inf
        @test parse_json("-1e309") === -Inf
        @test parse_json("1e-400") === 0.0
        @test parse_json("-1e-400") === -0.0
        @test parse_json("""{"n":1.7976931348623159e308}""")["n"] === Inf
    end

    @testset "fuzz findings" begin
        VA = VarPaneAgent
        # The request values in messages have a limit: an array of 20,000 elements took 5 s to print, 720 KB.
        @test VA.brief(Any[Dict("name" => "cfg") for _ in 1:20000]) == "an array of 20000 items"
        @test VA.brief("x"^100) == repr("x"^40 * "…")
        @test VA.brief("v9"; quoted=false) == "v9"
        @test VA.brief(Dict{String,Any}()) == "an object"
        t = @elapsed e = try
            VA.parse_keys(Any[Dict{String,Any}("name" => "c", "sortable" => true)], Any[Dict{String,Any}("col" => Any[Dict("name" => "cfg") for _ in 1:20000])])
        catch err
            err
        end
        @test e isa VA.ProtoError && e.code == "BAD_REQUEST" && length(e.message) < 100
        @test t < 0.5
        # A NUL in a name (Symbol() throws on it) is not a variable: NOT_FOUND, not INTERNAL.
        ns = Dict{Symbol,Any}(:x => 1)
        for p in (Any[Dict{String,Any}("name" => "a\0b")], Any[Dict{String,Any}("name" => "x"^2000)])
            err = try
                VA.resolve(ns, p)
            catch x
                x
            end
            @test err isa VA.ProtoError && err.code == "NOT_FOUND"
        end
        # Jobs never collect on their own thread: without an agent, the hook does nothing.
        @test VA.COLLECT_AFTER_JOB[](false) === nothing
    end

    include("handshake.jl")
    include("agent.jl")
    include("fixture.jl")
    include("faults.jl")
    include("kernel.jl")
    include("engine.jl")
end
