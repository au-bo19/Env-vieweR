# DataFrames for the integration checks and benchmarks (the Julia equivalent of bench/frames.py).
# It needs the scratch environment .cache/julia-depot/environments/varpane-test (npm run jl:env).
#   light_df(n)      n × 8: id, f64, i32, dt, cat, str, bool, i64_null (fast to make)
#   reference_df(n)  n × 20: the reference mix: int64, float64 with NaN, bool, strings with few and with many
#                    distinct values, categorical, datetime with time zone, nullable int, 5% missing
using DataFrames, CategoricalArrays, Dates, Random, TimeZones

const VP_WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliett"]

function vp_strings(n, k, rng)
    pool = [string("w", lpad(i, 5, '0')) for i in 0:k-1]
    v = Vector{Union{Missing,String}}(undef, n)
    Threads.@threads for i in 1:n
        r = hash(i, UInt(k))
        v[i] = r % 20 == 0 ? missing : pool[Int(r % k) + 1]
    end
    v
end

function light_df(n::Int)
    rng = Xoshiro(1)
    cat = CategoricalArray{Union{Missing,String},1,UInt32}(undef, n; levels=VP_WORDS)
    refs = cat.refs
    Threads.@threads for i in 1:n
        refs[i] = i % 23 == 0 ? 0x00000000 : UInt32(1 + hash(i) % 10)
    end
    DataFrame(
        id=collect(0:n-1),
        f64=rand(rng, n),
        i32=rand(rng, Int32, n),
        dt=[DateTime(2020) + Millisecond(i * 997) for i in 0:n-1],
        cat=cat,
        str=vp_strings(n, 1000, rng),
        bool=rand(rng, Bool, n),
        i64_null=[i % 20 == 0 ? missing : i for i in 0:n-1];
        copycols=false,
    )
end

function reference_df(n::Int)
    rng = Xoshiro(2)
    ny = tz"America/New_York"
    f64 = rand(rng, n)
    f64[1:37:end] .= NaN
    cat = CategoricalArray{Union{Missing,String},1,UInt32}(undef, n; levels=VP_WORDS[1:8])
    Threads.@threads for i in 1:n
        cat.refs[i] = i % 20 == 0 ? 0x00000000 : UInt32(1 + hash(i, UInt(1)) % 8)
    end
    base = ZonedDateTime(DateTime(2020), ny)
    DataFrame(
        id=collect(0:n-1), i64=rand(rng, Int64, n), f64=f64, f64b=randn(rng, n), bool=rand(rng, Bool, n),
        str_lo=vp_strings(n, 20, rng), str_hi=vp_strings(n, 50_000, rng), cat=cat,
        dt_tz=fill(base, n), date=[Date(2000) + Day(i % 9000) for i in 1:n],
        i64_null=Union{Missing,Int64}[i % 20 == 0 ? missing : i for i in 1:n], i32=rand(rng, Int32, n),
        f32=rand(rng, Float32, n), u8=rand(rng, UInt8, n), i16=rand(rng, Int16, n), f64c=rand(rng, n),
        str_mid=vp_strings(n, 5000, rng), bool2=rand(rng, Bool, n), i64b=rand(rng, Int64, n), dt=fill(DateTime(2021), n);
        copycols=false,
    )
end
