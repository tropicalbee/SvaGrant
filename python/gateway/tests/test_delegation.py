"""AUTH-01..04, 06..10, PRIV-08 and CONS-10 through the real routes and rules."""

from dataclasses import replace
from datetime import timedelta
from uuid import UUID, uuid4

import pytest
from delegation_support import DelegationFixture
from fastapi.testclient import TestClient

from svagrant_gateway.delegation import authorize_operation

HOSPITAL = {"service_id": "demo-hospital", "operation": "book_appointment"}


class Flow:
    """Drives the public API as an agent and as citizens."""

    def __init__(self, data: DelegationFixture, client: TestClient) -> None:
        self.data = data
        self.client = client
        self.owner_headers = data.login(client, data.owner)
        self.other_client = TestClient(client.app, base_url="https://gateway.test")
        self.other_client.__enter__()
        self.other_headers = data.login(self.other_client, data.other)

    def close(self) -> None:
        self.other_client.__exit__(None, None, None)

    def create_workflow(self, **changes: object) -> dict:
        body = {"subject_ref": str(self.data.owner.user_id), **HOSPITAL, **changes}
        response = self.client.post(
            "/api/v1/workflows", json=body, headers=self.data.agent_headers()
        )
        assert response.status_code == 201, response.text
        return response.json()

    def request(self, workflow_id: str, **changes: object):
        body = {
            "workflow_id": workflow_id,
            "operation": "book_appointment",
            "purpose": "patient_registration",
            **changes,
        }
        return self.client.post(
            "/api/v1/delegations/request", json=body, headers=self.data.agent_headers()
        )

    def proposed(self) -> tuple[dict, dict]:
        workflow = self.create_workflow()
        response = self.request(workflow["workflow_id"])
        assert response.status_code == 201, response.text
        return workflow, response.json()

    def decide(self, grant_id: str, action: str, client=None, headers=None):
        return (client or self.client).post(
            f"/api/v1/citizen/delegations/{grant_id}/{action}",
            headers=headers or self.owner_headers,
        )

    def active(self) -> tuple[dict, dict]:
        workflow, grant = self.proposed()
        assert self.decide(grant["grant_id"], "approve").status_code == 200
        return workflow, grant

    def authorize(self, grant: dict, **changes: object):
        values = {
            "grant_id": UUID(grant["grant_id"]),
            "agent_ref": self.data.agent_id,
            "service_id": "demo-hospital",
            "operation": "book_appointment",
            "subject_ref": self.data.owner.user_id,
            "now": self.data.now,
            **changes,
        }
        return authorize_operation(self.data.repository, self.data.engine, **values)


@pytest.fixture
def env():
    data = DelegationFixture()
    with TestClient(data.app(), base_url="https://gateway.test") as client:
        flow = Flow(data, client)
        yield flow
        flow.close()


def stored_counts(flow: Flow) -> tuple[int, int]:
    return len(flow.data.repository.workflows), len(flow.data.repository.grants)


def test_RACE_12_AUTH_12_delegation_approval_locks_workflow_before_grant(env: Flow):
    workflow, grant = env.proposed()
    env.data.repository.locked_rows.clear()
    response = env.decide(grant["grant_id"], "approve")
    assert response.status_code == 200
    assert response.json()["status"] == "ACTIVE"
    assert env.data.repository.locked_rows == [
        ("workflow", UUID(workflow["workflow_id"])),
        ("grant", UUID(grant["grant_id"])),
    ]


def test_AUTH_01_active_grant_for_matching_agent_service_operation_subject_is_allowed(
    env: Flow,
) -> None:
    _, grant = env.active()
    decision = env.authorize(grant)
    assert decision.allowed is True
    assert decision.code is None
    assert decision.policy_version == "1.0.0"


