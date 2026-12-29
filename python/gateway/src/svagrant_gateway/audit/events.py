"""Closed event vocabulary; no value-bearing payload can be persisted here."""

from dataclasses import dataclass, fields
from datetime import UTC, datetime
from enum import StrEnum
from uuid import UUID, uuid4

from sqlalchemy import select, text
from sqlalchemy.orm import Session

from svagrant_gateway.db.models import AuditEvent

from . import chain


class EventType(StrEnum):
    WORKFLOW_CREATED = "WORKFLOW_CREATED"
    WORKFLOW_CANCELLED = "WORKFLOW_CANCELLED"
    VISIT_CANCELLED = "VISIT_CANCELLED"
    DELEGATION_REQUESTED = "DELEGATION_REQUESTED"
    DELEGATION_APPROVED = "DELEGATION_APPROVED"
    DELEGATION_REJECTED = "DELEGATION_REJECTED"
    CONSENT_REQUESTED = "CONSENT_REQUESTED"
    CONSENT_APPROVED = "CONSENT_APPROVED"
    CONSENT_REJECTED = "CONSENT_REJECTED"
    POLICY_DENIAL = "POLICY_DENIAL"
    VERIFICATION_SUCCEEDED = "VERIFICATION_SUCCEEDED"
    VERIFICATION_FAILED = "VERIFICATION_FAILED"
    OPERATION_AUTHORIZED = "OPERATION_AUTHORIZED"
    OPERATION_INTENT_CHANGED = "OPERATION_INTENT_CHANGED"
    OPERATION_DECLINED = "OPERATION_DECLINED"
    OPERATION_EXECUTED = "OPERATION_EXECUTED"
    GRANT_REVOKED = "GRANT_REVOKED"
    GRANT_CONSUMED = "GRANT_CONSUMED"
    INVITATION_CREATED = "INVITATION_CREATED"
    INVITATION_ACCEPTED = "INVITATION_ACCEPTED"
    INVITATION_APPROVED = "INVITATION_APPROVED"
    INVITATION_REJECTED = "INVITATION_REJECTED"
    VERIFICATION_METHOD_CHOSEN = "VERIFICATION_METHOD_CHOSEN"
    ASSISTED_VERIFICATION_COMPLETED = "ASSISTED_VERIFICATION_COMPLETED"
    VERIFICATION_CHALLENGE_REISSUED = "VERIFICATION_CHALLENGE_REISSUED"
    DESK_WAIT_EXTENDED = "DESK_WAIT_EXTENDED"
    DESK_WAIT_ENDED = "DESK_WAIT_ENDED"


@dataclass(frozen=True, kw_only=True)
class References:
    subject_ref: UUID | None = None
    agent_ref: UUID | None = None
    service_id: str | None = None
    workflow_id: UUID | None = None
    operation_ref: UUID | None = None
    grant_id: UUID | None = None
    consent_request_id: UUID | None = None
    verification_request_id: UUID | None = None
    execution_id: UUID | None = None

    def database_refs(self, service_ref: UUID | None) -> dict[str, UUID | None]:
        return {
            field.name: getattr(self, field.name)
            for field in fields(self)
            if field.name != "service_id"
        } | {"service_ref": service_ref}


def event(
    event_type: EventType,
    *,
    subject_ref: UUID | None = None,
    agent_ref: UUID | None = None,
    service_ref: UUID | None = None,
    workflow_id: UUID | None = None,
    operation_ref: UUID | None = None,
    grant_id: UUID | None = None,
    consent_request_id: UUID | None = None,
    verification_request_id: UUID | None = None,
    execution_id: UUID | None = None,
) -> AuditEvent:
    refs = {
        "subject_ref": subject_ref,
        "agent_ref": agent_ref,
        "service_ref": service_ref,
        "workflow_id": workflow_id,
        "operation_ref": operation_ref,
        "grant_id": grant_id,
        "consent_request_id": consent_request_id,
        "verification_request_id": verification_request_id,
        "execution_id": execution_id,
    }
    if not isinstance(event_type, EventType) or any(
        value is not None and not isinstance(value, UUID) for value in refs.values()
    ):
        raise ValueError("Invalid audit reference")
    return AuditEvent(
        id=uuid4(), event_type=event_type.value, occurred_at=datetime.now(UTC), **refs
    )


def record(
    session: Session,
    event_type: EventType,
    *,
    subject_ref: UUID | None = None,
    agent_ref: UUID | None = None,
    service_ref: UUID | None = None,
    workflow_id: UUID | None = None,
    operation_ref: UUID | None = None,
    grant_id: UUID | None = None,
    consent_request_id: UUID | None = None,
    verification_request_id: UUID | None = None,
    execution_id: UUID | None = None,
) -> None:
    if not session.in_transaction():
        raise ValueError("Audit requires a transaction")
    row = event(
        event_type,
        subject_ref=subject_ref,
        agent_ref=agent_ref,
        service_ref=service_ref,
        workflow_id=workflow_id,
        operation_ref=operation_ref,
        grant_id=grant_id,
        consent_request_id=consent_request_id,
        verification_request_id=verification_request_id,
        execution_id=execution_id,
    )
    _lock_chain(session)
    tail = session.execute(
        select(AuditEvent.chain_seq, AuditEvent.row_sha256)
        .order_by(AuditEvent.chain_seq.desc())
        .limit(1)
    ).first()
    row.chain_seq = 1 if tail is None else tail.chain_seq + 1
    row.prev_sha256 = chain.GENESIS if tail is None else tail.row_sha256
    row.row_sha256 = chain.row_hash(row.prev_sha256, row)
    session.add(row)


def _lock_chain(session: Session) -> None:
    """Serialise appends until the business transaction ends (ADR-030)."""
    dialect = session.get_bind().dialect.name
    if dialect == "postgresql":
        session.execute(
            text("SELECT pg_advisory_xact_lock(:key)"), {"key": chain.LOCK_KEY}
        )
    elif dialect != "sqlite":
        raise ValueError("Unsupported audit dialect")
