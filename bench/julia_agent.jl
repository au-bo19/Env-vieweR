# The agent benchmark for Julia. Run it with
#   node scripts/bench-julia.mjs        (scratch environment, scratch depot. Writes bench/results/julia-agent-<date>.json)
# It measures, in the agent:
# - open_view and the first 256 × 20 page, and the first 100 × 20 page, on the 30M × 20 reference DataFrame
#   (30 runs each, p50/p95/max), and the first call of each separately (it includes the compilation);
# - the same through a real pipe with the tasks of the agent (round trip);
# - a list of 1,000 mixed variables, full and differences (100 runs);
# - the cost of the hooks for each user command.
using VarPaneAgent
using Sockets, Statistics, Dates
const V = VarPaneAgent
include(joinpath(@__DIR__, "frames.jl"))

np(n) = Any[Dict{String,Any}("name" => n)]
req(s, m; kw...) = V.handle(s, m, Dict{String,Any}(String(k) => v for (k, v) in kw))
stats(xs) = (s = sort(xs .* 1000); Dict("p50" => round(s[cld(end, 2)]; digits=3), "p95" => round(s[ceil(Int, 0.95 * end)]; digits=3),
    "max" => round(s[end]; digits=3), "n" => length(s)))

function open_and_page(s, name, count, ncols)
    o, _ = req(s, "open_view"; path=np(name))
    h, parts = req(s, "get_page"; view_id=o["view_id"], row_start=0, row_count=count, columns=Any[0:ncols-1...])
    V.Protocol.encode_frame(Dict("type" => "response", "id" => 1, "result" => h), parts)
    req(s, "close_view"; view_id=o["view_id"])
    sum(length, parts)
end

function main(out)
    res = Dict{String,Any}("julia" => string(VERSION), "threads" => Threads.nthreads(), "date" => string(now()))
    t = @elapsed ref = reference_df(30_000_000)
    res["build_s"] = round(t; digits=1)
    s = V.Service(Dict{Symbol,Any}(:ref_df => ref))
    V.refresh_type_cache!()
    # As in a session: an idle event after `using DataFrames` starts the warm-up on a :default thread.
    res["warmup_ms"] = round(1000 * @elapsed(fetch(Threads.@spawn :default V.warm_dataframes())); digits=1)
    res["first_open_page_256x20_after_warmup_ms"] = round(1000 * @elapsed(open_and_page(s, "ref_df", 256, 20)); digits=2)
    res["open_page_256x20"] = stats([@elapsed(open_and_page(s, "ref_df", 256, 20)) for _ in 1:30])
    res["open_page_100x20"] = stats([@elapsed(open_and_page(s, "ref_df", 100, 20)) for _ in 1:30])
    o, _ = req(s, "open_view"; path=np("ref_df"))
    res["page_256x20_any_offset"] = stats([@elapsed(req(s, "get_page"; view_id=o["view_id"], row_start=rand(0:29_999_000), row_count=256, columns=Any[0:19...])) for _ in 1:100])
    res["page_bytes_256x20"] = open_and_page(s, "ref_df", 256, 20)

    # 1,000 mixed variables
    ns = Dict{Symbol,Any}()
    for i in 1:1000
        k = i % 10
        ns[Symbol("v$i")] = k == 0 ? i : k == 1 ? float(i) : k == 2 ? "string $i" : k == 3 ? [1, 2, i] : k == 4 ? Dict("a" => i, "b" => [i]) :
            k == 5 ? rand(100) : k == 6 ? (i, "t") : k == 7 && i <= 200 ? light_df(1000) : k == 8 ? (x -> x + i) : (j for j in 1:i)
    end
    sl = V.Service(ns)
    res["first_listing_1000_ms"] = round(1000 * @elapsed(req(sl, "list_variables")); digits=2)
    res["listing_1000_full"] = stats([@elapsed(req(sl, "list_variables")) for _ in 1:100])
    g = req(sl, "list_variables")[1]["generation"]
    res["listing_1000_diff"] = stats([@elapsed(req(sl, "list_variables"; since_generation=g)) for _ in 1:100])

    # the hooks for each user command: the ast_transforms entry and the prompt wrapper (no agent connected)
    hook = V.PrefixHook("julia> ")
    V.on_ast(:x); hook()
    res["hook_ms_per_command"] = round(1000 * (@elapsed(for _ in 1:10_000; V.on_ast(:x); hook(); end)) / 10_000; digits=5)

    # the round trip through a real pipe, with the tasks of the agent
    path = Sys.iswindows() ? "\\\\.\\pipe\\varpane-bench-$(rand(UInt32))" : joinpath(tempdir(), "varpane-bench.sock")
    server = listen(path)
    a = V.start(:none; ns=Dict{Symbol,Any}(:ref_df => ref), ipc=path, token="bench", hooks=false)
    sock = accept(server)
    dec = V.Protocol.FrameDecoder()
    inbox = Any[]
    next() = (while isempty(inbox); append!(inbox, V.Protocol.feed!(dec, readavailable(sock))); end; popfirst!(inbox))
    next()
    write(sock, V.Protocol.encode_frame(Dict("type" => "welcome", "protocol" => 1, "session_id" => "bench", "extension_version" => "bench")))
    id = 0
    function rt(method, params)
        id += 1
        write(sock, V.Protocol.encode_frame(Dict("type" => "request", "id" => id, "method" => method, "params" => params)))
        while true
            f = next()
            f.header["type"] == "response" && f.header["id"] == id && return f
        end
    end
    function rt_open_page(count)
        o = rt("open_view", Dict("path" => np("ref_df"))).header["result"]
        rt("get_page", Dict("view_id" => o["view_id"], "row_start" => 0, "row_count" => count, "columns" => collect(0:19)))
        rt("close_view", Dict("view_id" => o["view_id"]))
    end
    rt_open_page(256)
    res["roundtrip_open_page_256x20"] = stats([@elapsed(rt_open_page(256)) for _ in 1:30])
    V.stop("bench")
    close(sock); close(server)

    res["targets"] = Dict("open_page_ms" => 200, "listing_1000_ms" => 20, "hook_ms" => 0.1)
    open(out, "w") do io
        V.write_json(io, res)
    end
    V.json_string(res)
end

println(main(ARGS[1]))
