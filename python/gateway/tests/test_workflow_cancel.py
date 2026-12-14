"""AUTH-10: agent cancellation stops pending work without granting authority."""

from copy import deepcopy
from dataclasses import replace
from uuid import UUID, uuid4

import pytest
from test_execution import env as env


def cancel(flow, workflow, *, key=None, headers=None, body=None):
    return flow.client.post(
        f"/api/v1/workflows/{workflow['workflow_id']}/cancel",
        json={} if body is None else body,
        headers=headers or flow.data.agent_headers(key=key),
    )


def stores(flow):
    repo = flow.data.repository
    return deepcopy(
        (
            repo.workflows,
            repo.operations,
            repo.grants,
            repo.consents,
            repo.verifications,
            repo.receipt_rows,
            repo.execution_rows,
            [
                {k: v for k, v in vars(event).items() if not k.startswith("_")}
                for event in repo.audit_events
            ],
            flow.data.service.calls,
        )
    )


def test_AUTH_10_cancel_revokes_active_grants_and_replay_is_conflict(env):
    flow = env
    data = flow.data
    workflow, consent = flow.consent()
    key = uuid4()
    grants = deepcopy(data.repository.grants)
    response = cancel(flow, workflow, key=key)
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "CANCELLED"
    assert all(b.state == "CANCELLED" for b in data.repository.operations.values())
    assert all(c.state == "CANCELLED" for c in data.repository.consents.values())
    assert grants and all(g.state == "ACTIVE" for g in grants.values())
    for ref, grant in grants.items():
        assert data.repository.grants[ref] == replace(
            grant, state="REVOKED", revoked_at=data.now
        )
        read = flow.client.get(
            f"/api/v1/delegations/{ref}", headers=data.agent_headers()
        )
        assert read.status_code == 200
        assert read.json()["status"] == "REVOKED"
    revoked = [
        e for e in data.repository.audit_events if e.event_type == "GRANT_REVOKED"
    ]
    assert len(revoked) == len(grants)
    assert {e.grant_id for e in revoked} == set(grants)
    for event in revoked:
        grant = grants[event.grant_id]
        assert event.subject_ref == grant.subject_ref
        assert event.agent_ref == grant.agent_ref
        assert event.workflow_id == grant.workflow_id
        assert event.operation_ref == grant.operation_ref
        assert data.repository.audit_service_ids[event.service_ref] == grant.service_id
        assert "TEST_PRIVATE_" not in repr(vars(event))
    after = stores(flow)
    assert cancel(flow, workflow, key=key).json() == response.json()
    assert stores(flow) == after
    assert cancel(flow, workflow).status_code == 409
    assert stores(flow) == after
    assert flow.execute(workflow).status_code >= 400
    assert not data.service.calls
    events = [
        e for e in data.repository.audit_events if e.event_type == "WORKFLOW_CANCELLED"
    ]
    assert len(events) == 1
    assert events[0].workflow_id == UUID(workflow["workflow_id"])
    assert "TEST_PRIVATE_" not in repr(vars(events[0]))
    positions = {event.id: i for i, event in enumerate(data.repository.audit_events)}
    assert all(positions[event.id] < positions[events[0].id] for event in revoked)


def test_AUTH_10_cancel_ready_branch_blocks_previously_approved_execute(env):
    flow = env
    workflow, _, _ = flow.prepared()
    grants = deepcopy(flow.data.repository.grants)
    assert cancel(flow, workflow).status_code == 200
    assert len(grants) == 2
    for ref, grant in grants.items():
        assert flow.data.repository.grants[ref] == replace(
            grant, state="REVOKED", revoked_at=flow.data.now
        )
    revoked = [
        e for e in flow.data.repository.audit_events if e.event_type == "GRANT_REVOKED"
    ]
    assert len(revoked) == len(grants)
    assert {e.grant_id for e in revoked} == set(grants)
    refused = flow.execute(workflow)
    assert refused.status_code == 403
    assert refused.json()["error"]["code"] == "GRANT_REQUIRED"
    assert not flow.data.service.calls


@pytest.mark.parametrize("state", ["RESERVED", "CONSUMED"])
def test_AUTH_10_cancel_with_reserved_grant_is_409_and_changes_nothing(env, state):
    flow = env
    data = flow.data
    workflow, _consent = flow.consent()
    branch = next(iter(data.repository.operations.values()))
    other = replace(branch, id=uuid4(), participant_id=uuid4(), state="ACTIVE")
    data.repository.operations[other.id] = other
    grant = next(iter(data.repository.grants.values()))
    spent = replace(
        grant,
        id=uuid4(),
        operation_ref=other.id,
        participant_id=other.participant_id,
        grant_type="OPERATION_AUTHORIZATION",
        state=state,
    )
    data.repository.grants[spent.id] = spent
    before = stores(flow)
    response = cancel(flow, workflow)
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "CONFLICT"
    assert stores(flow) == before


