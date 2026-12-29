"""PRIV-08, PRIV-09, AUTH-09, AUTH-10: a citizen's lists and cancel (H3-LISTS).

Real routes and rules run over the in-memory store; test_citizen_lists_sql.py runs
the production queries.
"""

import json
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from test_execution import env as env
from test_workflow_cancel import stores

from svagrant_gateway.delegation.records import (
    INVITED_ROLE,
    OWNER_ROLE,
    WORKFLOW_DELEGATION,
    GrantRecord,
    InvitationRecord,
    OperationRecord,
    WorkflowRecord,
)
from svagrant_gateway.execution.records import ExecutionRecord

LISTS = {
    "workflows": "workflow_id",
    "delegations": "grant_id",
    "invitations": "invitation_id",
    "bookings": "execution_id",
}


def path(name: str) -> str:
    return f"/api/v1/citizen/{name}"


@dataclass
class Seeded:
    workflow: WorkflowRecord
    branch: OperationRecord
    grant: GrantRecord
    invitation: InvitationRecord
    execution: ExecutionRecord

    def ids(self) -> dict[str, str]:
        return {
            "workflows": str(self.workflow.id),
            "delegations": str(self.grant.id),
            "invitations": str(self.invitation.id),
            "bookings": str(self.execution.id),
        }


def add_execution(env, branch, grant, at: datetime) -> ExecutionRecord:
    repo = env.data.repository
    execution = ExecutionRecord(
        uuid4(),
        branch.id,
        grant.id,
        uuid4(),
        uuid4(),
        "SUCCEEDED",
        at,
        uuid4(),
    )
    repo.execution_rows[execution.id] = execution
    repo.__dict__.setdefault("execution_created", {})[execution.id] = at
    return execution


def seed(env, subject: UUID, at: datetime | None = None) -> Seeded:
    """One row for every list, all belonging to one citizen."""
    repo = env.data.repository
    at = at or env.data.now
    later = env.data.now + timedelta(hours=1)
    workflow = WorkflowRecord(uuid4(), subject, env.data.agent_id, "ACTIVE", at, later)
    branch = OperationRecord(
        uuid4(),
        workflow.id,
        uuid4(),
        OWNER_ROLE,
        subject,
        "demo-hospital",
        "book_appointment",
        "1.0.0",
        "ACTIVE",
        later,
    )
    grant = GrantRecord(
        uuid4(),
        subject,
        env.data.agent_id,
        workflow.id,
        branch.id,
        branch.participant_id,
        "demo-hospital",
        "book_appointment",
        "patient_registration",
        WORKFLOW_DELEGATION,
        "1.0.0",
        1,
        0,
        "ACTIVE",
        at,
        later,
    )
    invitation = InvitationRecord(
        uuid4(),
        workflow.id,
        subject,
        "demo-attendant",
        "issue_attendant_pass",
        at,
        later,
    )
    repo.workflows[workflow.id] = workflow
    repo.operations[branch.id] = branch
    repo.grants[grant.id] = grant
    repo.invitations[invitation.id] = invitation
    execution = add_execution(env, branch, grant, at)
    return Seeded(workflow, branch, grant, invitation, execution)


def invitee_branch(env, seeded: Seeded, subject: UUID) -> OperationRecord:
    branch = replace(
        seeded.branch,
        id=uuid4(),
        participant_id=uuid4(),
        participant_role=INVITED_ROLE,
        subject_ref=subject,
        service_id="demo-attendant",
        operation="issue_attendant_pass",
    )
    env.data.repository.operations[branch.id] = branch
    return branch


def get(client, name: str, **params):
    return client.get(path(name), params=params)


def items(client, name: str, **params) -> list[dict]:
    response = get(client, name, **params)
    assert response.status_code == 200, response.text
    return response.json()["items"]


