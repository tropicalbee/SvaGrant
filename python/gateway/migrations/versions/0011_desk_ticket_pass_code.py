"""The desk ticket on a consent and the pass code on an execution."""

import sqlalchemy as sa
from alembic import op

revision = "0011_desk_ticket_pass_code"
down_revision = "0010_live_branch_unique"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "consent_requests", sa.Column("desk_ticket", sa.String(4), nullable=True)
    )
    op.add_column(
        "operation_executions", sa.Column("pass_code", sa.String(4), nullable=True)
    )


def downgrade() -> None:
    raise RuntimeError("Destructive downgrade requires operator action")
