"""AUTH-12: real grant transitions refuse stale writes and missing branches."""

from dataclasses import replace
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import pytest
from execution_support import MemoryExecutionTransaction
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session
from test_decline import invited
from test_invitations import delegation
from test_invitations import env as env
from test_workflow_cancel import stores

from svagrant_gateway.auth import AgentPrincipal, CitizenPrincipal
from svagrant_gateway.db.models import DelegationGrant
from svagrant_gateway.delegation.context import Context
from svagrant_gateway.delegation.repository import SqlTransaction
from svagrant_gateway.delegation.service import decide_grant
from svagrant_gateway.execution.client import Success, Unknown
from svagrant_gateway.execution.decline_routes import decline_operation
from svagrant_gateway.execution.records import Intent
from svagrant_gateway.execution.repository import SqlExecutionTransaction
from svagrant_gateway.execution.service import (
    ExecutionContext,
    apply_result,
    approve,
    reconcile,
    reserve,
    sync_intent,
)
from svagrant_gateway.registry.errors import ApiError
from svagrant_gateway.workflows.service import cancel_workflow


def context(flow):
    state = flow.client.app.state
    return ExecutionContext(
        flow.repo,
        state.registry,
        state.policy_engine,
        state.policies,
        state.gateway_signer,
        state.service_client,
        flow.data.now,
    )


def test_GCAS_01_AUTH_12_revoked_grant_cannot_be_activated(env):
    workflow = env.active_workflow()
    grant = next(
        g
        for g in env.repo.grants.values()
        if str(g.workflow_id) == workflow["workflow_id"]
    )
    with env.repo.transaction() as tx:
        assert tx.set_grant_state(grant.id, grant.state, "REVOKED", env.data.now)
    before = stores(env)
    response = env.client.post(
        f"/api/v1/citizen/delegations/{grant.id}/approve", headers=env.owner_headers
    )
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "CONFLICT"
    assert stores(env) == before
    with env.repo.transaction() as tx:
        assert not tx.set_grant_state(grant.id, grant.state, "ACTIVE")
        assert not tx.set_grant_state(uuid4(), "PROPOSED", "ACTIVE")
    assert stores(env) == before


def test_GCAS_02_AUTH_12_cancelled_grant_is_not_counted_by_apply_result(env):
    workflow, _, _ = env.prepared()
    env.data.service.result = Unknown()
    response = env.execute(workflow)
    execution_id = next(iter(env.repo.execution_rows))
    assert response.json()["state"] == "UNKNOWN"
    execution = env.repo.execution_rows[execution_id]
    grant = env.repo.grants[execution.grant_id]
    assert grant.state == "RESERVED"
    with env.repo.transaction() as tx:
        assert tx.set_grant_state(grant.id, grant.state, "CANCELLED")
    before = stores(env)
    with pytest.raises(ApiError) as error:
        apply_result(
            context(env),
            execution_id,
            Success(status="SUCCEEDED", service_result_ref=uuid4()),
        )
    assert error.value.code == "CONFLICT"
    assert stores(env) == before
    with env.repo.transaction() as tx:
        assert not tx.update_grant(grant.id, "RESERVED", "CONSUMED", env.data.now, 1)
        assert not tx.update_grant(uuid4(), "RESERVED", "CONSUMED", env.data.now, 1)
    assert stores(env) == before
    assert env.repo.grants[grant.id].execution_count == 0


@pytest.mark.parametrize("adapter", ["state", "count"])
def test_GCAS_03_AUTH_12_sql_grant_predicate_refuses_stale_state(adapter):
    engine = create_engine("sqlite+pysqlite:///:memory:")
    now = datetime.now(UTC)
    ref = uuid4()
    try:
        DelegationGrant.__table__.create(engine)
        with Session(engine) as db, db.begin():
            db.add(
                DelegationGrant(
                    id=ref,
                    subject_ref=uuid4(),
                    agent_ref=uuid4(),
                    workflow_id=uuid4(),
                    operation_ref=uuid4(),
                    participant_id=uuid4(),
                    service_ref=uuid4(),
                    operation="book_appointment",
                    purpose="patient_registration",
                    grant_type="WORKFLOW_DELEGATION",
                    policy_version="1.0.0",
                    state="PROPOSED",
                    issued_at=now,
                    expires_at=now + timedelta(minutes=5),
                )
            )
        with Session(engine) as db, db.begin():
            if adapter == "count":
                tx = SqlExecutionTransaction(db, {})
                assert tx.update_grant(ref, "PROPOSED", "RESERVED", now, 0)
                assert not tx.update_grant(ref, "PROPOSED", "CONSUMED", now, 1)
                assert not tx.update_grant(uuid4(), "RESERVED", "CONSUMED", now, 1)
                row = db.get(DelegationGrant, ref)
                assert row.state == "RESERVED"
                assert row.execution_count == 0
                return
            tx = SqlTransaction(db, {})
            assert tx.set_grant_state(ref, "PROPOSED", "REVOKED", now)
            assert not tx.set_grant_state(ref, "PROPOSED", "ACTIVE")
            assert not tx.set_grant_state(uuid4(), "PROPOSED", "ACTIVE")
            assert (
                db.scalar(
                    select(DelegationGrant.state).where(DelegationGrant.id == ref)
                )
                == "REVOKED"
            )
    finally:
        engine.dispose()


