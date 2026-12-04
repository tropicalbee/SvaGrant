"""AUTH-12 PostgreSQL: actual row locks, commit point and durable idempotency.

Run explicitly with Docker and SVAGRANT_GATEWAY_TEST_DATABASE_URL configured.
"""

import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, event, select, update
from sqlalchemy.orm import Session
from test_execution import env as env

from svagrant_gateway.db.models import Agent, DelegationGrant, User
from svagrant_gateway.execution.client import Success
from svagrant_gateway.execution.repository import SqlExecutionRepository
from svagrant_gateway.execution.service import ExecutionContext, execute, read
from svagrant_gateway.idempotency import SqlIdempotencyStore
from svagrant_gateway.registry.errors import ApiError


def test_AUTH_12_sql_reservation_commits_before_one_service_call(env) -> None:
    url = os.environ.get("SVAGRANT_GATEWAY_TEST_DATABASE_URL")
    assert url, "SVAGRANT_GATEWAY_TEST_DATABASE_URL is required"
    schema = "execution_test_" + uuid4().hex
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
    state = env.client.app.state
    repository = SqlExecutionRepository(engine, state.registry.public_list())
    workflow, consent, claims = env.prepared()
    memory = env.data.repository
    try:
        config = Config(str(Path(__file__).resolve().parents[2] / "alembic.ini"))
        with engine.begin() as connection:
            config.attributes["connection"] = connection
            command.upgrade(config, "head")
        with Session(engine) as db, db.begin():
            db.add(User(id=env.data.owner.user_id, is_active=True))
            db.add(Agent(id=env.data.agent_id, principal_ref=uuid4(), is_active=True))

        def persist(source_consent):
            with repository.transaction() as tx:
                planned = memory.operations[source_consent.operation_ref]
                tx.add_workflow(memory.workflows[source_consent.workflow_id], planned)
                for grant in memory.grants.values():
                    if grant.workflow_id == source_consent.workflow_id:
                        tx.add_grant(grant)
                        tx.bind_intent(
                            grant.id,
                            memory.grant_intents.get(grant.id, tx.intent(planned.id)),
                        )
                verification = next(
                    v
                    for v in memory.verifications.values()
                    if v.consent_request_id == source_consent.id
                )
                tx.add_consent(source_consent, verification)
                for record in memory.receipt_rows.values():
                    if record.receipt.consent_request_id == source_consent.id:
                        tx.add_receipt(record)

        persist(consent)
        entered, release = Event(), Event()
        calls = []

        class Service:
            def execute(self, service, authorization, key):
                # A different connection can see RESERVED only after commit.
                with repository.transaction() as tx:
                    grant = next(
                        g
                        for g in tx.grants(consent.operation_ref)
                        if g.grant_type == "OPERATION_AUTHORIZATION"
                    )
                    assert grant.state == "RESERVED"
                    assert tx.executions(grant.id)[0].state == "AUTHORIZED"
                calls.append(key)
                entered.set()
                assert release.wait(10)
                return Success(status="SUCCEEDED", service_result_ref=uuid4())

        ctx = ExecutionContext(
            repository,
            state.registry,
            state.policy_engine,
            state.policies,
            state.gateway_signer,
            Service(),
            env.data.now,
        )
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(
                execute,
                ctx,
                env.data.agent_id,
                consent.workflow_id,
                "book_appointment",
                uuid4(),
            )
            assert entered.wait(10)
            try:
                second = pool.submit(
                    execute,
                    ctx,
                    env.data.agent_id,
                    consent.workflow_id,
                    "book_appointment",
                    uuid4(),
                )
                try:
                    second.result(timeout=10)
                except ApiError as error:
                    assert error.code == "CONFLICT"
                else:
                    raise AssertionError("Second reservation succeeded")
            finally:
                release.set()
            ref = first.result(timeout=10)
        assert len(calls) == 1
        assert read(ctx, env.data.agent_id, ref)["state"] == "SUCCEEDED"
        with repository.transaction() as tx:
            grant = next(
                g
                for g in tx.grants(consent.operation_ref)
                if g.grant_type == "OPERATION_AUTHORIZATION"
            )
            assert grant.execution_count == 1 and grant.state == "CONSUMED"
            assert tx.operation(consent.operation_ref).state == "COMPLETED"
            assert tx.receipt(uuid4()) is None
            stored = tx.receipts(consent.operation_ref)[0]
            assert (
                stored.receipt.jti
                == next(iter(memory.receipt_rows.values())).receipt.jti
            )

        # A revocation holding the operation-grant row must commit before the
        # waiting SELECT FOR UPDATE returns. A plain SELECT could read ACTIVE
        # and subsequently overwrite the revocation when reserving the grant.
        _, revoked_consent, _ = env.prepared()
        persist(revoked_consent)
        revoked_grant = next(
            g
            for g in memory.grants.values()
            if g.operation_ref == revoked_consent.operation_ref
            and g.grant_type == "OPERATION_AUTHORIZATION"
        )
        waiting = Event()

        def observe(_connection, _cursor, statement, parameters, _context, _many):
            values = parameters.values() if isinstance(parameters, dict) else parameters
            if (
                statement.lstrip().startswith("SELECT")
                and "FROM delegation_grants" in statement
                and "FOR UPDATE" in statement
                and revoked_grant.id in values
            ):
                waiting.set()

        with Session(engine) as blocker:
            blocker.scalar(
                select(DelegationGrant)
                .where(DelegationGrant.id == revoked_grant.id)
                .with_for_update()
            )
            blocker.execute(
                update(DelegationGrant)
                .where(DelegationGrant.id == revoked_grant.id)
                .values(state="REVOKED")
            )
            event.listen(engine, "before_cursor_execute", observe)
            try:
                with ThreadPoolExecutor(max_workers=1) as pool:
                    pending = pool.submit(
                        execute,
                        ctx,
                        env.data.agent_id,
                        revoked_consent.workflow_id,
                        "book_appointment",
                        uuid4(),
                    )
                    try:
                        assert waiting.wait(10), (
                            "Operation grant was not selected FOR UPDATE"
                        )
                    finally:
                        blocker.commit()
                    with pytest.raises(ApiError) as refused:
                        pending.result(timeout=10)
                    assert refused.value.code == "GRANT_REVOKED"
            finally:
                event.remove(engine, "before_cursor_execute", observe)
        assert len(calls) == 1

        store = SqlIdempotencyStore(engine)
        caller, key, resource = uuid4(), uuid4(), uuid4()
        assert store.claim(caller, "test", key, "a" * 64).outcome == "NEW"
        assert (
            SqlIdempotencyStore(engine).claim(caller, "test", key, "a" * 64).outcome
            == "CONFLICT"
        )
        store.complete(caller, "test", key, resource)
        assert (
            SqlIdempotencyStore(engine)
            .claim(caller, "test", key, "a" * 64)
            .resource_ref
            == resource
        )
        assert store.claim(caller, "test", key, "b" * 64).outcome == "CONFLICT"
        retry_key = uuid4()
        assert store.claim(caller, "test", retry_key, "c" * 64).outcome == "NEW"
        store.release(caller, "test", retry_key)
        assert store.claim(caller, "test", retry_key, "c" * 64).outcome == "NEW"
        from datetime import timedelta

        now = [ctx.now]
        recovering = SqlIdempotencyStore(engine, lambda: now[0])
        stale_key = uuid4()
        assert recovering.claim(caller, "test", stale_key, "d" * 64).outcome == "NEW"
        now[0] += timedelta(seconds=60)
        assert (
            recovering.claim(caller, "test", stale_key, "d" * 64).outcome == "CONFLICT"
        )
        now[0] += timedelta(seconds=1)
        assert (
            recovering.claim(caller, "test", stale_key, "e" * 64).outcome == "CONFLICT"
        )
        restarted = SqlIdempotencyStore(engine, lambda: now[0])
        assert restarted.claim(caller, "test", stale_key, "d" * 64).outcome == "NEW"
        assert (
            recovering.claim(caller, "test", stale_key, "d" * 64).outcome == "CONFLICT"
        )
        restarted.complete(caller, "test", stale_key, resource)
        assert (
            recovering.claim(caller, "test", stale_key, "d" * 64).resource_ref
            == resource
        )
    finally:
        repository.close()
