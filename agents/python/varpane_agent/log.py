"""The log file of the agent. The agent never writes to stdout or stderr (safety rule 1).

The file is VARPANE_LOG_DIR/python-<pid>.log (the extension sets VARPANE_LOG_DIR to its own log
folder), else <tempdir>/varpane-logs/python-<pid>.log. Its maximum size is config.LOG_MAX_BYTES. Then it
rotates one time to .1. The module does not use `logging`, because its import takes some milliseconds.
"""

from __future__ import annotations

import os
import threading
import time

from . import config

LEVELS = {"debug": 10, "info": 20, "warn": 30, "error": 40}

_lock = threading.Lock()
_path: "str | None" = None
_level = LEVELS.get(os.environ.get("VARPANE_LOG_LEVEL", "info"), 20)
_failed = False


def path() -> "str | None":
    """The log file path, made at the first use. None when no directory is writable."""
    global _path, _failed
    if _path is None and not _failed:
        try:
            d = os.environ.get("VARPANE_LOG_DIR")
            if not d:
                import tempfile
                d = os.path.join(tempfile.gettempdir(), "varpane-logs")
            os.makedirs(d, exist_ok=True)
            _path = os.path.join(d, f"python-{os.getpid()}.log")
        except BaseException:
            _failed = True
    return _path


def set_dir(d: str) -> None:
    """Attach: the log folder of the extension, from the attach file, when the environment gives none."""
    global _path, _failed
    try:
        if os.environ.get("VARPANE_LOG_DIR") or not d:
            return
        os.makedirs(d, exist_ok=True)
        with _lock:
            _path = os.path.join(d, f"python-{os.getpid()}.log")
            _failed = False
    except BaseException:
        pass


def set_level(name: str) -> None:
    global _level
    _level = LEVELS.get(name, _level)


def write(level: str, msg: str) -> None:
    """Adds one line. Never raises."""
    try:
        if LEVELS.get(level, 20) < _level:
            return
        p = path()
        if p is None:
            return
        line = f"{time.strftime('%Y-%m-%d %H:%M:%S')}.{int(time.time() * 1000) % 1000:03d} {level:5} [{threading.current_thread().name}] {msg}\n"
        with _lock:
            try:
                if os.path.getsize(p) > config.LOG_MAX_BYTES:
                    os.replace(p, p + ".1")
            except OSError:
                pass
            with open(p, "a", encoding="utf-8", errors="replace") as f:
                f.write(line)
    except BaseException:
        pass


def debug(msg: str) -> None:
    write("debug", msg)


def info(msg: str) -> None:
    write("info", msg)


def warn(msg: str) -> None:
    write("warn", msg)


def error(msg: str) -> None:
    write("error", msg)


def exception(msg: str) -> None:
    """Logs `msg` with the traceback of the current exception."""
    try:
        import traceback
        write("error", f"{msg}\n{traceback.format_exc()}")
    except BaseException:
        pass


def exception_of(e: BaseException, msg: str) -> None:
    """Logs `msg` with the traceback of `e` (an exception that a different thread caught)."""
    try:
        import traceback
        write("error", f"{msg}\n{''.join(traceback.format_exception(type(e), e, e.__traceback__))}")
    except BaseException:
        pass
