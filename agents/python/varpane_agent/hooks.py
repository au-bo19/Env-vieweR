"""The idle and busy detection for each kind of REPL, and the frame check on the main thread.

| Session    | Idle event                                 | Busy event                  |
| basic REPL | sys.ps1.__str__ (chained)                  | none (the frame check)      |
| _pyrepl    | entry into simple_interact.multiline_input | its return                  |
| Native REPL| __main__.execute returns                   | __main__.execute is called  |
| IPython    | the post_run_cell event (kernel, terminal) | the pre_run_cell event      |

The hooks run on the main thread: they only call the callbacks, which add to a queue. They never
raise an exception into the REPL.
"""

from __future__ import annotations

import os
import sys
import threading
import time
import types
from typing import Any, Callable, Dict, Optional

from . import config, log

_USER_PREFIXES = ("<stdin", "<python-input", "<string>")
# IPython runs each cell and magic through InteractiveShell.run_code, whatever the file name of the cell
# (ipykernel: %TEMP%\ipykernel_<pid>\<hash>.py, magics: <timed exec>).
_IPY_SHELL_FILES = ("interactiveshell.py",)


def _is_ipython_run_code(code: Any) -> bool:
    if code.co_name != "run_code":
        return False
    fn = code.co_filename.replace("\\", "/")
    return fn.endswith(_IPY_SHELL_FILES) and "/IPython/core/" in fn


def user_code_running() -> bool:
    """True when the main thread runs code that the user typed or sent, or a cell in
    IPython (a kernel, or IPython in a terminal)."""
    try:
        main_id = threading.main_thread().ident
        frame = sys._current_frames().get(main_id)  # type: ignore[arg-type]
        while frame is not None:
            code = frame.f_code
            if code.co_filename.startswith(_USER_PREFIXES) or _is_ipython_run_code(code):
                return True
            frame = frame.f_back
    except BaseException:
        return False
    return False


class _Prompt(str):
    """Replaces sys.ps1: each draw of the primary prompt is an idle event. Chains to the prompt that it
    replaced, so that the shell-integration prompt object of VS Code still writes its escapes.

    A str subclass: _pyrepl uses the prompt as a string (`"\\n" in prompt`), and a plain object
    made it raise on each prompt. The basic REPL calls str(ps1), which runs __str__ below."""

    prev: Any
    on_draw: Callable[[], None]

    def __new__(cls, prev: Any, on_draw: Callable[[], None]) -> "_Prompt":
        # String operations see the str value. The draw calls __str__. The code does not call a prompt object
        # (the PS1 of VS Code) here: its __str__ has side effects (it resets its exit flag).
        text = prev if type(prev) is str else ">>> "
        o = super().__new__(cls, text)
        o.prev = prev
        o.on_draw = on_draw
        return o

    def __str__(self) -> str:
        try:
            self.on_draw()
        except BaseException:
            pass
        try:
            return str(self.prev)
        except BaseException:
            return ">>> "

    def __repr__(self) -> str:
        try:
            return repr(self.prev)
        except BaseException:
            return "'>>> '"


