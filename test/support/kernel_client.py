"""A small Jupyter client for the kernel tests. It needs jupyter_client (the scratch venvs
.venvs/py314-kernel and .venvs/py39-kernel have it).

Kernels start without a kernelspec, with all Jupyter directories below .cache/jupyter:
- Python: `<python> -m ipykernel_launcher -f <file>`;
- Julia: `julia -i --color=yes -e "import IJulia; IJulia.run_kernel()" <file>`, the kernelspec argv of IJulia,
  on the scratch depot and the `varpane-kernel` environment.

The client sends code in the same way as `executeCode` of the Jupyter extension (api=True: silent=False,
store_history=False), or as a notebook runs a cell (api=False: store_history=True). It records each IOPub
message with its parent, so that tests can make sure that the requests of Env vieweR cause no output.

Two ways to use it:
- imported (agents/python/tests/test_kernel_faults.py): `KernelSession`;
- as a process (the TypeScript tests and the nb integration suite): `python kernel_client.py serve`
  reads one JSON command on each line of stdin and replies with JSON lines on stdout:
    {"cmd": "start", "lang": "python"|"julia", "env": {...}, "python": exe, "julia_args": [...]}  -> started
    {"cmd": "run", "id": "a", "code": "...", "api": true, "wait": true}                          -> ran (or sent, then ran)
    {"cmd": "interrupt"}  -> interrupted      {"cmd": "restart"} -> restarted
    {"cmd": "iopub"}      -> iopub (all messages until now)       {"cmd": "shutdown"} -> exited
  `python kernel_client.py snippet python|julia <link>` prints the injection snippet of the bridge, made
  in the same way as src/jupyter/snippets.ts makes it (a TypeScript test compares the two).
"""
from __future__ import annotations

import json
import os
import pathlib
import queue
import subprocess
import sys
import threading
import time
from typing import Any, Dict, List, Optional

REPO = pathlib.Path(__file__).resolve().parents[2]
CACHE = REPO / ".cache"
JUP = CACHE / "jupyter"
AGENTS = REPO / "agents"


# ---- the snippets of the bridge (src/jupyter/snippets.ts makes the same text) ------------------

def _json_literal(s: str) -> str:
    # JSON string escapes are valid in Python and in Julia string literals.
    return json.dumps(s, ensure_ascii=False)


def python_snippet(link: str) -> str:
    body = ("try:\\n import os, sys\\n d = os.environ.get('VARPANE_AGENT_DIR')\\n if d and os.environ.get('VARPANE_IPC'):\\n"
            "  p = os.path.join(d, 'python')\\n  if p not in sys.path: sys.path.append(p)\\n  import varpane_agent\\n"
            "  varpane_agent.start_kernel(L)\\nexcept BaseException:\\n pass")
    return f'exec("{body}", {{\'L\': {_json_literal(link)}}})'


def julia_snippet(link: str) -> str:
    lit = _json_literal(link).replace("$", "\\$")
    return ('let f = joinpath(get(ENV, "VARPANE_AGENT_DIR", ""), "julia", "kernel.jl"); haskey(ENV, "VARPANE_IPC") && isfile(f) && '
            f'try; Base.invokelatest(Base.include(Module(), f), {lit}); catch; end; end; nothing')


# ---- environments -------------------------------------------------------------------------------

def jupyter_env() -> Dict[str, str]:
    d = {"JUPYTER_DATA_DIR": JUP / "data", "JUPYTER_CONFIG_DIR": JUP / "config", "JUPYTER_RUNTIME_DIR": JUP / "runtime",
         "JUPYTER_PATH": JUP / "data", "JUPYTER_CONFIG_PATH": JUP / "config", "IPYTHONDIR": JUP / "ipython"}
    for v in d.values():
        v.mkdir(parents=True, exist_ok=True)
    return {k: str(v) for k, v in d.items()}


def base_env() -> Dict[str, str]:
    """The environment of the test process without the variables that would bring the Python, Julia or
    Env vieweR setup of the user into a kernel."""
    drop = ("PYTHON", "VARPANE", "JULIA_", "JPY_", "IPY_")
    return {k: v for k, v in os.environ.items() if not k.upper().startswith(drop)}


_BINDIRS: Dict[str, str] = {}


def julia_bindir(julia: str = "julia") -> str:
    if julia not in _BINDIRS:
        # stdin=DEVNULL: on Windows, a child that gets stdin duplicates its handle, which blocks while the reader
        # thread of the `serve` loop has a read that waits on it.
        r = subprocess.run([julia, "--startup-file=no", "-e", "print(Sys.BINDIR)"], capture_output=True, text=True,
                           stdin=subprocess.DEVNULL, env={**os.environ, "JULIA_LOAD_PATH": "@stdlib"}, timeout=120)
        _BINDIRS[julia] = r.stdout.strip()
    return _BINDIRS[julia]


