# A live handshake against the real TypeScript IPC server (test/support/handshake-server.ts).
@testset "live handshake" begin
    node = Sys.which("node")
    if node === nothing
        @warn "node is not on PATH; skipping the live handshake"
        return
    end
    script = joinpath(REPO, "test", "support", "handshake-server.ts")
    inp = Pipe()
    outp = Pipe()
    proc = run(pipeline(Cmd(`$node $script`; dir=REPO), stdin=inp, stdout=outp, stderr=devnull); wait=false)
    close(inp.out)
    close(outp.in)
    next_event(name) = begin
        while true
            line = readline(outp)
            isempty(line) && eof(outp) && error("server exited before $name")
            ev = parse_json(line)
            ev["event"] == name && return ev
        end
    end
    try
        listening = next_event("listening")
        ipc, token = listening["ipc"], listening["token"]

        @testset "welcome, then a request and its response" begin
            conn = connect_agent(ipc)
            welcome = handshake(conn, make_hello(token, "repl", "Julia test"; frontend="Test"))
            @test welcome["type"] == "welcome"
            @test welcome["protocol"] == PROTOCOL_VERSION
            session = next_event("session")
            @test session["session_id"] == welcome["session_id"]
            @test session["hello_valid"] == true
            req = recv_frame(conn).header
            @test req["type"] == "request" && req["method"] == "list_variables"
            send_frame(conn, Dict("type" => "event", "method" => "idle", "params" => Dict("generation" => 1)))
            send_frame(conn, Dict("type" => "response", "id" => req["id"], "result" => Dict(
                "generation" => 1, "busy" => false, "full" => true, "removed" => String[],
                "vars" => [Dict("name" => "x", "path" => [Dict("name" => "x")], "type_name" => "Int64", "kind" => "scalar",
                                "summary" => "1", "has_children" => false, "viewable" => false)],
            )))
            @test next_event("agent_event")["valid"] == true
            resp = next_event("response")
            @test resp["ok"] == true
            close(conn)
        end

        @testset "wrong token closes the connection" begin
            conn = connect_agent(ipc)
            @test_throws ConnectionClosed handshake(conn, make_hello("0"^32, "repl", "bad token"))
            close(conn)
        end

        @testset "unsupported protocol is rejected" begin
            conn = connect_agent(ipc)
            err = try
                handshake(conn, make_hello(token, "repl", "future"; protocol=99))
                nothing
            catch e
                e
            end
            @test err isa HandshakeRejected
            @test err.reject["supported"] == [1, 1]
            close(conn)
        end
    finally
        close(inp)
        wait(proc)
    end
end
