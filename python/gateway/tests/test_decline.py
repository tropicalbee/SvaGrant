"""AUTH-09, AUTH-10, CONS-09: a participant declines only their own branch (ADR-035)."""

import json
from copy import deepcopy
from dataclasses import replace
from uuid import UUID, uuid4

import pytest
from privacy_support import assert_no_markers
from test_invitations import delegation
from test_invitations import env as env

from svagrant_gateway.workflow import BRANCH_TERMINAL

ATTENDANT_OPERATION = "issue_attendant_pass"


def invited(env) -> tuple[dict, UUID]:
    """Meera's booking succeeded, then the second citizen accepted the invitation."""
    workflow = env.executed()
    _, token = env.approved(workflow)
    accepted = env.accept(token)
    assert accepted.status_code == 200, accepted.text
    return workflow, UUID(accepted.json()["operation_ref"])


def decline(env, ref, *, client=None, headers=None):
    return (client or env.other_client).post(
        f"/api/v1/citizen/operations/{ref}/decline",
        headers=env.other_headers if headers is None else headers,
    )


def delegate_and_request_consent(env, workflow: dict) -> UUID:
    requested = delegation(env, workflow)
    assert requested.status_code == 201, requested.text
    grant_id = UUID(requested.json()["grant_id"])
    approved = env.other_client.post(
        f"/api/v1/citizen/delegations/{grant_id}/approve", headers=env.other_headers
    )
    assert approved.status_code == 200, approved.text
    consent = env.client.post(
        "/api/v1/consents/request",
        json={"workflow_id": workflow["workflow_id"], "operation": ATTENDANT_OPERATION},
        headers=env.data.agent_headers(),
    )
    assert consent.status_code == 201, consent.text
    return grant_id


def stores(env) -> tuple:
    repo = env.repo
    return deepcopy(
        (
            repo.workflows,
            repo.operations,
            repo.grants,
            repo.consents,
            # Audit rows compare by identity, so compare what each one says.
            [(e.event_type, e.operation_ref, e.grant_id) for e in repo.audit_events],
        )
    )


def owner_branch(env):
    return next(
        o
        for o in env.repo.operations.values()
        if o.subject_ref == env.data.owner.user_id
    )


def test_AUTH_09_participant_decline_ends_only_their_own_branch(env):
    workflow, ref = invited(env)
    grant_id = delegate_and_request_consent(env, workflow)
    consent = next(
        c for c in env.repo.consents.values() if c.subject_ref == env.data.other.user_id
    )
    assert env.repo.operations[ref].state == "AWAITING_CONSENT"
    assert consent.state == "PENDING"
    response = decline(env, ref)
    assert response.status_code == 200, response.text
    assert response.json() == {"operation_ref": str(ref), "status": "CANCELLED"}
    assert env.repo.operations[ref].state == "CANCELLED"
    assert env.repo.grants[grant_id].state == "REVOKED"
    assert env.repo.consents[consent.id].state == "CANCELLED"
    declined = [
        e for e in env.repo.audit_events if e.event_type == "OPERATION_DECLINED"
    ]
    assert len(declined) == 1
    assert declined[0].subject_ref == env.data.other.user_id
    assert declined[0].operation_ref == ref
    assert declined[0].workflow_id == UUID(workflow["workflow_id"])
    assert_no_markers(json.dumps([str(vars(e)) for e in env.repo.audit_events]))
    history = env.other_client.get("/api/v1/citizen/activity").json()["items"]
    assert [
        i["result"] for i in history if i["event_type"] == "OPERATION_DECLINED"
    ] == ["DECLINED"]


def test_AUTH_09_decline_cancels_a_proposed_delegation(env):
    workflow, ref = invited(env)
    requested = delegation(env, workflow)
    assert requested.status_code == 201, requested.text
    grant_id = UUID(requested.json()["grant_id"])
    assert env.repo.grants[grant_id].state == "PROPOSED"
    assert decline(env, ref).status_code == 200
    assert env.repo.grants[grant_id].state == "CANCELLED"
    approved = env.other_client.post(
        f"/api/v1/citizen/delegations/{grant_id}/approve", headers=env.other_headers
    )
    assert approved.status_code == 409
    assert env.repo.grants[grant_id].state == "CANCELLED"


def test_CONS_09_decline_leaves_owner_branch_intact(env):
    workflow, ref = invited(env)
    delegate_and_request_consent(env, workflow)
    owner = owner_branch(env)
    owner_grants = {
        k: v for k, v in env.repo.grants.items() if v.subject_ref == owner.subject_ref
    }
    owner_executions = deepcopy(env.repo.execution_rows)
    assert env.repo.operations[owner.id].state == "COMPLETED"
    assert decline(env, ref).status_code == 200
    assert env.repo.operations[owner.id] == owner
    assert {
        k: v for k, v in env.repo.grants.items() if v.subject_ref == owner.subject_ref
    } == owner_grants
    assert env.repo.execution_rows == owner_executions
    state = env.client.get(
        f"/api/v1/workflows/{workflow['workflow_id']}",
        headers=env.data.agent_headers(),
    ).json()["state"]
    assert state == "PARTIALLY_COMPLETED"