class ReplHooks:
    """The hooks for a terminal REPL, installed from sys.__interactivehook__."""

    def __init__(self, on_idle: Callable[[], None], on_busy: Callable[[], None]) -> None:
        self.on_idle = on_idle
        self.on_busy = on_busy
        self.frontend = "basic"
        self.pyrepl_seen = False      # the multiline_input wrapper ran
        self.pyrepl_wrapped = False
        self.pyrepl_fallback = False  # _pyrepl without multiline_input: count each ps1 draw only one time
        self.busy_seen = False

    def install(self) -> None:
        prev = getattr(sys, "ps1", None)
        sys.ps1 = _Prompt(">>> " if prev is None else prev, self._prompt_drawn)
        if self._pyrepl_likely():
            self._wrap_pyrepl()

    @staticmethod
    def _pyrepl_likely() -> bool:
        if sys.version_info < (3, 13) or os.environ.get("PYTHON_BASIC_REPL"):
            return False
        try:
            return sys.stdin is not None and sys.stdin.isatty()
        except BaseException:
            return False

    def _wrap_pyrepl(self) -> None:
        try:
            import _pyrepl.simple_interact as si  # type: ignore[import-not-found]
        except BaseException:
            return
        orig = getattr(si, "multiline_input", None)
        if orig is None:
            self.pyrepl_fallback = True
            self.frontend = "pyrepl"
            return
        hooks = self

        def multiline_input(*args: Any, **kwargs: Any) -> Any:
            try:
                hooks.pyrepl_seen = True
                hooks.on_idle()
            except BaseException:
                pass
            try:
                return orig(*args, **kwargs)
            finally:
                try:
                    hooks.on_busy()
                except BaseException:
                    pass

        multiline_input.__wrapped__ = orig  # type: ignore[attr-defined]
        si.multiline_input = multiline_input
        self.pyrepl_wrapped = True
        self.frontend = "pyrepl"

    def _prompt_drawn(self) -> None:
        if self.pyrepl_seen:
            return  # _pyrepl draws the prompt again at each key. multiline_input is the signal
        if self.pyrepl_fallback:
            if not self.busy_seen:
                return
            self.busy_seen = False
        self.on_idle()

    def saw_busy(self) -> None:
        self.busy_seen = True


class KernelHooks:
    """The shell events of IPython: pre_run_cell is the busy event, post_run_cell is the idle event. The two fire
    for each execution, also for failed executions, on the main thread. Used in kernels (ipykernel)
    and for IPython in a terminal.

    IPython writes a traceback into the cell when a callback raises, so the two catch all exceptions. They
    are bound one time, so that unregister finds the same objects."""

    def __init__(self, shell: Any, on_idle: Callable[[], None], on_busy: Callable[[], None]) -> None:
        self.shell = shell
        self.on_idle = on_idle
        self.on_busy = on_busy
        self.installed = False
        self.pre = self._pre
        self.post = self._post

    def _pre(self, *args: Any, **kwargs: Any) -> None:
        try:
            self.on_busy()
        except BaseException:
            pass

    def _post(self, *args: Any, **kwargs: Any) -> None:
        try:
            self.on_idle()
        except BaseException:
            pass

    def install(self) -> None:
        ev = self.shell.events
        ev.register("pre_run_cell", self.pre)
        ev.register("post_run_cell", self.post)
        self.installed = True

    def uninstall(self) -> None:
        if not self.installed:
            return
        self.installed = False
        ev = getattr(self.shell, "events", None)
        for name, f in (("pre_run_cell", self.pre), ("post_run_cell", self.post)):
            try:
                ev.unregister(name, f)  # type: ignore[union-attr]
            except BaseException:
                pass

    def is_hidden(self, name: str, obj: Any) -> bool:
        """The names of IPython: hidden while user_ns_hidden holds the same object. Thus `In`, `Out`, `exit`,
        `get_ipython` and the `open` of ipykernel are hidden, and an `open = …` of the user
        shows."""
        try:
            h = self.shell.user_ns_hidden
            return type(h) is dict and dict.get(h, name, _MISSING) is obj
        except BaseException:
            return False


_MISSING = object()


def ipython_shell() -> Any:
    """The running shell of IPython, found through sys.modules (never imported), or None."""
    try:
        ip = sys.modules.get("IPython")
        if ip is None:
            return None
        get = getattr(ip, "get_ipython", None)
        shell = get() if callable(get) else None
        if shell is None or not hasattr(shell, "events") or type(getattr(shell, "user_ns", None)) is not dict:
            return None
        return shell
    except BaseException:
        return None


def is_kernel_shell(shell: Any) -> bool:
    """The ZMQInteractiveShell of ipykernel, as opposed to IPython in a terminal."""
    try:
        return type(shell).__module__.startswith("ipykernel")
    except BaseException:
        return False


