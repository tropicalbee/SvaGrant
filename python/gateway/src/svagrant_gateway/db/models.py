"""Bounded gateway metadata and random application-generated identifiers (ADR-015)."""

from datetime import UTC, datetime
from uuid import UUID, uuid4

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    UniqueConstraint,
    Uuid,
    text,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

WORKFLOW_STATES = (
    "DRAFT",
    "AWAITING_DELEGATION",
    "ACTIVE",
    "AWAITING_PRIVATE_INPUT",
    "AWAITING_CONSENT",
    "AWAITING_VERIFICATION",
    "AWAITING_OPERATION_APPROVAL",
    "READY_FOR_EXECUTION",
    "EXECUTING",
    "COMPLETED",
    "PARTIALLY_COMPLETED",
    "CANCELLED",
    "FAILED",
    "EXPIRED",
)
BRANCH_STATES = tuple(
    state
    for state in WORKFLOW_STATES
    if state not in {"DRAFT", "AWAITING_DELEGATION", "PARTIALLY_COMPLETED"}
)
CONSENT_STATES = (
    "PENDING",
    "APPROVED",
    "REJECTED",
    "EXPIRED",
    "CANCELLED",
    "SUPERSEDED",
)
GRANT_STATES = (
    "PROPOSED",
    "ACTIVE",
    "REVOKED",
    "EXPIRED",
    "RESERVED",
    "CONSUMED",
    "CANCELLED",
)
VERIFICATION_STATES = (
    "NOT_STARTED",
    "REQUEST_CREATED",
    "AWAITING_PRESENTATION",
    "PRESENTATION_RECEIVED",
    "VERIFIED",
    "REJECTED",
    "EXPIRED",
)
EXECUTION_STATES = (
    "NOT_STARTED",
    "AUTHORIZED",
    "IN_PROGRESS",
    "SUCCEEDED",
    "FAILED",
    "UNKNOWN",
)


def utc_now() -> datetime:
    return datetime.now(UTC)


def state_check(table: str, states: tuple[str, ...]) -> CheckConstraint:
    return CheckConstraint(
        "state IN (" + ", ".join(f"'{state}'" for state in states) + ")",
        name=f"ck_{table}_state",
    )


class Base(DeclarativeBase):
    pass


class Identified:
    id: Mapped[UUID] = mapped_column(Uuid(), primary_key=True, default=uuid4)


class Created:
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now
    )


class IdempotencyKey(Identified, Created, Base):
    __tablename__ = "idempotency_keys"
    __table_args__ = (
        UniqueConstraint("caller_ref", "route", "key"),
        CheckConstraint(
            "state IN ('IN_FLIGHT', 'COMPLETED')", name="ck_idempotency_keys_state"
        ),
        CheckConstraint(
            "request_sha256 ~ '^[0-9a-f]{64}$'", name="ck_idempotency_sha256"
        ),
    )
    caller_ref: Mapped[UUID] = mapped_column(Uuid())
    route: Mapped[str] = mapped_column(String(64))
    key: Mapped[UUID] = mapped_column(Uuid())
    request_sha256: Mapped[str] = mapped_column(String(64))
    state: Mapped[str] = mapped_column(String(32), default="IN_FLIGHT")
    resource_ref: Mapped[UUID | None] = mapped_column(Uuid())


class User(Identified, Created, Base):
    __tablename__ = "users"
    wallet_account_ref: Mapped[UUID | None] = mapped_column(Uuid(), unique=True)
    is_active: Mapped[bool] = mapped_column(Boolean(), default=True)
    # Set only for a practice copy; a real account has neither.
    guest_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    calendar_ref: Mapped[UUID | None] = mapped_column(Uuid())


class Agent(Identified, Created, Base):
    __tablename__ = "agents"
    principal_ref: Mapped[UUID] = mapped_column(Uuid(), unique=True)
    is_active: Mapped[bool] = mapped_column(Boolean(), default=True)


