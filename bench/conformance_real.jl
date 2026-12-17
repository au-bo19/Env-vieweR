# The standard-v1 `big` table as a REAL DataFrame (npm run conformance:jl:real), made with threads from the
# fixture generator (agents/julia/VarPaneAgent/test/support/Fixture.jl), cell by cell:
#   id, f64 :: Vector{Int64}, Vector{Float64}           str_hi, str_lo :: Vector{Union{Missing,String}}
#   i64, i32 :: Vector{Int64}, Vector{Int32}            dt_tz :: Vector{ZonedDateTime} (America/New_York, ms)
#   cat :: CategoricalVector{Union{Missing,String}}     bool :: Vector{Bool}
#   i64_null :: Vector{Union{Missing,Int64}}            date :: Vector{Date}
# str_lo shares 20 String objects. Approximately 20 GB live at 30M × 30 (the Strings of str_hi and the
# ZonedDateTime elements of dt_tz are boxed). It needs the scratch environment.
using DataFrames, CategoricalArrays, Dates, TimeZones
const F = VarPaneFixture

function real_column(kind::Symbol, nrows::Int, c::Int)
    if kind === :id
        return collect(0:nrows-1)
    elseif kind === :f64
        v = Vector{Float64}(undef, nrows)
        Threads.@threads for r in 0:nrows-1; v[r+1] = F.cell(kind, r, c); end
        return v
    elseif kind === :i64 || kind === :i32
        v = Vector{kind === :i64 ? Int64 : Int32}(undef, nrows)
        Threads.@threads for r in 0:nrows-1; v[r+1] = F.cell(kind, r, c); end
        return v
    elseif kind === :bool
        v = Vector{Bool}(undef, nrows)
        Threads.@threads for r in 0:nrows-1; v[r+1] = F.cell(kind, r, c); end
        return v
    elseif kind === :i64_null || kind === :str_hi || kind === :str_lo
        T = kind === :i64_null ? Int64 : String
        v = Vector{Union{Missing,T}}(undef, nrows)
        Threads.@threads for r in 0:nrows-1
            x = F.cell(kind, r, c)
            v[r+1] = x === nothing ? missing : x
        end
        return v
    elseif kind === :date
        v = Vector{Date}(undef, nrows)
        Threads.@threads for r in 0:nrows-1; v[r+1] = Date(1970) + Day(F.cell(kind, r, c)); end
        return v
    elseif kind === :dt_tz
        ny = tz"America/New_York"
        utc = tz"UTC"
        v = Vector{ZonedDateTime}(undef, nrows)
        Threads.@threads for r in 0:nrows-1
            ns = F.cell(kind, r, c)
            v[r+1] = astimezone(ZonedDateTime(DateTime(1970) + Millisecond(div(ns, 1_000_000)), utc), ny)
        end
        return v
    elseif kind === :cat
        v = CategoricalArray{Union{Missing,String},1,UInt32}(undef, nrows; levels=F.CATEGORIES)
        refs = v.refs   # level k (from 0 in the generator) is ref k + 1. 0 is missing
        Threads.@threads for r in 0:nrows-1
            x = F.cell(kind, r, c)
            refs[r+1] = x === nothing ? 0x00000000 : UInt32(x + 1)
        end
        return v
    end
    error("unknown kind $kind")
end

function real_big(nrows::Int, ncols::Int)
    t = F.standard(nrows, ncols)
    df = DataFrame()
    for c in 0:ncols-1
        df[!, t.names[c+1]] = real_column(t.kinds[c+1], nrows, c)
        GC.gc(false)
    end
    df
end
