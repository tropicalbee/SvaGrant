"""Row snapshots for consent requests, verification requests and decision events."""

from dataclasses import dataclass
from datetime import datetime
from uuid import UUID


@dataclass(frozen=True)
class ConsentRecord:
    id: UUID
    subject_ref: UUID
    workflow_id: UUID
    operation_ref: UUID
    service_id: str
    verifier_id: str
    operation: str
    purpose: str
    policy_version: str
    verifier_challenge_ref: UUID
    state: str
    issued_at: datetime
    expires_at: datetime
    claims: tuple[str, ...]
    desk_ticket: str | None = None


@dataclass(frozen=True)
class VerificationRecord:
    id: UUID
    consent_request_id: UUID
    workflow_id: UUID
    subject_ref: UUID
    service_id: str
    verifier_id: str
    verifier_challenge_ref: UUID
    policy_version: str
    operation: str
    state: str
    issued_at: datetime
    expires_at: datetime
    verification_method: str = "sd_jwt_demo"


@dataclass(frozen=True)
class ConsentEventRecord:
    id: UUID
    consent_request_id: UUID
    subject_ref: UUID
    wallet_event_ref: UUID
    decision: str
    occurred_at: datetime
