"""Assisted manual registration: verification method and assurance level (ADR-034)."""

import sqlalchemy as sa
from alembic import op

revision = "0006_assisted_registration"
down_revision = "0005_invitation_approval"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "verification_requests",
        sa.Column(
            "verification_method",
            sa.String(32),
            nullable=False,
            server_default="sd_jwt_demo",
        ),
    )
    op.create_check_constraint(
        "ck_verification_requests_method",
        "verification_requests",
        "verification_method IN ('sd_jwt_demo', 'assisted_manual')",
    )
    # Every receipt stored before this revision came from the credential path.
    op.add_column(
        "verification_receipts",
        sa.Column(
            "assurance_level",
            sa.String(32),
            nullable=False,
            server_default="credential_demo",
        ),
    )
    op.alter_column("verification_receipts", "assurance_level", server_default=None)
    op.create_check_constraint(
        "ck_receipts_assurance_level",
        "verification_receipts",
        "assurance_level IN ('credential_demo', 'assisted_unverified')",
    )
    op.create_check_constraint(
        "ck_receipts_method_assurance_pair",
        "verification_receipts",
        "(verification_method = 'sd_jwt_demo' AND assurance_level = "
        "'credential_demo') OR (verification_method = 'assisted_manual' AND "
        "assurance_level = 'assisted_unverified')",
    )


def downgrade() -> None:
    raise RuntimeError("Destructive downgrade requires operator action")