def test_AUTH_01_full_lifecycle_states_and_backend_set_limits(env: Flow) -> None:
    workflow = env.create_workflow()
    assert workflow["state"] == "DRAFT"
    assert workflow["subject_ref"] == str(env.data.owner.user_id)
    assert workflow["agent_ref"] == str(env.data.agent_id)
    assert [item["state"] for item in workflow["operations"]] == ["ACTIVE"]
    response = env.request(workflow["workflow_id"])
    grant = response.json()
    assert response.status_code == 201
    assert grant["status"] == "PROPOSED"
    assert grant["max_executions"] == 1
    assert grant["policy_version"] == "1.0.0"
    assert grant["subject_ref"] == str(env.data.owner.user_id)
    assert grant["agent_ref"] == str(env.data.agent_id)
    assert grant["expires_at"].startswith(
        (env.data.now + timedelta(seconds=900)).strftime("%Y-%m-%dT%H:%M:%S")
    )
    agent_view = env.client.get(
        f"/api/v1/workflows/{workflow['workflow_id']}",
        headers=env.data.agent_headers(keyed=False),
    ).json()
    assert agent_view["state"] == "AWAITING_DELEGATION"
    approved = env.decide(grant["grant_id"], "approve")
    assert approved.status_code == 200
    assert approved.json()["status"] == "ACTIVE"
    citizen_view = env.client.get(
        f"/api/v1/citizen/workflows/{workflow['workflow_id']}"
    ).json()
    assert citizen_view["state"] == "ACTIVE"
    assert [item["state"] for item in citizen_view["operations"]] == ["ACTIVE"]
    assert (
        env.client.get(f"/api/v1/citizen/delegations/{grant['grant_id']}").json()[
            "status"
        ]
        == "ACTIVE"
    )
    assert (
        env.client.get(
            f"/api/v1/delegations/{grant['grant_id']}",
            headers=env.data.agent_headers(keyed=False),
        ).json()["status"]
        == "ACTIVE"
    )


def test_AUTH_01_grant_expiry_never_exceeds_workflow_expiry(env: Flow) -> None:
    workflow = env.create_workflow()
    env.data.advance(timedelta(hours=24, seconds=-300))
    grant = env.request(workflow["workflow_id"]).json()
    assert grant["expires_at"] == workflow["expires_at"]


def test_AUTH_02_missing_or_unapproved_grant_requires_a_grant(env: Flow) -> None:
    _, grant = env.proposed()
    assert env.authorize(grant).code == "GRANT_REQUIRED"
    assert env.authorize(grant, grant_id=uuid4()).code == "GRANT_REQUIRED"
    assert env.authorize(grant, grant_id=uuid4()).allowed is False
    assert env.decide(grant["grant_id"], "reject").status_code == 200
    assert env.authorize(grant).code == "GRANT_REQUIRED"


def test_AUTH_03_expired_grant_is_blocked_expired_on_read_and_unapprovable(
    env: Flow,
) -> None:
    _, proposed = env.proposed()
    _, active = env.active()
    env.data.advance(timedelta(seconds=901))
    assert env.authorize(active).code == "GRANT_REQUIRED"
    read = env.client.get(f"/api/v1/citizen/delegations/{proposed['grant_id']}")
    assert read.json()["status"] == "EXPIRED"
    env.owner_headers = env.data.login(env.client, env.data.owner)
    response = env.decide(proposed["grant_id"], "approve")
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "CONFLICT"
    assert env.data.repository.grants[UUID(proposed["grant_id"])].state == "PROPOSED"
    assert env.decide(active["grant_id"], "revoke").status_code == 409


def test_AUTH_04_revoked_grant_is_blocked(env: Flow) -> None:
    _, grant = env.active()
    response = env.decide(grant["grant_id"], "revoke")
    assert response.status_code == 200
    assert response.json()["status"] == "REVOKED"
    assert env.authorize(grant).code == "GRANT_REVOKED"
    assert env.decide(grant["grant_id"], "approve").status_code == 409
    assert env.decide(grant["grant_id"], "revoke").status_code == 409


