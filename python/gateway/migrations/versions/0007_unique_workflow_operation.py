"""One branch per operation name within a workflow."""

from alembic import op

revision = "0007_unique_workflow_operation"
down_revision = "0006_assisted_registration"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_unique_constraint(
        "uq_workflow_operations_workflow_operation",
        "workflow_operations",
        ["workflow_id", "operation"],
    )


def downgrade() -> None:
    raise RuntimeError("Destructive downgrade requires operator action")
