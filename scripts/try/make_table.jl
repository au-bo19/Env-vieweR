# A test table to try Env vieweR by hand: 1,000,000 rows × 10 columns (DataFrames).
#
# In a Julia REPL, with <repo> as the path of this repository:
#
#     include(raw"<repo>\scripts\try\make_table.jl")
#
# This defines `df` (1M rows) and two functions:
#
#     df2 = make_table(5_000_000)          # a different size
#     t = load_table(raw"C:\data\x.csv")    # a file. It needs CSV.jl in your environment (] add CSV)
#
# The values come only from the row number, with the same formulas as make_table.py, so the Python table
# is the same table. Columns: id, value (Float64 with NaN), count (Int32), maybe (Int with missing), flag,
# city (8 words), name (50,000 words), day (Date), stamp (DateTime), score (Float64 in [0, 1)).
using DataFrames, Dates

"""A DataFrame with n rows and 10 columns."""
function make_table(n::Integer=1_000_000)
    cities = ["Amsterdam", "Berlin", "Cairo", "Delhi", "Lima", "Oslo", "Seoul", "Tokyo"]
    words = [string("w", lpad(k, 5, '0')) for k in 0:49_999]
    i = collect(Int64, 0:n-1)
    DataFrame(
        id=i,
        value=[k % 37 == 5 ? NaN : ((k * 7919) % 1_000_003) * 0.001 - 500.0 for k in i],
        count=Int32[(k * 31) % 100_000 for k in i],
        maybe=Union{Missing,Int64}[k % 20 == 7 ? missing : (k % 1000) - 500 for k in i],
        flag=[k % 3 == 0 for k in i],
        city=[cities[(k * 7) % 8 + 1] for k in i],
        name=[words[(k * 7919) % 50_000 + 1] for k in i],
        day=[Date(2000, 1, 1) + Day(k % 9000) for k in i],
        stamp=[DateTime(2020, 1, 1) + Second(k) for k in i],
        score=[((k * 2654435761) % 4294967296) / 4294967296.0 for k in i];
        copycols=false,
    )
end

"""A table from a CSV file (CSV.jl must be in your environment). The keyword arguments go to CSV.read."""
function load_table(path::AbstractString; kwargs...)
    Base.find_package("CSV") === nothing && error("load_table needs CSV.jl: run `] add CSV` first.")
    CSV = Base.require(Base.PkgId(Base.UUID("336ed68f-0bac-5ca0-87d4-7b16caf5d00b"), "CSV"))
    Base.invokelatest(CSV.read, path, DataFrame; kwargs...)
end

let t0 = time()
    global df = make_table()
    println("df: ", size(df, 1), " rows × ", size(df, 2), " columns, built in ", round(time() - t0; digits=1), " s")
end
