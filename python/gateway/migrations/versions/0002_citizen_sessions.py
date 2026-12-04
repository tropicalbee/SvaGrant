"""Hashed citizen sessions and durable assertion replay claims (ADR-020)."""

import sqlalchemy as sa
from alembic import op

revision = "0002_citizen_sessions"
down_revision = "0001_gateway_metadata"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "citizen_sessions",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("token_sha256", sa.String(64), nullable=False),
        sa.Column("csrf_sha256", sa.String(64), nullable=False),
        sa.Column("issued_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
        sa.PrimaryKeyConstraint("id"),
        sa.ForeignKeyConstraint(["user_id"], ["users.id"]),
        sa.UniqueConstraint("token_sha256"),
        sa.CheckConstraint(
            "token_sha256 ~ '^[0-9a-f]{64}$'", name="ck_citizen_sessions_token_sha256"
        ),
        sa.CheckConstraint(
            "csrf_sha256 ~ '^[0-9a-f]{64}$'", name="ck_citizen_sessions_csrf_sha256"
        ),
    )
    op.create_table(
        "used_citizen_assertions",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("jti_sha256", sa.String(64), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("jti_sha256"),
        sa.CheckConstraint(
            "jti_sha256 ~ '^[0-9a-f]{64}$'",
            name="ck_used_citizen_assertions_jti_sha256",
        ),
    )


def downgrade() -> None:
    raise RuntimeError("Destructive downgrade requires operator action")
