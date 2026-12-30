"""Workflows made to show a refusal; nothing can be booked in one."""

import sqlalchemy as sa
from alembic import op

revision = "0014_demonstration_workflows"
down_revision = "0013_visit_cancelled"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "workflows",
        sa.Column(
            "demonstration",
            sa.Boolean(),
            nullable=False,
            server_default=sa.false(),
        ),
    )


def downgrade() -> None:
    raise RuntimeError("Destructive downgrade requires operator action")