def julia_env(first_depot: Optional[str] = None, julia: str = "julia") -> Dict[str, str]:
    """The scratch depot (and optionally a user depot with a startup.jl in front of it) and the bundled depots
    of the installation. Never ~/.julia. The project is the varpane-kernel environment (IJulia)."""
    b = julia_bindir(julia)
    depots = ([first_depot] if first_depot else []) + [str(CACHE / "julia-depot"), os.path.join(b, "..", "local", "share", "julia"),
                                                        os.path.join(b, "..", "share", "julia")]
    return {"JULIA_DEPOT_PATH": os.pathsep.join(depots), "JULIA_PROJECT": str(CACHE / "julia-depot" / "environments" / "varpane-kernel"),
            "JULIA_LOAD_PATH": os.pathsep.join(["@", "@stdlib"])}


def short(msg: Dict[str, Any]) -> List[Any]:
    t = msg["msg_type"]
    c = msg["content"]
    if t == "status":
        return [t, c.get("execution_state")]
    if t == "stream":
        return [t, c.get("name"), c.get("text", "")[:4000]]
    if t == "execute_input":
        return [t, c.get("execution_count"), c.get("code", "")[:80]]
    if t in ("execute_result", "display_data"):
        return [t, c.get("execution_count"), {k: str(v)[:400] for k, v in c.get("data", {}).items()}]
    if t == "error":
        return [t, c.get("ename"), c.get("evalue", "")[:400]]
    return [t]


OUTPUT_TYPES = ("stream", "display_data", "execute_result", "error", "update_display_data", "clear_output")


