"""Tamper evidence for audit_events (ADR-030).

The chain detects edits, deletes, reorders and inserts that do not recompute the
rest of the chain. It cannot see a truncated tail or a full rewrite by the
database owner; an operator-stored head hash is the only check for those.
"""

import hashlib
import importlib.util
import os
import subprocess
import sys
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from uuid import UUID, uuid4

import pytest
from privacy_support import assert_no_markers, marker_values
from sqlalchemy import create_engine, delete, select, text, update
from sqlalchemy.orm import Session

from svagrant_gateway.audit import EventType, References, chain, record
from svagrant_gateway.audit.transactions import denials
from svagrant_gateway.db.models import AuditEvent
from svagrant_gateway.registry.errors import ApiError

GENESIS = "0" * 64
GATEWAY = Path(__file__).resolve().parents[1]
REFERENCE_COLUMNS = [
    "subject_ref",
    "agent_ref",
    "service_ref",
    "workflow_id",
    "operation_ref",
    "grant_id",
    "consent_request_id",
    "verification_request_id",
    "execution_id",
]


def full_references() -> dict[str, UUID]:
    return {name: uuid4() for name in REFERENCE_COLUMNS}


@pytest.fixture
def engine():
    database = create_engine("sqlite://")
    AuditEvent.__table__.create(database)
    yield database
    database.dispose()


def append(engine, count: int, **refs) -> None:
    for _ in range(count):
        with Session(engine) as db, db.begin():
            record(db, EventType.WORKFLOW_CREATED, **(refs or full_references()))


def rows(engine) -> list[AuditEvent]:
    with Session(engine) as db:
        return list(db.scalars(select(AuditEvent).order_by(AuditEvent.chain_seq)))


def run_verify(engine) -> chain.ChainResult:
    with Session(engine) as db:
        return chain.verify(db)


def sha(text_value: str) -> str:
    return hashlib.sha256(text_value.encode("utf-8")).hexdigest()


def expected_line(row: AuditEvent) -> str:
    # Built from the ADR-030 field list, not from the function under test.
    stamp = row.occurred_at.replace(tzinfo=UTC).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    parts = ["v1", str(row.chain_seq), str(row.id), row.event_type, stamp]
    parts += [
        "" if getattr(row, name) is None else str(getattr(row, name))
        for name in REFERENCE_COLUMNS
    ]
    return "|".join(parts)


def test_AUDIT_CHAIN_append_links_each_row_to_the_one_before(engine):
    append(engine, 5)
    result = run_verify(engine)
    stored = rows(engine)
    assert result.ok is True
    assert result.count == 5
    assert result.head == stored[-1].row_sha256
    assert [row.chain_seq for row in stored] == [1, 2, 3, 4, 5]
    assert stored[0].prev_sha256 == GENESIS
    for before, after in zip(stored, stored[1:], strict=False):
        assert after.prev_sha256 == before.row_sha256


def test_AUDIT_CHAIN_empty_table_is_ok_with_count_zero(engine):
    result = run_verify(engine)
    assert (result.ok, result.count, result.head) == (True, 0, GENESIS)


def test_AUDIT_CHAIN_canonical_line_holds_only_the_listed_fields(engine):
    append(engine, 2)
    for row in rows(engine):
        line = expected_line(row)
        assert chain.canonical(row) == line
        assert row.row_sha256 == sha(row.prev_sha256 + line)
        assert len(line.split("|")) == 14


def test_AUDIT_CHAIN_null_references_are_empty_fields(engine):
    append(engine, 1, subject_ref=uuid4())
    row = rows(engine)[0]
    assert chain.canonical(row).split("|")[6:] == [""] * 8
    assert chain.canonical(row) == expected_line(row)


def test_AUDIT_CHAIN_naive_sqlite_and_aware_datetimes_hash_identically():
    stamp = datetime(2026, 12, 9, 10, 30, 15, 123456, tzinfo=UTC)
    base = {"id": uuid4(), "event_type": "WORKFLOW_CREATED", "chain_seq": 1}
    naive = AuditEvent(**base, occurred_at=stamp.replace(tzinfo=None))
    aware = AuditEvent(**base, occurred_at=stamp)
    offset = AuditEvent(
        **base, occurred_at=stamp.astimezone(timezone(timedelta(hours=5, minutes=30)))
    )
    assert chain.canonical(naive) == chain.canonical(aware) == chain.canonical(offset)
    assert "|2026-12-09T10:30:15.123456Z|" in chain.canonical(aware)
    assert chain.row_hash(GENESIS, naive) == chain.row_hash(GENESIS, aware)