@pytest.mark.parametrize(
    "case", ["sync_intent", "approve", "reconcile", "decline", "apply_result"]
)
def test_GCAS_04_AUTH_12_missing_branch_raises_api_error(env, monkeypatch, case):
    if case == "decline":
        _, branch_id = invited(env)
    else:
        workflow, consent, _ = env.prepared(approved=case != "approve")
        branch_id = consent.operation_ref
    if case in {"reconcile", "apply_result"}:
        env.data.service.result = Unknown()
        assert env.execute(workflow).json()["state"] == "UNKNOWN"
        execution_id = next(iter(env.repo.execution_rows))
    original = MemoryExecutionTransaction.operation
    reads = []
    missing_on = 1 if case in {"sync_intent", "apply_result"} else 2

    def missing(tx, ref, *, lock=False):
        reads.append(ref)
        if len(reads) == missing_on:
            return None
        return original(tx, ref, lock=lock)

    before = stores(env)
    monkeypatch.setattr(MemoryExecutionTransaction, "operation", missing)
    with pytest.raises(ApiError) as error:
        if case == "sync_intent":
            sync_intent(
                context(env),
                "demo-hospital",
                consent.workflow_id,
                "book_appointment",
                Intent(uuid4(), 1),
            )
        elif case == "approve":
            approve(context(env), env.data.owner.user_id, branch_id)
        elif case == "decline":
            decline_operation(context(env), env.data.other.user_id, branch_id)
        elif case == "apply_result":
            apply_result(
                context(env),
                execution_id,
                Success(status="SUCCEEDED", service_result_ref=uuid4()),
            )
        else:
            reconcile(context(env), env.data.agent_id, execution_id)
    assert error.value.code == "NOT_FOUND"
    assert len(reads) == missing_on
    assert stores(env) == before


@pytest.mark.parametrize(
    "case",
    [
        "approve",
        "reject",
        "revoke",
        "reserve",
        "apply_result",
        "decline",
        "cancel",
        "sync_intent",
    ],
)
def test_GCAS_05_AUTH_12_callers_rollback_when_grant_cas_loses(env, monkeypatch, case):
    if case in {"approve", "reject", "revoke", "decline"}:
        workflow, branch_id = invited(env)
        response = delegation(env, workflow)
        assert response.status_code == 201, response.text
        grant_id = UUID(response.json()["grant_id"])
        if case == "revoke":
            response = env.other_client.post(
                f"/api/v1/citizen/delegations/{grant_id}/approve",
                headers=env.other_headers,
            )
            assert response.status_code == 200, response.text
    else:
        workflow, consent, _ = env.prepared()
        branch_id = consent.operation_ref
        if case == "apply_result":
            env.data.service.result = Unknown()
            assert env.execute(workflow).json()["state"] == "UNKNOWN"
            execution_id = next(iter(env.repo.execution_rows))

    method = (
        "update_grant" if case in {"reserve", "apply_result"} else "set_grant_state"
    )
    original = getattr(MemoryExecutionTransaction, method)
    attempts = []

    def lose_cas(tx, ref, expected_state, *args):
        current = tx.store.grants[ref]
        assert current.state == expected_state
        attempts.append((ref, expected_state))
        # The caller already read the expected state. Simulate a competing write
        # immediately before the real persistence adapter checks its predicate.
        tx.store.grants[ref] = replace(current, state="CANCELLED")
        changed = original(tx, ref, expected_state, *args)
        assert changed is False
        return changed

    before = stores(env)
    monkeypatch.setattr(MemoryExecutionTransaction, method, lose_cas)
    ctx = context(env)
    with pytest.raises(ApiError) as error:
        if case in {"approve", "reject", "revoke"}:
            state = env.client.app.state
            delegation_ctx = Context(
                env.repo,
                ctx.registry,
                ctx.engine,
                ctx.policies,
                state.idempotency,
                ctx.now,
            )
            decide_grant(
                delegation_ctx, CitizenPrincipal(env.data.other.user_id), grant_id, case
            )
        elif case == "reserve":
            reserve(
                ctx,
                env.data.agent_id,
                UUID(workflow["workflow_id"]),
                "book_appointment",
                uuid4(),
            )
        elif case == "apply_result":
            apply_result(
                ctx,
                execution_id,
                Success(status="SUCCEEDED", service_result_ref=uuid4()),
            )
        elif case == "decline":
            decline_operation(ctx, env.data.other.user_id, branch_id)
        elif case == "cancel":
            cancel_workflow(
                ctx, AgentPrincipal(env.data.agent_id), UUID(workflow["workflow_id"])
            )
        else:
            current = env.repo.intents.get(branch_id, Intent())
            sync_intent(
                ctx,
                "demo-hospital",
                UUID(workflow["workflow_id"]),
                "book_appointment",
                Intent(current.ref or uuid4(), (current.version or 0) + 1),
            )
    assert error.value.code == "CONFLICT"
    assert len(attempts) == 1
    assert stores(env) == before
