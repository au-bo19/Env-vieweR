"""
The Env vieweR agent for Julia sessions (standard library only. Refer to docs/DESIGN.md).

agents/julia/bootstrap.jl loads it from the startup.jl line that "Env vieweR: Enable for Julia" adds.
It never imports a data package: it uses DataFrames, Tables, CategoricalArrays, PooledArrays, Arrow and
TimeZones only when the session loaded them. Entry points: `start`, `stop`, `attach`.
"""
module VarPaneAgent

using Sockets
# Base exports IdSet only from Julia 1.11. The minimum version is 1.10.
using Base: IdSet

include("MiniJSON.jl")
include("Protocol.jl")

using .MiniJSON: parse_json, write_json, json_string
import .Protocol

include("Config.jl")
include("Log.jl")
include("Errors.jl")
include("Packages.jl")
include("Page.jl")
include("Classify.jl")
include("Summary.jl")
include("Columns.jl")
include("Memory.jl")
include("Jobs.jl")
include("Engine.jl")
include("Adapters.jl")
include("Paths.jl")
include("Listing.jl")
include("Views.jl")
include("Service.jl")
include("Hooks.jl")
include("Agent.jl")
include("Warmup.jl")
include("Workload.jl")

if ccall(:jl_generating_output, Cint, ()) == 1
    precompile_workload()
end

end # module