@pytest.mark.parametrize("subject", [{}, "text", None, 5])
def test_AUDIT_CHAIN_row_hash_accepts_only_an_audit_event_row(subject):
    with pytest.raises(TypeError):
        chain.row_hash(GENESIS, subject)
    with pytest.raises(TypeError):
        chain.canonical(subject)


def test_AUDIT_CHAIN_record_still_rejects_keywords_outside_the_reference_set(engine):
    with Session(engine) as db, db.begin():
        with pytest.raises(TypeError):
            record(db, EventType.POLICY_DENIAL, payload="TEST_PRIVATE_value")
    assert rows(engine) == []


@pytest.mark.parametrize("column", ["event_type", "occurred_at", *REFERENCE_COLUMNS])
def test_AUDIT_CHAIN_edit_of_any_hashed_column_fails_at_that_row(engine, column):
    append(engine, 5)
    changed = {
        "event_type": "CONSENT_APPROVED",
        "occurred_at": datetime(2030, 1, 1, tzinfo=UTC),
    }.get(column, uuid4())
    with Session(engine) as db, db.begin():
        db.execute(
            update(AuditEvent)
            .where(AuditEvent.chain_seq == 3)
            .values({column: changed})
        )
    result = run_verify(engine)
    assert result.ok is False
    assert (result.chain_seq, result.reason) == (3, "HASH_MISMATCH")
    assert result.id == rows(engine)[2].id


def test_AUDIT_CHAIN_deleted_middle_row_is_a_gap_at_the_row_after(engine):
    append(engine, 5)
    with Session(engine) as db, db.begin():
        db.execute(delete(AuditEvent).where(AuditEvent.chain_seq == 3))
    result = run_verify(engine)
    assert result.ok is False
    assert (result.chain_seq, result.reason) == (4, "SEQ_GAP")


def test_AUDIT_CHAIN_deleted_first_row_is_a_gap_at_the_new_first_row(engine):
    append(engine, 3)
    with Session(engine) as db, db.begin():
        db.execute(delete(AuditEvent).where(AuditEvent.chain_seq == 1))
    result = run_verify(engine)
    assert (result.ok, result.chain_seq, result.reason) == (False, 2, "SEQ_GAP")


def test_AUDIT_CHAIN_truncated_tail_is_invisible_inside_the_table(engine):
    """Deleting the last row leaves a valid chain; only a stored head can show it."""
    append(engine, 5)
    saved_head = run_verify(engine).head
    with Session(engine) as db, db.begin():
        db.execute(delete(AuditEvent).where(AuditEvent.chain_seq == 5))
    result = run_verify(engine)
    assert result.ok is True
    assert result.count == 4
    assert result.head != saved_head


def test_AUDIT_CHAIN_swapped_sequence_numbers_fail_at_the_first_moved_row(engine):
    append(engine, 5)
    with Session(engine) as db, db.begin():
        second, third = [
            db.scalar(select(AuditEvent.id).where(AuditEvent.chain_seq == seq))
            for seq in (2, 3)
        ]
        for row_id, seq in ((second, 99), (third, 2), (second, 3)):
            db.execute(
                update(AuditEvent).where(AuditEvent.id == row_id).values(chain_seq=seq)
            )
    result = run_verify(engine)
    assert result.ok is False
    assert result.chain_seq == 2
    assert result.reason in {"PREV_MISMATCH", "HASH_MISMATCH"}


def test_AUDIT_CHAIN_separator_in_a_tampered_field_is_a_hash_mismatch(engine):
    append(engine, 5)
    with Session(engine) as db, db.begin():
        db.execute(
            update(AuditEvent)
            .where(AuditEvent.chain_seq == 3)
            .values(event_type="WORKFLOW_CREATED|CONSENT_APPROVED")
        )
    result = run_verify(engine)
    assert result.ok is False
    assert (result.chain_seq, result.reason) == (3, "HASH_MISMATCH")
    assert result.id == rows(engine)[2].id


def forged(seq: int, prev: str, digest: str) -> AuditEvent:
    return AuditEvent(
        id=uuid4(),
        event_type="WORKFLOW_CREATED",
        occurred_at=datetime.now(UTC),
        chain_seq=seq,
        prev_sha256=prev,
        row_sha256=digest,
    )