class CitizenSession(Identified, Base):
    __tablename__ = "citizen_sessions"
    __table_args__ = (
        UniqueConstraint("token_sha256"),
        CheckConstraint(
            "token_sha256 ~ '^[0-9a-f]{64}$'", name="ck_citizen_sessions_token_sha256"
        ),
        CheckConstraint(
            "csrf_sha256 ~ '^[0-9a-f]{64}$'", name="ck_citizen_sessions_csrf_sha256"
        ),
    )
    user_id: Mapped[UUID] = mapped_column(ForeignKey("users.id"))
    token_sha256: Mapped[str] = mapped_column(String(64))
    csrf_sha256: Mapped[str] = mapped_column(String(64))
    issued_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    reauthenticated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class UsedCitizenAssertion(Identified, Base):
    __tablename__ = "used_citizen_assertions"
    __table_args__ = (
        UniqueConstraint("jti_sha256"),
        CheckConstraint(
            "jti_sha256 ~ '^[0-9a-f]{64}$'",
            name="ck_used_citizen_assertions_jti_sha256",
        ),
    )
    jti_sha256: Mapped[str] = mapped_column(String(64))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class Service(Identified, Created, Base):
    __tablename__ = "services"
    service_id: Mapped[str] = mapped_column(String(64), unique=True)
    verifier_id: Mapped[str] = mapped_column(String(64), unique=True)
    service_type: Mapped[str] = mapped_column(String(32))
    is_active: Mapped[bool] = mapped_column(Boolean(), default=True)


class ServicePolicy(Identified, Created, Base):
    __tablename__ = "service_policies"
    __table_args__ = (
        UniqueConstraint("service_ref", "policy_id", "policy_version"),
        CheckConstraint(
            "policy_sha256 ~ '^[0-9a-f]{64}$'", name="ck_service_policies_sha256"
        ),
    )
    service_ref: Mapped[UUID] = mapped_column(ForeignKey("services.id"))
    policy_id: Mapped[str] = mapped_column(String(64))
    policy_version: Mapped[str] = mapped_column(String(32))
    policy_sha256: Mapped[str] = mapped_column(String(64))
    is_active: Mapped[bool] = mapped_column(Boolean(), default=True)


class Workflow(Identified, Created, Base):
    __tablename__ = "workflows"
    __table_args__ = (state_check(__tablename__, WORKFLOW_STATES),)
    owner_ref: Mapped[UUID] = mapped_column(ForeignKey("users.id"))
    agent_ref: Mapped[UUID] = mapped_column(ForeignKey("agents.id"))
    state: Mapped[str] = mapped_column(String(32), default="DRAFT")
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    demonstration: Mapped[bool] = mapped_column(
        Boolean(), default=False, server_default="false"
    )


class Participant(Identified, Created, Base):
    __tablename__ = "participants"
    __table_args__ = (
        state_check(__tablename__, BRANCH_STATES),
        UniqueConstraint("workflow_id", "subject_ref"),
    )
    workflow_id: Mapped[UUID] = mapped_column(ForeignKey("workflows.id"))
    subject_ref: Mapped[UUID] = mapped_column(ForeignKey("users.id"))
    participant_role: Mapped[str] = mapped_column(String(32))
    state: Mapped[str] = mapped_column(String(32), default="ACTIVE")


