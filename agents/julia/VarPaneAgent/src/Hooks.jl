# Idle and busy events. Nothing runs on a timer while the session is idle: a poll runs only between a busy
# event that the flag of VSCodeServer shows and the next idle event.
#
# | Session                            | Busy event                                  | Idle event          |
# | plain REPL, typed input            | the ast_transforms entry of the agent (a side effect) | the next prompt draw |
# | Julia extension, typed input       | the same                                    | the next prompt draw |
# | Julia extension, Shift+Enter       | a prompt draw that sees IS_BACKEND_WORKING[] | the poll           |
#
# The hooks run on the REPL thread, at each evaluation and each key: they read two flags, put one event at
# most on a buffered Channel (which never yields), and catch all exceptions.

const VSC_FLAG = Ref{Any}(nothing)        # VSCodeServer.IS_BACKEND_WORKING after the agent finds it
const WRAPPED_PROMPTS = IdSet{Any}()

"""The busy flag of VSCodeServer. Safe on all threads (it reads only the cached Ref)."""
function vsc_working()::Bool
    r = VSC_FLAG[]
    r === nothing && return false
    try
        return r[] === true
    catch
        return false
    end
end

"""Looks for VSCodeServer in Base.loaded_modules (only on the REPL thread) until it finds it."""
function find_vsc!()
    VSC_FLAG[] === nothing || return true
    m = get(Base.loaded_modules, PKG_VSCODESERVER, nothing)  # on the REPL thread
    m === nothing && return false
    if isdefined(m, :IS_BACKEND_WORKING)
        VSC_FLAG[] = getglobal(m, :IS_BACKEND_WORKING)
        log_info("VSCodeServer found: watching IS_BACKEND_WORKING")
        return true
    end
    false
end

"""The ast_transforms entry: marks the session as busy and returns the input without change."""
function on_ast(@nospecialize(ast))
    try
        mark_busy!()
    catch
    end
    ast
end

function mark_busy!()
    a = AGENT[]
    a === nothing && return
    touch_activity!()
    if !a.busy[]
        a.busy[] = true
        n = Threads.atomic_add!(a.exec_count, 1) + 1
        put!(a.events, ("busy", Dict{String,Any}("exec_count" => n)))
    end
    nothing
end

"""Called at each prompt draw (and key)."""
function on_prompt()
    a = AGENT[]
    a === nothing && return
    touch_activity!()  # a user types: the warm-up waits (Warmup.jl)
    find_vsc!()
    w = vsc_working()
    if a.busy[] && !w && !a.polling[]
        a.busy[] = false
        put!(a.q, (:idle,))
    elseif !a.busy[] && w
        mark_busy!()
        start_poll!(a)
    end
    nothing
end

"""Polls the flag of VSCodeServer every busy_poll_ms until it becomes false. Then marks the session as idle."""
function start_poll!(a)
    a.polling[] && return
    a.polling[] = true
    body = () -> begin
        try
            while vsc_working() && !a.stopped[]
                sleep(CONFIG.busy_poll_ms / 1000)
            end
        catch err
            log_exception("busy poll failed", err)
        end
        a.polling[] = false
        if a.busy[]
            a.busy[] = false
            put!(a.q, (:idle,))
        end
    end
    spawn_default(body)
    nothing
end

# ---- IJulia kernels ------------------------------------------------------------------------------------
# push_preexecute_hook is the busy event. The idle event needs push_postexecute_hook (after success) and
# push_posterror_hook (after an error, only that hook fires). IJulia runs each hook through invokelatest, in
# its request task on thread 1 of the kernel. Each hook is a callable struct (IJulia keeps them in a
# Function[]), and each catches all exceptions: IJulia would print an exception into the cell.

struct KernelBusyHook <: Function end
function (::KernelBusyHook)()
    try
        mark_busy!()
    catch
    end
    nothing
end

struct KernelIdleHook <: Function end
function (::KernelIdleHook)()
    try
        a = AGENT[]
        if a !== nothing
            a.busy[] = false
            put!(a.q, (:idle,))
        end
    catch
    end
    nothing
end

const KERNEL_HOOKS = Ref{Any}(nothing)   # (IJulia, busy hook, idle hook) while installed

function install_kernel_hooks!(IJ::Module)
    remove_kernel_hooks!()
    busy, idle = KernelBusyHook(), KernelIdleHook()
    Base.invokelatest(getglobal(IJ, :push_preexecute_hook), busy)
    Base.invokelatest(getglobal(IJ, :push_postexecute_hook), idle)
    Base.invokelatest(getglobal(IJ, :push_posterror_hook), idle)
    KERNEL_HOOKS[] = (IJ, busy, idle)
    nothing
end

function remove_kernel_hooks!()
    h = KERNEL_HOOKS[]
    h === nothing && return nothing
    KERNEL_HOOKS[] = nothing
    IJ, busy, idle = h
    for (f, x) in ((:pop_preexecute_hook, busy), (:pop_postexecute_hook, idle), (:pop_posterror_hook, idle))
        try
            Base.invokelatest(getglobal(IJ, f), x)
        catch
        end
    end
    nothing
end

"""A task on the :default pool when the REPL thread is not in it. Else on this thread."""
function spawn_default(f)
    if Threads.threadpool() === :interactive && Threads.nthreads(:default) >= 1
        Threads.@spawn :default f()
    else
        @async f()
    end
end

"""A prompt_prefix wrapper. It chains to the previous prefix (VSCodeServer also wraps it)."""
struct PrefixHook <: Function
    prev::Any
end
function (h::PrefixHook)()
    try
        on_prompt()
    catch
    end
    p = h.prev
    p isa Function ? p() : p
end

"""Wraps the prompt_prefix of each LineEdit prompt mode that is not wrapped yet (REPL thread)."""
function wrap_prompts!(repl)
    isdefined(repl, :interface) || return 0
    R = parentmodule(typeof(repl))
    isdefined(R, :LineEdit) || return 0
    P = getglobal(getglobal(R, :LineEdit), :Prompt)
    k = 0
    for m in repl.interface.modes
        (m isa P && !(m in WRAPPED_PROMPTS)) || continue
        m.prompt_prefix = PrefixHook(m.prompt_prefix)
        push!(WRAPPED_PROMPTS, m)
        k += 1
    end
    k
end

"""Scans the prompt modes again at idle events: Pkg mode is made at its first use."""
function rewrap_prompts!()
    try
        isdefined(Base, :active_repl) || return
        wrap_prompts!(Base.active_repl)
    catch
    end
    nothing
end

"""Installs the REPL hooks. From atreplinit (before the backend exists) or later (attach)."""
function install_repl_hooks(repl)
    try
        R = parentmodule(typeof(repl))
        backend = isdefined(Base, :active_repl_backend) ? Base.active_repl_backend : nothing
        if backend !== nothing && hasproperty(backend, :ast_transforms)
            push!(backend.ast_transforms, on_ast)
        elseif isdefined(R, :repl_ast_transforms)
            push!(getglobal(R, :repl_ast_transforms), on_ast)
        end
        @async begin
            try
                t0 = time()
                while !isdefined(repl, :interface) && time() - t0 < CONFIG.repl_wait_s
                    sleep(0.05)
                end
                n = wrap_prompts!(repl)
                log_info("REPL hooks installed ($n prompt modes, $(typeof(repl)))")
            catch err
                log_exception("wrapping the prompt failed", err)
            end
        end
    catch err
        log_exception("installing REPL hooks failed", err)
    end
    nothing
end
