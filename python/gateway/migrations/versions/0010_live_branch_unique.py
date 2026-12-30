"""One live branch per operation: a declined branch makes room for a new one."""

import sqlalchemy as sa
from alembic import op

revision = "0010_live_branch_unique"
down_revision = "0009_guest_accounts"
branch_labels = None
depends_on = None

NAME = "uq_workflow_operations_workflow_operation"


def upgrade() -> None:
    op.drop_constraint(NAME, "workflow_operations", type_="unique")
    op.create_index(
        NAME,
        "workflow_operations",
        ["workflow_id", "operation"],
        unique=True,
        postgresql_where=sa.text("state <> 'CANCELLED'"),
    )


def downgrade() -> None:
    raise RuntimeError("Destructive downgrade requires operator action")
