"""AUTH-10/13: requesting approval never creates approval."""

from copy import deepcopy
from dataclasses import replace
from uuid import UUID, uuid4

import pytest
from test_execution import env as env
from test_invitations import delegation, snapshot
from test_invitations import env as invite_env  # noqa: F401

from svagrant_gateway.db.models import AuditEvent
from svagrant_gateway.registry import Registry


def request(flow, workflow, *, key=None, headers=None, **extra):
    return flow.client.post(
        "/api/v1/operations/request-authorization",
        json={
            "workflow_id": workflow["workflow_id"],
            "operation": "book_appointment",
            **extra,
        },
        headers=headers or flow.data.agent_headers(key=key),
    )


def test_AUTH_10_request_before_verification_refused(env):
    flow = env
    workflow = flow.active_workflow()
    response = request(flow, workflow)
    assert response.status_code >= 400
    assert response.json()["error"]["code"] in {"GRANT_REQUIRED", "CONSENT_REQUIRED"}


@pytest.mark.parametrize(
    "state",
    ["AWAITING_CONSENT", "AWAITING_VERIFICATION", "AWAITING_OPERATION_APPROVAL"],
)
def test_AUTH_10_request_checks_current_policy(env, state):
    flow = env
    workflow = flow.active_workflow()
    ref, branch = next(iter(flow.data.repository.operations.items()))
    flow.data.repository.operations[ref] = replace(branch, state=state)
    registry = flow.client.app.state.registry
    records = {
        s.service_id: registry.private(s.service_id) for s in registry.public_list()
    }
    records["demo-hospital"] = records["demo-hospital"].model_copy(
        update={"policy_version": "2.0.0"}
    )
    flow.client.app.state.registry = Registry(records)
    assert request(flow, workflow).json()["error"]["code"] == "POLICY_CHANGED"


@pytest.mark.parametrize("state", ["AWAITING_CONSENT", "AWAITING_VERIFICATION"])
def test_AUTH_10_request_unverified_branch_needs_consent(env, state):
    flow = env
    workflow = flow.active_workflow()
    ref, branch = next(iter(flow.data.repository.operations.items()))
    flow.data.repository.operations[ref] = replace(branch, state=state)
    assert request(flow, workflow).json()["error"]["code"] == "CONSENT_REQUIRED"


def test_AUTH_13_request_never_mints_grant_or_changes_branch_and_replays(env):
    flow = env
    data = flow.data
    workflow, _, _ = flow.prepared(approved=False)
    before = deepcopy((data.repository.grants, data.repository.operations))
    key = uuid4()
    response = request(flow, workflow, key=key)
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "AWAITING_OPERATION_APPROVAL"
    assert response.json()["operation"] == "book_appointment"
    assert request(flow, workflow, key=key).json() == response.json()
    assert (data.repository.grants, data.repository.operations) == before
    branch = next(iter(data.repository.operations.values()))
    assert flow.approve(branch.id).status_code == 200
    assert request(flow, workflow).status_code == 409


def test_AUTH_01_request_other_agent_matches_unknown(env):
    flow = env
    data = flow.data
    workflow = flow.active_workflow()
    ref = UUID(workflow["workflow_id"])
    data.repository.workflows[ref] = replace(
        data.repository.workflows[ref], agent_ref=uuid4()
    )
    response = request(flow, workflow)
    unknown = request(flow, {"workflow_id": str(uuid4())})
    assert response.status_code == unknown.status_code == 404
    assert response.json() == unknown.json()


@pytest.mark.parametrize("kind", ["wallet", "citizen"])
def test_AUTH_10_request_agent_context_only(env, kind):
    flow = env
    data = flow.data
    workflow = flow.active_workflow()
    assert (
        request(
            flow,
            workflow,
            headers=data.wallet_headers if kind == "wallet" else flow.owner_headers,
        ).status_code
        == 401
    )


def test_AGENT_12_request_rejects_injected_authority(env):
    flow = env
    workflow = flow.active_workflow()
    assert request(flow, workflow, approved=True).status_code == 422


@pytest.mark.parametrize(
    "target, state, expected",
    [
        *(
            ("workflow", s, 409)
            for s in (
                "CANCELLED",
                "FAILED",
                "EXPIRED",
                "COMPLETED",
                "PARTIALLY_COMPLETED",
            )
        ),
        *(("branch", s, 409) for s in ("CANCELLED", "FAILED", "EXPIRED", "COMPLETED")),
        *(
            ("branch", s, 200)
            for s in (
                "AWAITING_OPERATION_APPROVAL",
                "READY_FOR_EXECUTION",
                "EXECUTING",
                "UNKNOWN",
            )
        ),
    ],
)
def test_AUTH_10_FIX_MINOR_replay_checks_current_state(env, target, state, expected):
    flow = env
    workflow, _, _ = flow.prepared(approved=False)
    key = uuid4()
    first = request(flow, workflow, key=key)
    assert first.status_code == 200, first.text
    repo = flow.data.repository
    if target == "workflow":
        ref = UUID(workflow["workflow_id"])
        repo.workflows[ref] = replace(repo.workflows[ref], state=state)
    else:
        ref = UUID(first.json()["operation_ref"])
        repo.operations[ref] = replace(repo.operations[ref], state=state)
    before = deepcopy((repo.workflows, repo.operations, repo.grants))
    columns = tuple(AuditEvent.__table__.columns.keys())
    audit_before = [
        tuple(getattr(row, name) for name in columns) for row in repo.audit_events
    ]
    response = request(flow, workflow, key=key)
    assert response.status_code == expected, response.text
    if expected == 409:
        assert response.json()["error"]["code"] == "CONFLICT"
    else:
        assert response.json() == first.json()
    assert (repo.workflows, repo.operations, repo.grants) == before
    assert [
        tuple(getattr(row, name) for name in columns) for row in repo.audit_events
    ] == audit_before


def test_AUTH_10_attendant_branch_request_names_it_and_grants_nothing(
    invite_env,  # noqa: F811
):
    flow = invite_env
    workflow = flow.executed()
    _, token = flow.approved(workflow)
    accepted = flow.accept(token)
    assert accepted.status_code == 200, accepted.text
    ref = UUID(accepted.json()["operation_ref"])
    requested = delegation(flow, workflow)
    assert requested.status_code == 201, requested.text
    approval = flow.other_client.post(
        f"/api/v1/citizen/delegations/{requested.json()['grant_id']}/approve",
        headers=flow.other_headers,
    )
    assert approval.status_code == 200, approval.text
    flow.repo.operations[ref] = replace(
        flow.repo.operations[ref], state="AWAITING_OPERATION_APPROVAL"
    )
    before = snapshot(flow)
    response = request(flow, workflow, operation="issue_attendant_pass")
    assert response.status_code == 200, response.text
    assert response.json() == {
        "workflow_id": workflow["workflow_id"],
        "operation_ref": str(ref),
        "operation": "issue_attendant_pass",
        "state": "AWAITING_OPERATION_APPROVAL",
    }
    assert snapshot(flow) == before


@pytest.mark.parametrize(
    "operation, status",
    [("issue_attendant_pass", 404), ("Issue-Pass", 422), ("", 422)],
)
def test_AUTH_10_request_unplanned_or_malformed_operation(env, operation, status):
    workflow = env.active_workflow()
    assert request(env, workflow, operation=operation).status_code == status
