"""Persist wallet reauthentication time for gateway approval checks."""

import sqlalchemy as sa
from alembic import op

revision = "0008_citizen_session_reauth"
down_revision = "0007_unique_workflow_operation"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "citizen_sessions",
        sa.Column("reauthenticated_at", sa.DateTime(timezone=True), nullable=True),
    )


def downgrade() -> None:
    raise RuntimeError("Destructive downgrade requires operator action")
