"""The Python standard-v1 fixture makes the same cells as agents/mock/table.ts, cell by cell."""

import json
import math
import os
import shutil
import subprocess
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
sys.path.insert(0, os.path.join(HERE, ".."))
sys.path.insert(0, os.path.join(HERE, "support"))

import fixture  # noqa: E402

NODE = shutil.which("node")


@unittest.skipIf(NODE is None, "node is not on PATH")
class FixtureMatchesMock(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        out = subprocess.run([NODE, os.path.join(HERE, "support", "dump_cells.ts")], cwd=REPO, capture_output=True, check=True)
        cls.data = json.loads(out.stdout.decode("utf-8"))

    def test_mix(self):
        for a, b, want in self.data["mixes"]:
            self.assertEqual(fixture.mix(a, b), want, (a, b))

    def test_cells(self):
        n = 0
        for kind, r, c, want in self.data["cells"]:
            got = fixture.cell(kind, r, c)
            if isinstance(want, str) and want.startswith("big:"):
                want = int(want[4:])
            if want == "NaN":
                self.assertTrue(isinstance(got, float) and math.isnan(got), (kind, r, c, got))
            else:
                self.assertEqual(got, want, (kind, r, c))
                self.assertEqual(type(got) is bool, type(want) is bool, (kind, r, c))
            n += 1
        self.assertGreater(n, 10000)


if __name__ == "__main__":
    unittest.main()
