"""Durable implementation of the existing idempotency interface."""

from collections.abc import Callable
from datetime import datetime
from uuid import UUID, uuid4

from sqlalchemy import Engine, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from svagrant_gateway.db.models import IdempotencyKey, utc_now
from svagrant_gateway.delegation.idempotency import Claim, IdempotencyStore


def existing_claim(
    stored_sha256: str,
    state: str,
    resource_ref: UUID | None,
    created_at: datetime,
    request_sha256: str,
    now: datetime,
) -> Claim:
    """Classify a locked durable claim without changing its request binding."""
    if stored_sha256 != request_sha256:
        return Claim("CONFLICT")
    if state == "IN_FLIGHT":
        return Claim("NEW" if (now - created_at).total_seconds() > 60 else "CONFLICT")
    return Claim("REPLAY", resource_ref) if resource_ref is not None else Claim("NEW")


class SqlIdempotencyStore(IdempotencyStore):
    def __init__(self, engine: Engine, clock: Callable[[], datetime] = utc_now) -> None:
        self.engine = engine
        self.clock = clock

    def claim(
        self, caller_ref: UUID, route: str, key: UUID, request_sha256: str
    ) -> Claim:
        with Session(self.engine) as db, db.begin():
            now = self.clock()
            inserted = db.scalar(
                insert(IdempotencyKey)
                .values(
                    id=uuid4(),
                    caller_ref=caller_ref,
                    route=route,
                    key=key,
                    request_sha256=request_sha256,
                    state="IN_FLIGHT",
                    created_at=now,
                )
                .on_conflict_do_nothing(index_elements=["caller_ref", "route", "key"])
                .returning(IdempotencyKey.id)
            )
            if inserted is not None:
                return Claim("NEW")
            row = db.scalar(
                select(IdempotencyKey)
                .where(
                    IdempotencyKey.caller_ref == caller_ref,
                    IdempotencyKey.route == route,
                    IdempotencyKey.key == key,
                )
                .with_for_update()
            )
            assert row is not None
            claim = existing_claim(
                row.request_sha256,
                row.state,
                row.resource_ref,
                row.created_at,
                request_sha256,
                now,
            )
            if claim.outcome == "NEW":
                row.state = "IN_FLIGHT"
                row.created_at = now
            return claim

    def complete(
        self, caller_ref: UUID, route: str, key: UUID, resource_ref: UUID
    ) -> None:
        self._finish(caller_ref, route, key, resource_ref)

    def release(self, caller_ref: UUID, route: str, key: UUID) -> None:
        self._finish(caller_ref, route, key, None)

    def _finish(
        self, caller_ref: UUID, route: str, key: UUID, resource_ref: UUID | None
    ) -> None:
        with Session(self.engine) as db, db.begin():
            db.execute(
                update(IdempotencyKey)
                .where(
                    IdempotencyKey.caller_ref == caller_ref,
                    IdempotencyKey.route == route,
                    IdempotencyKey.key == key,
                    IdempotencyKey.state == "IN_FLIGHT",
                )
                .values(state="COMPLETED", resource_ref=resource_ref)
            )
