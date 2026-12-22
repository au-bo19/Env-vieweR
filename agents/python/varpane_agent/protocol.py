"""The Env vieweR wire protocol for Python agents: the framing and a blocking client connection.

Standard library only. Python 3.9 and newer. The specification is protocol/types.ts and protocol/README.md.

    u32 frame_len | u32 header_len | header (UTF-8 JSON object) | payload

Little-endian. frame_len counts the bytes after itself. Encoders add spaces to the header, so that the
payload starts at a multiple of 8 from the start of the frame.
"""

from __future__ import annotations

import json
import os
import struct
import sys
from typing import Any, Dict, Iterable, List, Optional, Union

PROTOCOL_VERSION = 1
MAX_FRAME_LEN = 64 * 1024 * 1024
MAX_HANDSHAKE_FRAME_LEN = 64 * 1024
PAYLOAD_ALIGN = 8

Bytes = Union[bytes, bytearray, memoryview]

__all__ = [
    "PROTOCOL_VERSION", "MAX_FRAME_LEN", "MAX_HANDSHAKE_FRAME_LEN", "PAYLOAD_ALIGN",
    "FramingError", "Frame", "FrameDecoder", "encode_frame", "encode_text", "valid_text",
    "Connection", "ConnectionClosed", "HandshakeRejected", "make_hello", "handshake",
]

_U32 = struct.Struct("<I")


class FramingError(Exception):
    """An incorrect frame. `kind` is one of the kinds in protocol/framing.ts (FramingErrorKind)."""

    def __init__(self, kind: str, message: str) -> None:
        super().__init__(message)
        self.kind = kind


class Frame:
    __slots__ = ("header", "payload")

    def __init__(self, header: Dict[str, Any], payload: memoryview) -> None:
        self.header = header
        self.payload = payload

    def __repr__(self) -> str:
        return f"Frame({self.header!r}, payload={len(self.payload)} bytes)"


def _reject_constant(name: str) -> Any:
    raise ValueError(f"{name} is not valid JSON")


# strict=True (the default) refuses raw control characters in strings.
_json_decoder = json.JSONDecoder(parse_constant=_reject_constant)


def _parse_header(raw: Bytes) -> Dict[str, Any]:
    try:
        text = bytes(raw).decode("utf-8")  # strict: refuses overlong forms and encoded surrogates
    except UnicodeDecodeError:
        raise FramingError("bad_utf8", "header is not valid UTF-8") from None
    try:
        header = _json_decoder.decode(text)
    except (ValueError, RecursionError) as e:
        raise FramingError("bad_json", f"header is not valid JSON: {e}") from None
    if not isinstance(header, dict):
        raise FramingError("not_object", "header is not a JSON object")
    return header


def valid_text(s: str) -> str:
    """The text with U+FFFD in place of each lone surrogate, as a UTF-8 decoder shows an invalid byte. Python
    permits lone surrogates (os.fsdecode makes them), UTF-8 does not. Two surrogates that form a pair become
    their character."""
    return str.encode(s, "utf-16-le", "surrogatepass").decode("utf-16-le", "replace")


def encode_text(s: str) -> bytes:
    """Text of the session as UTF-8. The repair runs only after a failure, so normal text costs nothing more."""
    try:
        return str.encode(s, "utf-8")
    except UnicodeEncodeError:
        return valid_text(s).encode("utf-8")


def encode_frame(header: Dict[str, Any], payload: Union[Bytes, Iterable[Bytes], None] = None) -> bytes:
    """Encodes one frame. `payload` can be one bytes-like object or more than one, which the encoder joins."""
    body = encode_text(json.dumps(header, ensure_ascii=False, separators=(",", ":"), allow_nan=False))
    if payload is None:
        parts: List[Bytes] = []
    elif isinstance(payload, (bytes, bytearray, memoryview)):
        parts = [payload]
    else:
        parts = list(payload)
    payload_len = sum(memoryview(p).nbytes for p in parts)
    pad = (-(8 + len(body))) % PAYLOAD_ALIGN if payload_len else 0
    header_len = len(body) + pad
    frame_len = 4 + header_len + payload_len
    if frame_len > 0xFFFFFFFF:
        raise ValueError(f"frame of {frame_len} bytes is too large to encode")
    return b"".join([_U32.pack(frame_len), _U32.pack(header_len), body, b" " * pad, *parts])