def test_AUDIT_CHAIN_inserted_row_with_a_made_up_sequence_fails(engine):
    append(engine, 5)
    with Session(engine) as db, db.begin():
        db.add(forged(6, "a" * 64, "b" * 64))
    result = run_verify(engine)
    assert (result.ok, result.chain_seq, result.reason) == (False, 6, "PREV_MISMATCH")


def test_AUDIT_CHAIN_row_inserted_between_others_fails_at_the_broken_link(engine):
    append(engine, 5)
    with Session(engine) as db, db.begin():
        previous = db.scalar(select(AuditEvent).where(AuditEvent.chain_seq == 3))
        for seq in (5, 4):
            db.execute(
                update(AuditEvent)
                .where(AuditEvent.chain_seq == seq)
                .values(chain_seq=seq + 1)
            )
        row = forged(4, previous.row_sha256, "0" * 64)
        row.row_sha256 = chain.row_hash(previous.row_sha256, row)
        db.add(row)
    result = run_verify(engine)
    assert result.ok is False
    assert (result.chain_seq, result.reason) == (5, "PREV_MISMATCH")


def test_AUDIT_CHAIN_forged_row_with_a_valid_prev_and_wrong_hash_fails(engine):
    append(engine, 5)
    tail = rows(engine)[-1]
    with Session(engine) as db, db.begin():
        db.add(forged(6, tail.row_sha256, "c" * 64))
    result = run_verify(engine)
    assert (result.ok, result.chain_seq, result.reason) == (
        False,
        6,
        "HASH_MISMATCH",
    )


def test_AUDIT_CHAIN_recomputed_row_fails_at_its_successor(engine):
    append(engine, 5)
    with Session(engine) as db, db.begin():
        db.execute(
            update(AuditEvent)
            .where(AuditEvent.chain_seq == 3)
            .values(event_type="CONSENT_APPROVED")
        )
    edited = rows(engine)[2]
    with Session(engine) as db, db.begin():
        db.execute(
            update(AuditEvent)
            .where(AuditEvent.chain_seq == 3)
            .values(row_sha256=sha(edited.prev_sha256 + expected_line(edited)))
        )
    result = run_verify(engine)
    assert result.ok is False
    assert (result.chain_seq, result.reason) == (4, "PREV_MISMATCH")


def test_AUDIT_CHAIN_rolled_back_append_leaves_no_row_and_no_gap(engine):
    append(engine, 2)
    with pytest.raises(RuntimeError):
        with Session(engine) as db, db.begin():
            record(db, EventType.CONSENT_APPROVED, **full_references())
            db.flush()
            raise RuntimeError("rollback")
    assert len(rows(engine)) == 2
    append(engine, 1)
    assert [row.chain_seq for row in rows(engine)] == [1, 2, 3]
    assert run_verify(engine).ok is True


def test_AUDIT_CHAIN_two_records_in_one_transaction_chain_to_each_other(engine):
    with Session(engine) as db, db.begin():
        record(db, EventType.WORKFLOW_CREATED, **full_references())
        record(db, EventType.CONSENT_REQUESTED, **full_references())
    assert [row.chain_seq for row in rows(engine)] == [1, 2]
    assert run_verify(engine).ok is True


def test_AUDIT_CHAIN_unknown_dialect_is_refused():
    class Dialect:
        name = "mysql"

    class Bind:
        dialect = Dialect()

    class FakeSession:
        def in_transaction(self) -> bool:
            return True

        def get_bind(self) -> Bind:
            return Bind()

    with pytest.raises(ValueError, match="dialect"):
        record(FakeSession(), EventType.WORKFLOW_CREATED)


class Repository:
    """Minimal AuditRepository over a real SQLite session, as the SQL adapter does."""

    def __init__(self, engine) -> None:
        self.engine = engine

    @contextmanager
    def transaction(self):
        with Session(self.engine) as db, db.begin():

            class Tx:
                def audit(self, event_type, refs):
                    record(db, event_type, **refs.database_refs(None))

            yield Tx()


def test_AUDIT_CHAIN_denial_path_writes_a_chained_row_through_record(engine):
    subject = uuid4()
    with pytest.raises(ApiError):
        with denials(Repository(engine)) as scope:
            scope.references = References(subject_ref=subject)
            raise ApiError("POLICY_DENIED")
    stored = rows(engine)
    assert [(row.event_type, row.chain_seq) for row in stored] == [("POLICY_DENIAL", 1)]
    assert stored[0].prev_sha256 == GENESIS
    assert stored[0].row_sha256 == sha(GENESIS + expected_line(stored[0]))
    assert run_verify(engine).ok is True


