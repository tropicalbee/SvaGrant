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


def test_AUTH_10_cancel_pending_and_replay_preserves_active_grants(env):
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
    assert data.repository.grants == grants
    assert cancel(flow, workflow, key=key).json() == response.json()
    assert cancel(flow, workflow).status_code == 409
    assert flow.execute(workflow).status_code >= 400
    assert not data.service.calls
    events = [
        e for e in data.repository.audit_events if e.event_type == "WORKFLOW_CANCELLED"
    ]
    assert len(events) == 1
    assert events[0].workflow_id == UUID(workflow["workflow_id"])
    assert "TEST_PRIVATE_" not in repr(vars(events[0]))


def test_AUTH_10_cancel_ready_branch_blocks_previously_approved_execute(env):
    flow = env
    workflow, _, _ = flow.prepared()
    grants = deepcopy(flow.data.repository.grants)
    assert cancel(flow, workflow).status_code == 200
    assert flow.data.repository.grants == grants
    assert flow.execute(workflow).status_code == 409
    assert not flow.data.service.calls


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
