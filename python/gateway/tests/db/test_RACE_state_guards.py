"""AUTH-12/CONS-01 PostgreSQL lock races. Written only; requires explicit DB run."""

import os
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from threading import Event, current_thread
from uuid import UUID, uuid4

import jwt
import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import Session
from test_decline import delegate_and_request_consent, invited
from test_delegation import env as _delegation_env
from test_execution import env as _execution_env
from test_invitations import env as _invitation_env

from svagrant_gateway.auth import AgentPrincipal, CitizenPrincipal
from svagrant_gateway.auth.principals import digest
from svagrant_gateway.consent.context import ConsentContext
from svagrant_gateway.consent.schemas import DecisionBody
from svagrant_gateway.consent.service import decide_consent
from svagrant_gateway.db.models import Agent, AuditEvent, User
from svagrant_gateway.delegation.context import Context
from svagrant_gateway.delegation.service import decide_grant
from svagrant_gateway.execution.decline_routes import decline_operation
from svagrant_gateway.execution.repository import SqlExecutionRepository
from svagrant_gateway.execution.service import ExecutionContext, accept_receipt
from svagrant_gateway.registry.errors import ApiError
from svagrant_gateway.workflows.service import cancel_workflow

execution_env = _execution_env
invitation_env = _invitation_env
delegation_env = _delegation_env


@contextmanager
def sql_world(flow, workflow_id):
    url = os.environ.get("SVAGRANT_GATEWAY_TEST_DATABASE_URL")
    assert url, "SVAGRANT_GATEWAY_TEST_DATABASE_URL is required"
    schema = "state_race_" + uuid4().hex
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
        connect_args={"options": f"-c search_path={schema} -c lock_timeout=10000"},
    )
    state = flow.client.app.state
    repository = SqlExecutionRepository(engine, state.registry.public_list())
    memory = flow.data.repository
    try:
        config = Config(str(Path(__file__).resolve().parents[2] / "alembic.ini"))
        with engine.begin() as connection:
            config.attributes["connection"] = connection
            command.upgrade(config, "head")
        with Session(engine) as db, db.begin():
            for user_id in memory.users:
                db.add(User(id=user_id, is_active=True))
            db.add(Agent(id=flow.data.agent_id, principal_ref=uuid4(), is_active=True))
        with repository.transaction() as tx:
            branches = [
                b for b in memory.operations.values() if b.workflow_id == workflow_id
            ]
            tx.add_workflow(memory.workflows[workflow_id], branches[0])
            for branch in branches[1:]:
                tx.add_branch(branch)
            for grant in memory.grants.values():
                if grant.workflow_id == workflow_id:
                    tx.add_grant(grant)
            for consent in getattr(memory, "consents", {}).values():
                if consent.workflow_id == workflow_id:
                    verification = next(
                        v
                        for v in memory.verifications.values()
                        if v.consent_request_id == consent.id
                    )
                    tx.add_consent(consent, verification)
            for receipt in getattr(memory, "receipt_rows", {}).values():
                if receipt.receipt.workflow_id == workflow_id:
                    tx.add_receipt(receipt)
            for invitation in memory.invitations.values():
                if invitation.workflow_id == workflow_id:
                    tx.add_invitation(invitation)
                    tx.save_invitation(invitation)
        yield repository, engine
    finally:
        repository.close()


def contexts(flow, repository):
    state = flow.client.app.state
    execution = ExecutionContext(
        repository,
        state.registry,
        state.policy_engine,
        state.policies,
        state.gateway_signer,
        state.service_client,
        flow.data.now,
    )
    consent = ConsentContext(
        repository,
        state.registry,
        state.policy_engine,
        state.policies,
        state.idempotency,
        state.verifier_client,
        state.auth_repository,
        flow.data.now,
        state.auth_clock,
    )
    return execution, consent


class SameTransaction:
    def __init__(self, tx):
        self.tx = tx

    @contextmanager
    def transaction(self):
        yield self.tx


