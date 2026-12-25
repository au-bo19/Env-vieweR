# The available memory and the budget.
#
# Sys.total_memory() applies cgroup limits, and Sys.free_memory() reads the cgroup on Linux. On Windows, both come from
# GlobalMemoryStatusEx and ignore Job Object limits, and free_memory gives only the physical memory, not the commit. So
# on Windows, this module adds the commit that is left. It also adds the limits of the job of the process, minus the
# commit of the process (QueryInformationJobObject(NULL) shows only the innermost job).
#
# Budget = available - reserve. Reserve = the larger of 1 GB and 10% of the RAM or of the limit. In Julia, the
# reserve is the real protection: an allocation that fails inside the compiler or the collector ends the
# process. Only the OutOfMemoryError of an array allocation can be caught.

const RESERVE_MIN = Ref(1 << 30)
const RESERVE_FRAC = Ref(0.10)
"""For tests: a function that returns (total, available), to use instead of the values of the operating system."""
const MEMORY_OVERRIDE = Ref{Any}(nothing)

_u64(b::Vector{UInt8}, o::Int) = Int(reinterpret(UInt64, b[o+1:o+8])[1])

function memory_status()
    ov = MEMORY_OVERRIDE[]
    ov === nothing || return ov()::Tuple{Int,Int}
    total = Int(Sys.total_memory())
    avail = Int(Sys.free_memory())
    if Sys.iswindows()
        try
            ms = zeros(UInt8, 64)
            ms[1:4] .= reinterpret(UInt8, [UInt32(64)])
            if ccall((:GlobalMemoryStatusEx, "kernel32"), stdcall, Int32, (Ptr{UInt8},), ms) != 0
                avail = min(avail, _u64(ms, 32))  # the commit that is left
            end
            pmc = zeros(UInt8, 80)
            pmc[1:4] .= reinterpret(UInt8, [UInt32(80)])
            h = ccall((:GetCurrentProcess, "kernel32"), stdcall, Ptr{Cvoid}, ())
            ccall((:K32GetProcessMemoryInfo, "kernel32"), stdcall, Int32, (Ptr{Cvoid}, Ptr{UInt8}, UInt32), h, pmc, 80)
            commit = _u64(pmc, 72)
            job = zeros(UInt8, 144)  # JOBOBJECT_EXTENDED_LIMIT_INFORMATION
            if ccall((:QueryInformationJobObject, "kernel32"), stdcall, Int32,
                    (Ptr{Cvoid}, Cint, Ptr{UInt8}, UInt32, Ptr{UInt32}), C_NULL, 9, job, 144, C_NULL) != 0
                flags = reinterpret(UInt32, job[17:20])[1]
                if flags & 0x100 != 0  # JOB_OBJECT_LIMIT_PROCESS_MEMORY
                    lim = _u64(job, 112)
                    total = min(total, lim)
                    avail = min(avail, max(0, lim - commit))
                end
                if flags & 0x200 != 0  # JOB_OBJECT_LIMIT_JOB_MEMORY
                    lim = _u64(job, 120)
                    total = min(total, lim)
                    avail = min(avail, max(0, lim - commit))
                end
            end
        catch err
            log_exception("reading the memory status failed", err)
        end
    end
    (total, avail)
end

"""(budget, reserve): the memory that an operation can allocate now. The reserve is the envViewer.memoryReserveMB
setting when it is set (CONFIG.memory_reserve_bytes), else the larger of RESERVE_MIN and RESERVE_FRAC of the total."""
function memory_budget()
    total, avail = memory_status()
    fixed = CONFIG.memory_reserve_bytes
    reserve = fixed > 0 ? fixed : max(RESERVE_MIN[], round(Int, RESERVE_FRAC[] * total))
    max(0, avail - reserve), reserve
end

_mb(b::Real) = b >= 1e9 ? string(round(b / 1e9; digits=1), " GB") : string(max(1, round(Int, b / 1e6)), " MB")

too_large_error(needed::Integer, available::Integer, verb::AbstractString) =
    ProtoError("TOO_LARGE", "$verb needs about $(_mb(needed)), but only $(_mb(max(0, available))) is available.",
        Dict{String,Any}("needed_bytes" => Int(needed), "available_bytes" => Int(max(0, available))))

