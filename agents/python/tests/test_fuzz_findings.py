"""Regression tests for the errors that the fuzz test found (test/fuzz.test.ts runs the fuzz test itself)."""

import os
import sys
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
sys.path.insert(0, os.path.join(HERE, "support"))

from varpane_agent.errors import ProtoError, brief  # noqa: E402
from varpane_agent.service import Service  # noqa: E402


class BoundedMessages(unittest.TestCase):
    """The request values in error messages have a limit in size and in time (the Julia agent used 5 s to
    print an array of 20,000 elements into a message of 720 KB)."""

    def test_brief(self):
        self.assertEqual(brief([{"name": "cfg"}] * 20000), "an array of 20000 items")
        self.assertEqual(brief({}), "an object")
        self.assertEqual(brief("x" * 100), repr("x" * 40 + "…"))
        self.assertEqual(brief("v9", quote=False), "v9")
        self.assertEqual(brief(10 ** 60), "1" + "0" * 39 + "…")
        self.assertEqual(brief(None), "None")

    def test_messages_stay_short(self):
        s = Service(lambda: {"x": 1})
        for method, params in [("x" * 100000, {}), ("close_view", {"view_id": "v" * 100000}),
                               ("get_children", {"path": [{"weird" * 1000: 1}], "offset": 0, "limit": 1})]:
            t0 = time.perf_counter()
            with self.assertRaises(ProtoError) as cm:
                s.handle(method, params)
            self.assertLess(time.perf_counter() - t0, 0.5)
            self.assertLess(len(cm.exception.message), 200, cm.exception.message)


class IntegersBelow2To53(unittest.TestCase):
    """Integers in headers stay below 2^53: a row_start of 2^53 was sent back in the page header."""

    def test_row_start_of_2_to_53_is_refused(self):
        import fixture
        ns = {}
        fixture.install(ns)
        s = Service(lambda: ns)
        vid = s.handle("open_view", {"path": [{"name": "small"}]})[0]["view_id"]
        for start in (2 ** 53, 2 ** 64):
            with self.assertRaises(ProtoError) as cm:
                s.handle("get_page", {"view_id": vid, "row_start": start, "row_count": 1, "columns": [0]})
            self.assertEqual(cm.exception.code, "BAD_REQUEST")
        r, _ = s.handle("get_page", {"view_id": vid, "row_start": 2 ** 53 - 1, "row_count": 1, "columns": [0]})
        self.assertEqual(r["row_count"], 0)


if __name__ == "__main__":
    unittest.main()
