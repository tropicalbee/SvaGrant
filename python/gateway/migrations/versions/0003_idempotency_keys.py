"""Durable idempotency claims (ADR-021)."""

import sqlalchemy as sa
from alembic import op

revision = "0003_idempotency_keys"
down_revision = "0002_citizen_sessions"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "idempotency_keys",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("caller_ref", sa.Uuid(), nullable=False),
        sa.Column("route", sa.String(64), nullable=False),
        sa.Column("key", sa.Uuid(), nullable=False),
        sa.Column("request_sha256", sa.String(64), nullable=False),
        sa.Column("state", sa.String(32), nullable=False),
        sa.Column("resource_ref", sa.Uuid(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("caller_ref", "route", "key"),
        sa.CheckConstraint(
            "state IN ('IN_FLIGHT', 'COMPLETED')", name="ck_idempotency_keys_state"
        ),
        sa.CheckConstraint(
            "request_sha256 ~ '^[0-9a-f]{64}$'", name="ck_idempotency_sha256"
        ),
    )


def downgrade() -> None:
    raise RuntimeError("Destructive downgrade requires operator action")
