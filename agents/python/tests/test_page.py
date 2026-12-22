"""PageWriter: the layout rules, and the same bytes from the standard-library and numpy backends."""

import os
import struct
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))

from varpane_agent import config  # noqa: E402
from varpane_agent.errors import ProtoError  # noqa: E402
from varpane_agent.page import PageWriter, cut_utf8  # noqa: E402

try:
    import numpy as np  # noqa: F401  (only in the data venvs. The agent itself never imports it)
except ImportError:
    np = None


def payload(w):
    return b"".join(bytes(p) for p in w.parts)


def col_bytes(w, ref):
    return payload(w)[ref["offset"]:ref["offset"] + ref["length"]]


class PageWriterTest(unittest.TestCase):
    def test_alignment_and_numeric(self):
        w = PageWriter(3, use_numpy=False)
        w.numeric(0, "i8", [1, -2, 3])
        w.numeric(1, "i64", [2 ** 62, -1, 0])
        w.numeric(2, "f64", [0.5, float("nan"), -0.0])
        for c in w.columns:
            self.assertEqual(c["values"]["offset"] % 8, 0)
        self.assertEqual(w.size % 8, 0)
        self.assertEqual(struct.unpack("<3q", col_bytes(w, w.columns[1]["values"])), (2 ** 62, -1, 0))

    def test_validity_omitted_when_complete(self):
        w = PageWriter(9, use_numpy=False)
        w.numeric(0, "i32", list(range(9)), [True] * 9)
        self.assertNotIn("validity", w.columns[0])
        w.numeric(1, "i32", list(range(9)), [True] * 8 + [False])
        self.assertEqual(col_bytes(w, w.columns[1]["validity"]), bytes([0xFF, 0x00]))

    def test_utf8_cut_and_flagged(self):
        long = "漢" * 400  # 1200 bytes
        w = PageWriter(3, use_numpy=False)
        w.utf8(0, ["a", None, long])
        c = w.columns[0]
        offs = struct.unpack("<4i", col_bytes(w, c["values"]))
        data = col_bytes(w, c["data"])
        self.assertEqual(offs[0:2], (0, 1))
        cell = data[offs[2]:offs[3]].decode("utf-8")
        self.assertLessEqual(len(cell.encode()), config.MAX_CELL_BYTES)
        self.assertEqual(cell, "漢" * 170)
        self.assertEqual(col_bytes(w, c["validity"])[0] & 0b111, 0b101)
        self.assertEqual(col_bytes(w, c["truncated"])[0] & 0b111, 0b100)

    def test_cut_utf8(self):
        self.assertEqual(cut_utf8("aé".encode(), 2), b"a")
        self.assertEqual(cut_utf8(b"abc", 3), b"abc")

    def test_lone_surrogates_become_a_replacement_character(self):
        w = PageWriter(3, use_numpy=False)
        w.utf8(0, ["x\udcff", "é", "\ud800" * 400])
        c = w.columns[0]
        offs = struct.unpack("<4i", col_bytes(w, c["values"]))
        data = col_bytes(w, c["data"])
        self.assertEqual([data[offs[i]:offs[i + 1]].decode("utf-8") for i in range(3)], ["x\ufffd", "é", "\ufffd" * 170])
        w.dict32(1, [0, 1, 0], 1, ["l\ud800", "b"])
        self.assertEqual(col_bytes(w, w.columns[1]["dict"]["data"]).decode("utf-8"), "l\ufffdb")

    def test_dict32(self):
        w = PageWriter(4, use_numpy=False)
        w.dict32(0, [0, -1, 2, 1], 3, ["x", "yy", "zzz"])
        c = w.columns[0]
        self.assertEqual(c["dict_version"], 3)
        self.assertEqual(c["dict"]["count"], 3)
        self.assertEqual(col_bytes(w, c["validity"])[0] & 0xF, 0b1101)

    def test_budget(self):
        old = config.PAGE_MAX_BYTES
        config.PAGE_MAX_BYTES = 1000
        try:
            w = PageWriter(500, use_numpy=False)
            with self.assertRaises(ProtoError) as cm:
                w.numeric(0, "f64", [0.0] * 500)
            self.assertEqual(cm.exception.code, "TOO_LARGE")
        finally:
            config.PAGE_MAX_BYTES = old

    @unittest.skipIf(np is None, "numpy not installed")
    def test_backends_agree(self):
        n = 37
        present = [i % 5 != 0 for i in range(n)]
        cases = [
            ("numeric", 0, "i64", list(range(-5, n - 5)), present),
            ("numeric", 1, "f32", [i / 3 for i in range(n)], None),
            ("numeric", 2, "u16", list(range(n)), None),
            ("bool", 3, [i % 3 == 0 for i in range(n)], present),
            ("dict32", 4, [i % 4 - 1 for i in range(n)], 1, ["a", "b", "c"]),
        ]
        a, b = PageWriter(n, use_numpy=False), PageWriter(n, use_numpy=True)
        for kind, *args in cases:
            getattr(a, kind)(*args)
            conv = []
            for x in args:
                if isinstance(x, list) and x and not isinstance(x[0], str):
                    x = np.array(x)
                conv.append(x)
            getattr(b, kind)(*conv)
        self.assertEqual(a.columns, b.columns)
        self.assertEqual(payload(a), payload(b))

    @unittest.skipIf(np is None, "numpy not installed")
    def test_utf8_arrow_matches_utf8(self):
        cells = ["", "abc", "é" * 300, "x" * 600, "z"]
        data = "".join(cells).encode()
        offs = [0]
        for c in cells:
            offs.append(offs[-1] + len(c.encode()))
        base = 3  # the slice can start inside a larger buffer
        a, b = PageWriter(5, use_numpy=False), PageWriter(5, use_numpy=True)
        a.utf8(0, cells)
        b.utf8_arrow(0, np.array(offs) + base, b"pad" + data)
        self.assertEqual(a.columns, b.columns)
        self.assertEqual(payload(a), payload(b))


if __name__ == "__main__":
    unittest.main()
