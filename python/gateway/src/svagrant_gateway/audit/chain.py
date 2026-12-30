"""Tamper evidence for audit_events (ADR-030).

Each row stores the SHA-256 of the row before it. `verify` detects edits, deletes,
inserts and reorders made without recomputing the rest of the chain. It cannot see
a deleted tail or a full rewrite by the database owner, so nothing here calls the
log immutable. The hash reads only the event type, the UUID references and the
timestamp of an `AuditEvent` row; no request value can reach it.
"""

import hashlib
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from enum import StrEnum
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.orm import Session

from svagrant_gateway.db.models import AuditEvent

VERSION = "v1"
GENESIS = "0" * 64
LOCK_KEY = 7301202612090001
# The one field order shared by the writer, the verifier and the migration backfill.
CANONICAL_FIELDS = (
    "chain_seq",
    "id",
    "event_type",
    "occurred_at",
    "subject_ref",
    "agent_ref",
    "service_ref",
    "workflow_id",
    "operation_ref",
    "grant_id",
    "consent_request_id",
    "verification_request_id",
    "execution_id",
)


class Reason(StrEnum):
    SEQ_GAP = "SEQ_GAP"
    PREV_MISMATCH = "PREV_MISMATCH"
    HASH_MISMATCH = "HASH_MISMATCH"


@dataclass(frozen=True)
class ChainResult:
    ok: bool
    count: int = 0
    head: str | None = None
    chain_seq: int | None = None
    id: UUID | None = None
    reason: Reason | None = None


def _field(value: object) -> str:
    if value is None:
        return ""
    if isinstance(value, datetime):
        # SQLite returns naive datetimes that were stored as UTC.
        stamp = value.replace(tzinfo=UTC) if value.tzinfo is None else value
        return stamp.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    text = str(value)
    if "|" in text:
        raise ValueError("Invalid audit field")
    return text


def canonical_values(values: Mapping[str, object]) -> str:
    """The v1 line for already-read column values (used by the migration backfill)."""
    return "|".join([VERSION, *(_field(values[name]) for name in CANONICAL_FIELDS)])


def canonical(row: AuditEvent) -> str:
    if not isinstance(row, AuditEvent):
        raise TypeError("An audit row is required")
    return canonical_values({name: getattr(row, name) for name in CANONICAL_FIELDS})


def public_row(row: AuditEvent) -> dict[str, int | str | None]:
    """One row as a client needs it to check the hash itself."""
    values = {name: getattr(row, name) for name in CANONICAL_FIELDS}
    shown: dict[str, int | str | None] = {
        name: None if value is None else _field(value) for name, value in values.items()
    }
    shown["chain_seq"] = row.chain_seq
    return shown | {"prev_sha256": row.prev_sha256, "row_sha256": row.row_sha256}


def link_hash(prev_sha256: str, line: str) -> str:
    return hashlib.sha256((prev_sha256 + line).encode("utf-8")).hexdigest()


def row_hash(prev_sha256: str, row: AuditEvent) -> str:
    return link_hash(prev_sha256, canonical(row))


def _row_hash_or_none(row: AuditEvent) -> str | None:
    """A row whose fields cannot be hashed (for example an event type edited to hold
    the field separator) is a mismatch, not a failure to read the table."""
    try:
        return row_hash(row.prev_sha256, row)
    except ValueError:
        return None


def verify(session: Session) -> ChainResult:
    """Walk every row in chain_seq order and name the first one that does not match."""
    previous = GENESIS
    count = 0
    for row in session.scalars(select(AuditEvent).order_by(AuditEvent.chain_seq)):
        count += 1
        reason = None
        if row.chain_seq != count:
            reason = Reason.SEQ_GAP
        elif row.prev_sha256 != previous:
            reason = Reason.PREV_MISMATCH
        elif _row_hash_or_none(row) != row.row_sha256:
            reason = Reason.HASH_MISMATCH
        if reason is not None:
            return ChainResult(
                ok=False, count=count, chain_seq=row.chain_seq, id=row.id, reason=reason
            )
        previous = row.row_sha256
    return ChainResult(ok=True, count=count, head=previous)