def test_CONS_09_decline_never_touches_an_open_owner_branch(env):
    """The owner's branch is only safe from the completed state by transition rules;
    an open one must be left alone by the decline itself."""
    workflow, ref = invited(env)
    delegate_and_request_consent(env, workflow)
    owner = owner_branch(env)
    env.repo.operations[owner.id] = replace(owner, state="READY_FOR_EXECUTION")
    owner_grants = {
        k: replace(v, state="ACTIVE")
        for k, v in env.repo.grants.items()
        if v.subject_ref == owner.subject_ref
    }
    env.repo.grants.update(owner_grants)
    before = env.repo.operations[owner.id]
    assert decline(env, ref).status_code == 200
    assert env.repo.operations[owner.id] == before
    assert all(env.repo.grants[k] == v for k, v in owner_grants.items())
    assert env.repo.operations[ref].state == "CANCELLED"


def test_AUTH_09_owner_cannot_decline_participant_branch(env):
    workflow, ref = invited(env)
    delegate_and_request_consent(env, workflow)
    before = stores(env)
    unknown = decline(env, uuid4(), client=env.client, headers=env.owner_headers)
    response = decline(env, ref, client=env.client, headers=env.owner_headers)
    assert response.status_code == unknown.status_code == 404
    assert response.json() == unknown.json()
    assert stores(env) == before


def test_AUTH_09_decline_by_other_participant_404(env):
    workflow, ref = invited(env)
    delegate_and_request_consent(env, workflow)
    before = stores(env)
    unknown = decline(env, uuid4(), client=env.third_client, headers=env.third_headers)
    response = decline(env, ref, client=env.third_client, headers=env.third_headers)
    assert response.status_code == unknown.status_code == 404
    assert response.json() == unknown.json()
    assert stores(env) == before


def test_AUTH_09_owner_branch_cannot_be_declined_even_by_its_owner(env):
    invited(env)
    before = stores(env)
    response = decline(
        env, owner_branch(env).id, client=env.client, headers=env.owner_headers
    )
    assert response.status_code == 404
    assert stores(env) == before


def test_AUTH_10_agent_cannot_decline(env):
    workflow, ref = invited(env)
    before = stores(env)
    url = f"/api/v1/citizen/operations/{ref}/decline"
    agent = env.anonymous.post(url, headers=env.data.agent_headers())
    wallet = env.anonymous.post(url, headers=env.data.wallet_headers)
    assert agent.status_code == wallet.status_code == 401
    assert stores(env) == before
    assert workflow["workflow_id"]


def test_AUTH_09_decline_requires_csrf_token(env):
    _, ref = invited(env)
    before = stores(env)
    response = env.other_client.post(f"/api/v1/citizen/operations/{ref}/decline")
    assert response.status_code == 403
    assert stores(env) == before


@pytest.mark.parametrize("state", ["COMPLETED", "EXECUTING", "UNKNOWN", "CANCELLED"])
def test_AUTH_10_decline_refused_for_a_committed_or_finished_branch(env, state):
    _, ref = invited(env)
    env.repo.operations[ref] = replace(env.repo.operations[ref], state=state)
    before = stores(env)
    response = decline(env, ref)
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "CONFLICT"
    assert stores(env) == before


@pytest.mark.parametrize("state", ["RESERVED", "CONSUMED"])
def test_AUTH_10_decline_refused_while_the_grant_is_spent(env, state):
    workflow, ref = invited(env)
    branch = env.repo.operations[ref]
    env.repo.operations[ref] = replace(branch, state="READY_FOR_EXECUTION")
    spent = replace(
        next(
            g
            for g in env.repo.grants.values()
            if g.grant_type == "OPERATION_AUTHORIZATION"
        ),
        id=uuid4(),
        subject_ref=branch.subject_ref,
        operation_ref=ref,
        participant_id=branch.participant_id,
        service_id=branch.service_id,
        operation=branch.operation,
        state=state,
    )
    env.repo.grants[spent.id] = spent
    before = stores(env)
    assert decline(env, ref).status_code == 409
    assert stores(env) == before
    assert workflow["workflow_id"]


def test_AUTH_10_decline_revokes_an_approved_operation_before_it_can_execute(env):
    workflow, ref = invited(env)
    branch = env.repo.operations[ref]
    env.repo.operations[ref] = replace(branch, state="READY_FOR_EXECUTION")
    active = replace(
        next(
            g
            for g in env.repo.grants.values()
            if g.grant_type == "OPERATION_AUTHORIZATION"
        ),
        id=uuid4(),
        subject_ref=branch.subject_ref,
        operation_ref=ref,
        participant_id=branch.participant_id,
        service_id=branch.service_id,
        operation=branch.operation,
        state="ACTIVE",
    )
    env.repo.grants[active.id] = active
    dispatched = len(env.data.service.calls)
    assert decline(env, ref).status_code == 200
    assert env.repo.grants[active.id].state == "REVOKED"
    assert env.repo.operations[ref].state == "CANCELLED"
    refused = env.execute(workflow, operation=ATTENDANT_OPERATION)
    assert refused.status_code >= 400
    assert len(env.data.service.calls) == dispatched


def test_AUTH_10_second_decline_is_a_conflict_and_changes_nothing(env):
    _, ref = invited(env)
    assert decline(env, ref).status_code == 200
    before = stores(env)
    assert decline(env, ref).status_code == 409
    assert stores(env) == before


@pytest.mark.parametrize("state", ["EXPIRED", "CANCELLED"])
def test_AUTH_10_decline_on_finished_workflow_is_409(env, state):
    workflow, ref = invited(env)
    delegate_and_request_consent(env, workflow)
    # No route stores a finished workflow beside an open branch, so set it directly.
    parent = env.repo.workflows[UUID(workflow["workflow_id"])]
    env.repo.workflows[parent.id] = replace(parent, state=state)
    assert env.repo.operations[ref].state not in BRANCH_TERMINAL
    before = stores(env)
    response = decline(env, ref)
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "CONFLICT"
    assert stores(env) == before