def forced_order(repository, engine, workflow_id, holder_action, waiter_action):
    holding, release, waiting = Event(), Event(), Event()

    def observe(_connection, _cursor, statement, _parameters, _context, _many):
        if (
            current_thread().name.startswith("race_waiter")
            and "FROM workflows" in statement
            and "FOR UPDATE" in statement
        ):
            waiting.set()

    def holder():
        with repository.transaction() as tx:
            assert tx.workflow(workflow_id, lock=True) is not None
            holding.set()
            assert release.wait(10)
            return holder_action(SameTransaction(tx))

    def waiter():
        try:
            waiter_action()
            return 200
        except ApiError as error:
            assert error.code == "CONFLICT"
            return 409

    event.listen(engine, "before_cursor_execute", observe)
    try:
        with (
            ThreadPoolExecutor(max_workers=1) as first_pool,
            ThreadPoolExecutor(
                max_workers=1, thread_name_prefix="race_waiter"
            ) as second_pool,
        ):
            first = first_pool.submit(holder)
            assert holding.wait(10)
            second = second_pool.submit(waiter)
            try:
                assert waiting.wait(10), "waiter must block on the workflow first"
            finally:
                release.set()
            first.result(timeout=15)
            assert second.result(timeout=15) == 409
    finally:
        release.set()
        event.remove(engine, "before_cursor_execute", observe)


def decision(flow, consent):
    account = (
        flow.data.owner.wallet_account
        if consent.subject_ref == flow.data.owner.user_id
        else flow.data.other.wallet_account
    )
    return DecisionBody(
        wallet_account_ref=account,
        wallet_event_ref=uuid4(),
        decision="APPROVED",
        approved_claims=list(consent.claims),
    )


@pytest.mark.parametrize("action", ["decision", "receipt"])
def test_RACE_09_AUTH_12_cancel_serialises_before_decision_or_receipt(
    execution_env, action
):
    flow = execution_env
    if action == "decision":
        workflow, request = flow.consent()
        stored = flow.stored(request["request_id"])
        claims = None
    else:
        workflow, stored, claims = flow.prepared(receipt=False)
    with sql_world(flow, stored.workflow_id) as (repository, engine):
        execution, consent = contexts(flow, repository)

        def cancel(repo):
            return cancel_workflow(
                replace(execution, repository=repo),
                AgentPrincipal(flow.data.agent_id),
                stored.workflow_id,
            )

        def submit():
            if action == "decision":
                decide_consent(consent, stored.id, decision(flow, stored))
            else:
                token = jwt.encode(
                    claims,
                    flow.data.receipt_key,
                    algorithm="ES256",
                    headers={"typ": "svagrant-receipt+jwt"},
                )
                accept_receipt(execution, "demo-hospital", token)

        forced_order(repository, engine, UUID(workflow["workflow_id"]), cancel, submit)
        with repository.transaction() as tx:
            assert tx.operation(stored.operation_ref).state == "CANCELLED"
            assert tx.consent(stored.id).state == (
                "CANCELLED" if action == "decision" else "APPROVED"
            )
            assert not tx.receipts(stored.operation_ref)
            assert not any(
                g.grant_type == "OPERATION_AUTHORIZATION"
                for g in tx.grants(stored.operation_ref)
            )
        with Session(engine) as db:
            kinds = list(db.scalars(select(AuditEvent.event_type)))
            assert "CONSENT_APPROVED" not in kinds
            assert "VERIFICATION_SUCCEEDED" not in kinds


def test_RACE_10_CONS_01_decline_serialises_before_decision(invitation_env):
    flow = invitation_env
    workflow, operation_ref = invited(flow)
    delegate_and_request_consent(flow, workflow)
    stored = next(
        c for c in flow.repo.consents.values() if c.operation_ref == operation_ref
    )
    with sql_world(flow, stored.workflow_id) as (repository, engine):
        execution, consent = contexts(flow, repository)

        def decline(repo):
            return decline_operation(
                replace(execution, repository=repo),
                flow.data.other.user_id,
                operation_ref,
            )

        forced_order(
            repository,
            engine,
            stored.workflow_id,
            decline,
            lambda: decide_consent(consent, stored.id, decision(flow, stored)),
        )
        with repository.transaction() as tx:
            assert tx.operation(operation_ref).state == "CANCELLED"
            assert tx.consent(stored.id).state == "CANCELLED"
        with Session(engine) as db:
            assert "CONSENT_APPROVED" not in list(
                db.scalars(select(AuditEvent.event_type))
            )


