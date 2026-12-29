"""Recorded calls for the workflow trace."""

import sqlalchemy as sa
from alembic import op

revision = "0012_call_records"
down_revision = "0011_desk_ticket_pass_code"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "call_records",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "workflow_id", sa.Uuid(), sa.ForeignKey("workflows.id"), nullable=False
        ),
        sa.Column("at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("source", sa.String(16), nullable=False),
        sa.Column("name", sa.String(64), nullable=False),
        sa.Column("route", sa.String(128), nullable=False),
        sa.Column("status", sa.Integer(), nullable=False),
        sa.Column("code", sa.String(64), nullable=True),
        sa.Column("rule", sa.String(255), nullable=True),
        sa.Column("policy_lines", sa.String(64), nullable=False),
        sa.Column("subject_ref", sa.Uuid(), sa.ForeignKey("users.id"), nullable=True),
    )
    op.create_index("ix_call_records_workflow_id", "call_records", ["workflow_id"])
    op.create_table(
        "call_record_fields",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "call_id", sa.Uuid(), sa.ForeignKey("call_records.id"), nullable=False
        ),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("side", sa.String(8), nullable=False),
        sa.Column("path", sa.String(128), nullable=False),
        sa.Column("value", sa.String(128), nullable=True),
    )
    op.create_index("ix_call_record_fields_call_id", "call_record_fields", ["call_id"])


def downgrade() -> None:
    raise RuntimeError("Destructive downgrade requires operator action")