class KernelSession:
    """One kernel process and a client on it."""

    def __init__(self, lang: str, env: Optional[Dict[str, str]] = None, python: Optional[str] = None,
                 julia: str = "julia", julia_args: Optional[List[str]] = None, cwd: Optional[str] = None,
                 log_name: Optional[str] = None) -> None:
        self.lang = lang
        self.extra_env = dict(env or {})
        self.python = python or sys.executable
        self.julia = julia
        self.julia_args = list(julia_args or [])
        self.cwd = cwd or str(CACHE)
        self.log_path = CACHE / f"kernel-{log_name or lang}-{os.getpid()}.log"
        self.cf = str(JUP / "runtime" / f"vp-{lang}-{os.getpid()}-{id(self)}.json")
        self.proc: Any = None
        self.kc: Any = None
        # pyzmq sockets are not thread-safe: only the thread that calls these methods touches the client.
        self.iopub: List[Dict[str, Any]] = []      # all messages: {"parent", "type", "short", "t"}
        self.replies: Dict[str, Dict[str, Any]] = {}
        self.sent: Dict[str, Dict[str, Any]] = {}  # msg id -> {"api", "code", "t0"}
        self.starts = 0
        self._log: Any = None

    # ---- lifecycle ----------------------------------------------------------------------------

    def argv(self) -> List[str]:
        if self.lang == "python":
            return [self.python, "-m", "ipykernel_launcher", "-f", self.cf]
        return [self.julia, "-i", "--color=yes", *self.julia_args, "-e", "import IJulia; IJulia.run_kernel()", self.cf]

    def env(self) -> Dict[str, str]:
        e = {**base_env(), **jupyter_env(), **self.extra_env}
        if self.lang == "julia":
            for k, v in julia_env(julia=self.julia).items():
                e.setdefault(k, v)
        return e

    def start(self, timeout: float = 240) -> int:
        from jupyter_client import BlockingKernelClient
        from jupyter_client.connect import write_connection_file
        from jupyter_client.launcher import launch_kernel

        if self.starts == 0:
            write_connection_file(fname=self.cf, ip="127.0.0.1", transport="tcp")
        t0 = time.perf_counter()
        if self._log is not None:
            self._log.close()
        self._log = open(self.log_path, "a", encoding="utf-8")
        self.proc = launch_kernel(self.argv(), stdout=self._log, stderr=subprocess.STDOUT, env=self.env(), cwd=self.cwd)
        self.starts += 1
        if self.kc is None:
            kc = BlockingKernelClient(connection_file=self.cf)
            kc.load_connection_file()
            kc.start_channels()
            self.kc = kc
        self._wait_ready(timeout)
        return round((time.perf_counter() - t0) * 1000)

    def _wait_ready(self, timeout: float) -> None:
        """wait_for_ready of jupyter_client trusts the heartbeat, which reports a kernel that still starts (a cold
        venv that compiles its bytecode) as dead. This function watches the process instead."""
        deadline = time.time() + timeout
        while True:
            if self.proc.poll() is not None:
                raise RuntimeError(f"the kernel exited with code {self.proc.returncode} (log: {self.log_path})")
            self.kc.kernel_info()
            try:
                msg = self.kc.shell_channel.get_msg(timeout=1)
            except queue.Empty:
                msg = None
            if msg is not None and msg["msg_type"] == "kernel_info_reply":
                try:
                    self.kc.iopub_channel.get_msg(timeout=0.2)  # IOPub is also connected
                    break
                except queue.Empty:
                    pass
            if time.time() > deadline:
                raise RuntimeError(f"the kernel did not answer kernel_info in {timeout} s (log: {self.log_path})")
        while True:
            try:
                self.kc.iopub_channel.get_msg(timeout=0.2)
            except queue.Empty:
                break

    def pump(self, timeout: float = 0.02) -> int:
        """Records each message that waits on IOPub and on the shell channel. Waits up to `timeout` for one."""
        n = 0
        deadline = time.perf_counter() + timeout
        while True:
            for ch, iop in ((self.kc.iopub_channel, True), (self.kc.shell_channel, False)):
                while True:
                    try:
                        m = ch.get_msg(timeout=0)
                    except queue.Empty:
                        break
                    n += 1
                    if iop:
                        self.iopub.append({"parent": m["parent_header"].get("msg_id"), "type": m["msg_type"], "short": short(m),
                                           "t": time.perf_counter()})
                    else:
                        self.replies[m["parent_header"].get("msg_id")] = m
            if n or time.perf_counter() >= deadline:
                return n
            time.sleep(0.002)

    def shutdown(self, timeout: float = 20) -> None:
        try:
            if self.kc is not None and self.proc is not None and self.proc.poll() is None:
                self.kc.shutdown()
                self.proc.wait(timeout)
        except BaseException:
            pass
        finally:
            if self.proc is not None and self.proc.poll() is None:
                self.proc.kill()
            if self.kc is not None:
                try:
                    self.kc.stop_channels()
                except BaseException:
                    pass
            if self._log is not None:
                self._log.close()
                self._log = None
            try:
                os.remove(self.cf)
            except OSError:
                pass

    def restart(self, timeout: float = 240) -> int:
        """As a Jupyter restart: shutdown_request(restart=True), a new process on the same ports."""
        t0 = time.perf_counter()
        try:
            self.kc.shutdown(restart=True)
            self.proc.wait(15)
        except BaseException:
            pass
        if self.proc.poll() is None:
            self.proc.kill()
            self.proc.wait(10)
        self.start(timeout)
        return round((time.perf_counter() - t0) * 1000)

    def interrupt(self) -> None:
        if self.lang == "python" and sys.platform == "win32":
            from jupyter_client.win_interrupt import send_interrupt
            send_interrupt(self.proc.win32_interrupt_event)
        elif self.lang == "python":
            import signal
            self.proc.send_signal(signal.SIGINT)
        else:
            self.kc.control_channel.send(self.kc.session.msg("interrupt_request", {}))

    # ---- execution ------------------------------------------------------------------------------

    def send(self, code: str, api: bool = True, silent: bool = False) -> str:
        """api=True: as executeCode sends it. api=False: as a notebook cell. silent=True: the probes of the test,
        which must not count as cells (IJulia counts each request that is not silent)."""
        self.pump(0)
        mid = self.kc.execute(code, silent=silent, store_history=not api and not silent, allow_stdin=False, stop_on_error=False)
        self.sent[mid] = {"api": api, "code": code, "t0": time.perf_counter()}
        return mid

    def done(self, mid: str) -> bool:
        return mid in self.replies and any(m["parent"] == mid and m["short"] == ["status", "idle"] for m in self.iopub)

    def wait(self, mid: str, timeout: float = 120) -> Dict[str, Any]:
        """Waits for the reply and the final idle status of the request. Returns the messages that it caused."""
        deadline = time.perf_counter() + timeout
        while not self.done(mid):
            if time.perf_counter() > deadline:
                raise TimeoutError(f"no reply to {self.sent.get(mid, {}).get('code', mid)[:60]!r} in {timeout} s")
            self.pump(0.05)
        return self.result(mid)

    def result(self, mid: str) -> Dict[str, Any]:
        r = self.replies[mid]
        msgs = [m["short"] for m in self.iopub if m["parent"] == mid]
        t_idle = next(m["t"] for m in self.iopub if m["parent"] == mid and m["short"] == ["status", "idle"])
        t0 = self.sent[mid]["t0"]
        c = r["content"]
        ein = next((m[1] for m in msgs if m[0] == "execute_input"), None)
        return {"id": mid, "status": c.get("status"), "execution_count": c.get("execution_count"), "input_count": ein,
                "ms": round((t_idle - t0) * 1000, 1), "iopub": msgs,
                "outputs": [m for m in msgs if m[0] in OUTPUT_TYPES], "ename": c.get("ename"), "evalue": c.get("evalue")}

    def run(self, code: str, api: bool = True, timeout: float = 120) -> Dict[str, Any]:
        return self.wait(self.send(code, api), timeout)

    def stdout(self, res: Dict[str, Any]) -> str:
        return "".join(m[2] for m in res["iopub"] if m[0] == "stream" and m[1] == "stdout")

    def outputs_without_parent(self) -> List[List[Any]]:
        """Output messages whose parent is not a request of this client (for example, a write from a background
        thread after its cell completed)."""
        self.pump(0)
        return [m["short"] for m in self.iopub if m["type"] in OUTPUT_TYPES and m["parent"] not in self.sent]

    def all_iopub(self) -> List[Dict[str, Any]]:
        self.pump(0)
        return [{"parent": m["parent"], "short": m["short"], "api": self.sent.get(m["parent"], {}).get("api")} for m in self.iopub]