def test_AUTH_04_revoking_a_reserved_grant_is_409_and_it_stays_reserved(
    env: Flow,
) -> None:
    _, grant = env.active()
    grants = env.data.repository.grants
    grants[UUID(grant["grant_id"])] = replace(
        grants[UUID(grant["grant_id"])], state="RESERVED"
    )
    response = env.decide(grant["grant_id"], "revoke")
    assert response.status_code == 409
    assert response.json() == {
        "error": {"code": "CONFLICT", "message": "Request conflict"}
    }
    assert grants[UUID(grant["grant_id"])].state == "RESERVED"
    read = env.client.get(f"/api/v1/citizen/delegations/{grant['grant_id']}")
    assert read.json()["status"] == "RESERVED"


@pytest.mark.parametrize(
    "case,changes,code",
    [
        ("AUTH_06", {"service_id": "demo-attendant"}, "POLICY_DENIED"),
        ("AUTH_07", {"operation": "issue_attendant_pass"}, "POLICY_DENIED"),
        ("AUTH_08", {"agent_ref": uuid4()}, "GRANT_REQUIRED"),
        ("AUTH_09", {"subject_ref": uuid4()}, "SUBJECT_MISMATCH"),
    ],
)
def test_AUTH_06_07_08_09_grant_used_for_anything_else_is_denied(
    env: Flow, case: str, changes: dict, code: str
) -> None:
    _, grant = env.active()
    assert env.authorize(grant).allowed
    decision = env.authorize(grant, **changes)
    assert decision.allowed is False
    assert decision.code == code, case


def test_AUTH_08_another_registered_agent_cannot_use_the_grant(env: Flow) -> None:
    _, grant = env.active()
    assert env.authorize(grant, agent_ref=env.data.other_agent_id).code == (
        "GRANT_REQUIRED"
    )


def test_AUTH_09_another_citizen_as_subject_is_denied(env: Flow) -> None:
    _, grant = env.active()
    decision = env.authorize(grant, subject_ref=env.data.other.user_id)
    assert (decision.allowed, decision.code) == (False, "SUBJECT_MISMATCH")


def test_AUTH_04_authorize_operation_never_changes_state(env: Flow) -> None:
    _, grant = env.active()
    before = dict(env.data.repository.grants)
    env.authorize(grant)
    env.authorize(grant, agent_ref=uuid4())
    assert env.data.repository.grants == before


@pytest.mark.parametrize("action", ["approve", "reject", "revoke"])
def test_AUTH_10_agent_token_on_citizen_decision_routes_is_401_and_changes_nothing(
    env: Flow, action: str
) -> None:
    _, grant = env.proposed()
    with TestClient(env.client.app, base_url="https://gateway.test") as bare:
        response = bare.post(
            f"/api/v1/citizen/delegations/{grant['grant_id']}/{action}",
            headers=env.data.agent_headers(keyed=False),
        )
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "UNAUTHENTICATED"
    assert env.data.repository.grants[UUID(grant["grant_id"])].state == "PROPOSED"


@pytest.mark.parametrize("action", ["approve", "reject", "revoke"])
def test_AUTH_10_there_is_no_agent_route_to_decide_a_grant(
    env: Flow, action: str
) -> None:
    _, grant = env.proposed()
    for method in ("post", "put", "patch"):
        response = getattr(env.client, method)(
            f"/api/v1/delegations/{grant['grant_id']}/{action}",
            headers=env.data.agent_headers(),
        )
        assert response.status_code in {404, 405}
    assert env.data.repository.grants[UUID(grant["grant_id"])].state == "PROPOSED"


def test_AUTH_10_citizen_cannot_use_the_agent_request_routes(env: Flow) -> None:
    workflow = env.create_workflow()
    with TestClient(env.client.app, base_url="https://gateway.test") as client:
        headers = env.data.login(client, env.data.owner)
        assert (
            client.post(
                "/api/v1/delegations/request",
                json={
                    "workflow_id": workflow["workflow_id"],
                    "operation": "book_appointment",
                    "purpose": "patient_registration",
                },
                headers={**headers, "Idempotency-Key": str(uuid4())},
            ).status_code
            == 401
        )
        assert (
            client.get(f"/api/v1/workflows/{workflow['workflow_id']}").status_code
            == 401
        )


