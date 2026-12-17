# Decodes a page (header and payload parts) into plain Julia values for each column, for tests. It follows
# "Binary pages" in protocol/README.md, independently of Page.jl: numbers, bool, utf8 (and truncated),
# validity bits, dict32 with its dictionary. Missing cells decode as `missing`.
module PageDecode

payload(parts) = reduce(vcat, parts; init=UInt8[])

const NUM = Dict("i8" => Int8, "i16" => Int16, "i32" => Int32, "i64" => Int64, "u8" => UInt8, "u16" => UInt16,
    "u32" => UInt32, "u64" => UInt64, "f32" => Float32, "f64" => Float64)

buf(p, ref) = p[ref["offset"]+1:ref["offset"]+ref["length"]]
bit(b, i) = (b[(i - 1) >> 3 + 1] >> ((i - 1) & 7)) & 0x1 == 0x1

"""Column index → Vector of values. `truncated` → the set of (row index from 1, col)."""
function decode(header::AbstractDict, parts; dicts::Dict{Int,Vector{String}}=Dict{Int,Vector{String}}())
    p = payload(parts)
    all(c -> c["values"]["offset"] % 8 == 0, header["columns"]) || error("unaligned buffer")
    n = header["row_count"]
    cols = Dict{Int,Vector{Any}}()
    cut = Set{Tuple{Int,Int}}()
    for c in header["columns"]
        enc = c["encoding"]
        col = c["col"]
        vals = Vector{Any}(undef, n)
        if haskey(NUM, enc)
            v = reinterpret(NUM[enc], buf(p, c["values"]))
            for i in 1:n; vals[i] = v[i]; end
        elseif enc == "bool"
            v = buf(p, c["values"])
            for i in 1:n; vals[i] = v[i] == 0x01; end
        elseif enc == "utf8"
            offs = reinterpret(Int32, buf(p, c["values"]))
            data = buf(p, c["data"])
            for i in 1:n; vals[i] = String(data[offs[i]+1:offs[i+1]]); end
            if haskey(c, "truncated")
                t = buf(p, c["truncated"])
                for i in 1:n; bit(t, i) && push!(cut, (i, col)); end
            end
        elseif enc == "dict32"
            codes = reinterpret(Int32, buf(p, c["values"]))
            if haskey(c, "dict")
                d = c["dict"]
                offs = reinterpret(Int32, buf(p, d["offsets"]))
                data = buf(p, d["data"])
                dicts[col] = [String(data[offs[k]+1:offs[k+1]]) for k in 1:d["count"]]
            end
            levels = dicts[col]
            for i in 1:n; vals[i] = codes[i] < 0 ? missing : levels[codes[i]+1]; end
        else
            error("unknown encoding $enc")
        end
        if haskey(c, "validity")
            b = buf(p, c["validity"])
            for i in 1:n; bit(b, i) || (vals[i] = missing); end
        end
        cols[col] = vals
    end
    cols, cut
end

end # module
