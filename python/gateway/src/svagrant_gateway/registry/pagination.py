"""Opaque process-local authenticated cursors for stable ordered public lists."""

import base64
import binascii
import hmac
import secrets
from collections.abc import Callable, Sequence
from typing import Generic, TypeVar

from pydantic import BaseModel, ConfigDict

from .errors import ApiError

T = TypeVar("T")


class Page(BaseModel, Generic[T]):
    model_config = ConfigDict(extra="forbid")
    items: list[T]
    next_cursor: str | None


def encode(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def decode(value: str) -> bytes:
    raw = base64.b64decode(
        value + "=" * (-len(value) % 4), altchars=b"-_", validate=True
    )
    if encode(raw) != value:
        raise ValueError("Invalid cursor")
    return raw


class Paginator:
    def __init__(self) -> None:
        self._key = secrets.token_bytes(32)

    def tag(self, namespace: str, payload: bytes) -> bytes:
        return hmac.digest(
            self._key, namespace.encode("utf-8") + b"\0" + payload, "sha256"
        )

    def seal(self, namespace: str, payload: bytes) -> str:
        return encode(payload) + "." + encode(self.tag(namespace, payload))

    def open(self, namespace: str, cursor: str) -> bytes:
        """Return the payload of a cursor sealed under this namespace, or refuse."""
        try:
            payload, signature = cursor.split(".")
            raw = decode(payload)
            if not hmac.compare_digest(self.tag(namespace, raw), decode(signature)):
                raise ValueError("Invalid cursor")
            return raw
        except (ValueError, TypeError, binascii.Error, UnicodeError):
            raise ApiError("VALIDATION_ERROR") from None

    def page(
        self,
        items: Sequence[T],
        limit: int,
        cursor: str | None,
        key: Callable[[T], str],
        *,
        namespace: str,
    ) -> Page[T]:
        if type(limit) is not int or not 1 <= limit <= 100:
            raise ApiError("VALIDATION_ERROR")
        ordered = sorted(items, key=key)
        start = 0
        if cursor is not None:
            try:
                last = self.open(namespace, cursor).decode("utf-8")
                start = [key(item) for item in ordered].index(last) + 1
            except (ValueError, TypeError, UnicodeError):
                raise ApiError("VALIDATION_ERROR") from None
        selected = ordered[start : start + limit]
        next_cursor = None
        if start + limit < len(ordered):
            next_cursor = self.seal(namespace, key(selected[-1]).encode("utf-8"))
        return Page[T](items=list(selected), next_cursor=next_cursor)
