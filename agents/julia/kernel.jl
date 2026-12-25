# Env vieweR in an IJulia kernel. The Jupyter bridge sends a snippet through executeCode of the Jupyter extension. The
# snippet includes this file into a temporary module and calls its value with the URI of the notebook:
#
#   let f = joinpath(get(ENV, "VARPANE_AGENT_DIR", ""), "julia", "kernel.jl"); haskey(ENV, "VARPANE_IPC") && isfile(f) &&
#       try; Base.invokelatest(Base.include(Module(), f), "<document uri>"); catch; end; end; nothing
#
# The function
# 1. puts back the execution count of IJulia: IJulia counts each request that is not silent as a cell (`n += 1`), so the
#    user's next cell would show a skipped number. The function does this only when IJulia._default_kernel has an Int
#    field `n` (IJulia 1.34). `ans` becomes `nothing` (accepted).
# 2. loads the agent as bootstrap.jl does (load.jl), and starts it in kernel mode with the link ID.
# The function defines nothing in Main and prints nothing.
let L = Base.include(Module(), joinpath(@__DIR__, "load.jl"))
    ijulia = Base.PkgId(Base.UUID("7073ff75-c697-5162-941a-fcdaad2a7d2a"), "IJulia")
    restore_count = function ()
        try
            IJ = get(Base.loaded_modules, ijulia, nothing)
            IJ === nothing && return false
            isdefined(IJ, :_default_kernel) || return false
            k = getglobal(IJ, :_default_kernel)
            k === nothing && return false
            hasfield(typeof(k), :n) || return false
            n = getfield(k, :n)
            (n isa Int && n > 0) || return false
            k.n = n - 1  # the setproperty! of IJulia keeps IJulia.n the same
            return true
        catch
            return false
        end
    end
    function (link_id)
        t0 = time_ns()
        restore_count()
        try
            mod = L.load_agent(get(ENV, "VARPANE_JULIA_DEPOT", ""))
            mod === nothing && return nothing
            Base.invokelatest(getglobal(mod, :start), :kernel; link_id=string(link_id), load_ms=(time_ns() - t0) / 1e6)
        catch err
            L.note("kernel start failed: " * sprint(showerror, err))
        end
        nothing
    end
end
