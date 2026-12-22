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


class QualifiedTypeNames(unittest.TestCase):
    """The agent knows library types by `module.QualName`. A new version of Python or of a library can move a type to a
    private module (pathlib._local in Python 3.13): a real object of each entry shows such a change."""

    def test_the_value_types(self):
        import datetime
        import decimal
        import fractions
        import functools
        import pathlib
        import uuid
        from varpane_agent import classify
        from varpane_agent.summary import summarize

        class MyPath(type(pathlib.Path())):
            pass

        here = pathlib.Path("a", "b")
        cases = [
            ("datetime.datetime", "datetime", datetime.datetime(2026, 1, 2, 3, 4), "2026-01-02 03:04:00"),
            ("datetime.date", "date", datetime.date(2026, 1, 2), "2026-01-02"),
            ("datetime.time", "time", datetime.time(3, 4), "03:04:00"),
            ("datetime.timedelta", "timedelta", datetime.timedelta(1), "1 day, 0:00:00"),
            ("decimal.Decimal", "decimal", decimal.Decimal("1.50"), "1.50"),
            ("fractions.Fraction", "fraction", fractions.Fraction(1, 3), "1/3"),
            ("uuid.UUID", "uuid", uuid.UUID(int=1), "00000000-0000-0000-0000-000000000001"),
            ("functools.partial", "partial", functools.partial(int), None),
            ("pathlib.PurePath", "path", here, str(here)),  # WindowsPath or PosixPath
            ("pathlib.PurePath", "path", MyPath("a", "b"), str(here)),
            ("pathlib.PurePath", "path", pathlib.PurePosixPath("a/b"), "a/b"),
            ("pathlib.PurePath", "path", pathlib.PureWindowsPath("a/b"), "a\\b"),
        ]
        try:
            import numpy
            cases.append(("numpy.generic", "npscalar", numpy.float32(1.5), "1.5"))
        except ImportError:
            pass
        for name, base, obj, text in cases:
            with self.subTest(type=type(obj)):
                self.assertEqual(classify.type_info(type(obj)).base, base)
                if text is not None:
                    self.assertEqual(summarize(obj), text)
        tested = {c[0] for c in cases} | {"numpy.generic", "pathlib._local.PurePath"}
        self.assertEqual(tested, set(classify._NAMED_BASES), "each entry of the table has a case here")

    def test_the_lazy_types_of_the_standard_library(self):
        import itertools
        from varpane_agent import classify
        made = {"count": (), "cycle": ([],), "repeat": (1,), "chain": (), "islice": ([], 1)}
        self.assertEqual({"itertools." + n for n in made}, {n for n in classify.LAZY_NAMES if n.startswith("itertools.")})
        for n, args in made.items():
            tp = type(getattr(itertools, n)(*args))
            self.assertIn(classify.qualname(tp), classify.LAZY_NAMES)
            self.assertTrue(classify.type_info(tp).lazy)

    def test_the_types_of_the_installed_libraries(self):
        import importlib
        from varpane_agent import classify
        for lib, name, make in (
                ("numpy", "adapter", lambda m: m.zeros(1)),
                ("pandas", "adapter", lambda m: m.DataFrame({"a": [1]})), ("pandas", "adapter", lambda m: m.Series([1])),
                ("polars", "adapter", lambda m: m.DataFrame({"a": [1]})), ("polars", "adapter", lambda m: m.Series([1])),
                ("polars", "lazy", lambda m: m.DataFrame({"a": [1]}).lazy()),
                ("pyarrow", "adapter", lambda m: m.table({"a": [1]})),
                ("pyarrow", "adapter", lambda m: m.table({"a": [1]}).to_batches()[0]),
                ("pyarrow", "adapter", lambda m: m.array([1])), ("pyarrow", "adapter", lambda m: m.chunked_array([[1]])),
                ("duckdb", "lazy", lambda m: m.sql("select 1"))):
            try:
                m = importlib.import_module(lib)
            except ImportError:
                continue
            obj = make(m)
            with self.subTest(type=type(obj)):
                self.assertEqual(classify.type_info(type(obj)).base, name)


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

    # ---- text that is not valid Unicode ------------------------------------------------------

    def test_a_lone_surrogate_does_not_hide_the_other_variables(self):
        import pathlib
        self.ns.update(p=pathlib.PurePosixPath("x\udcff"), s="\ud800", **{"n\udcff": 1})
        r = result(self.s.request("list_variables", {}))
        got = {v["name"]: v["summary"] for v in r["vars"]}
        self.assertEqual(sorted(got), ["a", "big", "n\ufffd", "p", "s"])
        self.assertEqual((got["a"], got["p"]), ("1", "x\ufffd"))
        r = result(self.s.request("get_value_preview", {"path": [{"name": "s"}], "max_chars": 10}))
        self.assertEqual(r, {"text": "\ufffd", "truncated": False})
        del self.ns["n\udcff"]
        r = result(self.s.request("list_variables", {"since_generation": 0}))
        self.assertEqual((r["full"], r["removed"]), (False, ["n\ufffd"]))

    def test_paths_with_a_lone_surrogate(self):
        class Obj:
            pass

        o = Obj()
        setattr(o, "at\ud800", 1)
        # The second key is the repaired text of the first one: the paths must not mix them up.
        self.ns.update(d={"z": 0, "k\ud800": "first", "k\ufffd": "second"}, o=o)
        kids = result(self.s.request("get_children", {"path": [{"name": "d"}], "offset": 1, "limit": 10}))["items"]
        texts = [result(self.s.request("get_value_preview", {"path": k["path"], "max_chars": 10}))["text"] for k in kids]
        self.assertEqual(texts, ["first", "second"])
        self.assertEqual([k["path"][1] for k in kids], [{"entry": 1}, {"key": "k\ufffd"}])
        kids = result(self.s.request("get_children", {"path": [{"name": "o"}], "offset": 0, "limit": 10}))["items"]
        self.assertEqual(kids[0]["name"], ".at\ufffd")
        self.assertEqual(error_code(self.s.request("get_value_preview", {"path": kids[0]["path"], "max_chars": 10})), "NOT_FOUND")
        # An error message that repeats text of the request.
        f = self.s.request("close_view", {"view_id": "v?"})
        self.assertEqual(error_code(f), "NOT_FOUND")
        self.assertEqual(self.s.count("bye"), 0)
        self.assertFalse(self.s.closed.is_set())

    # ---- state for a client that does not get the result -------------------------------------

    def after(self, method, then):
        """The next `method` request runs then(result) after its handler."""
        name = "m_" + method
        orig = getattr(self.service, name)

        def handler(p):
            delattr(self.service, name)  # one time
            out = orig(p)
            then(out)
            return out

        setattr(self.service, name, handler)

    def test_a_view_that_the_client_does_not_know_is_removed(self):
        def user_code_starts(out):
            self.busy = True

        def cancel_comes(out):
            self.agent.cancelled.add(self.s.next_id - 1)

        def cannot_encode(out):
            out[0]["columns"] = {1, 2}

        for then, code in ((user_code_starts, "BUSY"), (cancel_comes, "CANCELLED"), (cannot_encode, "INTERNAL")):
            with self.subTest(code=code):
                self.after("open_view", then)
                self.assertEqual(error_code(self.s.request("open_view", {"path": [{"name": "big"}]})), code)
                self.busy = False
                result(self.s.request("list_variables", {}))  # the worker completed the request before
                self.assertEqual(self.service.views.views, {})
        vid = result(self.s.request("open_view", {"path": [{"name": "big"}]}))["view_id"]
        self.assertEqual(list(self.service.views.views), [vid])

    def test_changes_in_a_discarded_list_come_with_the_next_one(self):
        g = result(self.s.request("list_variables", {}))["generation"]
        self.ns["a"] = 2
        del self.ns["big"]
        self.after("list_variables", lambda out: setattr(self, "busy", True))
        self.assertEqual(error_code(self.s.request("list_variables", {"since_generation": g})), "BUSY")
        self.busy = False
        r = result(self.s.request("list_variables", {"since_generation": g}))
        self.assertEqual(([v["name"] for v in r["vars"]], r["removed"]), (["a"], ["big"]))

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