class WorkflowOperation(Identified, Created, Base):
    __tablename__ = "workflow_operations"
    __table_args__ = (
        state_check(__tablename__, BRANCH_STATES),
        # One live branch per operation; a cancelled one no longer counts.
        Index(
            "uq_workflow_operations_workflow_operation",
            "workflow_id",
            "operation",
            unique=True,
            postgresql_where=text("state <> 'CANCELLED'"),
            sqlite_where=text("state <> 'CANCELLED'"),
        ),
    )
    workflow_id: Mapped[UUID] = mapped_column(ForeignKey("workflows.id"))
    participant_id: Mapped[UUID] = mapped_column(ForeignKey("participants.id"))
    subject_ref: Mapped[UUID] = mapped_column(ForeignKey("users.id"))
    service_ref: Mapped[UUID] = mapped_column(ForeignKey("services.id"))
    operation: Mapped[str] = mapped_column(String(64))
    policy_version: Mapped[str] = mapped_column(String(32))
    intent_ref: Mapped[UUID | None] = mapped_column(Uuid())
    intent_version: Mapped[int | None] = mapped_column(Integer())
    state: Mapped[str] = mapped_column(String(32), default="ACTIVE")
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class DelegationGrant(Identified, Base):
    __tablename__ = "delegation_grants"
    __table_args__ = (
        state_check(__tablename__, GRANT_STATES),
        CheckConstraint("max_executions > 0", name="ck_grants_positive_limit"),
        CheckConstraint("execution_count >= 0", name="ck_grants_nonnegative_count"),
        CheckConstraint(
            "execution_count <= max_executions", name="ck_grants_execution_limit"
        ),
        CheckConstraint(
            "grant_type IN ('WORKFLOW_DELEGATION', 'OPERATION_AUTHORIZATION')",
            name="ck_grants_type",
        ),
    )
    subject_ref: Mapped[UUID] = mapped_column(ForeignKey("users.id"))
    agent_ref: Mapped[UUID] = mapped_column(ForeignKey("agents.id"))
    workflow_id: Mapped[UUID] = mapped_column(ForeignKey("workflows.id"))
    operation_ref: Mapped[UUID | None] = mapped_column(
        ForeignKey("workflow_operations.id")
    )
    participant_id: Mapped[UUID | None] = mapped_column(ForeignKey("participants.id"))
    service_ref: Mapped[UUID] = mapped_column(ForeignKey("services.id"))
    operation: Mapped[str] = mapped_column(String(64))
    purpose: Mapped[str] = mapped_column(String(64))
    grant_type: Mapped[str] = mapped_column(String(32))
    policy_version: Mapped[str] = mapped_column(String(32))
    intent_ref: Mapped[UUID | None] = mapped_column(Uuid())
    intent_version: Mapped[int | None] = mapped_column(Integer())
    max_executions: Mapped[int] = mapped_column(Integer(), default=1)
    execution_count: Mapped[int] = mapped_column(Integer(), default=0)
    state: Mapped[str] = mapped_column(String(32), default="PROPOSED")
    issued_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now
    )
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    reserved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    consumed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class ConsentRequest(Identified, Base):
    __tablename__ = "consent_requests"
    __table_args__ = (state_check(__tablename__, CONSENT_STATES),)
    subject_ref: Mapped[UUID] = mapped_column(ForeignKey("users.id"))
    workflow_id: Mapped[UUID] = mapped_column(ForeignKey("workflows.id"))
    operation_ref: Mapped[UUID] = mapped_column(ForeignKey("workflow_operations.id"))
    service_ref: Mapped[UUID] = mapped_column(ForeignKey("services.id"))
    verifier_id: Mapped[str] = mapped_column(String(64))
    purpose: Mapped[str] = mapped_column(String(64))
    policy_version: Mapped[str] = mapped_column(String(32))
    verifier_challenge_ref: Mapped[UUID] = mapped_column(Uuid())
    state: Mapped[str] = mapped_column(String(32), default="PENDING")
    issued_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now
    )
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    desk_ticket: Mapped[str | None] = mapped_column(String(4))


class ConsentRequestClaim(Identified, Base):
    __tablename__ = "consent_request_claims"
    __table_args__ = (UniqueConstraint("consent_request_id", "claim_name"),)
    consent_request_id: Mapped[UUID] = mapped_column(ForeignKey("consent_requests.id"))
    claim_name: Mapped[str] = mapped_column(String(64))


class ConsentEvent(Identified, Base):
    __tablename__ = "consent_events"
    __table_args__ = (
        CheckConstraint(
            "decision IN ('APPROVED', 'REJECTED')", name="ck_consent_events_decision"
        ),
    )
    consent_request_id: Mapped[UUID] = mapped_column(ForeignKey("consent_requests.id"))
    subject_ref: Mapped[UUID] = mapped_column(ForeignKey("users.id"))
    wallet_event_ref: Mapped[UUID] = mapped_column(Uuid(), unique=True)
    decision: Mapped[str] = mapped_column(String(16))
    occurred_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now
    )


