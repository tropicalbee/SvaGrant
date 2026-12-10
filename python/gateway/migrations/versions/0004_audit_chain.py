"""Hash chain on audit_events (ADR-030)."""

import hashlib
from collections.abc import Mapping
from datetime import UTC, datetime

import sqlalchemy as sa
from alembic import context, op

revision = "0004_audit_chain"
down_revision = "0003_idempotency_keys"
branch_labels = None
depends_on = None

REFERENCES = (
    "subject_ref",
    "agent_ref",
    "service_ref",
    "workflow_id",
    "operation_ref",
    "grant_id",
    "consent_request_id",
    "verification_request_id",
    "execution_id",
)


# A frozen copy of the v1 canonical line and link hash from audit/chain.py. A migration
# must keep producing the same hashes it produced when it was written, so it does not
# import the live module; a test checks that the two agree for v1.
VERSION = "v1"
GENESIS = "0" * 64
CANONICAL_FIELDS = (
    "chain_seq",
    "id",
    "event_type",
    "occurred_at",
    *REFERENCES,
)


def _field(value: object) -> str:
    if value is None:
        return ""
    if isinstance(value, datetime):
        stamp = value.replace(tzinfo=UTC) if value.tzinfo is None else value
        return stamp.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    text = str(value)
    if "|" in text:
        raise ValueError("Invalid audit field")
    return text


def canonical_values(values: Mapping[str, object]) -> str:
    return "|".join([VERSION, *(_field(values[name]) for name in CANONICAL_FIELDS)])


def link_hash(prev_sha256: str, line: str) -> str:
    return hashlib.sha256((prev_sha256 + line).encode("utf-8")).hexdigest()


def backfill(connection: sa.Connection) -> None:
    """Chain the rows already present, oldest first, with the frozen v1 code above."""
    table = sa.table(
        "audit_events",
        sa.column("id", sa.Uuid()),
        sa.column("event_type", sa.String()),
        sa.column("occurred_at", sa.DateTime(timezone=True)),
        sa.column("chain_seq", sa.Integer()),
        sa.column("prev_sha256", sa.String()),
        sa.column("row_sha256", sa.String()),
        *(sa.column(name, sa.Uuid()) for name in REFERENCES),
    )
    rows = connection.execute(
        sa.select(table).order_by(table.c.occurred_at, table.c.id)
    ).mappings()
    previous = GENESIS
    updates = []
    for sequence, row in enumerate(rows.all(), start=1):
        line = canonical_values({**row, "chain_seq": sequence})
        digest = link_hash(previous, line)
        updates.append(
            {"row_id": row["id"], "seq": sequence, "prev": previous, "digest": digest}
        )
        previous = digest
    if updates:
        connection.execute(
            sa.update(table)
            .where(table.c.id == sa.bindparam("row_id"))
            .values(
                chain_seq=sa.bindparam("seq"),
                prev_sha256=sa.bindparam("prev"),
                row_sha256=sa.bindparam("digest"),
            ),
            updates,
        )


def upgrade() -> None:
    op.add_column("audit_events", sa.Column("chain_seq", sa.Integer(), nullable=True))
    op.add_column(
        "audit_events", sa.Column("prev_sha256", sa.String(64), nullable=True)
    )
    op.add_column("audit_events", sa.Column("row_sha256", sa.String(64), nullable=True))
    if not context.is_offline_mode():
        backfill(op.get_bind())
    op.alter_column("audit_events", "chain_seq", nullable=False)
    op.alter_column("audit_events", "prev_sha256", nullable=False)
    op.alter_column("audit_events", "row_sha256", nullable=False)
    op.create_unique_constraint(
        "uq_audit_events_chain_seq", "audit_events", ["chain_seq"]
    )
    op.create_unique_constraint(
        "uq_audit_events_row_sha256", "audit_events", ["row_sha256"]
    )
    op.create_check_constraint(
        "ck_audit_events_prev_sha256", "audit_events", "prev_sha256 ~ '^[0-9a-f]{64}$'"
    )
    op.create_check_constraint(
        "ck_audit_events_row_sha256", "audit_events", "row_sha256 ~ '^[0-9a-f]{64}$'"
    )


def downgrade() -> None:
    raise RuntimeError("Destructive downgrade requires operator action")
