# The standard-v1 fixture makes exactly the same values as the mock's generator. The test compares more than 10,000
# cells and the mix() values that agents/python/tests/support/dump_cells.ts prints (from agents/mock/table.ts).
include(joinpath(@__DIR__, "support", "Fixture.jl"))

@testset "fixture matches the mock generator" begin
    node = Sys.which("node")
    if node === nothing
        @warn "node is not on PATH; skipping the fixture comparison"
    else
        script = joinpath(REPO, "agents", "python", "tests", "support", "dump_cells.ts")
        d = parse_json(read(`$node $script`, String))
        F = VarPaneFixture
        bad = 0
        for (kind, r, c, v) in d["cells"]
            got = F.cell(Symbol(kind), r, c)
            want = v isa String && startswith(v, "big:") ? parse(Int64, v[5:end]) : v == "NaN" ? NaN : v
            ok = got === nothing ? want === nothing :
                 got isa Float64 ? (isnan(got) ? want isa Float64 && isnan(want) : got == want) :
                 got isa Bool ? got === want : got == want
            ok || (bad += 1)
        end
        @test length(d["cells"]) >= 10_000
        @test bad == 0
        @test all(F.mix(a, b) == m for (a, b, m) in d["mixes"])
    end
end