def test_RACE_11_AUTH_12_concurrent_invitation_accepts_leave_loser_unconsumed(
    invitation_env,
):
    flow = invitation_env
    workflow = flow.executed()
    _, first_token = flow.approved(workflow)
    original = flow.invitation()
    second_token = "B" * 43
    second = replace(original, id=uuid4(), token_sha256=digest(second_token))
    workflow_id = UUID(workflow["workflow_id"])
    with sql_world(flow, workflow_id) as (repository, engine):
        with repository.transaction() as tx:
            tx.add_invitation(second)
            tx.save_invitation(second)
        previous = flow.client.app.state.delegation_repository
        flow.client.app.state.delegation_repository = repository
        waiting = Event()
        attempts = set()
        blocker_connection = None

        def observe(_connection, _cursor, statement, _parameters, _context, _many):
            if (
                _connection is not blocker_connection
                and "FROM workflows" in statement
                and "FOR UPDATE" in statement
            ):
                attempts.add(_connection)
                if len(attempts) == 2:
                    waiting.set()

        event.listen(engine, "before_cursor_execute", observe)
        pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="accept_waiter")
        try:
            with repository.transaction() as blocker:
                blocker_connection = blocker.db.connection()
                assert blocker.workflow(workflow_id, lock=True) is not None
                futures = [
                    pool.submit(flow.accept, first_token),
                    pool.submit(
                        flow.accept,
                        second_token,
                        client=flow.third_client,
                        headers=flow.third_headers,
                    ),
                ]
                assert waiting.wait(10)
            responses = [future.result(timeout=15) for future in futures]
            assert sorted(r.status_code for r in responses) == [200, 409]
            loser = original if responses[0].status_code == 409 else second
            with repository.transaction() as tx:
                assert tx.invitation(loser.id).accepted_at is None
                assert tx.invitation(loser.id).token_sha256 == loser.token_sha256
                assert (
                    len(
                        [
                            b
                            for b in tx.operations(workflow_id)
                            if b.operation == "issue_attendant_pass"
                        ]
                    )
                    == 1
                )
        finally:
            pool.shutdown(wait=True)
            event.remove(engine, "before_cursor_execute", observe)
            flow.client.app.state.delegation_repository = previous


def test_RACE_13_AUTH_12_cancel_serialises_before_initial_delegation_approval(
    delegation_env,
):
    flow = delegation_env
    workflow, grant = flow.proposed()
    workflow_id, grant_id = UUID(workflow["workflow_id"]), UUID(grant["grant_id"])
    with sql_world(flow, workflow_id) as (repository, engine):
        execution, _ = contexts(flow, repository)
        state = flow.client.app.state
        delegation = Context(
            repository,
            state.registry,
            state.policy_engine,
            state.policies,
            state.idempotency,
            flow.data.now,
        )

        def cancel(repo):
            return cancel_workflow(
                replace(execution, repository=repo),
                AgentPrincipal(flow.data.agent_id),
                workflow_id,
            )

        forced_order(
            repository,
            engine,
            workflow_id,
            cancel,
            lambda: decide_grant(
                delegation,
                CitizenPrincipal(flow.data.owner.user_id),
                grant_id,
                "approve",
            ),
        )
        with repository.transaction() as tx:
            assert tx.grant(grant_id).state == "CANCELLED"
            assert all(
                branch.state == "CANCELLED" for branch in tx.operations(workflow_id)
            )
        with Session(engine) as db:
            assert "DELEGATION_APPROVED" not in list(
                db.scalars(select(AuditEvent.event_type))
            )