"""TOO_LARGE after an allocation failed: the value of the budget was wrong, so the reply gives none (the grid then shows
"… needs more memory than is available.")."""
out_of_memory_error(needed::Integer, verb::AbstractString) =
    ProtoError("TOO_LARGE", "$verb ran out of memory. It needs about $(_mb(needed)).", Dict{String,Any}("needed_bytes" => Int(needed)))

too_slow_error(ms::Real, verb::AbstractString) =
    ProtoError("TOO_SLOW", "$verb would take about $(max(1, round(Int, ms / 1000))) seconds.", Dict{String,Any}("estimated_ms" => round(Int, ms)))

"""
Throws TOO_LARGE when `needed` bytes are more than the budget. Before the refusal, it runs one full collection. The
worker's young collection does not free the snapshots of an earlier job, because a collection during the job promotes
them (measured: 8-9 B/row at 30M rows). The free memory still counts them as used. This happens only before a refusal,
on the worker, while the session is idle.
"""
function check_memory(needed::Integer, verb::AbstractString)
    b, _ = memory_budget()
    if needed > b
        GC.gc(true)
        b, _ = memory_budget()
    end
    needed > b && throw(too_large_error(needed, b, verb))
    nothing
end

# ---- time ----------------------------------------------------------------------------------------------
# ns for each row at 1M rows on one thread (measured), divided by the measured speed-up of the parallel version
# on 16 threads. Sorts scale by n log n. Completed operations refine the rate.

const RATE_1T = Dict{Symbol,Float64}(:sort_num => 75.0, :sort_str => 165.0, :filter => 30.0, :profile => 5.0)
const SPEEDUP_16 = Dict{Symbol,Float64}(:sort_num => 10.0, :sort_str => 8.0, :filter => 9.0, :profile => 1.2)
const RATES = Dict{Symbol,Float64}()
const RATES_LOCK = ReentrantLock()
# The TOO_SLOW limit is a setting: CONFIG.too_slow_ms (30 s by default).
const CONFIRM_S = 60.0

job_threads() = max(1, Threads.nthreads(:default) - (Threads.threadpool() === :default ? 1 : 0))

function rate(kind::Symbol)
    r = lock(() -> get(RATES, kind, nothing), RATES_LOCK)
    r !== nothing && return r
    t = min(job_threads(), 16)
    s = get(SPEEDUP_16, kind, 1.0)
    get(RATE_1T, kind, 50.0) / (1 + (t - 1) * (s - 1) / 15)
end

_scale(kind::Symbol, n::Int) = kind in (:sort_num, :sort_str) && n > 1 ? n * log2(n) / log2(1_000_000) : Float64(n)

estimate_ms(kind::Symbol, n::Int) = rate(kind) * _scale(kind, n) / 1e6

function observe!(kind::Symbol, n::Int, seconds::Real)
    (n < 100_000 || seconds <= 0) && return
    r = seconds * 1e9 / _scale(kind, n)
    lock(RATES_LOCK) do
        old = get(RATES, kind, nothing)
        RATES[kind] = old === nothing ? r : 0.5 * old + 0.5 * r
    end
    nothing
end

# The calibration: the first sort of each kind over CALIBRATE_OVER rows first sorts the first CALIBRATE_ROWS
# rows of its own snapshot, inside the job. Only after that, it decides about TOO_SLOW.
const CALIBRATE_OVER = 4_000_000
const CALIBRATE_ROWS = 1_000_000
const CALIBRATED = Set{Symbol}()

needs_calibration(kind::Symbol, n::Int) = n > CALIBRATE_OVER && !lock(() -> kind in CALIBRATED, RATES_LOCK)

function calibrated!(kind::Symbol, n::Int, seconds::Real)
    lock(() -> push!(CALIBRATED, kind), RATES_LOCK)
    observe!(kind, max(n, 100_000), seconds)
end

"""For tests: remove the measured rates."""
reset_rates!() = lock(RATES_LOCK) do
    empty!(RATES)
    empty!(CALIBRATED)
end
