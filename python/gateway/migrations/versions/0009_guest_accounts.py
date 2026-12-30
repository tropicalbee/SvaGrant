"""Practice copies: when a guest user ends, and the calendar they book in."""

import sqlalchemy as sa
from alembic import op

revision = "0009_guest_accounts"
down_revision = "0008_citizen_session_reauth"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "users",
        sa.Column("guest_expires_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.add_column("users", sa.Column("calendar_ref", sa.Uuid(), nullable=True))


def downgrade() -> None:
    raise RuntimeError("Destructive downgrade requires operator action")
