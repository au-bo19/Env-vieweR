"""Byte streams to the socket of the extension.

- Windows: a named pipe, opened with FILE_FLAG_OVERLAPPED through `_winapi` (standard library). With
  open(path, "r+b"), a read that waits on one thread blocks all writes on the handle until data arrives
  (measured: 1.7 s), and the agent reads on one thread while other threads write events and responses.
  Overlapped handles let one reader and serialized writers operate independently.
- Linux and macOS: a Unix domain socket.

The two classes have read(n) -> bytes (b"" at the end of the stream), write(data) and close(). All are
thread-safe in the way that the agent uses them: one reader thread, any number of writers (serialized by a
lock), and close() from any thread, which wakes a read that waits.
"""

from __future__ import annotations

import sys
import threading
from typing import Any

Bytes = Any  # bytes, bytearray or memoryview


class TransportClosed(OSError):
    """The stream is closed."""


class PipeTransport:
    """A Windows named pipe in overlapped mode."""

    def __init__(self, path: str, connect_timeout_ms: int = 2000) -> None:
        import _winapi

        self._w = _winapi
        self._wlock = threading.Lock()
        self._rlock = threading.Lock()
        self._closed = False
        self._pending: Any = None  # the overlapped read in progress
        flags = _winapi.FILE_FLAG_OVERLAPPED
        access = _winapi.GENERIC_READ | _winapi.GENERIC_WRITE
        while True:
            try:
                self._h = _winapi.CreateFile(path, access, 0, _winapi.NULL, _winapi.OPEN_EXISTING, flags, _winapi.NULL)
                break
            except OSError as e:
                if getattr(e, "winerror", None) != _winapi.ERROR_PIPE_BUSY:
                    raise
                # All instances are busy: wait for one (raises an exception at the timeout).
                _winapi.WaitNamedPipe(path, connect_timeout_ms)

    @property
    def closed(self) -> bool:
        return self._closed

    def read(self, n: int) -> bytes:
        w = self._w
        with self._rlock:
            if self._closed:
                return b""
            try:
                ov, err = w.ReadFile(self._h, n, overlapped=True)
            except OSError:
                return b""
            self._pending = ov
        try:
            if err == w.ERROR_IO_PENDING:
                w.WaitForMultipleObjects([ov.event], False, w.INFINITE)
            _, err = ov.GetOverlappedResult(True)
        except OSError:
            return b""
        finally:
            self._pending = None
        if self._closed or err == w.ERROR_OPERATION_ABORTED:
            return b""
        return bytes(ov.getbuffer())

    def write(self, data: Bytes) -> None:
        w = self._w
        view = memoryview(data).cast("B")
        with self._wlock:
            while view.nbytes:
                if self._closed:
                    raise TransportClosed("pipe closed")
                try:
                    ov, err = w.WriteFile(self._h, view, overlapped=True)
                    n, err = ov.GetOverlappedResult(True)
                except OSError as e:
                    raise TransportClosed(str(e)) from None
                if n <= 0:
                    raise TransportClosed("pipe write returned 0")
                view = view[n:]

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        ov = self._pending
        if ov is not None:
            try:
                ov.cancel()
            except OSError:
                pass
        # Let a cancelled read complete before the handle goes away.
        with self._rlock:
            try:
                self._w.CloseHandle(self._h)
            except OSError:
                pass


class SocketTransport:
    """A Unix domain socket."""

    def __init__(self, path: str, connect_timeout_ms: int = 2000) -> None:
        import socket

        self._s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._s.settimeout(connect_timeout_ms / 1000)
        try:
            self._s.connect(path)
        except BaseException:
            self._s.close()
            raise
        self._s.settimeout(None)
        self._wlock = threading.Lock()
        self._closed = False

    @property
    def closed(self) -> bool:
        return self._closed

    def read(self, n: int) -> bytes:
        if self._closed:
            return b""
        try:
            return self._s.recv(n)
        except OSError:
            return b""

    def write(self, data: Bytes) -> None:
        with self._wlock:
            if self._closed:
                raise TransportClosed("socket closed")
            try:
                self._s.sendall(data)
            except OSError as e:
                raise TransportClosed(str(e)) from None

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        import socket
        try:
            self._s.shutdown(socket.SHUT_RDWR)  # wakes a recv that waits
        except OSError:
            pass
        try:
            self._s.close()
        except OSError:
            pass


def connect(path: str, connect_timeout_ms: int = 2000) -> "PipeTransport | SocketTransport":
    if sys.platform == "win32":
        return PipeTransport(path, connect_timeout_ms)
    return SocketTransport(path, connect_timeout_ms)
