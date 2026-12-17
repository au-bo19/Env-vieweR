# The bootstrap shim of Env vieweR. VS Code puts this folder first on PYTHONPATH in terminals (and, for the
# Native REPL, in the environment of the extension host).
#
# 1. The shim runs the real sitecustomize that it hides, if there is one. If that module raises, the shim
#    raises the same exception again at the end, so that `site` reports it exactly as without Env vieweR.
# 2. It does nothing more unless VARPANE_IPC is set. The inactive cost is one environment lookup and the
#    search for the hidden module (less than 5 ms. Refer to bench/python_shim.py).
# 3. In the Native REPL server of the Python extension (python_files/python_server.py, identified by
#    sys.argv[0]), it starts the agent immediately. In other processes, it wraps sys.__interactivehook__, so
#    that the agent loads only in interactive sessions, never for scripts or `python -c`.
# The shim never raises an exception of its own.
import os as _vp_os
import sys as _vp_sys


def _vp_chain():
    """Runs the sitecustomize that this file hides, under its own name. Returns its exception, if there is one."""
    # The import system already loaded importlib.machinery. It did not load importlib.util (approximately 2 ms).
    from importlib.machinery import PathFinder

    def norm(p):
        return _vp_os.path.normcase(_vp_os.path.abspath(p or "."))

    here = norm(_vp_os.path.dirname(__file__))
    rest = [p for p in _vp_sys.path if norm(p) != here]
    spec = PathFinder.find_spec("sitecustomize", rest)
    if spec is None or spec.loader is None:
        return None
    mod = type(_vp_sys)("sitecustomize")
    mod.__spec__, mod.__loader__, mod.__file__ = spec, spec.loader, spec.origin
    _vp_sys.modules["sitecustomize"] = mod  # from now on, the real module owns the name
    try:
        spec.loader.exec_module(mod)
    except BaseException as e:
        return e
    return None


def _vp_agent_path():
    d = _vp_os.environ.get("VARPANE_AGENT_DIR")
    if d:
        p = _vp_os.path.join(d, "python")
        if p not in _vp_sys.path:
            _vp_sys.path.append(p)  # added at the end: it never hides a user module


def _vp_install():
    if not _vp_os.environ.get("VARPANE_IPC"):
        return
    argv = getattr(_vp_sys, "argv", None) or []
    if argv and str(argv[0]).replace("\\", "/").endswith("/python_files/python_server.py"):
        _vp_agent_path()
        try:
            import varpane_agent

            varpane_agent.start_native_repl()
        except BaseException:
            pass
        return
    prev = getattr(_vp_sys, "__interactivehook__", None)

    def __interactivehook__():
        try:
            if prev is not None:
                prev()  # the readline or _pyrepl setup first. Its errors show as before
        finally:
            try:
                _vp_agent_path()
                import varpane_agent

                varpane_agent.start_repl()
            except BaseException:
                pass

    _vp_sys.__interactivehook__ = __interactivehook__


try:
    _vp_error = _vp_chain()
except BaseException:
    _vp_error = None
try:
    _vp_install()
except BaseException:
    pass
if _vp_error is not None:
    raise _vp_error
