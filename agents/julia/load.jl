# The load code that bootstrap.jl (the startup.jl line), kernel.jl (the snippet of the Jupyter bridge) and
# attach.jl ("Env vieweR: Attach to Session…") share. Each includes this file into a temporary module
# (`Base.include(Module(), ".../load.jl")`), so that nothing goes into Main. Its value is a NamedTuple:
#
# - load_agent(depot): puts this folder (an implicit environment that contains VarPaneAgent/) at the end of LOAD_PATH,
#   and the compile-cache depot of Env vieweR at the end of DEPOT_PATH. Loads the agent only when it is already
#   precompiled for this Julia, so that a session never compiles it (that would add seconds and write into the user's
#   depot). Restores LOAD_PATH and DEPOT_PATH exactly. Returns the module, or nothing.
# - note(msg): one line in the log folder of Env vieweR. Nothing is ever printed.
# - kernel_launch(): true when this process started to run an IJulia kernel (`-e "import IJulia;
#   IJulia.run_kernel()"`, the kernelspec of IJulia. Older kernelspecs ran IJulia/src/kernel.jl as the program).
#   The startup.jl line then stays dormant: the snippet of the bridge starts the kernel agent.
# - is_kernel_launch(commands, program_file): the same rule on given inputs (for tests).
let
    here = @__DIR__
    id = Base.PkgId(Base.UUID("370917b8-0573-44bd-a6dc-d8fdacce4469"), "VarPaneAgent")
    note = function (msg)
        try
            dir = get(ENV, "VARPANE_LOG_DIR", "")
            isempty(dir) && (dir = joinpath(tempdir(), "varpane-logs"))
            mkpath(dir)
            open(joinpath(dir, "julia-$(getpid()).log"), "a") do io
                println(io, "bootstrap: ", msg)
            end
        catch
        end
        nothing
    end
    load_agent = function (depot)
        mod = nothing
        pushed_lp = false
        pushed_dp = false
        try
            if isdir(joinpath(here, "VarPaneAgent"))
                push!(LOAD_PATH, here)
                pushed_lp = true
                if !isempty(depot) && isdir(depot)
                    push!(DEPOT_PATH, depot)
                    pushed_dp = true
                end
                if Base.isprecompiled(id)
                    mod = Base.require(id)
                else
                    note("VarPaneAgent is not precompiled for Julia $(VERSION) yet, so the agent stays off (run \"Env vieweR: Precompile Julia Agent\")")
                end
            else
                note("no VarPaneAgent package next to $(here)")
            end
        catch err
            note("loading failed: " * sprint(showerror, err))
        finally
            if pushed_dp
                i = findlast(==(depot), DEPOT_PATH)
                i === nothing || deleteat!(DEPOT_PATH, i)
            end
            if pushed_lp
                i = findlast(==(here), LOAD_PATH)
                i === nothing || deleteat!(LOAD_PATH, i)
            end
        end
        mod
    end
    is_kernel_launch = function (commands, program_file)
        for c in commands
            c isa Pair || continue
            k, v = c
            (k == 'e' || k == 'E') && v isa AbstractString && occursin("IJulia", v) && occursin("run_kernel", v) && return true
        end
        pf = replace(String(program_file), '\\' => '/')
        endswith(pf, "/src/kernel.jl") && occursin("IJulia", pf)
    end
    kernel_launch = function ()
        cmds = try
            Base.unsafe_load_commands(Base.JLOptions().commands)
        catch
            Pair{Char,String}[]
        end
        try
            is_kernel_launch(cmds, PROGRAM_FILE)
        catch
            false
        end
    end
    (here=here, note=note, load_agent=load_agent, is_kernel_launch=is_kernel_launch, kernel_launch=kernel_launch)
end