# ---- the JSON-lines driver ------------------------------------------------------------------------

def serve() -> None:
    def out(o: Dict[str, Any]) -> None:
        sys.stdout.write(json.dumps(o, default=str) + "\n")
        sys.stdout.flush()

    # A thread reads stdin. All code that touches the kernel client runs on this thread.
    lines: "queue.Queue[Optional[str]]" = queue.Queue()

    def read_stdin() -> None:
        for line in sys.stdin:
            lines.put(line)
        lines.put(None)
    threading.Thread(target=read_stdin, daemon=True).start()

    k: Optional[KernelSession] = None
    pending: Dict[str, Any] = {}  # msg ID -> (rid, deadline) for runs sent with wait: false
    while True:
        if k is not None:
            k.pump(0.02 if pending else 0)
            for mid, (rid, deadline) in list(pending.items()):
                if k.done(mid):
                    del pending[mid]
                    out({"event": "ran", "rid": rid, **k.result(mid)})
                elif time.perf_counter() > deadline:
                    del pending[mid]
                    out({"event": "ran", "rid": rid, "error": "timeout"})
        try:
            line = lines.get(timeout=0.02 if not pending else 0.001)
        except queue.Empty:
            continue
        if line is None:
            break
        line = line.strip()
        if not line:
            continue
        try:
            c = json.loads(line)
            cmd = c.get("cmd")
            if cmd == "start":
                k = KernelSession(c["lang"], env=c.get("env"), python=c.get("python"), julia=c.get("julia", "julia"),
                                  julia_args=c.get("julia_args"), cwd=c.get("cwd"), log_name=c.get("log_name"))
                ms = k.start(c.get("timeout", 240))
                out({"event": "started", "ready_ms": ms, "pid": k.proc.pid, "log": str(k.log_path)})
            elif cmd == "run":
                assert k is not None
                mid = k.send(c["code"], c.get("api", True), c.get("silent", False))
                rid = c.get("id", mid)
                if c.get("wait", True):
                    out({"event": "ran", "rid": rid, **k.wait(mid, c.get("timeout", 120))})
                else:
                    out({"event": "sent", "rid": rid, "id": mid})
                    pending[mid] = (rid, time.perf_counter() + c.get("timeout", 120))
            elif cmd == "interrupt":
                assert k is not None
                k.interrupt()
                out({"event": "interrupted"})
            elif cmd == "restart":
                assert k is not None
                ms = k.restart(c.get("timeout", 240))
                out({"event": "restarted", "ms": ms, "pid": k.proc.pid})
            elif cmd == "iopub":
                assert k is not None
                out({"event": "iopub", "messages": k.all_iopub(), "orphans": k.outputs_without_parent()})
            elif cmd == "shutdown":
                if k is not None:
                    k.shutdown()
                out({"event": "exited"})
                return
            else:
                out({"event": "error", "message": f"unknown command {cmd!r}"})
        except BaseException as e:
            out({"event": "error", "message": repr(e)})
    if k is not None:
        k.shutdown()


if __name__ == "__main__":
    if len(sys.argv) >= 2 and sys.argv[1] == "serve":
        serve()
    elif len(sys.argv) >= 4 and sys.argv[1] == "snippet":
        sys.stdout.buffer.write((python_snippet if sys.argv[2] == "python" else julia_snippet)(sys.argv[3]).encode("utf-8"))
    else:
        sys.stderr.write(__doc__ or "")
        sys.exit(2)
