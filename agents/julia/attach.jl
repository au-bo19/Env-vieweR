# "Env vieweR: Attach to Session…" for a Julia REPL in a terminal. The command types
#
#   Base.invokelatest(include(raw"<agents>/julia/attach.jl"), raw"<attach file>")
#
# (invokelatest: the function that this file defines is newer than the REPL statement that calls it.)
#
# The value of this file is a function of the path of the single-use attach file. The file contains the socket path and
# the token (so that nobody types the token into the REPL or its history), the log folder of Env vieweR and its Julia
# depot. The function reads the file and deletes it immediately. Then it loads and starts the REPL agent. If the
# environment of the session already has VARPANE_IPC (and the other variables), the session uses those values and
# ignores the ones in the file. The function defines nothing in Main, prints nothing, and returns nothing.
let L = Base.include(Module(), joinpath(@__DIR__, "load.jl"))
    # The extension writes flat JSON with string values only. This function reads exactly that, before the agent
    # (and its JSON parser) is loaded.
    fields = function (text)
        d = Dict{String,String}()
        for m in eachmatch(r"\"(\w+)\"\s*:\s*\"((?:[^\"\\]|\\.)*)\"", text)
            d[m.captures[1]] = unescape_string(m.captures[2])
        end
        d
    end
    function (file)
        try
            text = try
                read(file, String)
            catch
                ""
            end
            try
                rm(file; force=true)
            catch
            end
            d = fields(text)
            pick(env, key) = (v = get(ENV, env, ""); isempty(v) ? get(d, key, "") : v)
            ipc, token = get(ENV, "VARPANE_IPC", ""), get(ENV, "VARPANE_TOKEN", "")
            if isempty(ipc) || isempty(token)
                ipc, token = get(d, "ipc", ""), get(d, "token", "")
            end
            if isempty(ipc) || isempty(token)
                L.note("attach: no socket (no VARPANE_IPC and no readable attach file)")
                return nothing
            end
            mod = L.load_agent(pick("VARPANE_JULIA_DEPOT", "julia_depot"))
            mod === nothing && return nothing
            settings = Dict{String,String}(k => d[k] for k in ("memory_reserve_mb", "too_slow_s") if haskey(d, k))
            Base.invokelatest(getglobal(mod, :start), :repl; ipc=ipc, token=token, log_dir=pick("VARPANE_LOG_DIR", "log_dir"), settings=settings)
        catch err
            L.note("attach failed: " * sprint(showerror, err))
        end
        nothing
    end
end