class NativeReplHooks:
    """python_server.py (the Native REPL of the Python extension): wraps __main__.execute.

    A thread waits for `execute`. The server can call it before the wrap (the Python extension starts the server when
    the user runs the first code, and an import can hold the GIL for a long time). Thus nothing here depends on
    the time of the wrap: is_hidden looks at the origin of a value, and _follow_first finds an execution that
    started before the wrap in the frames of the main thread, and sends its events."""

    def __init__(self, on_idle: Callable[[], None], on_busy: Callable[[], None]) -> None:
        self.on_idle = on_idle
        self.on_busy = on_busy
        self.namespace: Optional[Dict[str, Any]] = None
        self.server: Dict[str, Any] = {}  # the globals of the server module
        self.ready = threading.Event()
        self._lock = threading.Lock()     # the order of the events around the first call of the wrapper
        self._called = False              # the server called the wrapper

    def start(self) -> None:
        threading.Thread(target=self._wait_and_wrap, name="varpane-wait", daemon=True).start()

    def _wait_and_wrap(self) -> None:
        try:
            deadline = time.monotonic() + config.NATIVE_REPL_WAIT_S
            while True:
                late = time.monotonic() >= deadline  # read before the check: a long wait for the GIL is not a failure
                d = getattr(sys.modules.get("__main__"), "__dict__", None)
                if d is not None and callable(d.get("execute")) and type(d.get("USER_GLOBALS")) is dict:
                    break
                if late:
                    log.warn("native repl: execute and USER_GLOBALS never appeared; not attached")
                    return
                time.sleep(0.01)
            self.server = d
            self.namespace = d["USER_GLOBALS"]
            orig = d["execute"]
            hooks = self

            def execute(*args: Any, **kwargs: Any) -> Any:
                try:
                    if not hooks._called:
                        with hooks._lock:  # after the events of _follow_first
                            hooks._called = True
                    hooks.on_busy()
                except BaseException:
                    pass
                try:
                    return orig(*args, **kwargs)
                finally:
                    try:
                        hooks.on_idle()
                    except BaseException:
                        pass

            execute.__wrapped__ = orig  # type: ignore[attr-defined]
            d["execute"] = execute  # the server finds execute as a global at each request
            log.info("native repl: wrapped __main__.execute")
            self.ready.set()
            self._follow_first(getattr(orig, "__code__", None))
        except BaseException:
            log.exception("native repl: wrapping failed")

    def _follow_first(self, code: Any) -> None:
        """Sends the idle event for the first list. If `execute` (code) started before the wrap, sends its busy event,
        and the idle event when it returns. Stops when the server calls the wrapper.

        The server can also have read the old `execute` and not called it yet. Thus there are some more checks, and the last
        one always sends an idle event, for an execution that ran between two checks."""
        running = False
        checks, delay = 0, 0.01
        while checks <= 10:
            with self._lock:
                if self._called:
                    return  # the wrapper sends the events from now on
                was, running = running, _on_main_thread(code)
                if running and not was:
                    self.on_busy()
                elif not running and (was or checks in (0, 10)):
                    self.on_idle()
            if running:
                delay = min(delay * 1.2, 0.1)  # a long execution: check less frequently
            else:
                checks, delay = checks + 1, 0.01
            time.sleep(delay)

    def is_hidden(self, name: str, obj: Any) -> bool:
        """The names of the server (`input`): functions that the server module defines and holds under the same name.
        The globals of a user function are USER_GLOBALS, thus user names always show, also an `import json` that gives the
        same module as in the server."""
        return (type(obj) is types.FunctionType and obj.__globals__ is self.server
                and self.server.get(name) is obj)


def _on_main_thread(code: Any) -> bool:
    """True when the main thread runs a function with this code object."""
    frame = sys._current_frames().get(threading.main_thread().ident)  # type: ignore[arg-type]
    while frame is not None:
        if frame.f_code is code:
            return True
        frame = frame.f_back
    return False