class VerificationRequest(Identified, Base):
    __tablename__ = "verification_requests"
    __table_args__ = (
        state_check(__tablename__, VERIFICATION_STATES),
        CheckConstraint(
            "verification_method IN ('sd_jwt_demo', 'assisted_manual')",
            name="ck_verification_requests_method",
        ),
    )
    consent_request_id: Mapped[UUID] = mapped_column(ForeignKey("consent_requests.id"))
    workflow_id: Mapped[UUID] = mapped_column(ForeignKey("workflows.id"))
    subject_ref: Mapped[UUID] = mapped_column(ForeignKey("users.id"))
    service_ref: Mapped[UUID] = mapped_column(ForeignKey("services.id"))
    verifier_id: Mapped[str] = mapped_column(String(64))
    verification_method: Mapped[str] = mapped_column(
        String(32), default="sd_jwt_demo", server_default="sd_jwt_demo"
    )
    verifier_challenge_ref: Mapped[UUID] = mapped_column(Uuid())
    policy_version: Mapped[str] = mapped_column(String(32))
    operation: Mapped[str] = mapped_column(String(64))
    state: Mapped[str] = mapped_column(String(32), default="NOT_STARTED")
    issued_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now
    )
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class VerificationReceipt(Identified, Base):
    __tablename__ = "verification_receipts"
    __table_args__ = (
        CheckConstraint(
            "token_sha256 ~ '^[0-9a-f]{64}$'", name="ck_receipts_token_sha256"
        ),
        CheckConstraint(
            "result IN ('VERIFIED', 'REJECTED')", name="ck_receipts_result"
        ),
        CheckConstraint(
            "verification_method IN ('sd_jwt_demo', 'assisted_manual')",
            name="ck_receipts_verification_method",
        ),
        CheckConstraint(
            "assurance_level IN ('credential_demo', 'assisted_unverified')",
            name="ck_receipts_assurance_level",
        ),
        CheckConstraint(
            "(verification_method = 'sd_jwt_demo' AND assurance_level = "
            "'credential_demo') OR (verification_method = 'assisted_manual' AND "
            "assurance_level = 'assisted_unverified')",
            name="ck_receipts_method_assurance_pair",
        ),
    )
    verification_request_id: Mapped[UUID] = mapped_column(
        ForeignKey("verification_requests.id"), unique=True
    )
    receipt_ref: Mapped[UUID] = mapped_column(Uuid(), unique=True)
    workflow_id: Mapped[UUID] = mapped_column(ForeignKey("workflows.id"))
    consent_request_id: Mapped[UUID] = mapped_column(ForeignKey("consent_requests.id"))
    subject_ref: Mapped[UUID] = mapped_column(ForeignKey("users.id"))
    service_subject_ref: Mapped[UUID] = mapped_column(Uuid())
    service_ref: Mapped[UUID] = mapped_column(ForeignKey("services.id"))
    issuer: Mapped[str] = mapped_column(String(255))
    audience: Mapped[str] = mapped_column(String(255))
    operation: Mapped[str] = mapped_column(String(64))
    policy_version: Mapped[str] = mapped_column(String(32))
    verification_method: Mapped[str] = mapped_column(String(32))
    assurance_level: Mapped[str] = mapped_column(String(32))
    result: Mapped[str] = mapped_column(String(32))
    token_sha256: Mapped[str] = mapped_column(String(64))
    issued_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class OperationExecution(Identified, Created, Base):
    __tablename__ = "operation_executions"
    __table_args__ = (
        state_check(__tablename__, EXECUTION_STATES),
        CheckConstraint("attempt_count >= 0", name="ck_executions_attempt_count"),
    )
    operation_ref: Mapped[UUID] = mapped_column(ForeignKey("workflow_operations.id"))
    grant_id: Mapped[UUID] = mapped_column(ForeignKey("delegation_grants.id"))
    verification_receipt_id: Mapped[UUID] = mapped_column(
        ForeignKey("verification_receipts.id")
    )
    idempotency_key: Mapped[UUID] = mapped_column(Uuid(), unique=True)
    state: Mapped[str] = mapped_column(String(32), default="NOT_STARTED")
    attempt_count: Mapped[int] = mapped_column(Integer(), default=0)
    service_result_ref: Mapped[UUID | None] = mapped_column(Uuid())
    pass_code: Mapped[str | None] = mapped_column(String(4))
    cancelled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now
    )


