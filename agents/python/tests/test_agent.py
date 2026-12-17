"""The agent in this process against a fake extension: events, BUSY, cancel, new connections, view_stale."""

import os
import sys
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
sys.path.insert(0, os.path.join(HERE, "support"))

import fixture  # noqa: E402
from fake_extension import FakeExtension  # noqa: E402
from varpane_agent import config  # noqa: E402
from varpane_agent.agent import Agent  # noqa: E402
from varpane_agent.service import Service  # noqa: E402


def result(frame):
    h = frame.header
    if "error" in h:
        raise AssertionError(f"error {h['error']}")
    return h["result"]


def error_code(frame):
    return frame.header.get("error", {}).get("code")


class AgentTest(unittest.TestCase):
    def setUp(self):
        fixture.register()
        self.ext = FakeExtension()
        self.ns = {"a": 1, "big": fixture.VirtualTable.standard(1000, 5)}
        self.busy = False
        self.service = Service(lambda: self.ns)
        self.agent = Agent(self.service, "repl", "Python test", lambda: "test", self.ext.path, self.ext.token,
                           busy_check=lambda: self.busy)
        self.old_delays = config.RECONNECT_DELAYS_S
        config.RECONNECT_DELAYS_S = (0.05, 0.1, 0.2)
        self.agent.start()
        self.s = self.ext.next_session()

    def tearDown(self):
        self.agent.stop()
        self.ext.close()
        config.RECONNECT_DELAYS_S = self.old_delays

    def test_hello(self):
        h = self.s.hello
        self.assertEqual((h["language"], h["kind"], h["frontend"], h["label"]), ("python", "repl", "test", "Python test"))
        self.assertEqual(h["pid"], os.getpid())

    def test_listing_and_idle_diffs(self):
        r = result(self.s.request("list_variables", {}))
        self.assertTrue(r["full"])
        self.assertEqual(sorted(v["name"] for v in r["vars"]), ["a", "big"])
        g = r["generation"]
        self.ns["a"] = 2
        self.ns["b"] = "x"
        del self.ns["big"]
        self.agent.on_idle()
        ev = self.s.wait_event("idle")[-1]
        self.assertEqual(ev["params"]["generation"], g + 1)
        r2 = result(self.s.request("list_variables", {"since_generation": g}))
        self.assertFalse(r2["full"])
        self.assertEqual(sorted(v["name"] for v in r2["vars"]), ["a", "b"])
        self.assertEqual(r2["removed"], ["big"])

    def test_busy_answered_at_once(self):
        self.busy = True
        t0 = time.perf_counter()
        self.assertEqual(error_code(self.s.request("list_variables", {})), "BUSY")
        self.assertLess(time.perf_counter() - t0, 0.1)
        self.busy = False
        result(self.s.request("list_variables", {}))

    def test_result_discarded_when_user_code_starts_meanwhile(self):
        orig = self.service.m_list_variables

        def slow(p):
            self.busy = True  # the user pushed Enter while the agent read
            return orig(p)

        self.service.m_list_variables = slow
        self.assertEqual(error_code(self.s.request("list_variables", {})), "BUSY")

    def test_cancel_queued_request(self):
        gate = threading.Event()
        orig = self.service.m_list_variables

        def blocked(p):
            gate.wait(5)
            return orig(p)

        self.service.m_list_variables = blocked
        first = self.s.send_request("list_variables", {})
        second = self.s.send_request("get_children", {"path": [{"name": "big"}], "offset": 0, "limit": 10})
        self.assertEqual(result(self.s.request("cancel", {"id": second})), {})
        gate.set()
        result(self.s.wait_response(first))
        self.assertEqual(error_code(self.s.wait_response(second)), "CANCELLED")

    def test_reconnect_drops_views(self):
        vid = result(self.s.request("open_view", {"path": [{"name": "big"}]}))["view_id"]
        self.s.close()
        s2 = self.ext.next_session(5)
        self.assertEqual(error_code(s2.request("get_page", {"view_id": vid, "row_start": 0, "row_count": 1, "columns": [0]})), "NOT_FOUND")
        r = result(s2.request("list_variables", {"since_generation": 0}))
        self.assertTrue(r["full"], "a new connection has no diff baseline")

    def test_view_stale(self):
        vid = result(self.s.request("open_view", {"path": [{"name": "big"}]}))["view_id"]
        old = self.ns["big"]
        self.ns["big"] = fixture.VirtualTable.standard(10, 5)
        self.agent.on_idle()
        ev = self.s.wait_event("view_stale")[-1]
        self.assertEqual(ev["params"], {"view_id": vid, "reason": "data_changed"})
        # The old object is alive (the test holds it), so pages still come from it.
        p = result(self.s.request("get_page", {"view_id": vid, "row_start": 0, "row_count": 2, "columns": [0]}))
        self.assertEqual(p["nrows_visible"], 1000)
        # The same object with a new shape: STALE from now on.
        old.nrows = 500
        self.agent.on_idle()
        ev = self.s.wait_event("view_stale", 2)[-1]
        self.assertEqual(ev["params"]["reason"], "shape_changed")
        self.assertEqual(error_code(self.s.request("get_page", {"view_id": vid, "row_start": 0, "row_count": 2, "columns": [0]})), "STALE")

    def test_view_holds_weakly(self):
        import gc
        vid = result(self.s.request("open_view", {"path": [{"name": "big"}]}))["view_id"]
        del self.ns["big"]
        gc.collect()
        self.agent.on_idle()
        ev = self.s.wait_event("view_stale")[-1]
        self.assertEqual(ev["params"], {"view_id": vid, "reason": "removed"})
        self.assertEqual(error_code(self.s.request("get_cell", {"view_id": vid, "row": 0, "col": 0, "max_bytes": 10})), "STALE")

    def test_a_request_that_finds_the_table_freed_does_not_swallow_view_stale(self):
        # A page requested before the idle event replies with STALE. The idle event still sends view_stale.
        import gc
        # Before an idle event, the view has no check in this generation, so the page request checks it.
        vid = result(self.s.request("open_view", {"path": [{"name": "big"}]}))["view_id"]
        del self.ns["big"]
        gc.collect()
        self.assertEqual(error_code(self.s.request("get_page", {"view_id": vid, "row_start": 0, "row_count": 1, "columns": [0]})), "STALE")
        self.assertEqual(self.s.count("view_stale"), 0)
        self.agent.on_idle()
        ev = self.s.wait_event("view_stale")[-1]
        self.assertEqual(ev["params"], {"view_id": vid, "reason": "removed"})

    def test_a_refused_request_does_not_keep_the_table_alive(self):
        # Before, the ProtoError that the worker kept held its traceback, a cycle through the frames of the
        # handler and their locals (the table): the table stayed alive until the cycle collector ran.
        import gc
        import weakref
        vid = result(self.s.request("open_view", {"path": [{"name": "big"}]}))["view_id"]
        ref = weakref.ref(self.ns["big"])
        gc.disable()
        try:
            self.assertEqual(error_code(self.s.request("set_sort", {"view_id": vid, "keys": "not a list"})), "BAD_REQUEST")
            del self.ns["big"]
            self.assertIsNone(ref(), "freed by reference counting alone")
        finally:
            gc.enable()

    def test_malformed_requests(self):
        bad = [
            ("list_variables", {"since_generation": -1}),
            ("list_variables", {"since_generation": True}),
            ("get_children", {"path": "big", "offset": 0, "limit": 1}),
            ("get_children", {"path": [{"name": "big"}], "offset": 0, "limit": 101}),
            ("get_children", {"path": [{"name": "big", "x": 1}], "offset": 0, "limit": 1}),
            ("get_value_preview", {"path": [{"name": "a"}], "max_chars": 0}),
            ("open_view", {"path": [{"index": 0}]}),
            ("get_cell", {"view_id": 3, "row": 0, "col": 0, "max_bytes": 1}),
            ("cancel", {"id": 0}),
            # The four methods exist. Incorrect params are BAD_REQUEST
            ("set_sort", {"view_id": 3, "keys": []}),
            ("set_filter", {"view_id": 3, "filters": []}),
            ("column_profile", {"view_id": 3, "col": 0, "kind": "range"}),
        ]
        for method, params in bad:
            with self.subTest(method=method, params=params):
                self.assertEqual(error_code(self.s.request(method, params)), "BAD_REQUEST")
        self.assertEqual(error_code(self.s.request("set_sort", {"view_id": "nope", "keys": []})), "NOT_FOUND")
        self.assertEqual(error_code(self.s.request("__init__", {})), "UNSUPPORTED")
        self.assertEqual(error_code(self.s.request("frobnicate", {})), "UNSUPPORTED")


if __name__ == "__main__":
    unittest.main()