def test_AUTH_10_cancel_leaves_terminal_branch_grants_untouched(env):
    flow = env
    data = flow.data
    workflow = flow.active_workflow()
    owner = next(iter(data.repository.operations.values()))
    invited = replace(
        owner,
        id=uuid4(),
        participant_id=uuid4(),
        participant_role="invited_participant",
        subject_ref=data.other.user_id,
        service_id="demo-attendant",
        operation="issue_attendant_pass",
    )
    data.repository.operations[invited.id] = invited
    owner_grant = next(iter(data.repository.grants.values()))
    active = replace(
        owner_grant,
        id=uuid4(),
        subject_ref=invited.subject_ref,
        operation_ref=invited.id,
        participant_id=invited.participant_id,
        service_id=invited.service_id,
        operation=invited.operation,
    )
    proposed = replace(
        active, id=uuid4(), grant_type="OPERATION_AUTHORIZATION", state="PROPOSED"
    )
    data.repository.grants.update({active.id: active, proposed.id: proposed})
    declined = flow.other_client.post(
        f"/api/v1/citizen/operations/{invited.id}/decline",
        headers=data.login(flow.other_client, data.other),
    )
    assert declined.status_code == 200, declined.text
    terminal = data.repository.operations[invited.id]
    assert terminal.state == "CANCELLED"
    terminal_grants = {
        ref: deepcopy(data.repository.grants[ref]) for ref in (active.id, proposed.id)
    }
    assert terminal_grants[active.id].state == "REVOKED"
    assert terminal_grants[proposed.id].state == "CANCELLED"
    event_count = len(data.repository.audit_events)
    response = cancel(flow, workflow)
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "CANCELLED"
    assert data.repository.operations[invited.id] == terminal
    assert all(data.repository.grants[ref] == g for ref, g in terminal_grants.items())
    assert data.repository.operations[owner.id].state == "CANCELLED"
    assert data.repository.grants[owner_grant.id] == replace(
        owner_grant, state="REVOKED", revoked_at=data.now
    )
    new_events = data.repository.audit_events[event_count:]
    assert [e.event_type for e in new_events] == ["GRANT_REVOKED", "WORKFLOW_CANCELLED"]
    assert new_events[0].grant_id == owner_grant.id


def test_AUTH_10_cancel_proposed_grant(env):
    flow = env
    workflow = flow.client.post(
        "/api/v1/workflows",
        json={
            "subject_ref": str(flow.data.owner.user_id),
            "service_id": "demo-hospital",
            "operation": "book_appointment",
        },
        headers=flow.data.agent_headers(),
    ).json()
    grant = flow.client.post(
        "/api/v1/delegations/request",
        json={
            "workflow_id": workflow["workflow_id"],
            "operation": "book_appointment",
            "purpose": "patient_registration",
        },
        headers=flow.data.agent_headers(),
    ).json()
    assert cancel(flow, workflow).status_code == 200
    assert flow.data.repository.grants[UUID(grant["grant_id"])].state == "CANCELLED"


def test_PRIV_05_cancel_event_is_readable_in_citizen_history(env):
    flow = env
    workflow = flow.active_workflow()
    assert cancel(flow, workflow).status_code == 200
    response = flow.client.get("/api/v1/citizen/activity")
    assert response.status_code == 200
    items = [
        item
        for item in response.json()["items"]
        if item["event_type"] == "WORKFLOW_CANCELLED"
    ]
    assert len(items) == 1
    assert items[0]["workflow_id"] == workflow["workflow_id"]
    assert items[0]["result"] == "CANCELLED"
    assert items[0]["claim_categories"] == []


@pytest.mark.parametrize("state", ["EXECUTING", "UNKNOWN", "COMPLETED"])
def test_AUTH_10_cancel_committed_branch_changes_nothing(env, state):
    flow = env
    data = flow.data
    workflow = flow.active_workflow()
    ref, branch = next(iter(data.repository.operations.items()))
    data.repository.operations[ref] = replace(branch, state=state)
    before = deepcopy(
        (data.repository.workflows, data.repository.operations, data.repository.grants)
    )
    assert cancel(flow, workflow).status_code == 409
    assert (
        data.repository.workflows,
        data.repository.operations,
        data.repository.grants,
    ) == before


def test_AUTH_10_cancel_mixed_terminal_and_open_branches(env):
    flow = env
    data = flow.data
    workflow = flow.active_workflow()
    ref, branch = next(iter(data.repository.operations.items()))
    failed = replace(branch, id=uuid4(), participant_id=uuid4(), state="FAILED")
    data.repository.operations[failed.id] = failed
    response = cancel(flow, workflow)
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "FAILED"
    assert data.repository.operations[failed.id] == failed
    assert data.repository.operations[ref].state == "CANCELLED"


@pytest.mark.parametrize("state", ["FAILED", "EXPIRED", "CANCELLED"])
def test_AUTH_10_cancel_all_terminal_refused(env, state):
    flow = env
    data = flow.data
    workflow = flow.active_workflow()
    ref, branch = next(iter(data.repository.operations.items()))
    data.repository.operations[ref] = replace(branch, state=state)
    assert cancel(flow, workflow).status_code == 409


def test_AUTH_01_cancel_other_agent_matches_unknown(env):
    flow = env
    data = flow.data
    workflow = flow.active_workflow()
    ref = UUID(workflow["workflow_id"])
    data.repository.workflows[ref] = replace(
        data.repository.workflows[ref], agent_ref=uuid4()
    )
    before = deepcopy(
        (data.repository.workflows, data.repository.operations, data.repository.grants)
    )
    event_count = len(data.repository.audit_events)
    response = cancel(flow, workflow)
    unknown = cancel(flow, {"workflow_id": str(uuid4())})
    assert response.status_code == unknown.status_code == 404
    assert response.json() == unknown.json()
    assert (
        data.repository.workflows,
        data.repository.operations,
        data.repository.grants,
    ) == before
    assert len(data.repository.audit_events) == event_count


def test_AGENT_12_cancel_rejects_extra_authority(env):
    flow = env
    workflow = flow.active_workflow()
    assert (
        cancel(flow, workflow, body={"claims": ["TEST_PRIVATE_CLAIM"]}).status_code
        == 422
    )


@pytest.mark.parametrize("kind", ["wallet", "citizen"])
def test_AUTH_10_cancel_agent_context_only(env, kind):
    flow = env
    data = flow.data
    workflow = flow.active_workflow()
    headers = data.wallet_headers if kind == "wallet" else flow.owner_headers
    assert cancel(flow, workflow, headers=headers).status_code == 401
