"""Plain row snapshots for workflows, planned branches and delegation grants."""

from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

WORKFLOW_DELEGATION = "WORKFLOW_DELEGATION"
OWNER_ROLE = "workflow_owner"


@dataclass(frozen=True)
class WorkflowRecord:
    id: UUID
    owner_ref: UUID
    agent_ref: UUID
    state: str
    created_at: datetime
    expires_at: datetime
    # Set when the workflow is made and never changed. Nothing can be booked in one.
    demonstration: bool = False


@dataclass(frozen=True)
class OperationRecord:
    id: UUID
    workflow_id: UUID
    participant_id: UUID
    participant_role: str
    subject_ref: UUID
    service_id: str
    operation: str
    policy_version: str
    state: str
    expires_at: datetime


@dataclass(frozen=True)
class GrantRecord:
    id: UUID
    subject_ref: UUID
    agent_ref: UUID
    workflow_id: UUID
    operation_ref: UUID
    participant_id: UUID
    service_id: str
    operation: str
    purpose: str
    grant_type: str
    policy_version: str
    max_executions: int
    execution_count: int
    state: str
    issued_at: datetime
    expires_at: datetime
    revoked_at: datetime | None = None


INVITED_ROLE = "invited_participant"


@dataclass(frozen=True)
class InvitationRecord:
    """The token itself is never held here; only its hash, once the owner approves."""

    id: UUID
    workflow_id: UUID
    inviter_ref: UUID
    service_id: str
    operation: str
    issued_at: datetime
    expires_at: datetime
    appointment_ref: UUID | None = None
    token_sha256: str | None = None
    subject_ref: UUID | None = None
    participant_id: UUID | None = None
    accepted_at: datetime | None = None
    revoked_at: datetime | None = None

    def status(self, now: datetime) -> str:
        """Derived: there is no status column (ADR-033)."""
        if self.revoked_at is not None:
            return "REJECTED"
        if self.accepted_at is not None:
            return "ACCEPTED"
        if self.expires_at <= now:
            return "EXPIRED"
        # A reserved appointment_ref alone is still pending: the token comes last.
        if self.token_sha256 is None:
            return "PENDING_OWNER_APPROVAL"
        return "APPROVED"
