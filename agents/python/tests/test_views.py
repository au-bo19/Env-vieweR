"""Views on tables in containers (view_stale, weak references), and filters after a change in place."""

import collections
import dataclasses
import gc
import importlib.util
import os
import sys
import threading
import unittest
import weakref

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
sys.path.insert(0, os.path.join(HERE, "support"))

HAS = {m: importlib.util.find_spec(m) is not None for m in ("numpy", "pandas", "polars", "pyarrow")}

import fixture  # noqa: E402
from varpane_agent.deferred import DEFERRED, ReqCtx  # noqa: E402
from varpane_agent.engine import viewjobs  # noqa: E402
from varpane_agent.errors import ProtoError  # noqa: E402
from varpane_agent.service import Service  # noqa: E402


def table(rows=100):
    return fixture.VirtualTable.standard(rows, 5)


class Base(unittest.TestCase):
    def setUp(self):
        fixture.register()
        self.ns = {}
        self.service = Service(lambda: self.ns)

    def call(self, method, **p):
        """The result of a request. A job replies from its own thread."""
        done, out = threading.Event(), {}

        def reply(result=None, error=None, parts=None):
            out.update(result=result, error=error)
            done.set()

        self.service.ctx = ReqCtx(1, reply)
        r = self.service.handle(method, p)
        if r is not DEFERRED:
            return r[0]
        self.assertTrue(done.wait(30), "timeout")
        if out["error"] is not None:
            raise out["error"]
        return out["result"]

    def open(self, *path):
        return self.call("open_view", path=[{"name": path[0]}, *path[1:]])["view_id"]

    def idle(self):
        """A command of the user ended: the view_stale events."""
        self.service.generation += 1
        return self.service.stale_views()

    def page(self, vid):
        return self.call("get_page", view_id=vid, row_start=0, row_count=2, columns=[0])

    def assert_stale(self, vid):
        with self.assertRaises(ProtoError) as e:
            self.page(vid)
        self.assertEqual(e.exception.code, "STALE")


class Containers(Base):
    def places(self):
        """(name, path, how to put a table in that place)"""
        @dataclasses.dataclass
        class Data:
            df: object

        class Slots:
            __slots__ = ("df",)

        class Prop:
            calls = 0

            @property
            def df(self):
                Prop.calls += 1
                return None

        Pair = collections.namedtuple("Pair", "a b")
        ns = self.ns
        ns.update(d={"train": None}, k={(0, 0): 0, (1, 2): None}, li=[0, None], n={"x": [None]}, o=Data(None), s=Slots(), p=Prop())

        def pair(t):
            ns["t"] = Pair(0, t)

        yield "dict", [{"key": "train"}], lambda t: ns["d"].update(train=t)
        yield "dict entry", [{"entry": 1}], lambda t: ns["k"].update({(1, 2): t}), "k"
        yield "list", [{"index": 1}], lambda t: ns["li"].__setitem__(1, t), "li"
        yield "namedtuple", [{"index": 1}], pair, "t"
        yield "nested", [{"key": "x"}, {"index": 0}], lambda t: ns["n"].update(x=[t]), "n"
        yield "dataclass", [{"attr": "df"}], lambda t: setattr(ns["o"], "df", t), "o"
        yield "slots", [{"attr": "df"}], lambda t: setattr(ns["s"], "df", t), "s"
        yield "behind a property", [{"attr": "df"}], lambda t: ns["p"].__dict__.update(df=t), "p"
        self.assertEqual(Prop.calls, 0, "no property runs")

    def test_a_replaced_table_gives_data_changed_and_is_freed(self):
        for name, path, put, *var in self.places():
            with self.subTest(name):
                put(table())
                vid = self.open(var[0] if var else "d", *path)
                old = weakref.ref(self.service.views.views[vid].ref())
                self.assertEqual(self.idle(), [])
                put(table())
                gc.collect()
                self.assertIsNone(old(), "the view does not keep the old table alive")
                self.assertEqual(self.idle(), [(vid, "data_changed")])
                self.assert_stale(vid)
                self.assertEqual(self.idle(), [], "one event for one change")
                again = self.open(var[0] if var else "d", *path)
                self.assertEqual([self.idle(), self.idle()], [[], []], "no loop after a Reopen")
                self.call("close_view", view_id=vid)
                self.call("close_view", view_id=again)

    def test_the_old_table_shows_while_it_is_alive(self):
        self.ns["d"] = {"train": table()}
        keep = self.ns["d"]["train"]
        vid = self.open("d", {"key": "train"})
        self.ns["d"]["train"] = table(7)
        self.assertEqual(self.idle(), [(vid, "data_changed")])
        self.assertEqual(self.page(vid)["nrows_visible"], 100)
        keep.nrows = 50
        self.assertEqual(self.idle(), [(vid, "shape_changed")])
        self.assert_stale(vid)

    def test_a_removed_entry(self):
        for name, change in (("deleted", lambda d: d.pop("train")), ("not a table now", lambda d: d.update(train=5)),
                             ("None", lambda d: d.update(train=None)), ("the container is gone", lambda d: self.ns.pop("d"))):
            for alive in (False, True):
                with self.subTest(name, alive=alive):
                    self.ns["d"] = {"train": table()}
                    keep = self.ns["d"]["train"] if alive else None
                    vid = self.open("d", {"key": "train"})
                    change(self.ns["d"])
                    gc.collect()
                    self.assertEqual(self.idle(), [(vid, "removed")])
                    if alive:
                        self.assertEqual(self.page(vid)["nrows_visible"], keep.nrows)
                    else:
                        self.assert_stale(vid)
                    self.call("close_view", view_id=vid)

    def test_a_new_container_with_the_same_table_is_no_change(self):
        t = table()
        self.ns["d"] = {"train": t}
        vid = self.open("d", {"key": "train"})
        self.ns["d"] = collections.OrderedDict(x=1, train=t)
        self.assertEqual(self.idle(), [])
        self.ns["d"] = {"train": table()}
        self.assertEqual(self.idle(), [(vid, "data_changed")])

    def test_an_entry_that_moved_is_no_change(self):
        # The path has the position of the entry, because the key is not a JSON scalar.
        a, b, c = table(), table(), table()
        self.ns["d"] = {(1, 1): a, (1, 2): b, (1, 3): c}
        vid = self.open("d", {"entry": 1})
        del self.ns["d"][(1, 1)]
        self.assertEqual(self.idle(), [], "the position now has c, but b is still in the dict")
        self.assertEqual(self.page(vid)["nrows_visible"], 100)
        del self.ns["d"][(1, 2)]
        self.assertEqual(self.idle(), [(vid, "removed")])

    def test_a_lookup_that_is_too_slow_tells_nothing(self):
        self.ns["d"] = {"train": table()}
        vid = self.open("d", {"key": "train"})
        v = self.service.views.views[vid]

        def slow(path):
            raise ProtoError("TOO_SLOW", "slow")

        self.assertIsNone(self.service.views.check(v, slow, 1))
        self.assertIsNone(v.stale)

    def test_a_request_before_the_idle_event_does_not_swallow_it(self):
        self.ns["d"] = {"train": table()}
        vid = self.open("d", {"key": "train"})
        self.ns["d"]["train"] = table()
        gc.collect()
        self.assert_stale(vid)
        self.assertEqual(self.idle(), [(vid, "data_changed")])