class FrameDecoder:
    """An incremental decoder: give byte chunks of any size to feed(), and get the complete frames back.

    After a FramingError, the stream cannot be used, and the connection must close. When an incorrect
    frame follows correct frames in the same chunk, feed() returns the correct frames and raises at the
    next call. `error` holds the error immediately.
    """

    def __init__(self, max_frame_len: int = MAX_FRAME_LEN) -> None:
        self.max_frame_len = max_frame_len
        self._buf = bytearray()
        self.error: Optional[FramingError] = None

    @property
    def idle(self) -> bool:
        return not self._buf

    def feed(self, data: Bytes) -> List[Frame]:
        if self.error is not None:
            raise self.error
        self._buf += data
        frames: List[Frame] = []
        try:
            self._drain(frames)
        except FramingError as e:
            self.error = e
            if not frames:
                raise
        return frames

    def end(self) -> None:
        """Call at the end of the stream. Raises `truncated` when the decoder holds a part of a frame."""
        if self.error is not None:
            raise self.error
        if self._buf:
            self.error = FramingError("truncated", "stream ended inside a frame")
            raise self.error

    def _drain(self, frames: List[Frame]) -> None:
        buf = self._buf
        pos = 0
        try:
            while len(buf) - pos >= 4:
                (frame_len,) = _U32.unpack_from(buf, pos)
                if frame_len < 4:
                    raise FramingError("frame_too_short", f"frame_len {frame_len} < 4")
                if frame_len > self.max_frame_len:
                    raise FramingError("frame_too_large", f"frame_len {frame_len} exceeds the limit of {self.max_frame_len}")
                end = pos + 4 + frame_len
                if len(buf) < end:
                    break
                (header_len,) = _U32.unpack_from(buf, pos + 4)
                if header_len > frame_len - 4:
                    raise FramingError("header_too_long", f"header_len {header_len} > frame_len - 4 ({frame_len - 4})")
                frame = bytes(buf[pos:end])
                header = _parse_header(memoryview(frame)[8:8 + header_len])
                frames.append(Frame(header, memoryview(frame)[8 + header_len:]))
                pos = end
        finally:
            if pos:
                del buf[:pos]


# ---------------------------------------------------------------------------------------------
# Connection (blocking, one thread at a time)
# ---------------------------------------------------------------------------------------------


class ConnectionClosed(Exception):
    """The extension closed the socket."""


class HandshakeRejected(Exception):
    def __init__(self, reject: Dict[str, Any]) -> None:
        super().__init__(reject.get("message", "rejected"))
        self.reject = reject


class Connection:
    """A connection to the socket of the extension: framing over a transport (transport.py).

    On Windows, the socket is a named pipe in overlapped mode, so that one thread can wait in recv()
    while other threads send(). In other systems, it is a Unix socket. send() is thread-safe. recv() is for one thread.
    """

    def __init__(self, path: str, connect_timeout_ms: int = 2000) -> None:
        from .transport import connect

        self.path = path
        self.transport = connect(path, connect_timeout_ms)
        self.decoder = FrameDecoder(MAX_HANDSHAKE_FRAME_LEN)
        self._pending: List[Frame] = []

    @property
    def closed(self) -> bool:
        return self.transport.closed

    def send(self, header: Dict[str, Any], payload: Union[Bytes, Iterable[Bytes], None] = None) -> None:
        data = encode_frame(header, payload)
        try:
            self.transport.write(data)
        except OSError as e:
            raise ConnectionClosed(str(e)) from None

    def recv(self) -> Frame:
        """Waits until a full frame arrives. Raises ConnectionClosed at the end of the stream."""
        while not self._pending:
            chunk = self.transport.read(65536)
            if not chunk:
                self.decoder.end()  # raises `truncated` in a frame
                raise ConnectionClosed("connection closed by the extension")
            self._pending.extend(self.decoder.feed(chunk))
        return self._pending.pop(0)

    def close(self) -> None:
        self.transport.close()

    def __enter__(self) -> "Connection":
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()


def make_hello(token: str, kind: str, label: str, **extra: Any) -> Dict[str, Any]:
    """A hello header for this Python process. `extra` adds fields or replaces them."""
    hello: Dict[str, Any] = {
        "type": "hello",
        "protocol": PROTOCOL_VERSION,
        "token": token,
        "language": "python",
        "language_version": sys.version.split()[0],
        "agent_version": "0.0.1",
        "kind": kind,
        "label": label,
        "pid": os.getpid(),
        "ppid": os.getppid(),
        "cwd": os.getcwd(),
        "capabilities": ["filter.regex"],
    }
    hello.update(extra)
    return hello


def handshake(conn: Connection, hello: Dict[str, Any]) -> Dict[str, Any]:
    """Sends hello and returns the welcome header. Raises HandshakeRejected or ConnectionClosed."""
    conn.send(hello)
    reply = conn.recv().header
    if reply.get("type") == "welcome":
        conn.decoder.max_frame_len = MAX_FRAME_LEN
        return reply
    if reply.get("type") == "reject":
        raise HandshakeRejected(reply)
    raise ConnectionClosed(f"unexpected handshake reply {reply.get('type')!r}")
