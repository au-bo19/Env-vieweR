"""A small extension side in Python, for agent tests: it listens on a named pipe (Windows) or a Unix
socket, accepts agents, replies to hello with welcome, and lets the test send requests.

_winapi makes the Windows named pipes in overlapped mode, so that the test can read and write
from different threads.
"""

from __future__ import annotations

import os
import queue
import secrets
import sys
import tempfile
import threading
from typing import Any, Dict, List, Optional

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.abspath(os.path.join(HERE, "..", "..")))

from varpane_agent.protocol import MAX_FRAME_LEN, FrameDecoder, Frame, encode_frame  # noqa: E402


class _ServerPipe:
    """One accepted connection, on the server side."""

    def __init__(self, handle: Any = None, sock: Any = None) -> None:
        self.h = handle
        self.sock = sock
        self.closed = False
        self.wlock = threading.Lock()

    def read(self, n: int) -> bytes:
        if self.closed:
            return b""
        if self.sock is not None:
            try:
                return self.sock.recv(n)
            except OSError:
                return b""
        import _winapi as w
        try:
            ov, err = w.ReadFile(self.h, n, overlapped=True)
            if err == w.ERROR_IO_PENDING:
                w.WaitForMultipleObjects([ov.event], False, w.INFINITE)
            _, err = ov.GetOverlappedResult(True)
        except OSError:
            return b""
        if err == w.ERROR_OPERATION_ABORTED:
            return b""
        return bytes(ov.getbuffer())

    def write(self, data: bytes) -> None:
        with self.wlock:
            if self.sock is not None:
                self.sock.sendall(data)
                return
            import _winapi as w
            view = memoryview(data)
            while view.nbytes:
                ov, err = w.WriteFile(self.h, view, overlapped=True)
                n, err = ov.GetOverlappedResult(True)
                view = view[n:]

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            if self.sock is not None:
                import socket
                try:
                    self.sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                self.sock.close()
            else:
                import _winapi as w

                w.CloseHandle(self.h)
        except OSError:
            pass


class Session:
    def __init__(self, ext: "FakeExtension", pipe: _ServerPipe) -> None:
        self.ext = ext
        self.pipe = pipe
        self.hello: Optional[Dict[str, Any]] = None
        self.responses: Dict[int, Frame] = {}
        self.events: List[Dict[str, Any]] = []
        self.cond = threading.Condition()
        self.closed = threading.Event()
        self.next_id = 1
        self.decoder = FrameDecoder(MAX_FRAME_LEN)

    def _reader(self) -> None:
        try:
            while True:
                chunk = self.pipe.read(1 << 20)
                if not chunk:
                    break
                for f in self.decoder.feed(chunk):
                    h = f.header
                    with self.cond:
                        if h.get("type") == "hello":
                            self.hello = h
                            if h.get("token") != self.ext.token:
                                self.pipe.close()
                                break
                            self.pipe.write(encode_frame({"type": "welcome", "protocol": 1, "session_id": f"s{id(self)}", "extension_version": "fake"}))
                            self.ext.sessions.put(self)
                        elif h.get("type") == "response":
                            self.responses[h["id"]] = f
                        elif h.get("type") == "event":
                            self.events.append(h)
                        self.cond.notify_all()
        except BaseException:
            pass
        finally:
            self.pipe.close()
            self.closed.set()
            with self.cond:
                self.cond.notify_all()

    def send_request(self, method: str, params: Dict[str, Any]) -> int:
        rid = self.next_id
        self.next_id += 1
        self.pipe.write(encode_frame({"type": "request", "id": rid, "method": method, "params": params}))
        return rid

    def wait_response(self, rid: int, timeout: float = 10.0) -> Frame:
        with self.cond:
            if not self.cond.wait_for(lambda: rid in self.responses or self.closed.is_set(), timeout):
                raise TimeoutError(f"no response to request {rid}")
            if rid not in self.responses:
                raise ConnectionError("closed")
            return self.responses.pop(rid)

    def request(self, method: str, params: Dict[str, Any], timeout: float = 10.0) -> Frame:
        return self.wait_response(self.send_request(method, params), timeout)

    def wait_event(self, method: str, count: int = 1, timeout: float = 10.0) -> List[Dict[str, Any]]:
        with self.cond:
            ok = self.cond.wait_for(lambda: sum(1 for e in self.events if e["method"] == method) >= count, timeout)
            if not ok:
                raise TimeoutError(f"fewer than {count} {method} events")
            return [e for e in self.events if e["method"] == method]

    def count(self, method: str) -> int:
        with self.cond:
            return sum(1 for e in self.events if e["method"] == method)

    def wait_more(self, method: str, before: int, timeout: float = 10.0) -> List[Dict[str, Any]]:
        """Waits until more `method` events than `before` arrived."""
        return self.wait_event(method, before + 1, timeout)

    def close(self) -> None:
        self.pipe.close()


