"""Owner-approved invitations: service, operation, appointment reference (ADR-033)."""

import sqlalchemy as sa
from alembic import context, op

revision = "0005_invitation_approval"
down_revision = "0004_audit_chain"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if not context.is_offline_mode():
        # No code wrote invitations before this revision; fail loudly if that is untrue.
        count = op.get_bind().execute(sa.text("SELECT count(*) FROM invitations"))
        if count.scalar_one() != 0:
            raise RuntimeError("invitations must be empty before this migration")
    op.add_column("invitations", sa.Column("service_ref", sa.Uuid(), nullable=False))
    op.add_column("invitations", sa.Column("operation", sa.String(64), nullable=False))
    op.add_column("invitations", sa.Column("appointment_ref", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        "fk_invitations_service_ref", "invitations", "services", ["service_ref"], ["id"]
    )
    # A pending invitation has no token yet; the hex check and uniqueness still hold
    # for every non-null value.
    op.alter_column(
        "invitations", "token_sha256", existing_type=sa.String(64), nullable=True
    )


def downgrade() -> None:
    raise RuntimeError("Destructive downgrade requires operator action")
