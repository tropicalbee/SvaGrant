"""AUTH-04 DB integration: real transactions, row locks and grant persistence."""

import os
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from threading import Event
from time import monotonic
from uuid import uuid4

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session

from svagrant_gateway.db.models import Agent, User
from svagrant_gateway.delegation.records import (
    GrantRecord,
    OperationRecord,
    WorkflowRecord,
)
from svagrant_gateway.delegation.repository import SqlDelegationRepository
from svagrant_gateway.registry import load_registry

ROOT = Path(__file__).resolve().parents[4]


def test_AUTH_04_sql_repository_persists_locks_and_serialises_decisions() -> None:
    url = os.environ.get("SVAGRANT_GATEWAY_TEST_DATABASE_URL")
    assert url, "SVAGRANT_GATEWAY_TEST_DATABASE_URL is required"
    schema = "delegation_test_" + uuid4().hex
    initial = create_engine(url, hide_parameters=True)
    try:
        with initial.begin() as connection:
            connection.exec_driver_sql(f"CREATE SCHEMA {schema}")
    finally:
        initial.dispose()
    engine = create_engine(
        url,
        hide_parameters=True,
        pool_size=5,
        connect_args={
            "options": (
                f"-c search_path={schema} "
                "-c lock_timeout=10000 -c statement_timeout=10000"
            )
        },
    )
    registry = load_registry(ROOT / "registry/services")
    repository = SqlDelegationRepository(engine, registry.public_list())
    try:
        config = Config(str(Path(__file__).resolve().parents[2] / "alembic.ini"))
        with engine.begin() as connection:
            config.attributes["connection"] = connection
            command.upgrade(config, "head")
        user_id, agent_id, stranger = uuid4(), uuid4(), uuid4()
        with Session(engine) as db, db.begin():
            db.add(User(id=user_id, is_active=True))
            db.add(Agent(id=agent_id, principal_ref=uuid4(), is_active=True))
        now = datetime.now(UTC)
        expires = now + timedelta(minutes=15)
        workflow = WorkflowRecord(uuid4(), user_id, agent_id, "DRAFT", now, expires)
        operation = OperationRecord(
            uuid4(),
            workflow.id,
            uuid4(),
            "workflow_owner",
            user_id,
            "demo-hospital",
            "book_appointment",
            "1.0.0",
            "ACTIVE",
            expires,
        )
        grant = GrantRecord(
            uuid4(),
            user_id,
            agent_id,
            workflow.id,
            operation.id,
            operation.participant_id,
            "demo-hospital",
            "book_appointment",
            "patient_registration",
            "WORKFLOW_DELEGATION",
            "1.0.0",
            1,
            0,
            "PROPOSED",
            now,
            expires,
        )
        with repository.transaction() as tx:
            assert tx.user_exists(user_id)
            assert not tx.user_exists(stranger)
            tx.add_workflow(workflow, operation)
            tx.add_grant(grant)
        with repository.transaction() as tx:
            assert tx.workflow(workflow.id) == workflow
            assert tx.operations(workflow.id) == [operation]
            assert tx.participant_refs(workflow.id) == frozenset({user_id})
            assert tx.grant(grant.id).state == "PROPOSED"
            assert [
                item.id for item in tx.open_grants(workflow.id, "book_appointment")
            ] == [grant.id]
            assert tx.grant(uuid4()) is None

        # A demonstration: the mark is stored and the visit list leaves it out.
        guest = uuid4()
        with Session(engine) as db, db.begin():
            db.add(
                User(
                    id=guest,
                    is_active=True,
                    guest_expires_at=expires,
                    calendar_ref=uuid4(),
                )
            )
        shown = replace(workflow, id=uuid4(), owner_ref=guest, demonstration=True)
        with repository.transaction() as tx:
            assert tx.user_is_guest(guest) and not tx.user_is_guest(user_id)
            tx.add_workflow(
                shown,
                replace(
                    operation,
                    id=uuid4(),
                    workflow_id=shown.id,
                    participant_id=uuid4(),
                    subject_ref=guest,
                ),
            )
        with repository.transaction() as tx:
            assert tx.workflow(shown.id).demonstration is True
            assert tx.workflow(workflow.id).demonstration is False
            assert tx.citizen_workflows(guest, after=None, limit=10) == []

        holding, release, progress = Event(), Event(), Event()
        started = [Event() for _ in range(3)]
        read_done = [Event() for _ in range(3)]
        backend_pids = [None] * 4

        def read_with_overlap(tx, worker):
            backend_pids[worker] = tx.db.scalar(text("SELECT pg_backend_pid()"))
            if worker:
                assert holding.wait(timeout=10)
                started[worker - 1].set()
            locked = tx.grant(grant.id, lock=True)
            if worker:
                read_done[worker - 1].set()
                progress.set()
            else:
                holding.set()
            assert release.wait(timeout=10), "controller must release the read"
            return locked

        def approve(worker: int) -> bool:
            with repository.transaction() as tx:
                locked = read_with_overlap(tx, worker)
                if locked.state != "PROPOSED":
                    return False
                assert tx.set_grant_state(grant.id, locked.state, "ACTIVE")
                return True

        with ThreadPoolExecutor(max_workers=4) as executor:
            first = executor.submit(approve, 0)
            try:
                assert holding.wait(timeout=10)
                others = [executor.submit(approve, worker) for worker in range(1, 4)]
                for ready in started:
                    assert ready.wait(timeout=10)
                deadline = monotonic() + 10
                # A pre-query barrier alone can release before a SELECT runs.
                # Observe actual blocked reads, or hold completed mutant reads.
                with engine.connect() as observer:
                    while True:
                        reached_read = [
                            done.is_set()
                            or bool(
                                observer.scalar(
                                    text("SELECT pg_blocking_pids(:pid)"),
                                    {"pid": backend_pids[worker]},
                                )
                            )
                            for worker, done in enumerate(read_done, start=1)
                        ]
                        if all(reached_read):
                            break
                        assert monotonic() < deadline, "all reads must overlap"
                        progress.wait(timeout=0.01)
                        progress.clear()
            finally:
                release.set()
            results = [future.result(timeout=10) for future in [first, *others]]
        assert results.count(True) == 1
        revoked_at = datetime.now(UTC)
        with repository.transaction() as tx:
            tx.set_workflow_state(workflow.id, "AWAITING_DELEGATION")
            assert tx.set_grant_state(grant.id, "ACTIVE", "REVOKED", revoked_at)
        with repository.transaction() as tx:
            stored = tx.grant(grant.id)
            assert stored.state == "REVOKED"
            assert stored.revoked_at == revoked_at
            assert tx.workflow(workflow.id).state == "AWAITING_DELEGATION"
            assert tx.open_grants(workflow.id, "book_appointment") == []
    finally:
        repository.close()
