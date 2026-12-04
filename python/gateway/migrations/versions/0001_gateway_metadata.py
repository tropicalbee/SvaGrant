"""Initial bounded gateway metadata schema (ADR-015)."""

import sqlalchemy as sa
from alembic import op

revision = "0001_gateway_metadata"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "agents",
        sa.Column("principal_ref", sa.Uuid(), nullable=False),
        sa.Column("is_active", sa.Boolean(), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("principal_ref"),
    )
    op.create_table(
        "services",
        sa.Column("service_id", sa.String(length=64), nullable=False),
        sa.Column("verifier_id", sa.String(length=64), nullable=False),
        sa.Column("service_type", sa.String(length=32), nullable=False),
        sa.Column("is_active", sa.Boolean(), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("service_id"),
        sa.UniqueConstraint("verifier_id"),
    )
    op.create_table(
        "users",
        sa.Column("wallet_account_ref", sa.Uuid(), nullable=True),
        sa.Column("is_active", sa.Boolean(), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("wallet_account_ref"),
    )
    op.create_table(
        "service_policies",
        sa.Column("service_ref", sa.Uuid(), nullable=False),
        sa.Column("policy_id", sa.String(length=64), nullable=False),
        sa.Column("policy_version", sa.String(length=32), nullable=False),
        sa.Column("policy_sha256", sa.String(length=64), nullable=False),
        sa.Column("is_active", sa.Boolean(), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["service_ref"],
            ["services.id"],
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("service_ref", "policy_id", "policy_version"),
        sa.CheckConstraint(
            "policy_sha256 ~ '^[0-9a-f]{64}$'", name=("ck_service_policies_sha256")
        ),
    )
    op.create_table(
        "workflows",
        sa.Column("owner_ref", sa.Uuid(), nullable=False),
        sa.Column("agent_ref", sa.Uuid(), nullable=False),
        sa.Column("state", sa.String(length=32), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint(
            (
                "state IN ('DRAFT', 'AWAITING_DELEGATION', 'ACTIVE', "
                "'AWAITING_PRIVATE_INPUT', 'AWAITING_CONSENT', "
                "'AWAITING_VERIFICATION', 'AWAITING_OPERATION_APPROVAL', "
                "'READY_FOR_EXECUTION', 'EXECUTING', 'COMPLETED', "
                "'PARTIALLY_COMPLETED', 'CANCELLED', 'FAILED', 'EXPIRED')"
            ),
            name="ck_workflows_state",
        ),
        sa.ForeignKeyConstraint(
            ["agent_ref"],
            ["agents.id"],
        ),
        sa.ForeignKeyConstraint(
            ["owner_ref"],
            ["users.id"],
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_table(
        "participants",
        sa.Column("workflow_id", sa.Uuid(), nullable=False),
        sa.Column("subject_ref", sa.Uuid(), nullable=False),
        sa.Column("participant_role", sa.String(length=32), nullable=False),
        sa.Column("state", sa.String(length=32), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint(
            (
                "state IN ('ACTIVE', 'AWAITING_PRIVATE_INPUT', "
                "'AWAITING_CONSENT', 'AWAITING_VERIFICATION', "
                "'AWAITING_OPERATION_APPROVAL', 'READY_FOR_EXECUTION', "
                "'EXECUTING', 'COMPLETED', 'CANCELLED', 'FAILED', "
                "'EXPIRED')"
            ),
            name="ck_participants_state",
        ),
        sa.ForeignKeyConstraint(
            ["subject_ref"],
            ["users.id"],
        ),
        sa.ForeignKeyConstraint(
            ["workflow_id"],
            ["workflows.id"],
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("workflow_id", "subject_ref"),
    )
    op.create_table(
        "invitations",
        sa.Column("workflow_id", sa.Uuid(), nullable=False),
        sa.Column("inviter_ref", sa.Uuid(), nullable=False),
        sa.Column("subject_ref", sa.Uuid(), nullable=True),
        sa.Column("participant_id", sa.Uuid(), nullable=True),
        sa.Column("token_sha256", sa.String(length=64), nullable=False),
        sa.Column("issued_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("accepted_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.ForeignKeyConstraint(
            ["inviter_ref"],
            ["users.id"],
        ),
        sa.ForeignKeyConstraint(
            ["participant_id"],
            ["participants.id"],
        ),
        sa.ForeignKeyConstraint(
            ["subject_ref"],
            ["users.id"],
        ),
        sa.ForeignKeyConstraint(
            ["workflow_id"],
            ["workflows.id"],
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("token_sha256"),
        sa.CheckConstraint(
            "token_sha256 ~ '^[0-9a-f]{64}$'", name=("ck_invitations_token_sha256")
        ),
    )
    op.create_table(
        "workflow_operations",
        sa.Column("workflow_id", sa.Uuid(), nullable=False),
        sa.Column("participant_id", sa.Uuid(), nullable=False),
        sa.Column("subject_ref", sa.Uuid(), nullable=False),
        sa.Column("service_ref", sa.Uuid(), nullable=False),
        sa.Column("operation", sa.String(length=64), nullable=False),
        sa.Column("policy_version", sa.String(length=32), nullable=False),
        sa.Column("intent_ref", sa.Uuid(), nullable=True),
        sa.Column("intent_version", sa.Integer(), nullable=True),
        sa.Column("state", sa.String(length=32), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint(
            (
                "state IN ('ACTIVE', 'AWAITING_PRIVATE_INPUT', "
                "'AWAITING_CONSENT', 'AWAITING_VERIFICATION', "
                "'AWAITING_OPERATION_APPROVAL', 'READY_FOR_EXECUTION', "
                "'EXECUTING', 'COMPLETED', 'CANCELLED', 'FAILED', "
                "'EXPIRED')"
            ),
            name="ck_workflow_operations_state",
        ),
        sa.ForeignKeyConstraint(
            ["participant_id"],
            ["participants.id"],
        ),
        sa.ForeignKeyConstraint(
            ["service_ref"],
            ["services.id"],
        ),
        sa.ForeignKeyConstraint(
            ["subject_ref"],
            ["users.id"],
        ),
        sa.ForeignKeyConstraint(
            ["workflow_id"],
            ["workflows.id"],
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_table(
        "consent_requests",
        sa.Column("subject_ref", sa.Uuid(), nullable=False),
        sa.Column("workflow_id", sa.Uuid(), nullable=False),
        sa.Column("operation_ref", sa.Uuid(), nullable=False),
        sa.Column("service_ref", sa.Uuid(), nullable=False),
        sa.Column("verifier_id", sa.String(length=64), nullable=False),
        sa.Column("purpose", sa.String(length=64), nullable=False),
        sa.Column("policy_version", sa.String(length=32), nullable=False),
        sa.Column("verifier_challenge_ref", sa.Uuid(), nullable=False),
        sa.Column("state", sa.String(length=32), nullable=False),
        sa.Column("issued_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.CheckConstraint(
            (
                "state IN ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', "
                "'CANCELLED', 'SUPERSEDED')"
            ),
            name="ck_consent_requests_state",
        ),
        sa.ForeignKeyConstraint(
            ["operation_ref"],
            ["workflow_operations.id"],
        ),
        sa.ForeignKeyConstraint(
            ["service_ref"],
            ["services.id"],
        ),
        sa.ForeignKeyConstraint(
            ["subject_ref"],
            ["users.id"],
        ),
        sa.ForeignKeyConstraint(
            ["workflow_id"],
            ["workflows.id"],
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_table(
        "delegation_grants",
        sa.Column("subject_ref", sa.Uuid(), nullable=False),
        sa.Column("agent_ref", sa.Uuid(), nullable=False),
        sa.Column("workflow_id", sa.Uuid(), nullable=False),
        sa.Column("operation_ref", sa.Uuid(), nullable=True),
        sa.Column("participant_id", sa.Uuid(), nullable=True),
        sa.Column("service_ref", sa.Uuid(), nullable=False),
        sa.Column("operation", sa.String(length=64), nullable=False),
        sa.Column("purpose", sa.String(length=64), nullable=False),
        sa.Column("grant_type", sa.String(length=32), nullable=False),
        sa.Column("policy_version", sa.String(length=32), nullable=False),
        sa.Column("intent_ref", sa.Uuid(), nullable=True),
        sa.Column("intent_version", sa.Integer(), nullable=True),
        sa.Column("max_executions", sa.Integer(), nullable=False),
        sa.Column("execution_count", sa.Integer(), nullable=False),
        sa.Column("state", sa.String(length=32), nullable=False),
        sa.Column("issued_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("reserved_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("consumed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.CheckConstraint(
            "grant_type IN ('WORKFLOW_DELEGATION', 'OPERATION_AUTHORIZATION')",
            name="ck_grants_type",
        ),
        sa.CheckConstraint(
            (
                "state IN ('PROPOSED', 'ACTIVE', 'REVOKED', 'EXPIRED', "
                "'RESERVED', 'CONSUMED', 'CANCELLED')"
            ),
            name="ck_delegation_grants_state",
        ),
        sa.CheckConstraint("execution_count >= 0", name="ck_grants_nonnegative_count"),
        sa.CheckConstraint("max_executions > 0", name="ck_grants_positive_limit"),
        sa.ForeignKeyConstraint(
            ["agent_ref"],
            ["agents.id"],
        ),
        sa.ForeignKeyConstraint(
            ["operation_ref"],
            ["workflow_operations.id"],
        ),
        sa.ForeignKeyConstraint(
            ["participant_id"],
            ["participants.id"],
        ),
        sa.ForeignKeyConstraint(
            ["service_ref"],
            ["services.id"],
        ),
        sa.ForeignKeyConstraint(
            ["subject_ref"],
            ["users.id"],
        ),
        sa.ForeignKeyConstraint(
            ["workflow_id"],
            ["workflows.id"],
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.CheckConstraint(
            "execution_count <= max_executions", name=("ck_grants_execution_limit")
        ),
    )
    op.create_table(
        "consent_events",
        sa.Column("consent_request_id", sa.Uuid(), nullable=False),
        sa.Column("subject_ref", sa.Uuid(), nullable=False),
        sa.Column("wallet_event_ref", sa.Uuid(), nullable=False),
        sa.Column("decision", sa.String(length=16), nullable=False),
        sa.Column("occurred_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.CheckConstraint(
            "decision IN ('APPROVED', 'REJECTED')", name="ck_consent_events_decision"
        ),
        sa.ForeignKeyConstraint(
            ["consent_request_id"],
            ["consent_requests.id"],
        ),
        sa.ForeignKeyConstraint(
            ["subject_ref"],
            ["users.id"],
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("wallet_event_ref"),
    )
    op.create_table(
        "consent_request_claims",
        sa.Column("consent_request_id", sa.Uuid(), nullable=False),
        sa.Column("claim_name", sa.String(length=64), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.ForeignKeyConstraint(
            ["consent_request_id"],
            ["consent_requests.id"],
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("consent_request_id", "claim_name"),
    )
    op.create_table(
        "verification_requests",
        sa.Column("consent_request_id", sa.Uuid(), nullable=False),
        sa.Column("workflow_id", sa.Uuid(), nullable=False),
        sa.Column("subject_ref", sa.Uuid(), nullable=False),
        sa.Column("service_ref", sa.Uuid(), nullable=False),
        sa.Column("verifier_id", sa.String(length=64), nullable=False),
        sa.Column("verifier_challenge_ref", sa.Uuid(), nullable=False),
        sa.Column("policy_version", sa.String(length=32), nullable=False),
        sa.Column("operation", sa.String(length=64), nullable=False),
        sa.Column("state", sa.String(length=32), nullable=False),
        sa.Column("issued_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.CheckConstraint(
            (
                "state IN ('NOT_STARTED', 'REQUEST_CREATED', "
                "'AWAITING_PRESENTATION', 'PRESENTATION_RECEIVED', "
                "'VERIFIED', 'REJECTED', 'EXPIRED')"
            ),
            name="ck_verification_requests_state",
        ),
        sa.ForeignKeyConstraint(
            ["consent_request_id"],
            ["consent_requests.id"],
        ),
        sa.ForeignKeyConstraint(
            ["service_ref"],
            ["services.id"],
        ),
        sa.ForeignKeyConstraint(
            ["subject_ref"],
            ["users.id"],
        ),
        sa.ForeignKeyConstraint(
            ["workflow_id"],
            ["workflows.id"],
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_table(
        "verification_receipts",
        sa.Column("verification_request_id", sa.Uuid(), nullable=False),
        sa.Column("receipt_ref", sa.Uuid(), nullable=False),
        sa.Column("workflow_id", sa.Uuid(), nullable=False),
        sa.Column("consent_request_id", sa.Uuid(), nullable=False),
        sa.Column("subject_ref", sa.Uuid(), nullable=False),
        sa.Column("service_subject_ref", sa.Uuid(), nullable=False),
        sa.Column("service_ref", sa.Uuid(), nullable=False),
        sa.Column("issuer", sa.String(length=255), nullable=False),
        sa.Column("audience", sa.String(length=255), nullable=False),
        sa.Column("operation", sa.String(length=64), nullable=False),
        sa.Column("policy_version", sa.String(length=32), nullable=False),
        sa.Column("verification_method", sa.String(length=32), nullable=False),
        sa.Column("result", sa.String(length=32), nullable=False),
        sa.Column("token_sha256", sa.String(length=64), nullable=False),
        sa.Column("issued_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.CheckConstraint(
            "token_sha256 ~ '^[0-9a-f]{64}$'", name="ck_receipts_token_sha256"
        ),
        sa.ForeignKeyConstraint(
            ["consent_request_id"],
            ["consent_requests.id"],
        ),
        sa.ForeignKeyConstraint(
            ["service_ref"],
            ["services.id"],
        ),
        sa.ForeignKeyConstraint(
            ["subject_ref"],
            ["users.id"],
        ),
        sa.ForeignKeyConstraint(
            ["verification_request_id"],
            ["verification_requests.id"],
        ),
        sa.ForeignKeyConstraint(
            ["workflow_id"],
            ["workflows.id"],
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("receipt_ref"),
        sa.UniqueConstraint("verification_request_id"),
        sa.CheckConstraint(
            "result IN ('VERIFIED', 'REJECTED')", name=("ck_receipts_result")
        ),
        sa.CheckConstraint(
            "verification_method IN ('sd_jwt_demo', 'assisted_manual')",
            name=("ck_receipts_verification_method"),
        ),
    )
    op.create_table(
        "operation_executions",
        sa.Column("operation_ref", sa.Uuid(), nullable=False),
        sa.Column("grant_id", sa.Uuid(), nullable=False),
        sa.Column("verification_receipt_id", sa.Uuid(), nullable=False),
        sa.Column("idempotency_key", sa.Uuid(), nullable=False),
        sa.Column("state", sa.String(length=32), nullable=False),
        sa.Column("attempt_count", sa.Integer(), nullable=False),
        sa.Column("service_result_ref", sa.Uuid(), nullable=True),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint(
            (
                "state IN ('NOT_STARTED', 'AUTHORIZED', 'IN_PROGRESS', "
                "'SUCCEEDED', 'FAILED', 'UNKNOWN')"
            ),
            name="ck_operation_executions_state",
        ),
        sa.CheckConstraint("attempt_count >= 0", name="ck_executions_attempt_count"),
        sa.ForeignKeyConstraint(
            ["grant_id"],
            ["delegation_grants.id"],
        ),
        sa.ForeignKeyConstraint(
            ["operation_ref"],
            ["workflow_operations.id"],
        ),
        sa.ForeignKeyConstraint(
            ["verification_receipt_id"],
            ["verification_receipts.id"],
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("idempotency_key"),
    )
    op.create_table(
        "audit_events",
        sa.Column("event_type", sa.String(length=64), nullable=False),
        sa.Column("subject_ref", sa.Uuid(), nullable=True),
        sa.Column("agent_ref", sa.Uuid(), nullable=True),
        sa.Column("service_ref", sa.Uuid(), nullable=True),
        sa.Column("workflow_id", sa.Uuid(), nullable=True),
        sa.Column("operation_ref", sa.Uuid(), nullable=True),
        sa.Column("grant_id", sa.Uuid(), nullable=True),
        sa.Column("consent_request_id", sa.Uuid(), nullable=True),
        sa.Column("verification_request_id", sa.Uuid(), nullable=True),
        sa.Column("execution_id", sa.Uuid(), nullable=True),
        sa.Column("occurred_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.ForeignKeyConstraint(
            ["agent_ref"],
            ["agents.id"],
        ),
        sa.ForeignKeyConstraint(
            ["consent_request_id"],
            ["consent_requests.id"],
        ),
        sa.ForeignKeyConstraint(
            ["execution_id"],
            ["operation_executions.id"],
        ),
        sa.ForeignKeyConstraint(
            ["grant_id"],
            ["delegation_grants.id"],
        ),
        sa.ForeignKeyConstraint(
            ["operation_ref"],
            ["workflow_operations.id"],
        ),
        sa.ForeignKeyConstraint(
            ["service_ref"],
            ["services.id"],
        ),
        sa.ForeignKeyConstraint(
            ["subject_ref"],
            ["users.id"],
        ),
        sa.ForeignKeyConstraint(
            ["verification_request_id"],
            ["verification_requests.id"],
        ),
        sa.ForeignKeyConstraint(
            ["workflow_id"],
            ["workflows.id"],
        ),
        sa.PrimaryKeyConstraint("id"),
    )


def downgrade() -> None:
    raise RuntimeError("Destructive gateway rollback requires operator action")