class Libraries(Base):
    def test_tables_in_a_dict(self):
        for lib, make in (("pandas", lambda m: m.DataFrame({"n": [1, 2, 3]})), ("polars", lambda m: m.DataFrame({"n": [1, 2, 3]})),
                          ("pyarrow", lambda m: m.table({"n": [1, 2, 3]})), ("numpy", lambda m: m.arange(12).reshape(3, 4)[:, 1:])):
            if not HAS[lib]:
                continue
            with self.subTest(lib):
                m = importlib.import_module(lib)
                self.ns["d"] = {"train": make(m)}
                vid = self.open("d", {"key": "train"})
                self.assertEqual([self.idle(), self.idle()], [[], []])
                old = weakref.ref(self.ns["d"]["train"])
                self.ns["d"]["train"] = make(m)
                gc.collect()
                self.assertIsNone(old())
                self.assertEqual(self.idle(), [(vid, "data_changed")])
                self.call("close_view", view_id=vid)

    def test_a_column_of_a_table_gives_no_false_event(self):
        for lib in ("pandas", "polars", "pyarrow"):
            if not HAS[lib]:
                continue
            with self.subTest(lib):
                m = importlib.import_module(lib)
                make = m.table if lib == "pyarrow" else m.DataFrame
                self.ns.update(df=make({"n": [1, 2, 3]}), d={"train": make({"n": [1, 2, 3]})})
                a, b = self.open("df", {"entry": 0}), self.open("d", {"key": "train"}, {"entry": 0})
                gc.collect()
                self.assertEqual([self.idle(), self.idle()], [[], []])
                self.assertEqual(self.page(a)["nrows_visible"], 3, "the view holds its temporary column")
                self.ns["d"]["train"] = make({"n": [1, 2]})
                self.assertEqual(self.idle(), [(b, "shape_changed")])
                del self.ns["df"]
                self.assertEqual(self.idle(), [(a, "removed")])
                self.call("close_view", view_id=a)
                self.call("close_view", view_id=b)


