"""Explicit PostgreSQL check; retains its isolated schema for user cleanup."""

import os
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from svagrant_gateway.auth import AgentPrincipal
from svagrant_gateway.db.models import Agent, AuditEvent, User, Workflow
from svagrant_gateway.delegation.context import Context
from svagrant_gateway.delegation.idempotency import IdempotencyStore
from svagrant_gateway.delegation.repository import SqlDelegationRepository
from svagrant_gateway.policy import PolicyEngine, load_policies
from svagrant_gateway.registry import load_registry
from svagrant_gateway.workflows.schemas import WorkflowCreate
from svagrant_gateway.workflows.service import create_workflow

SINCE = datetime.now(UTC) - timedelta(days=1)


def test_PRIV_03_postgres_workflow_and_audit_share_transaction(monkeypatch) -> None:
    url = os.environ.get("SVAGRANT_GATEWAY_TEST_DATABASE_URL")
    assert url, "SVAGRANT_GATEWAY_TEST_DATABASE_URL is required"
    root = Path(__file__).resolve().parents[4]
    schema = "audit_test_" + uuid4().hex
    initial = create_engine(url, hide_parameters=True)
    try:
        with initial.begin() as connection:
            connection.exec_driver_sql(f"CREATE SCHEMA {schema}")
    finally:
        initial.dispose()
    engine = create_engine(
        url, hide_parameters=True, connect_args={"options": f"-c search_path={schema}"}
    )
    registry = load_registry(root / "registry/services")
    repository = SqlDelegationRepository(engine, registry.public_list())
    try:
        config = Config(str(root / "python/gateway/alembic.ini"))
        with engine.begin() as connection:
            config.attributes["connection"] = connection
            command.upgrade(config, "head")
        owner, agent = uuid4(), uuid4()
        with Session(engine) as db, db.begin():
            db.add(User(id=owner, is_active=True))
            db.add(Agent(id=agent, principal_ref=uuid4(), is_active=True))
        policies = load_policies(root / "policies", registry)
        ctx = Context(
            repository,
            registry,
            PolicyEngine(registry.public_list(), policies),
            policies,
            IdempotencyStore(),
            datetime.now(UTC),
        )
        body = WorkflowCreate(
            subject_ref=owner, service_id="demo-hospital", operation="book_appointment"
        )
        workflow_id = create_workflow(ctx, AgentPrincipal(agent), body)
        with repository.transaction() as tx:
            rows = tx.activity(owner, since=SINCE, after=None, limit=50)
            assert len(rows) == 1 and rows[0].workflow_id == workflow_id
            assert rows[0].event_type == "WORKFLOW_CREATED"
            assert tx.activity(uuid4(), since=SINCE, after=None, limit=50) == []
        # A failed database commit rolls back both records. The Session commit
        # boundary is the injected failure, never the audit or permission check.
        transaction = repository.transaction
        from contextlib import contextmanager

        @contextmanager
        def failing_commit():
            with transaction() as tx:
                yield tx
                raise RuntimeError("forced rollback")

        monkeypatch.setattr(repository, "transaction", failing_commit)
        with pytest.raises(RuntimeError, match="forced rollback"):
            create_workflow(ctx, AgentPrincipal(agent), body)
        with Session(engine) as db:
            assert list(db.scalars(select(Workflow.id))) == [workflow_id]
            assert len(list(db.scalars(select(AuditEvent)))) == 1
    finally:
        repository.close()
