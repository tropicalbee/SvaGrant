"""AUTH-13: concurrent service syncs serialize in real PostgreSQL transactions."""

import os
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from threading import Barrier
from uuid import uuid4

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from svagrant_gateway.db.models import Agent, AuditEvent, User
from svagrant_gateway.delegation.records import OperationRecord, WorkflowRecord
from svagrant_gateway.execution.records import Intent
from svagrant_gateway.execution.repository import SqlExecutionRepository
from svagrant_gateway.execution.service import ExecutionContext, approve, sync_intent
from svagrant_gateway.policy import PolicyEngine, load_policies
from svagrant_gateway.registry import load_registry

ROOT = Path(__file__).resolve().parents[4]


def test_AUTH_13_concurrent_sync_revokes_once_and_stores_one_version() -> None:
    url = os.environ.get("SVAGRANT_GATEWAY_TEST_DATABASE_URL")
    assert url, "SVAGRANT_GATEWAY_TEST_DATABASE_URL is required"
    schema = "intent_test_" + uuid4().hex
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
    registry = load_registry(ROOT / "registry/services")
    repository = SqlExecutionRepository(engine, registry.public_list())
    try:
        config = Config(str(Path(__file__).resolve().parents[2] / "alembic.ini"))
        with engine.begin() as connection:
            config.attributes["connection"] = connection
            command.upgrade(config, "head")
        user, agent = uuid4(), uuid4()
        with Session(engine) as db, db.begin():
            db.add(User(id=user, is_active=True))
            db.add(Agent(id=agent, principal_ref=uuid4(), is_active=True))
        now = datetime.now(UTC)
        expires = now + timedelta(minutes=15)
        workflow = WorkflowRecord(uuid4(), user, agent, "ACTIVE", now, expires)
        branch = OperationRecord(
            uuid4(),
            workflow.id,
            uuid4(),
            "workflow_owner",
            user,
            "demo-hospital",
            "book_appointment",
            "1.0.0",
            "AWAITING_OPERATION_APPROVAL",
            expires,
        )
        with repository.transaction() as tx:
            tx.add_workflow(workflow, branch)
        policies = load_policies(ROOT / "policies", registry)
        # These paths do not dispatch or sign; real SQL, policy and state rules run.
        ctx = ExecutionContext(
            repository,
            registry,
            PolicyEngine(registry.public_list(), policies),
            policies,
            None,
            None,
            now,
        )
        ref = uuid4()
        assert sync_intent(
            ctx, "demo-hospital", workflow.id, branch.operation, Intent(ref, 1)
        ) == {"status": "SYNCED"}
        assert approve(ctx, user, branch.id)["status"] == "READY_FOR_EXECUTION"
        barrier = Barrier(2)

        def sync(_: int) -> dict:
            barrier.wait(timeout=10)
            return sync_intent(
                ctx, "demo-hospital", workflow.id, branch.operation, Intent(ref, 2)
            )

        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(sync, range(2)))
        assert results == [{"status": "SYNCED"}, {"status": "SYNCED"}]
        with repository.transaction() as tx:
            assert tx.intent(branch.id) == Intent(ref, 2)
            assert tx.operation(branch.id).state == "AWAITING_OPERATION_APPROVAL"
            grants = tx.grants(branch.id)
            assert len(grants) == 1 and grants[0].state == "REVOKED"
        with Session(engine) as db:
            events = db.scalars(
                select(AuditEvent).where(
                    AuditEvent.workflow_id == workflow.id,
                    AuditEvent.event_type == "OPERATION_INTENT_CHANGED",
                    AuditEvent.grant_id == grants[0].id,
                )
            ).all()
            assert len(events) == 1
    finally:
        repository.close()
