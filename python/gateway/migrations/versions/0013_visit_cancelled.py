"""When the owner cancelled the booked visit."""

import sqlalchemy as sa
from alembic import op

revision = "0013_visit_cancelled"
down_revision = "0012_call_records"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "operation_executions",
        sa.Column("cancelled_at", sa.DateTime(timezone=True), nullable=True),
    )


def downgrade() -> None:
    raise RuntimeError("Destructive downgrade requires operator action")