@pytest.mark.parametrize("name", LISTS)
def test_PRIV_08_each_citizen_lists_only_their_own_rows(env, name):
    mine = seed(env, env.data.owner.user_id)
    theirs = seed(env, env.data.other.user_id)
    key = LISTS[name]
    assert [row[key] for row in items(env.client, name)] == [mine.ids()[name]]
    assert [row[key] for row in items(env.other_client, name)] == [theirs.ids()[name]]


@pytest.mark.parametrize("name", LISTS)
@pytest.mark.parametrize("caller", ["agent", "wallet", "hospital", "none"])
def test_PRIV_09_lists_accept_only_the_citizen_context(env, name, caller):
    seed(env, env.data.owner.user_id)
    client = TestClient(env.client.app, base_url="https://gateway.test")
    headers = (
        {}
        if caller == "none"
        else {"Authorization": "Bearer " + env.data.auth.tokens[caller]}
    )
    response = client.get(path(name), headers=headers)
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "UNAUTHENTICATED"


@pytest.mark.parametrize("name", LISTS)
@pytest.mark.parametrize("limit", [1, 2])
def test_PRIV_08_list_pages_newest_first_without_gap_or_duplicate(env, name, limit):
    older = env.data.now - timedelta(minutes=1)
    seeded = [
        (at, seed(env, env.data.owner.user_id, at))
        for at in (older, env.data.now, env.data.now)
    ]
    seed(env, env.data.other.user_id)
    key = LISTS[name]
    expected = [
        row_id
        for _, row_id in sorted(
            ((at, row.ids()[name]) for at, row in seeded),
            key=lambda pair: (pair[0], UUID(pair[1])),
            reverse=True,
        )
    ]
    seen: list[str] = []
    cursor = None
    for _ in range(len(expected) + 1):
        params = {"limit": limit} | ({"cursor": cursor} if cursor else {})
        response = get(env.client, name, **params)
        assert response.status_code == 200, response.text
        assert response.headers["cache-control"] == "no-store"
        assert len(response.json()["items"]) <= limit
        seen += [row[key] for row in response.json()["items"]]
        cursor = response.json()["next_cursor"]
        if cursor is None:
            break
    assert cursor is None
    assert seen == expected


@pytest.mark.parametrize("name", LISTS)
def test_PRIV_08_cursor_is_bound_to_the_list_and_the_citizen(env, name):
    for subject in (env.data.owner.user_id, env.data.other.user_id):
        seed(env, subject, env.data.now - timedelta(minutes=1))
        seed(env, subject)
    cursor = get(env.client, name, limit=1).json()["next_cursor"]
    assert get(env.client, name, cursor=cursor).status_code == 200
    for response in (
        get(env.other_client, name, cursor=cursor),
        *(get(env.client, other, cursor=cursor) for other in LISTS if other != name),
    ):
        assert response.status_code == 422
        assert response.json()["error"]["code"] == "VALIDATION_ERROR"


@pytest.mark.parametrize("name", LISTS)
@pytest.mark.parametrize("limit", [0, 51])
def test_PRIV_08_list_limit_is_one_to_fifty(env, name, limit):
    response = get(env.client, name, limit=limit)
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "VALIDATION_ERROR"


def test_PRIV_08_participant_item_hides_owner_agent_and_other_branches(env):
    seeded = seed(env, env.data.owner.user_id)
    branch = invitee_branch(env, seeded, env.data.other.user_id)
    response = get(env.other_client, "workflows")
    assert response.status_code == 200, response.text
    assert response.json()["next_cursor"] is None
    [item] = response.json()["items"]
    assert "subject_ref" not in item
    assert "agent_ref" not in item
    assert [op["operation_ref"] for op in item["operations"]] == [str(branch.id)]
    single = env.other_client.get(f"{path('workflows')}/{seeded.workflow.id}")
    assert item == single.json()
    [own] = items(env.client, "workflows")
    assert own["subject_ref"] == str(env.data.owner.user_id)
    assert own["agent_ref"] == str(env.data.agent_id)
    assert len(own["operations"]) == 2
    assert own == env.client.get(f"{path('workflows')}/{seeded.workflow.id}").json()