def test_AUDIT_CHAIN_no_marker_value_reaches_rows_or_verify_output(engine):
    assert marker_values()
    for event_type in EventType:
        with Session(engine) as db, db.begin():
            record(db, event_type, **full_references())
    dump = " ".join(
        str(getattr(row, column.name))
        for row in rows(engine)
        for column in AuditEvent.__table__.columns
    )
    result = run_verify(engine)
    assert_no_markers(dump)
    assert_no_markers(repr(result))
    assert {"chain_seq", "prev_sha256", "row_sha256"} <= set(
        AuditEvent.__table__.columns.keys()
    )


def cli(database_url: str | None):
    env = {
        key: value
        for key, value in os.environ.items()
        if key.upper() in {"PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP"}
    }
    env["PYTHONPATH"] = str(GATEWAY / "src")
    if database_url:
        env["DATABASE_URL_GATEWAY"] = database_url
    return subprocess.run(
        [sys.executable, "-m", "svagrant_gateway.audit.verify"],
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
        check=False,
    )


@pytest.fixture
def database_file(tmp_path):
    url = f"sqlite:///{tmp_path / 'audit.db'}"
    database = create_engine(url)
    AuditEvent.__table__.create(database)
    yield database, url
    database.dispose()


def test_AUDIT_CHAIN_cli_prints_ok_and_the_head_for_a_clean_chain(database_file):
    database, url = database_file
    append(database, 3)
    result = cli(url)
    head = rows(database)[-1].row_sha256
    assert result.returncode == 0
    assert result.stdout == f"OK 3 {head}\n"
    assert result.stderr == ""
    assert_no_markers(result.stdout + result.stderr)


def test_AUDIT_CHAIN_cli_names_the_first_bad_row_and_exits_one(database_file):
    database, url = database_file
    append(database, 5)
    with Session(database) as db, db.begin():
        db.execute(
            update(AuditEvent)
            .where(AuditEvent.chain_seq == 3)
            .values(event_type="CONSENT_APPROVED")
        )
    bad = rows(database)[2]
    result = cli(url)
    assert result.returncode == 1
    assert result.stdout == f"FAIL 3 {bad.id} HASH_MISMATCH\n"
    assert result.stderr == ""
    assert_no_markers(result.stdout + result.stderr)


def test_AUDIT_CHAIN_cli_reports_a_separator_in_a_tampered_field_as_a_mismatch(
    database_file,
):
    database, url = database_file
    append(database, 5)
    with Session(database) as db, db.begin():
        db.execute(
            update(AuditEvent).where(AuditEvent.chain_seq == 3).values(event_type="A|B")
        )
    bad = rows(database)[2]
    result = cli(url)
    assert result.returncode == 1
    assert result.stdout == f"FAIL 3 {bad.id} HASH_MISMATCH\n"
    assert result.stderr == ""


def test_AUDIT_CHAIN_cli_writes_nothing_to_the_database(database_file):
    database, url = database_file
    append(database, 2)
    before = [(row.id, row.row_sha256) for row in rows(database)]
    cli(url)
    assert [(row.id, row.row_sha256) for row in rows(database)] == before


def test_AUDIT_CHAIN_cli_without_a_database_url_exits_two_with_no_stdout():
    result = cli(None)
    assert result.returncode == 2
    assert result.stdout == ""


def test_AUDIT_CHAIN_cli_has_no_repair_flag():
    source = (GATEWAY / "src/svagrant_gateway/audit/verify.py").read_text()
    assert "argparse" not in source and "sys.argv" not in source


