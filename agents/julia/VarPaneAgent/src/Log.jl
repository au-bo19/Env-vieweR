# The log file of the agent (safety rule 1): VARPANE_LOG_DIR/julia-<pid>.log, or tempdir()/varpane-logs.
# Nothing here ever writes to stdout or stderr, and nothing here throws. The module never uses the Logging
# macros: the active logger prints to the REPL.

mutable struct LogState
    path::String
    io::Union{Nothing,IOStream}
    size::Int
    failed::Bool
    level::Int  # 0 debug, 1 info, 2 warn
    lock::ReentrantLock
end

const LOG = LogState("", nothing, 0, false, 1, ReentrantLock())

function log_path()
    dir = get(ENV, "VARPANE_LOG_DIR", "")
    isempty(dir) && (dir = joinpath(tempdir(), "varpane-logs"))
    joinpath(dir, "julia-$(getpid()).log")
end

"""Attach: the log folder of the extension (from the attach file) when the environment gives none."""
function set_log_dir!(dir::AbstractString)
    try
        (isempty(dir) || !isempty(get(ENV, "VARPANE_LOG_DIR", ""))) && return nothing
        lock(LOG.lock) do
            LOG.io === nothing || (close(LOG.io); LOG.io = nothing)
            LOG.path = joinpath(dir, "julia-$(getpid()).log")
            LOG.failed = false
        end
    catch
    end
    nothing
end

function _log_open!()
    LOG.failed && return nothing
    LOG.io === nothing || return LOG.io
    try
        isempty(LOG.path) && (LOG.path = log_path())
        mkpath(dirname(LOG.path))
        LOG.io = open(LOG.path, "a")
        LOG.size = filesize(LOG.path)
    catch
        LOG.failed = true  # a log directory that cannot be written must not break anything
        LOG.io = nothing
    end
    LOG.io
end

function _log_rotate!()
    try
        io = LOG.io
        io === nothing || close(io)
        LOG.io = nothing
        mv(LOG.path, LOG.path * ".1"; force=true)
    catch
    end
    LOG.size = 0
end

function log_line(level::Int, msg::AbstractString)
    level < LOG.level && return nothing
    try
        lock(LOG.lock) do
            io = _log_open!()
            io === nothing && return
            tag = level == 0 ? "DEBUG" : level == 1 ? "INFO" : "WARN"
            line = string(_timestamp(), " ", tag, " [t", Threads.threadid(), "] ", msg, "\n")
            write(io, line)
            flush(io)
            LOG.size += sizeof(line)
            LOG.size > CONFIG.log_max_bytes && _log_rotate!()
        end
    catch
    end
    nothing
end

function _timestamp()
    t = time()
    s = floor(Int, t)
    ms = floor(Int, (t - s) * 1000)
    # Libc.strftime is available without Dates.
    string(Libc.strftime("%Y-%m-%d %H:%M:%S", s), ".", lpad(ms, 3, '0'))
end

log_debug(msg) = log_line(0, msg)
log_info(msg) = log_line(1, msg)
log_warn(msg) = log_line(2, msg)

"""Logs an exception with its backtrace (from inside a `catch`)."""
function log_exception(msg::AbstractString, err, bt=catch_backtrace())
    text = try
        io = IOBuffer()
        showerror(io, err, bt; backtrace=true)
        String(take!(io))
    catch
        try
            string(typeof(err))
        catch
            "?"
        end
    end
    log_line(2, string(msg, ": ", first(text, 4000)))
end
