"""The Python runner of the frame decoder fuzz test (test/fuzz/frames.ts writes the inputs).

Usage: python fuzz_frames.py <inputs.jsonl> <outputs.jsonl>
Each input line is {"id", "hex", "max"}. Each output line is {"id", "out", "ms"}. It also has "problem" in these cases:
the chunk plans did not agree, an exception other than a FramingError occurred, the decoder kept more than max + 8
bytes, or one decode allocated more than 64 × the input + 1 MiB (tracemalloc, every 16th input). The canonical result is
the one that test/fuzz/frames.ts prints (canon there).
"""

import json
import os
import struct
import sys
import time
import tracemalloc

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", ".."))

from varpane_agent.protocol import FrameDecoder, FramingError  # noqa: E402

M64 = (1 << 64) - 1


class Rng:
    """splitmix64, as in test/fuzz/rng.ts (here only for the random chunk sizes)."""

    def __init__(self, seed):
        self.s = seed & M64

    def next64(self):
        self.s = (self.s + 0x9E3779B97F4A7C15) & M64
        z = self.s
        z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & M64
        z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & M64
        return z ^ (z >> 31)

    def range(self, lo, hi):
        return lo + int((self.next64() >> 11) / 2.0 ** 53 * (hi - lo + 1))


def num_canon(v):
    try:
        f = float(v)
    except OverflowError:
        f = float("inf") if v > 0 else float("-inf")
    if f == 0:
        return "0"
    if f != f:
        return "nan"
    if f in (float("inf"), float("-inf")):
        return "inf" if f > 0 else "-inf"
    return "%016x" % struct.unpack("<Q", struct.pack("<d", f))[0]


def u16hex(s):
    return s.encode("utf-16-be", "surrogatepass").hex()


def canon(v):
    if v is None:
        return "n"
    if v is True:
        return "t"
    if v is False:
        return "f"
    if isinstance(v, (int, float)):
        return "#" + num_canon(v)
    if isinstance(v, str):
        return "s" + u16hex(v)
    if isinstance(v, list):
        return "[" + ",".join(canon(x) for x in v) + "]"
    keys = sorted((u16hex(k), k) for k in v)
    return "{" + ",".join(h + ":" + canon(v[k]) for h, k in keys) + "}"


def plans(n):
    return [0, 1, 7, "random"] if n <= 4096 else [0, 7, "random"]


def show(frames):
    """The canonical form of the frames. Deep headers need a deeper stack than the decoder had. The limit increases for
    this step only, so the decoder itself runs with the default of Python, as in a session."""
    old = sys.getrecursionlimit()
    sys.setrecursionlimit(max(old, 20000))
    try:
        return ["F" + canon(f.header) + "|" + bytes(f.payload).hex() for f in frames]
    finally:
        sys.setrecursionlimit(old)


def decode_once(data, mx, plan, ident):
    d = FrameDecoder(mx)
    frames = []
    r = Rng(ident)
    i = 0
    worst = 0
    end = ";OK"
    try:
        while i < len(data):
            step = len(data) if plan == 0 else r.range(1, 300) if plan == "random" else plan
            frames.extend(d.feed(data[i:i + step]))
            worst = max(worst, len(d._buf))
            i += step
        d.end()
    except FramingError as e:
        end = ";E" + e.kind
    except BaseException as e:  # noqa: BLE001 - the purpose is to see all other exceptions
        end = ";CRASH %s: %s" % (type(e).__name__, str(e)[:200])
    return ";".join(show(frames)) + end, worst


def decode_only(data, mx):
    """Only the decoder, given the full input (for tracemalloc: no canonical strings)."""
    d = FrameDecoder(mx)
    try:
        d.feed(data)
        d.end()
    except BaseException:  # noqa: BLE001
        pass


def main():
    src, dst = sys.argv[1], sys.argv[2]
    with open(src, encoding="utf-8") as fin, open(dst, "w", encoding="utf-8") as fout:
        for line in fin:
            inp = json.loads(line)
            data = bytes.fromhex(inp["hex"])
            mx = inp["max"]
            first = None
            ms = 0.0
            problem = None
            for plan in plans(len(data)):
                t0 = time.perf_counter()
                out, worst = decode_once(data, mx, plan, inp["id"])
                ms = max(ms, (time.perf_counter() - t0) * 1000)
                if ";CRASH " in out and problem is None:
                    problem = "plan %s: %s" % (plan, out[out.index("CRASH"):])
                if worst > mx + 8 and problem is None and ";E" not in out:
                    problem = "plan %s: the decoder kept %d bytes (limit %d)" % (plan, worst, mx)
                if first is None:
                    first = out
                elif out != first and problem is None:
                    problem = "plan %s gave another outcome than plan 0" % plan
            if inp["id"] % 16 == 0:
                tracemalloc.start()
                decode_only(data, mx)
                peak = tracemalloc.get_traced_memory()[1]
                tracemalloc.stop()
                if peak > 64 * len(data) + (1 << 20) and problem is None:
                    problem = "one decode allocated %d bytes for %d bytes of input" % (peak, len(data))
            o = {"id": inp["id"], "out": first, "ms": round(ms, 3)}
            if problem:
                o["problem"] = problem
            fout.write(json.dumps(o) + "\n")


if __name__ == "__main__":
    main()