@unittest.skipUnless(HAS["pandas"], "pandas is not installed")
class ChangesInPlace(Base):
    def setUp(self):
        super().setUp()
        import pandas as pd
        self.df = self.ns["df"] = pd.DataFrame({"n": [1.0, 2.0, 9.0], "s": ["a", "b", "abc"]})
        self.vid = self.open("df")

    def visible(self, filters, search=None):
        p = {"search": search} if search else {}
        return self.call("set_filter", view_id=self.vid, filters=filters, **p)["nrows_visible"]

    def test_a_filter_examines_the_current_data(self):
        def at_least(x):
            return [{"col": self.col("n"), "op": "range", "min": x}]

        for name, second in (("the same", 5), ("narrower", 6)):
            for sort in (False, True):
                with self.subTest(name, sort=sort):
                    self.df["n"] = [1.0, 2.0, 9.0]
                    self.idle()
                    self.assertEqual(self.visible([]), 3)
                    self.assertEqual(self.visible(at_least(5)), 1)
                    self.df["n"] = [7.0, 8.0, 9.0]
                    self.assertEqual(self.idle(), [])
                    if sort:  # it keeps the old mask, which is not from this generation
                        self.call("set_sort", view_id=self.vid, keys=[{"col": self.col("n"), "desc": True, "nulls_last": True}])
                    self.assertEqual(self.visible(at_least(second)), 3)

    def test_a_search_examines_the_current_data(self):
        self.assertEqual(self.visible([], {"text": "ab"}), 1)
        self.df["s"] = ["abc", "abcd", "abc"]
        self.idle()
        self.assertEqual(self.visible([], {"text": "abc"}), 3)

    def test_without_a_command_a_narrower_filter_uses_the_old_mask(self):
        seen = []
        real = viewjobs.evaluate

        def evaluate(job, plan, n, rows, phase):
            seen.append(None if rows is None else len(rows))
            return real(job, plan, n, rows, phase)

        viewjobs.evaluate = evaluate
        try:
            f = {"col": self.col("n"), "op": "range"}
            self.assertEqual([self.visible([{**f, "min": x}]) for x in (2, 3)], [2, 1])
            self.idle()
            self.assertEqual(self.visible([{**f, "min": 4}]), 1)
        finally:
            viewjobs.evaluate = real
        self.assertEqual(seen, [None, 2, None])

    def col(self, name):
        return next(i for i, c in enumerate(self.service.views.views[self.vid].source.columns) if c["name"] == name)

    def test_a_lone_surrogate_in_an_object_column(self):
        import pandas as pd
        try:
            self.ns["df"] = pd.DataFrame({"s": pd.Series(["b", "a\ud800", None], dtype=object)})
        except UnicodeEncodeError as e:
            self.skipTest(f"pandas refuses the text: {e}")
        self.vid = self.open("df")
        c = self.col("s")
        r = self.call("set_sort", view_id=self.vid, keys=[{"col": c, "desc": False, "nulls_last": True}])
        self.assertEqual(r["nrows_visible"], 3)
        self.assertEqual(list(self.service.views.views[self.vid].state.perm), [1, 0, 2])
        for op, text in (("contains", "a"), ("equals", "a\ud800"), ("starts_with", "a\ud800"), ("regex", "^a\ud800$")):
            with self.subTest(op):
                self.assertEqual(self.visible([{"col": c, "op": op, "text": text, "case_sensitive": True}]), 1)
        self.assertEqual(self.visible([{"col": c, "op": "in", "values": ["a\ud800"]}]), 1)
        self.assertEqual(self.visible([], {"text": "a\ud800"}), 1)


class Clear(Base):
    def test_a_clear_is_never_refused_for_memory(self):
        self.ns["big"] = table()
        vid = self.open("big")
        self.call("set_sort", view_id=vid, keys=[{"col": 0, "desc": True, "nulls_last": True}])
        self.call("set_filter", view_id=vid, filters=[{"col": 0, "op": "range", "min": 90}])

        def check(needed, verb="This"):
            raise ProtoError("TOO_LARGE", verb)

        real = viewjobs.cost.check_memory
        viewjobs.cost.check_memory = check
        try:
            self.assertEqual(self.call("set_sort", view_id=vid, keys=[])["nrows_visible"], 10)
            self.assertEqual(self.call("set_filter", view_id=vid, filters=[], search={"text": ""})["nrows_visible"], 100)
            with self.assertRaises(ProtoError):
                self.call("set_filter", view_id=vid, filters=[{"col": 0, "op": "range", "min": 90}])
        finally:
            viewjobs.cost.check_memory = real


class CellText(Base):
    def test_cut_text_shows_a_lone_surrogate_as_the_pages_do(self):
        self.ns["big"] = table()
        vid = self.open("big")
        self.service.views.views[vid].source.cell_text = lambda obj, row, col: "x\ud800" + "y" * 50
        r = self.call("get_cell", view_id=vid, row=0, col=0, max_bytes=10)
        self.assertEqual(r, {"text": "x\ufffd" + "y" * 6, "truncated": True})


if __name__ == "__main__":
    unittest.main()
