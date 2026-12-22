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
# 4. IPython does not call that hook. Only when the command line starts IPython (`ipython`, `python -m IPython`),
#    a finder waits for the import of IPython.terminal.ipapp and wraps the start of the application one time.
#    The finder and the wrap remove themselves. Programs that import or embed IPython are not changed.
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


def _vp_ipython_check(argv):
    """None if the command line does not start IPython. If not, a function that tells later if it really did."""
    name = _vp_os.path.basename(str(argv[0])).lower() if argv else ""
    if name == "-m":
        # The name of the module is not in sys.argv at this time. Python 3.9 has no sys.orig_argv, thus __main__ tells
        # it later. Keep the module: IPython replaces sys.modules["__main__"].
        if not any(str(a).endswith("IPython") for a in getattr(_vp_sys, "orig_argv", ("IPython",))):
            return None
        main = _vp_sys.modules["__main__"]
        return lambda: getattr(getattr(main, "__spec__", None), "name", None) == "IPython.__main__"
    for end in (".exe", "-script.py", "-script.pyw"):
        if name.endswith(end):
            name = name[:-len(end)]
    # ipython, ipython3, ipython3.12
    if name[:7] == "ipython" and (name[7:].replace(".", "").isdigit() or not name[7:]):
        return lambda: True
    return None


def _vp_wrap_ipython(app, check):
    """Starts the agent when the terminal application of IPython starts its prompt. As with `python`, that is after
    the startup files and after the script of `-i script.py`, and not if stdin is a pipe or a file (without -i)."""
    orig = app.start

    def start(self, *args, **kwargs):
        app.start = orig
        try:
            if (self.subapp is None and self.interact and check()
                    and (self.force_interact or _vp_sys.stdin.isatty())):
                _vp_agent_path()
                import varpane_agent

                varpane_agent.start_ipython()
        except BaseException:
            pass
        return orig(self, *args, **kwargs)

    app.start = start


def _vp_watch_ipython(check):
    class Finder:
        def find_spec(self, name, path=None, target=None):
            if name != "IPython.terminal.ipapp":
                return None
            spec = None
            for f in _vp_sys.meta_path[:]:
                find = None if f is self else getattr(f, "find_spec", None)
                spec = find(name, path, target) if find else None
                if spec is not None:
                    break
            try:
                _vp_sys.meta_path.remove(self)
                loader = spec.loader
                run = loader.exec_module

                def exec_module(module):
                    del loader.exec_module  # an attribute of this loader object only
                    run(module)
                    try:
                        _vp_wrap_ipython(module.TerminalIPythonApp, check)
                    except BaseException:
                        pass

                loader.exec_module = exec_module
            except BaseException:
                pass
            return spec

    _vp_sys.meta_path.insert(0, Finder())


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
    check = _vp_ipython_check(argv)
    if check is not None:
        _vp_watch_ipython(check)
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