def migration_module():
    path = GATEWAY / "migrations/versions/0004_audit_chain.py"
    spec = importlib.util.spec_from_file_location("migration_0004", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_AUDIT_CHAIN_migration_has_the_reviewed_revision_ids():
    module = migration_module()
    assert module.revision == "0004_audit_chain"
    assert module.down_revision == "0003_idempotency_keys"
    with pytest.raises(RuntimeError):
        module.downgrade()


def test_AUDIT_CHAIN_migration_frozen_hash_code_agrees_with_the_live_v1_code():
    module = migration_module()
    assert module.VERSION == chain.VERSION
    assert module.GENESIS == chain.GENESIS
    assert module.CANONICAL_FIELDS == chain.CANONICAL_FIELDS
    values = {
        "chain_seq": 7,
        "id": uuid4(),
        "event_type": "WORKFLOW_CREATED",
        "occurred_at": datetime(2026, 12, 1, 8, 30, 5, 123456),
        **{name: uuid4() for name in REFERENCE_COLUMNS[:4]},
        **dict.fromkeys(REFERENCE_COLUMNS[4:]),
    }
    zoned = {
        **values,
        "occurred_at": datetime(
            2026,
            12,
            1,
            14,
            0,
            5,
            123456,
            tzinfo=timezone(timedelta(hours=5, minutes=30)),
        ),
    }
    line = module.canonical_values(values)
    assert line == chain.canonical_values(values)
    assert module.canonical_values(zoned) == chain.canonical_values(zoned)
    assert module.canonical_values(zoned) == line
    assert module.link_hash(chain.GENESIS, line) == chain.link_hash(chain.GENESIS, line)
    with pytest.raises(ValueError):
        module.canonical_values({**values, "event_type": "A|B"})


def test_AUDIT_CHAIN_migration_does_not_import_the_live_chain_module():
    source = (GATEWAY / "migrations/versions/0004_audit_chain.py").read_text()
    assert "svagrant_gateway" not in source


def test_AUDIT_CHAIN_migration_backfill_builds_a_chain_that_verify_accepts():
    database = create_engine("sqlite://")
    with database.begin() as connection:
        connection.execute(
            text(
                "CREATE TABLE audit_events (id CHAR(32) PRIMARY KEY, "
                "event_type VARCHAR(64) NOT NULL, subject_ref CHAR(32), "
                "agent_ref CHAR(32), service_ref CHAR(32), workflow_id CHAR(32), "
                "operation_ref CHAR(32), grant_id CHAR(32), "
                "consent_request_id CHAR(32), verification_request_id CHAR(32), "
                "execution_id CHAR(32), occurred_at DATETIME NOT NULL, "
                "chain_seq INTEGER, prev_sha256 VARCHAR(64), row_sha256 VARCHAR(64))"
            )
        )
        base = datetime(2026, 12, 1, tzinfo=UTC)
        for offset, (event_type, subject) in enumerate(
            [("WORKFLOW_CREATED", uuid4()), ("CONSENT_APPROVED", None)]
        ):
            connection.execute(
                text(
                    "INSERT INTO audit_events (id, event_type, subject_ref, "
                    "occurred_at) VALUES (:id, :event_type, :subject, :at)"
                ),
                {
                    "id": uuid4().hex,
                    "event_type": event_type,
                    "subject": subject.hex if subject else None,
                    "at": (base + timedelta(seconds=(1 - offset) * 10))
                    .replace(tzinfo=None)
                    .isoformat(sep=" ", timespec="microseconds"),
                },
            )
        migration_module().backfill(connection)
    result = run_verify(database)
    stored = rows(database)
    assert result.ok is True and result.count == 2
    # Backfill orders by occurred_at then id: the CONSENT row is older.
    assert [row.event_type for row in stored] == [
        "CONSENT_APPROVED",
        "WORKFLOW_CREATED",
    ]
    assert stored[0].prev_sha256 == GENESIS
    assert stored[0].row_sha256 == sha(GENESIS + expected_line(stored[0]))


def test_AUDIT_CHAIN_offline_migration_sql_adds_columns_constraints_and_checks():
    import io

    from alembic import command
    from alembic.config import Config

    buffer = io.StringIO()
    config = Config(str(GATEWAY / "alembic.ini"), output_buffer=buffer)
    command.upgrade(config, "head", sql=True)
    ddl = buffer.getvalue()
    assert "chain_seq INTEGER" in ddl
    assert ddl.count("prev_sha256 VARCHAR(64)") == 1
    assert ddl.count("row_sha256 VARCHAR(64)") == 1
    assert "uq_audit_events_chain_seq UNIQUE (chain_seq)" in ddl
    assert "uq_audit_events_row_sha256 UNIQUE (row_sha256)" in ddl
    assert "ck_audit_events_prev_sha256 CHECK (prev_sha256 ~ '^[0-9a-f]{64}$')" in ddl
    assert "ck_audit_events_row_sha256 CHECK (row_sha256 ~ '^[0-9a-f]{64}$')" in ddl
    assert "ALTER COLUMN chain_seq SET NOT NULL" in ddl


def test_AUDIT_CHAIN_lock_key_is_the_one_recorded_in_adr_030():
    assert chain.LOCK_KEY == 7301202612090001