def test_AUTH_10_citizen_decisions_need_csrf(env: Flow) -> None:
    _, grant = env.proposed()
    response = env.client.post(
        f"/api/v1/citizen/delegations/{grant['grant_id']}/approve"
    )
    assert response.status_code == 403
    assert env.data.repository.grants[UUID(grant["grant_id"])].state == "PROPOSED"


@pytest.mark.parametrize(
    "field,value",
    [
        ("expires_at", "2099-01-01T00:00:00Z"),
        ("issued_at", "2020-01-01T00:00:00Z"),
        ("max_executions", 99),
        ("policy_version", "9.9.9"),
        ("subject_ref", str(uuid4())),
        ("state", "ACTIVE"),
    ],
)
def test_AUTH_10_backend_owned_fields_in_the_request_are_422_and_store_nothing(
    env: Flow, field: str, value: object
) -> None:
    workflow = env.create_workflow()
    before = stored_counts(env)
    response = env.request(workflow["workflow_id"], **{field: value})
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "VALIDATION_ERROR"
    assert str(value) not in response.text
    assert stored_counts(env) == before
    if field != "subject_ref":
        created = env.client.post(
            "/api/v1/workflows",
            json={"subject_ref": str(env.data.owner.user_id), **HOSPITAL, field: value},
            headers=env.data.agent_headers(),
        )
        assert created.status_code == 422
    assert stored_counts(env) == before


@pytest.mark.parametrize("action", ["approve", "reject", "revoke"])
def test_CONS_10_another_citizen_cannot_see_or_decide_the_grant(
    env: Flow, action: str
) -> None:
    _, grant = env.proposed()
    read = env.other_client.get(f"/api/v1/citizen/delegations/{grant['grant_id']}")
    assert read.status_code == 404
    response = env.decide(
        grant["grant_id"], action, env.other_client, env.other_headers
    )
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "NOT_FOUND"
    assert env.data.repository.grants[UUID(grant["grant_id"])].state == "PROPOSED"
    unknown = env.decide(str(uuid4()), action)
    assert unknown.status_code == 404


def test_PRIV_08_workflow_reads_are_404_for_other_citizens_and_agents(
    env: Flow,
) -> None:
    workflow = env.create_workflow()
    path = workflow["workflow_id"]
    assert env.client.get(f"/api/v1/citizen/workflows/{path}").status_code == 200
    assert env.other_client.get(f"/api/v1/citizen/workflows/{path}").status_code == 404
    assert (
        env.client.get(
            f"/api/v1/workflows/{path}",
            headers=env.data.agent_headers(other=True, keyed=False),
        ).status_code
        == 404
    )
    assert (
        env.client.get(
            f"/api/v1/workflows/{uuid4()}",
            headers=env.data.agent_headers(keyed=False),
        ).status_code
        == 404
    )
    assert (
        env.client.get(
            f"/api/v1/delegations/{uuid4()}",
            headers=env.data.agent_headers(keyed=False),
        ).status_code
        == 404
    )


def test_PRIV_08_other_agent_cannot_request_or_read_grants_for_the_workflow(
    env: Flow,
) -> None:
    workflow, grant = env.proposed()
    body = {
        "workflow_id": workflow["workflow_id"],
        "operation": "book_appointment",
        "purpose": "patient_registration",
    }
    response = env.client.post(
        "/api/v1/delegations/request",
        json=body,
        headers=env.data.agent_headers(other=True),
    )
    assert response.status_code == 404
    read = env.client.get(
        f"/api/v1/delegations/{grant['grant_id']}",
        headers=env.data.agent_headers(other=True, keyed=False),
    )
    assert read.status_code == 404
    assert len(env.data.repository.grants) == 1