@pytest.mark.parametrize("state", ["DRAFT", "ACTIVE"])
def test_AUTH_09_expired_workflow_lists_as_expired(env, state):
    seeded = seed(env, env.data.owner.user_id)
    env.data.repository.workflows[seeded.workflow.id] = replace(
        seeded.workflow, state=state, expires_at=env.data.now - timedelta(seconds=1)
    )
    [item] = items(env.client, "workflows")
    assert item["state"] == "EXPIRED"
    assert [op["state"] for op in item["operations"]] == ["EXPIRED"]
    single = env.client.get(f"{path('workflows')}/{seeded.workflow.id}")
    assert item == single.json()


def test_AUTH_09_delegation_list_shows_expiry_and_both_grant_types(env):
    seeded = seed(env, env.data.owner.user_id)
    expired = replace(
        seeded.grant,
        id=uuid4(),
        grant_type="OPERATION_AUTHORIZATION",
        expires_at=env.data.now - timedelta(seconds=1),
    )
    env.data.repository.grants[expired.id] = expired
    rows = {row["grant_id"]: row for row in items(env.client, "delegations")}
    assert rows[str(expired.id)]["status"] == "EXPIRED"
    assert rows[str(expired.id)]["grant_type"] == "OPERATION_AUTHORIZATION"
    assert rows[str(seeded.grant.id)]["status"] == "ACTIVE"
    assert rows[str(seeded.grant.id)]["grant_type"] == "WORKFLOW_DELEGATION"
    agent = env.client.get(
        f"/api/v1/delegations/{seeded.grant.id}", headers=env.data.agent_headers()
    )
    assert "grant_type" not in agent.json()


def test_PRIV_08_invitation_list_shows_status_and_role_but_no_secrets(env):
    seeded = seed(env, env.data.owner.user_id)
    repo = env.data.repository
    base = seeded.invitation
    reference, token_hash = uuid4(), "a" * 64
    approved = {"appointment_ref": reference, "token_sha256": token_hash}
    past = env.data.now - timedelta(seconds=1)
    variants = {
        "PENDING_OWNER_APPROVAL": {},
        "APPROVED": approved,
        "ACCEPTED": approved
        | {"subject_ref": env.data.other.user_id, "accepted_at": env.data.now},
        "REJECTED": {"revoked_at": env.data.now},
        "EXPIRED": {"expires_at": past},
    }
    expected = {}
    del repo.invitations[base.id]
    for status, changes in variants.items():
        row = replace(base, id=uuid4(), **changes)
        repo.invitations[row.id] = row
        expected[str(row.id)] = status
    response = get(env.client, "invitations")
    rows = response.json()["items"]
    assert {row["invitation_id"]: row["status"] for row in rows} == expected
    assert {row["role"] for row in rows} == {"INVITER"}
    assert set(rows[0]) == {
        "invitation_id",
        "workflow_id",
        "service_id",
        "operation",
        "status",
        "role",
        "issued_at",
        "expires_at",
    }
    for secret in (str(reference), token_hash, str(env.data.other.user_id)):
        assert secret not in response.text
    [accepted] = items(env.other_client, "invitations")
    assert accepted["role"] == "INVITEE"
    assert accepted["status"] == "ACCEPTED"
    assert str(env.data.owner.user_id) not in json.dumps(accepted)


def test_PRIV_09_bookings_stay_with_the_branch_subject(env):
    seeded = seed(env, env.data.owner.user_id)
    branch = invitee_branch(env, seeded, env.data.other.user_id)
    guest = add_execution(env, branch, seeded.grant, env.data.now)
    for client, execution, operation in (
        (env.client, seeded.execution, "book_appointment"),
        (env.other_client, guest, "issue_attendant_pass"),
    ):
        response = get(client, "bookings")
        [item] = response.json()["items"]
        assert item["execution_id"] == str(execution.id)
        assert item["workflow_id"] == str(seeded.workflow.id)
        assert item["operation"] == operation
        assert item["state"] == "SUCCEEDED"
        assert item["service_result_ref"] == str(execution.service_result_ref)
        assert set(item) == {
            "execution_id",
            "workflow_id",
            "service_id",
            "operation",
            "state",
            "service_result_ref",
            "created_at",
            "updated_at",
            "cancelled_at",
            "pass_code",
        }
        for secret in (
            execution.idempotency_key,
            execution.grant_id,
            execution.receipt_id,
        ):
            assert str(secret) not in response.text


