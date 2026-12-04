"""Process-local Idempotency-Key claims (ADR-018); P2-EXECUTE adds the durable table."""

import hashlib
import json
from collections.abc import Callable
from dataclasses import dataclass
from threading import Lock
from typing import Literal
from uuid import UUID

from pydantic import BaseModel

from svagrant_gateway.registry.errors import ApiError


@dataclass(frozen=True)
class Claim:
    outcome: Literal["NEW", "REPLAY", "CONFLICT"]
    resource_ref: UUID | None = None


@dataclass
class _Entry:
    request_sha256: str
    resource_ref: UUID | None = None


def request_digest(body: BaseModel) -> str:
    canonical = json.dumps(body.model_dump(mode="json"), sort_keys=True)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


class IdempotencyStore:
    """One atomic claim per (caller, route, key); replays return only the resource."""

    def __init__(self) -> None:
        self._entries: dict[tuple[UUID, str, UUID], _Entry] = {}
        self._lock = Lock()

    def claim(
        self, caller_ref: UUID, route: str, key: UUID, request_sha256: str
    ) -> Claim:
        with self._lock:
            entry = self._entries.get((caller_ref, route, key))
            if entry is None:
                self._entries[(caller_ref, route, key)] = _Entry(request_sha256)
                return Claim("NEW")
            if entry.request_sha256 != request_sha256 or entry.resource_ref is None:
                return Claim("CONFLICT")
            return Claim("REPLAY", entry.resource_ref)

    def complete(
        self, caller_ref: UUID, route: str, key: UUID, resource_ref: UUID
    ) -> None:
        with self._lock:
            self._entries[(caller_ref, route, key)].resource_ref = resource_ref

    def release(self, caller_ref: UUID, route: str, key: UUID) -> None:
        with self._lock:
            entry = self._entries.get((caller_ref, route, key))
            if entry is not None and entry.resource_ref is None:
                del self._entries[(caller_ref, route, key)]


def run_idempotent[T](
    store: IdempotencyStore,
    caller_ref: UUID,
    route: str,
    key: UUID,
    body: BaseModel,
    create: Callable[[], UUID],
    load: Callable[[UUID], T],
) -> T:
    """Create once per key; a replay re-reads the resource and never stores a body."""
    claim = store.claim(caller_ref, route, key, request_digest(body))
    if claim.outcome == "CONFLICT":
        raise ApiError("CONFLICT")
    if claim.resource_ref is not None:
        return load(claim.resource_ref)
    try:
        resource_ref = create()
    except BaseException:
        store.release(caller_ref, route, key)
        raise
    store.complete(caller_ref, route, key, resource_ref)
    return load(resource_ref)
