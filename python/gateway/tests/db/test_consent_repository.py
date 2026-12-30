"""CONS-01 DB integration: claim rows, verification, events and consent locks."""

import os
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from threading import Event
from time import monotonic
from uuid import uuid4

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session

from svagrant_gateway.consent.records import (
    ConsentEventRecord,
    ConsentRecord,
    VerificationRecord,
)
from svagrant_gateway.consent.repository import SqlConsentRepository
from svagrant_gateway.db.models import Agent, User
from svagrant_gateway.delegation.records import OperationRecord, WorkflowRecord
from svagrant_gateway.registry import load_registry

ROOT = Path(__file__).resolve().parents[4]


def test_CONS_01_sql_repository_persists_claims_locks_and_serialises_decisions() -> (
    None
):
    url = os.environ.get("SVAGRANT_GATEWAY_TEST_DATABASE_URL")
    assert url, "SVAGRANT_GATEWAY_TEST_DATABASE_URL is required"
    schema = "consent_test_" + uuid4().hex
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
    repository = SqlConsentRepository(
        engine, load_registry(ROOT / "registry/services").public_list()
    )
    try:
        config = Config(str(Path(__file__).resolve().parents[2] / "alembic.ini"))
        with engine.begin() as connection:
            config.attributes["connection"] = connection
            command.upgrade(config, "head")
        user_id, agent_id = uuid4(), uuid4()
        with Session(engine) as db, db.begin():
            db.add(User(id=user_id, is_active=True))
            db.add(Agent(id=agent_id, principal_ref=uuid4(), is_active=True))
        now = datetime.now(UTC)
        expires = now + timedelta(minutes=15)
        workflow = WorkflowRecord(uuid4(), user_id, agent_id, "ACTIVE", now, expires)
        operation = OperationRecord(
            uuid4(),
            workflow.id,
            uuid4(),
            "workflow_owner",
            user_id,
            "demo-hospital",
            "book_appointment",
            "1.0.0",
            "AWAITING_CONSENT",
            expires,
        )
        consent = ConsentRecord(
            uuid4(),
            user_id,
            workflow.id,
            operation.id,
            "demo-hospital",
            "demo-hospital",
            "book_appointment",
            "patient_registration",
            "1.0.0",
            uuid4(),
            "PENDING",
            now,
            expires,
            ("date_of_birth", "full_name"),
        )
        verification = VerificationRecord(
            uuid4(),
            consent.id,
            workflow.id,
            user_id,
            "demo-hospital",
            "demo-hospital",
            consent.verifier_challenge_ref,
            "1.0.0",
            "book_appointment",
            "REQUEST_CREATED",
            now,
            expires,
        )
        with repository.transaction() as tx:
            tx.add_workflow(workflow, operation)
            tx.add_consent(consent, verification)
        with repository.transaction() as tx:
            assert tx.consent(consent.id) == consent
            assert tx.consent(uuid4()) is None
            assert tx.consents_for_operation(operation.id) == [consent]
            assert tx.pending_for_subject(user_id, now) == [consent]
            assert tx.pending_for_subject(uuid4(), now) == []
            assert tx.pending_for_subject(user_id, expires) == []
            assert tx.verification_for(consent.id) == verification

        holding, release, progress = Event(), Event(), Event()
        started = [Event() for _ in range(3)]
        read_done = [Event() for _ in range(3)]
        backend_pids = [None] * 4

        def read_with_overlap(tx, worker):
            backend_pids[worker] = tx.db.scalar(text("SELECT pg_backend_pid()"))
            if worker:
                assert holding.wait(timeout=10)
                started[worker - 1].set()
            locked = tx.consent(consent.id, lock=True)
            if worker:
                read_done[worker - 1].set()
                progress.set()
            else:
                holding.set()
            assert release.wait(timeout=10), "controller must release the read"
            return locked

        def decide(worker: int) -> bool:
            with repository.transaction() as tx:
                locked = read_with_overlap(tx, worker)
                if locked.state != "PENDING":
                    return False
                assert tx.set_consent_state(consent.id, locked.state, "APPROVED")
                tx.add_event(
                    ConsentEventRecord(
                        uuid4(), consent.id, user_id, uuid4(), "APPROVED", now
                    )
                )
                return True

        with ThreadPoolExecutor(max_workers=4) as executor:
            first = executor.submit(decide, 0)
            try:
                assert holding.wait(timeout=10)
                others = [executor.submit(decide, worker) for worker in range(1, 4)]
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
        challenge_expiry = now + timedelta(minutes=5)
        with repository.transaction() as tx:
            assert tx.set_operation_state(
                operation.id, operation.state, "AWAITING_VERIFICATION"
            )
            tx.set_verification_state(
                verification.id, "AWAITING_PRESENTATION", challenge_expiry
            )
        with repository.transaction() as tx:
            assert tx.consent(consent.id).state == "APPROVED"
            assert tx.operations(workflow.id)[0].state == "AWAITING_VERIFICATION"
            stored = tx.verification_for(consent.id)
            assert stored.state == "AWAITING_PRESENTATION"
            assert stored.expires_at == challenge_expiry
            # An approval still waiting for its details stays listed (ISSUE-069).
            assert tx.pending_for_subject(user_id, now) == [tx.consent(consent.id)]
            assert tx.approved_check(operation.id) == (
                expires,
                "AWAITING_PRESENTATION",
                challenge_expiry,
                "sd_jwt_demo",
            )
            assert tx.approved_check(uuid4()) is None
    finally:
        repository.close()