@pytest.mark.parametrize(
    "changes",
    [
        {"subject_ref": "00000000-0000-4000-8000-000000000001"},
        {"service_id": "unknown-service"},
        {"operation": "unknown_operation"},
        {"service_id": "demo-attendant"},
    ],
)
def test_workflow_creation_with_unknown_subject_service_or_operation_is_404(
    env: Flow, changes: dict
) -> None:
    response = env.client.post(
        "/api/v1/workflows",
        json={"subject_ref": str(env.data.owner.user_id), **HOSPITAL, **changes},
        headers=env.data.agent_headers(),
    )
    assert response.status_code == 404
    assert stored_counts(env) == (0, 0)


def test_idempotency_same_key_and_body_replays_one_workflow_and_one_grant(
    env: Flow,
) -> None:
    key = uuid4()
    body = {"subject_ref": str(env.data.owner.user_id), **HOSPITAL}
    first = env.client.post(
        "/api/v1/workflows", json=body, headers=env.data.agent_headers(key=key)
    )
    second = env.client.post(
        "/api/v1/workflows", json=body, headers=env.data.agent_headers(key=key)
    )
    assert (first.status_code, second.status_code) == (201, 201)
    assert first.json() == second.json()
    assert len(env.data.repository.workflows) == 1
    request = {
        "workflow_id": first.json()["workflow_id"],
        "operation": "book_appointment",
        "purpose": "patient_registration",
    }
    grants = [
        env.client.post(
            "/api/v1/delegations/request",
            json=request,
            headers=env.data.agent_headers(key=key),
        )
        for _ in range(2)
    ]
    assert [item.status_code for item in grants] == [201, 201]
    assert grants[0].json() == grants[1].json()
    assert len(env.data.repository.grants) == 1


def test_idempotency_same_key_with_a_different_body_is_409(env: Flow) -> None:
    key = uuid4()
    body = {"subject_ref": str(env.data.owner.user_id), **HOSPITAL}
    assert (
        env.client.post(
            "/api/v1/workflows", json=body, headers=env.data.agent_headers(key=key)
        ).status_code
        == 201
    )
    changed = {**body, "subject_ref": str(env.data.other.user_id)}
    response = env.client.post(
        "/api/v1/workflows", json=changed, headers=env.data.agent_headers(key=key)
    )
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "CONFLICT"
    assert len(env.data.repository.workflows) == 1


def test_idempotency_keys_are_scoped_per_agent(env: Flow) -> None:
    key = uuid4()
    body = {"subject_ref": str(env.data.owner.user_id), **HOSPITAL}
    for other in (False, True):
        response = env.client.post(
            "/api/v1/workflows",
            json=body,
            headers=env.data.agent_headers(other=other, key=key),
        )
        assert response.status_code == 201
    assert len(env.data.repository.workflows) == 2


def test_idempotency_a_failed_attempt_does_not_burn_the_key(env: Flow) -> None:
    key = uuid4()
    bad = {"subject_ref": str(uuid4()), **HOSPITAL}
    failed = env.client.post(
        "/api/v1/workflows", json=bad, headers=env.data.agent_headers(key=key)
    )
    assert failed.status_code == 404
    good = {"subject_ref": str(env.data.owner.user_id), **HOSPITAL}
    ok = env.client.post(
        "/api/v1/workflows", json=good, headers=env.data.agent_headers(key=key)
    )
    assert ok.status_code == 201


@pytest.mark.parametrize("header", [None, "", "not-a-uuid"])
def test_idempotency_key_is_required_and_must_be_a_uuid(
    env: Flow, header: str | None
) -> None:
    headers = env.data.agent_headers(keyed=False)
    if header is not None:
        headers["Idempotency-Key"] = header
    response = env.client.post(
        "/api/v1/workflows",
        json={"subject_ref": str(env.data.owner.user_id), **HOSPITAL},
        headers=headers,
    )
    assert response.status_code == 422
    assert stored_counts(env) == (0, 0)


