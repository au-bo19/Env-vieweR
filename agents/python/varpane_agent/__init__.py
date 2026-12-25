"""The Env vieweR agent for Python sessions: standard library only, Python 3.9 and newer.

agents/python/bootstrap/sitecustomize.py loads it when VARPANE_IPC is set:
- start_repl() from sys.__interactivehook__ (terminal REPL: basic or _pyrepl).
- start_ipython() when IPython in a terminal starts its prompt.
- start_native_repl() in the Native REPL server of the Python extension (python_server.py).
The injection snippet of the Jupyter bridge calls start_kernel(link_id) in an IPython kernel.
attach(file) starts the agent by hand in any session ("Env vieweR: Attach to Session…" types the line).

Each entry point catches all exceptions: nothing that the agent does can reach the REPL or the user's cell.
"""

__version__ = "0.5.0"

_agent = None


def _env():
    import os
    ipc, token = os.environ.get("VARPANE_IPC"), os.environ.get("VARPANE_TOKEN")
    if not ipc or not token:
        return None
    return ipc, token


def _gil_enabled() -> bool:
    import sys
    f = getattr(sys, "_is_gil_enabled", None)
    try:
        return True if f is None else bool(f())
    except BaseException:
        return True


def _label(suffix: str) -> str:
    import sys
    return f"Python {sys.version_info[0]}.{sys.version_info[1]}{suffix}"


def _quiet_warnings() -> None:
    """Python assigns the warnings that occur while the agent reads user objects (a pandas FutureWarning in an adapter,
    a numpy RuntimeWarning) to the agent's modules. In a kernel, stderr is the output of the running cell, so the agent
    ignores them there. In other sessions, they would reach the REPL."""
    try:
        import warnings
        for f in warnings.filters:
            mod = f[3]
            if mod is not None and getattr(mod, "pattern", None) == _WARN_MODULES:
                return
        warnings.filterwarnings("ignore", module=_WARN_MODULES)
    except BaseException:
        pass


_WARN_MODULES = r"varpane_agent(\.|$)"


def _stop_current(reason: str) -> None:
    global _agent
    a, _agent = _agent, None
    if a is not None:
        try:
            a.stop(reason)
        except BaseException:
            pass


def start_repl():
    """Terminal REPL. Hides the names that __main__ already holds (the helpers of PYTHONSTARTUP) while they
    keep the same object."""
    global _agent
    try:
        if _agent is not None:
            if _agent.frontend() != "ipython":
                return _agent
            _stop_current("exit")  # `python -i -m IPython`: IPython ended, and now the plain REPL starts
        from . import log
        env = _env()
        if env is None:
            return None
        if not _gil_enabled():
            log.warn("free-threaded Python: Env vieweR stays inactive (the table engine needs the GIL)")
            return None
        import sys
        from .agent import Agent
        from .hooks import ReplHooks
        from .service import Service

        main = sys.modules["__main__"].__dict__
        startup = {k: id(v) for k, v in list(main.items())}
        service = Service(lambda: main, lambda name, obj: startup.get(name) == id(obj))
        agent = Agent(service, "repl", _label(""), lambda: hooks.frontend, env[0], env[1])
        hooks = ReplHooks(agent.on_idle, agent.on_busy)
        agent.on_busy_seen = hooks.saw_busy
        hooks.install()
        _quiet_warnings()
        agent.start()
        _agent = agent
        log.info(f"started in a terminal REPL ({hooks.frontend}), Python {sys.version.split()[0]}")
        return agent
    except BaseException:
        try:
            from . import log
            log.exception("start_repl failed")
        except BaseException:
            pass
        return None


def _start_native(ipc: str, token: str):
    from .agent import Agent
    from .hooks import NativeReplHooks
    from .service import Service

    hooks = NativeReplHooks(lambda: None, lambda: None)
    service = Service(lambda: hooks.namespace if hooks.namespace is not None else {}, hooks.is_hidden)
    agent = Agent(service, "native_repl", _label(" Native REPL"), lambda: "python_server", ipc, token)
    hooks.on_idle, hooks.on_busy = agent.on_idle, agent.on_busy
    hooks.start()
    _quiet_warnings()
    agent.start()
    return agent


def start_native_repl():
    """The Native REPL server of the Python extension: the namespace USER_GLOBALS, without the names of the server."""
    global _agent
    try:
        if _agent is not None:
            return _agent
        from . import log
        env = _env()
        if env is None:
            return None
        if not _gil_enabled():
            log.warn("free-threaded Python: Env vieweR stays inactive (the table engine needs the GIL)")
            return None
        _agent = _start_native(env[0], env[1])
        log.info("started in the Native REPL server")
        return _agent
    except BaseException:
        try:
            from . import log
            log.exception("start_native_repl failed")
        except BaseException:
            pass
        return None


def _start_ipython(shell, ipc: str, token: str, link_id):
    """An IPython shell: a kernel (ipykernel) or IPython in a terminal. The namespace is user_ns."""
    from .agent import Agent
    from .hooks import KernelHooks, is_kernel_shell
    from .service import Service

    kernel = is_kernel_shell(shell)
    ns = shell.user_ns
    hooks = KernelHooks(shell, lambda: None, lambda: None)
    service = Service(lambda: ns, hooks.is_hidden)
    agent = Agent(service, "kernel" if kernel else "repl", _label(""), lambda: "ipykernel" if kernel else "ipython",
                  ipc, token, link_id=link_id)
    hooks.on_idle, hooks.on_busy = agent.on_idle, agent.on_busy
    hooks.install()
    agent.hooks = hooks  # type: ignore[attr-defined]
    agent.on_stop = hooks.uninstall
    _quiet_warnings()
    agent.start()
    return agent


