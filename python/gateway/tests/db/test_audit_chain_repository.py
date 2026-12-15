"""Explicit PostgreSQL checks for the audit chain; they need Docker.

They run only through `npm run python:test:db` against the test database and keep
each run inside its own schema.
"""

import os
from pathlib import Path
from threading import Barrier, Thread
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, func, select, text
from sqlalchemy.orm import Session

from svagrant_gateway.audit import EventType, chain, record
from svagrant_gateway.db.models import AuditEvent

ROOT = Path(__file__).resolve().parents[4]
THREADS = 20


@pytest.fixture
def schema_engine():
    url = os.environ.get("SVAGRANT_GATEWAY_TEST_DATABASE_URL")
    assert url, "SVAGRANT_GATEWAY_TEST_DATABASE_URL is required"
    schema = "audit_chain_" + uuid4().hex
    admin = create_engine(url, hide_parameters=True)
    try:
        with admin.begin() as connection:
            connection.exec_driver_sql(f"CREATE SCHEMA {schema}")
    finally:
        admin.dispose()
    engine = create_engine(
        url,
        hide_parameters=True,
        pool_size=THREADS + 2,
        connect_args={"options": f"-c search_path={schema}"},
    )
    yield engine
    engine.dispose()


def migrate(engine, revision: str) -> None:
    config = Config(str(ROOT / "python/gateway/alembic.ini"))
    with engine.begin() as connection:
        config.attributes["connection"] = connection
        command.upgrade(config, revision)


def test_AUDIT_CHAIN_twenty_concurrent_appends_stay_one_gap_free_chain(
    schema_engine,
) -> None:
    migrate(schema_engine, "head")
    start = Barrier(THREADS)
    failures: list[BaseException] = []

    def append() -> None:
        try:
            with Session(schema_engine) as db, db.begin():
                start.wait(timeout=30)
                record(db, EventType.WORKFLOW_CREATED, subject_ref=None)
        except BaseException as error:  # reported after the join
            failures.append(error)

    threads = [Thread(target=append) for _ in range(THREADS)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=60)
    assert failures == []
    with Session(schema_engine) as db:
        result = chain.verify(db)
        count = db.scalar(select(func.count()).select_from(AuditEvent))
        sequence = list(db.scalars(select(AuditEvent.chain_seq).order_by("chain_seq")))
    assert result.ok is True and result.count == THREADS == count
    assert sequence == list(range(1, THREADS + 1))


def test_AUDIT_CHAIN_rollback_after_taking_the_lock_leaves_no_gap(
    schema_engine,
) -> None:
    migrate(schema_engine, "head")
    with Session(schema_engine) as db, db.begin():
        record(db, EventType.WORKFLOW_CREATED)
    with pytest.raises(RuntimeError):
        with Session(schema_engine) as db, db.begin():
            record(db, EventType.CONSENT_APPROVED)
            raise RuntimeError("rollback")
    with Session(schema_engine) as db, db.begin():
        record(db, EventType.CONSENT_REJECTED)
    with Session(schema_engine) as db:
        assert chain.verify(db).ok is True
        assert list(db.scalars(select(AuditEvent.chain_seq).order_by("chain_seq"))) == [
            1,
            2,
        ]


def test_AUDIT_CHAIN_migration_from_0003_backfills_a_chain_verify_accepts(
    schema_engine,
) -> None:
    migrate(schema_engine, "0003_idempotency_keys")
    with schema_engine.begin() as connection:
        for event_type, stamp in (
            ("WORKFLOW_CREATED", "2026-12-01 10:00:00+00"),
            ("CONSENT_APPROVED", "2026-12-01 09:00:00+00"),
            ("OPERATION_EXECUTED", "2026-12-01 11:00:00+00"),
        ):
            connection.execute(
                text(
                    "INSERT INTO audit_events (id, event_type, occurred_at) "
                    "VALUES (:id, :event_type, :stamp)"
                ),
                {"id": uuid4(), "event_type": event_type, "stamp": stamp},
            )
    migrate(schema_engine, "head")
    with Session(schema_engine) as db:
        result = chain.verify(db)
        events = list(db.scalars(select(AuditEvent.event_type).order_by("chain_seq")))
    assert result.ok is True and result.count == 3
    assert events == ["CONSENT_APPROVED", "WORKFLOW_CREATED", "OPERATION_EXECUTED"]