class Invitation(Identified, Base):
    __tablename__ = "invitations"
    __table_args__ = (
        CheckConstraint(
            "token_sha256 ~ '^[0-9a-f]{64}$'", name="ck_invitations_token_sha256"
        ),
    )
    workflow_id: Mapped[UUID] = mapped_column(ForeignKey("workflows.id"))
    inviter_ref: Mapped[UUID] = mapped_column(ForeignKey("users.id"))
    subject_ref: Mapped[UUID | None] = mapped_column(ForeignKey("users.id"))
    participant_id: Mapped[UUID | None] = mapped_column(ForeignKey("participants.id"))
    service_ref: Mapped[UUID] = mapped_column(
        ForeignKey("services.id", name="fk_invitations_service_ref")
    )
    operation: Mapped[str] = mapped_column(String(64))
    # Null until the owner approves: the attendant link uses this gateway-minted
    # reference, never the hospital's (ADR-033).
    appointment_ref: Mapped[UUID | None] = mapped_column(Uuid())
    # Null until the owner approves; only the hash is ever stored.
    token_sha256: Mapped[str | None] = mapped_column(String(64), unique=True)
    issued_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now
    )
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    accepted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class CallRecordRow(Identified, Base):
    __tablename__ = "call_records"
    __table_args__ = (Index("ix_call_records_workflow_id", "workflow_id"),)
    workflow_id: Mapped[UUID] = mapped_column(ForeignKey("workflows.id"))
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    source: Mapped[str] = mapped_column(String(16))
    name: Mapped[str] = mapped_column(String(64))
    route: Mapped[str] = mapped_column(String(128))
    status: Mapped[int] = mapped_column(Integer())
    code: Mapped[str | None] = mapped_column(String(64))
    rule: Mapped[str | None] = mapped_column(String(255))
    policy_lines: Mapped[str] = mapped_column(String(64))
    subject_ref: Mapped[UUID | None] = mapped_column(ForeignKey("users.id"))


class CallRecordField(Identified, Base):
    """One allow-listed value of a recorded call (trace/fields.py)."""

    __tablename__ = "call_record_fields"
    __table_args__ = (Index("ix_call_record_fields_call_id", "call_id"),)
    call_id: Mapped[UUID] = mapped_column(ForeignKey("call_records.id"))
    position: Mapped[int] = mapped_column(Integer())
    side: Mapped[str] = mapped_column(String(8))
    path: Mapped[str] = mapped_column(String(128))
    value: Mapped[str | None] = mapped_column(String(128))


class AuditEvent(Identified, Base):
    __tablename__ = "audit_events"
    event_type: Mapped[str] = mapped_column(String(64))
    subject_ref: Mapped[UUID | None] = mapped_column(ForeignKey("users.id"))
    agent_ref: Mapped[UUID | None] = mapped_column(ForeignKey("agents.id"))
    service_ref: Mapped[UUID | None] = mapped_column(ForeignKey("services.id"))
    workflow_id: Mapped[UUID | None] = mapped_column(ForeignKey("workflows.id"))
    operation_ref: Mapped[UUID | None] = mapped_column(
        ForeignKey("workflow_operations.id")
    )
    grant_id: Mapped[UUID | None] = mapped_column(ForeignKey("delegation_grants.id"))
    consent_request_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("consent_requests.id")
    )
    verification_request_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("verification_requests.id")
    )
    execution_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("operation_executions.id")
    )
    occurred_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now
    )
    # Hash chain (ADR-030): the first row is 1 and its prev is 64 zeros.
    chain_seq: Mapped[int] = mapped_column(Integer)
    prev_sha256: Mapped[str] = mapped_column(String(64))
    row_sha256: Mapped[str] = mapped_column(String(64))
    __table_args__ = (
        UniqueConstraint("chain_seq", name="uq_audit_events_chain_seq"),
        UniqueConstraint("row_sha256", name="uq_audit_events_row_sha256"),
        # PostgreSQL regex operator; the SQLite test tables skip it.
        CheckConstraint(
            "prev_sha256 ~ '^[0-9a-f]{64}$'", name="ck_audit_events_prev_sha256"
        ).ddl_if(dialect="postgresql"),
        # PostgreSQL regex operator; the SQLite test tables skip it.
        CheckConstraint(
            "row_sha256 ~ '^[0-9a-f]{64}$'", name="ck_audit_events_row_sha256"
        ).ddl_if(dialect="postgresql"),
    )
