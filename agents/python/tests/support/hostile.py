"""Hostile objects for the fault-injection tests. Each trap counts in CALLS how many times it was triggered, so
that tests can assert that the list never touched it. Hangs take 10 s: a test that triggers one fails on time.
Usable in a REPL: `import hostile; hostile.install(globals())`."""

import time

CALLS = {}
HANG_S = 10.0


def sprung(name):
    CALLS[name] = CALLS.get(name, 0) + 1


class RaisingLen(list):
    def __len__(self):
        sprung("RaisingLen.__len__")
        raise RuntimeError("len")


class HangingLen(list):
    def __len__(self):
        sprung("HangingLen.__len__")
        time.sleep(HANG_S)
        return 0


class HangingSeq:
    def __len__(self):
        sprung("HangingSeq.__len__")
        time.sleep(HANG_S)
        return 0

    def __getitem__(self, i):
        sprung("HangingSeq.__getitem__")
        time.sleep(HANG_S)


class HangingGetattr:
    def __init__(self):
        self.real = 1

    def __getattr__(self, name):
        sprung("HangingGetattr.__getattr__")
        time.sleep(HANG_S)


class RaisingProperty:
    def __init__(self):
        self.plain = 2

    @property
    def boom(self):
        sprung("RaisingProperty.boom")
        raise RuntimeError("property")


class ClassProperty:
    @property
    def __class__(self):
        sprung("ClassProperty.__class__")
        raise RuntimeError("__class__")


class ReprRaises:
    def __repr__(self):
        sprung("ReprRaises.__repr__")
        raise RuntimeError("repr")


class ReprNotStr:
    def __repr__(self):
        sprung("ReprNotStr.__repr__")
        return 5


class ReprLoops:
    def __repr__(self):
        sprung("ReprLoops.__repr__")
        t = time.time()
        while time.time() - t < HANG_S:
            pass
        return "late"


class ReprHuge:
    def __repr__(self):
        sprung("ReprHuge.__repr__")
        return "x" * 100_000_000


class ReprCounted:
    def __repr__(self):
        sprung("ReprCounted.__repr__")
        return "counted"


class IterSpy:
    def __iter__(self):
        return self

    def __next__(self):
        sprung("IterSpy.__next__")
        return 1


class BadKey:
    """A dict key whose __eq__ and __hash__ operate incorrectly after insertion."""

    armed = False

    def __hash__(self):
        if BadKey.armed:
            sprung("BadKey.__hash__")
            raise RuntimeError("hash")
        return 1

    def __eq__(self, other):
        sprung("BadKey.__eq__")
        raise RuntimeError("eq")


class SlotsOnly:
    __slots__ = ("a", "b")

    def __init__(self):
        self.a = 1


class DictSubclassMissing(dict):
    def __missing__(self, key):
        sprung("DictSubclassMissing.__missing__")
        self[key] = "created"
        return "created"


def build():
    cyc = [1, 2]
    cyc.append(cyc)
    deep = {}
    d = deep
    for _ in range(10000):
        d["k"] = {}
        d = d["k"]

    def gen():
        sprung("gen.next")
        yield 1

    bk = {BadKey(): 1, "ok": 2}
    return {
        "raising_len": RaisingLen([1, 2]),
        "hanging_len": HangingLen([1, 2, 3]),
        "hanging_seq": HangingSeq(),
        "hanging_getattr": HangingGetattr(),
        "raising_property": RaisingProperty(),
        "class_property": ClassProperty(),
        "repr_raises": ReprRaises(),
        "repr_not_str": ReprNotStr(),
        "repr_loops": ReprLoops(),
        "repr_huge": ReprHuge(),
        "repr_counted": ReprCounted(),
        "iter_spy": IterSpy(),
        "gen": gen(),
        "cyclic": cyc,
        "deep": deep,
        "bad_keys": bk,
        "slots": SlotsOnly(),
        "missing_dict": DictSubclassMissing(a=1),
        "big_int": 10 ** 5000,
        "nested_reprs": [ReprCounted(), {"k": ReprCounted()}],
    }


def install(ns):
    ns.update(build())
    BadKey.armed = True
