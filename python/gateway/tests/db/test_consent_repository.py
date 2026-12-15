"""CONS-01 DB integration: claim rows, verification, events and consent locks."""

import os
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine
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
        connect_args={"options": f"-c search_path={schema}"},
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

        def decide(_: int) -> bool:
            with repository.transaction() as tx:
                locked = tx.consent(consent.id, lock=True)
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
            results = list(executor.map(decide, range(4)))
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
            assert tx.pending_for_subject(user_id, now) == []
    finally:
        repository.close()