def start_ipython():
    """IPython in a terminal. The shim calls this function right before the first prompt."""
    global _agent
    try:
        if _agent is not None:
            return _agent
        from . import log
        env = _env()
        if env is None:
            return None
        if not _gil_enabled():
            log.warn("free-threaded Python: Env vieweR stays inactive (the table engine needs the GIL)")
            return None
        from .hooks import ipython_shell
        shell = ipython_shell()
        if shell is None:
            log.warn("start_ipython: no IPython shell in this process, so the agent stays off")
            return None
        import sys
        _agent = _start_ipython(shell, env[0], env[1], None)
        log.info(f"started in IPython in a terminal ({type(shell).__name__}), Python {sys.version.split()[0]}")
        return _agent
    except BaseException:
        try:
            from . import log
            log.exception("start_ipython failed")
        except BaseException:
            pass
        return None


def start_kernel(link_id):
    """The snippet of the Jupyter bridge calls this function in an IPython kernel.

    A second call in the same process with the same link ID does nothing. With a different link ID (the notebook got a
    new name), the agent restarts, so that the extension sees the new link. Stays off without an IPython shell, or
    without VARPANE_IPC in the kernel's environment."""
    global _agent
    try:
        from . import log
        link = link_id if type(link_id) is str and link_id else None
        if _agent is not None and _agent.kind == "kernel" and _agent.link_id == link and not _agent.stopped.is_set():
            return _agent
        env = _env()
        if env is None:
            return None
        if not _gil_enabled():
            log.warn("free-threaded Python: Env vieweR stays inactive (the table engine needs the GIL)")
            return None
        from .hooks import ipython_shell
        shell = ipython_shell()
        if shell is None:
            log.warn("start_kernel: no IPython shell in this process, so the agent stays off")
            return None
        if _agent is not None:
            log.info(f"start_kernel: replacing the running {_agent.kind} agent (link {_agent.link_id!r} -> {link!r})")
            _stop_current("relinked")
        import sys
        _agent = _start_ipython(shell, env[0], env[1], link)
        log.info(f"started in an IPython kernel ({type(shell).__name__}), Python {sys.version.split()[0]}, link {link!r}")
        return _agent
    except BaseException:
        try:
            from . import log
            log.exception("start_kernel failed")
        except BaseException:
            pass
        return None


def _read_attach_file(path):
    """The single-use attach file that the extension wrote: the function reads it, then deletes it
    immediately. Returns its fields, or None."""
    import json
    import os
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except BaseException:
        data = None
    try:
        os.remove(path)
    except BaseException:
        pass
    return data if type(data) is dict else None


def attach(file=None, namespace=None):
    """Starts the agent by hand. "Env vieweR: Attach to Session…" types

        import sys; sys.path.append(r"<agents>/python"); import varpane_agent; varpane_agent.attach(r"<file>")

    `file` is the single-use attach file that contains the socket path and the token, so that nobody types the token. If
    the environment of the session already has VARPANE_IPC, the session uses that value and ignores the ones in the
    file. The namespace is the user_ns of IPython, the USER_GLOBALS of the Native REPL, or the globals of the caller.
    Returns None, so that a REPL shows nothing."""
    global _agent
    try:
        import sys
        caller = sys._getframe(1).f_globals
        data = _read_attach_file(file) if type(file) is str else None
        from . import log
        if data and type(data.get("log_dir")) is str:
            log.set_dir(data["log_dir"])
        if _agent is not None and not _agent.stopped.is_set():
            log.info("attach: an agent is already running here")
            return None
        if data:
            from . import config
            config.load_settings(attach_data=data)
        env = _env()
        if env is None and data and type(data.get("ipc")) is str and type(data.get("token")) is str:
            env = (data["ipc"], data["token"])
        if env is None:
            log.warn("attach: no socket (no VARPANE_IPC and no readable attach file)")
            return None
        if not _gil_enabled():
            log.warn("free-threaded Python: Env vieweR stays inactive (the table engine needs the GIL)")
            return None
        from .hooks import ipython_shell
        shell = ipython_shell()
        argv = getattr(sys, "argv", None) or []
        if shell is not None and namespace is None:
            _agent = _start_ipython(shell, env[0], env[1], None)
            log.info(f"attached to IPython ({type(shell).__name__})")
        elif argv and str(argv[0]).replace("\\", "/").endswith("/python_files/python_server.py") and namespace is None:
            _agent = _start_native(env[0], env[1])
            log.info("attached to the Native REPL server")
        else:
            from .agent import Agent
            from .hooks import ReplHooks
            from .service import Service

            ns = namespace if namespace is not None else caller
            service = Service(lambda: ns)
            agent = Agent(service, "repl", _label(""), lambda: "attach", env[0], env[1])
            hooks = ReplHooks(agent.on_idle, agent.on_busy)
            agent.on_busy_seen = hooks.saw_busy
            if hasattr(sys, "ps1"):
                hooks.install()
            _quiet_warnings()
            agent.start()
            _agent = agent
            log.info(f"attached to a REPL ({hooks.frontend})")
        return None
    except BaseException:
        try:
            from . import log
            log.exception("attach failed")
        except BaseException:
            pass
        return None


def current():
    """The running agent, or None (for tests)."""
    return _agent


def stop():
    try:
        _stop_current("stopped")
    except BaseException:
        pass