def cancel_path(workflow_id) -> str:
    return f"{path('workflows')}/{workflow_id}/cancel"


def test_AUTH_10_owner_cancel_ends_grants_and_consents_and_is_audited(env):
    workflow, _ = env.consent()
    repo = env.data.repository
    grants = dict(repo.grants)
    response = env.client.post(
        cancel_path(workflow["workflow_id"]), json={}, headers=env.owner_headers
    )
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "CANCELLED"
    single = env.client.get(f"{path('workflows')}/{workflow['workflow_id']}")
    assert response.json() == single.json()
    assert grants
    for ref, grant in grants.items():
        assert repo.grants[ref] == replace(
            grant, state="REVOKED", revoked_at=env.data.now
        )
    assert all(item.state == "CANCELLED" for item in repo.consents.values())
    events = [
        item
        for item in repo.audit_events
        if item.event_type in {"WORKFLOW_CANCELLED", "GRANT_REVOKED"}
    ]
    assert len(events) == len(grants) + 1
    for event in events:
        assert event.subject_ref == env.data.owner.user_id
        assert event.agent_ref == env.data.agent_id
    again = env.client.post(
        cancel_path(workflow["workflow_id"]), json={}, headers=env.owner_headers
    )
    assert again.status_code == 409


@pytest.mark.parametrize("participant", [True, False])
def test_AUTH_09_only_the_owner_can_cancel(env, participant):
    workflow = env.active_workflow()
    if participant:
        repo = env.data.repository
        branch = next(iter(repo.operations.values()))
        other = replace(
            branch,
            id=uuid4(),
            participant_id=uuid4(),
            participant_role=INVITED_ROLE,
            subject_ref=env.data.other.user_id,
            operation="issue_attendant_pass",
        )
        repo.operations[other.id] = other
    headers = env.data.login(env.other_client, env.data.other)
    before = stores(env)
    refused = env.other_client.post(
        cancel_path(workflow["workflow_id"]), json={}, headers=headers
    )
    unknown = env.other_client.post(cancel_path(uuid4()), json={}, headers=headers)
    assert refused.status_code == unknown.status_code == 404
    assert refused.json() == unknown.json()
    assert stores(env) == before


@pytest.mark.parametrize(
    ("headers", "body", "status"),
    [
        ("none", {}, 403),
        ("owner", {"claims": ["TEST_PRIVATE_CLAIM"]}, 422),
        ("agent", {}, 401),
    ],
)
def test_AUTH_10_citizen_cancel_refuses_bad_requests(env, headers, body, status):
    workflow = env.active_workflow()
    before = stores(env)
    if headers == "agent":
        client = TestClient(env.client.app, base_url="https://gateway.test")
        sent = env.data.agent_headers()
    else:
        client = env.client
        sent = env.owner_headers if headers == "owner" else {}
    response = client.post(
        cancel_path(workflow["workflow_id"]), json=body, headers=sent
    )
    assert response.status_code == status
    assert stores(env) == before


@pytest.mark.parametrize("state", ["EXECUTING", "UNKNOWN", "COMPLETED"])
def test_AUTH_10_citizen_cancel_of_committed_branch_changes_nothing(env, state):
    workflow = env.active_workflow()
    repo = env.data.repository
    ref, branch = next(iter(repo.operations.items()))
    repo.operations[ref] = replace(branch, state=state)
    before = stores(env)
    response = env.client.post(
        cancel_path(workflow["workflow_id"]), json={}, headers=env.owner_headers
    )
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "CONFLICT"
    assert stores(env) == before