class FakeExtension:
    def __init__(self) -> None:
        self.token = secrets.token_hex(16)
        self.sessions: "queue.Queue[Session]" = queue.Queue()
        self._stop = False
        self._listener: Any = None
        if sys.platform == "win32":
            self.path = rf"\\.\pipe\varpane-test-{secrets.token_hex(8)}"
        else:
            self.dir = tempfile.mkdtemp(prefix="vpt")
            self.path = os.path.join(self.dir, "s.sock")
            import socket
            self._listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            self._listener.bind(self.path)
            self._listener.listen(8)
        self._pending_handle: Any = None
        if sys.platform == "win32":
            self._pending_handle = self._new_instance()  # exists before a client connects
        self._thread = threading.Thread(target=self._accept_loop, daemon=True)
        self._thread.start()

    @property
    def env(self) -> Dict[str, str]:
        return {"VARPANE_IPC": self.path, "VARPANE_TOKEN": self.token}

    def _new_instance(self) -> Any:
        import _winapi as w
        return w.CreateNamedPipe(
            self.path, w.PIPE_ACCESS_DUPLEX | w.FILE_FLAG_OVERLAPPED,
            w.PIPE_WAIT, w.PIPE_UNLIMITED_INSTANCES,  # byte mode: PIPE_TYPE_BYTE = PIPE_READMODE_BYTE = 0
            1 << 20, 1 << 20, 0, w.NULL)

    def _accept_loop(self) -> None:
        while not self._stop:
            try:
                if sys.platform == "win32":
                    import _winapi as w
                    h = self._pending_handle
                    ov = w.ConnectNamedPipe(h, overlapped=True)
                    try:
                        w.WaitForMultipleObjects([ov.event], False, w.INFINITE)
                        ov.GetOverlappedResult(True)
                    except OSError as e:
                        if getattr(e, "winerror", None) != 535:  # ERROR_PIPE_CONNECTED
                            raise
                    if self._stop:
                        return
                    self._pending_handle = self._new_instance()
                    pipe = _ServerPipe(handle=h)
                else:
                    c, _ = self._listener.accept()
                    pipe = _ServerPipe(sock=c)
                s = Session(self, pipe)
                threading.Thread(target=s._reader, daemon=True).start()
            except BaseException:
                if self._stop:
                    return

    def next_session(self, timeout: float = 15.0) -> Session:
        return self.sessions.get(timeout=timeout)

    def close(self) -> None:
        self._stop = True
        try:
            if sys.platform == "win32":
                import _winapi as w
                # Wake the ConnectNamedPipe that waits: connect one time.
                try:
                    h = w.CreateFile(self.path, w.GENERIC_READ | w.GENERIC_WRITE, 0, w.NULL, w.OPEN_EXISTING, 0, w.NULL)
                    w.CloseHandle(h)
                except OSError:
                    pass
            else:
                self._listener.close()
        except BaseException:
            pass
