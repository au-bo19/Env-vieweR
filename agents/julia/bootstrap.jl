# The Env vieweR bootstrap for Julia REPLs. The line that "Env vieweR: Enable for Julia" adds to startup.jl
# includes this file:
#
#   haskey(ENV, "VARPANE_IPC") && isinteractive() && try; include(joinpath(ENV["VARPANE_AGENT_DIR"], "julia", "bootstrap.jl")); catch; end
#
# All code runs in one `let`, and the shared load code (load.jl) is included into a temporary module, so that nothing
# goes into Main. The file loads the agent only when the depot of Env vieweR (VARPANE_JULIA_DEPOT) already contains a
# precompiled copy. It restores LOAD_PATH and DEPOT_PATH, and it starts the REPL agent. It prints nothing, whatever
# happens.
#
# In an IJulia kernel (Julia started with `-i -e "import IJulia; IJulia.run_kernel()"`), startup.jl also runs,
# before IJulia loads. The line then stays dormant: the snippet of the Jupyter bridge starts the kernel
# agent instead.
#
# The functions of load.jl are defined after this block started, so each call into them goes through
# invokelatest (world age).
let t0 = time_ns(), L = Base.include(Module(), joinpath(@__DIR__, "load.jl"))
    if Base.invokelatest(L.kernel_launch)
        Base.invokelatest(L.note, "an IJulia kernel launch: the startup line stays dormant (the Jupyter bridge starts the kernel agent)")
    else
        mod = Base.invokelatest(L.load_agent, get(ENV, "VARPANE_JULIA_DEPOT", ""))
        if mod !== nothing
            try
                Base.invokelatest(getglobal(mod, :start), :repl; load_ms=(time_ns() - t0) / 1e6)
            catch err
                Base.invokelatest(L.note, "start failed: " * sprint(showerror, err))
            end
        end
    end
end