def test_second_pending_request_for_the_same_operation_is_409_until_rejected(
    env: Flow,
) -> None:
    workflow, grant = env.proposed()
    again = env.request(workflow["workflow_id"])
    assert again.status_code == 409
    assert env.decide(grant["grant_id"], "reject").json()["status"] == "CANCELLED"
    retry = env.request(workflow["workflow_id"])
    assert retry.status_code == 201
    assert retry.json()["grant_id"] != grant["grant_id"]
    assert len(env.data.repository.grants) == 2


def test_active_workflow_accepts_no_further_requests(env: Flow) -> None:
    workflow, _ = env.active()
    assert env.request(workflow["workflow_id"]).status_code == 409


def test_request_after_workflow_expiry_is_409(env: Flow) -> None:
    workflow = env.create_workflow()
    env.data.advance(timedelta(hours=24, seconds=1))
    assert env.request(workflow["workflow_id"]).status_code == 409
    env.data.login(env.client, env.data.owner)
    view = env.client.get(f"/api/v1/citizen/workflows/{workflow['workflow_id']}")
    assert view.json()["state"] == "EXPIRED"
    assert len(env.data.repository.grants) == 0


def test_request_for_an_operation_the_workflow_was_not_planned_for_is_404(
    env: Flow,
) -> None:
    workflow = env.create_workflow()
    response = env.request(workflow["workflow_id"], operation="issue_attendant_pass")
    assert response.status_code == 404
    assert len(env.data.repository.grants) == 0


def test_request_with_a_purpose_the_policy_does_not_name_is_denied(env: Flow) -> None:
    workflow = env.create_workflow()
    response = env.request(workflow["workflow_id"], purpose="marketing")
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "POLICY_DENIED"
    assert len(env.data.repository.grants) == 0


def test_request_for_a_participant_role_the_policy_rejects_is_subject_mismatch(
    env: Flow,
) -> None:
    workflow = env.create_workflow(
        service_id="demo-attendant", operation="issue_attendant_pass"
    )
    response = env.request(workflow["workflow_id"], operation="issue_attendant_pass")
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "SUBJECT_MISMATCH"
    assert len(env.data.repository.grants) == 0


def test_AUTH_11_approval_after_a_policy_version_change_needs_fresh_approval(
    env: Flow,
) -> None:
    _, grant = env.proposed()
    stored = env.data.repository.grants[UUID(grant["grant_id"])]
    env.data.repository.grants[stored.id] = replace(stored, policy_version="0.9.0")
    response = env.decide(grant["grant_id"], "approve")
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "POLICY_CHANGED"
    assert env.data.repository.grants[stored.id].state == "PROPOSED"


def test_approve_after_the_workflow_expired_is_409_and_leaves_the_grant(
    env: Flow,
) -> None:
    workflow, grant = env.proposed()
    stored = env.data.repository.workflows[UUID(workflow["workflow_id"])]
    env.data.repository.workflows[stored.id] = replace(stored, expires_at=env.data.now)
    assert env.decide(grant["grant_id"], "approve").status_code == 409
    assert env.data.repository.grants[UUID(grant["grant_id"])].state == "PROPOSED"


def test_approve_twice_is_409(env: Flow) -> None:
    _, grant = env.proposed()
    assert env.decide(grant["grant_id"], "approve").status_code == 200
    assert env.decide(grant["grant_id"], "approve").status_code == 409
    assert env.decide(grant["grant_id"], "reject").status_code == 409


def test_responses_and_errors_carry_no_credentials_or_private_values(env: Flow) -> None:
    workflow, grant = env.active()
    text = str(workflow) + str(grant)
    for secret in (env.data.agent_token, env.data.other_agent_token):
        assert secret not in text
    assert set(grant) == {
        "grant_id",
        "subject_ref",
        "agent_ref",
        "workflow_id",
        "service_id",
        "operation",
        "purpose",
        "policy_version",
        "max_executions",
        "status",
        "issued_at",
        "expires_at",
    }
