"""Protocol errors that request handlers raise and that become `error` responses."""

from __future__ import annotations

from typing import Any, Dict, Optional


class ProtoError(Exception):
    def __init__(self, code: str, message: str, detail: Optional[Dict[str, Any]] = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.detail = detail

    def to_json(self) -> Dict[str, Any]:
        e: Dict[str, Any] = {"code": self.code, "message": self.message}
        if self.detail:
            e["detail"] = self.detail
        return e


def brief(x: Any, quote: bool = True) -> str:
    """A value from a request, for an error message, with a limit in size and in time. (The fuzz test sent
    arrays of 20,000 elements in the place of a filter op, and the Julia agent used 5 s to print one.)
    Strings are cut at 40 characters (`quote=False` omits the quotes). Lists and dicts are described,
    never printed."""
    if isinstance(x, str):
        s = x if len(x) <= 40 else x[:40] + "\u2026"
        return repr(s) if quote else s
    if x is None or isinstance(x, (bool, int, float)):
        try:
            s = repr(x)
        except ValueError:  # an int that is too long to print (Python 3.11 and newer)
            return "a very long number"
        return s if len(s) <= 40 else s[:40] + "\u2026"
    if isinstance(x, list):
        return "an array of %d items" % len(x)
    if isinstance(x, dict):
        return "an object"
    return "a value"


def bad_request(what: str) -> ProtoError:
    return ProtoError("BAD_REQUEST", f"Invalid params: {what}.")


def not_found(message: str = "That variable no longer exists.") -> ProtoError:
    return ProtoError("NOT_FOUND", message)


def busy() -> ProtoError:
    return ProtoError("BUSY", "The session is running code.")


def cancelled() -> ProtoError:
    return ProtoError("CANCELLED", "Cancelled.")


def unsupported(message: str) -> ProtoError:
    return ProtoError("UNSUPPORTED", message)
