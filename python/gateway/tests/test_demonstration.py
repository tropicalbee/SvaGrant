"""Demonstration workflows: real routes and refusals, and nothing is ever booked."""

import json
from dataclasses import replace
from datetime import timedelta
from uuid import UUID, uuid4

import jwt
import pytest
from test_invitations import ATTENDANT, InviteFlow
from test_invitations import env as env
from test_trace import MemoryCalls, markers

from svagrant_gateway.audit import EventType

__all__ = ["env"]

TICKETS = "/api/v1/citizen/run-tickets"
HOSPITAL = {"service_id": "demo-hospital", "operation": "book_appointment"}


def practice(env: InviteFlow, hours: int = 1) -> None:
    """Make the owner a practice copy, in both memory repositories."""
    end = env.data.now + timedelta(hours=hours)
    env.repo.guest_ends[env.data.owner.user_id] = end
    users = env.data.auth.repository.users
    account = env.data.owner.wallet_account
    users[account] = replace(users[account], calendar_ref=uuid4(), guest_expires_at=end)


def create(env: InviteFlow, **changes):
    return env.client.post(
        "/api/v1/workflows",
        json={
            "subject_ref": str(env.data.owner.user_id),
            **HOSPITAL,
            "demonstration": True,
            **changes,
        },
        headers=env.data.agent_headers(),
    )


def ask_permission(env: InviteFlow, workflow: dict) -> str:
    response = env.client.post(
        "/api/v1/delegations/request",
        json={
            "workflow_id": workflow["workflow_id"],
            "operation": "book_appointment",
            "purpose": "patient_registration",
        },
        headers=env.data.agent_headers(),
    )
    assert response.status_code == 201, response.text
    return response.json()["grant_id"]


def started(env: InviteFlow) -> tuple[dict, str]:
    practice(env)
    response = create(env)
    assert response.status_code == 201, response.text
    workflow = response.json()
    return workflow, ask_permission(env, workflow)


def permission(env: InviteFlow, grant_id: str, action: str):
    response = env.client.post(
        f"/api/v1/citizen/delegations/{grant_id}/{action}", headers=env.owner_headers
    )
    assert response.status_code == 200, response.text
    return response


def view(env: InviteFlow, workflow: dict) -> dict:
    return env.client.get(f"/api/v1/citizen/workflows/{workflow['workflow_id']}").json()


def trace(env: InviteFlow, workflow: dict) -> dict:
    response = env.client.get(
        f"/api/v1/citizen/workflows/{workflow['workflow_id']}/trace"
    )
    assert response.status_code == 200, response.text
    return response.json()


def checked(env: InviteFlow, result: str = "VERIFIED"):
    """A demonstration up to the hospital's receipt, through the real routes."""
    workflow, grant = started(env)
    permission(env, grant, "approve")
    consent = env.request(workflow["workflow_id"])
    assert consent.status_code == 201, consent.text
    request_id = consent.json()["request_id"]
    assert env.decide(request_id).status_code == 200
    stored = env.stored(request_id)
    verification = next(
        item
        for item in env.repo.verifications.values()
        if item.consent_request_id == stored.id
    )
    now = int(env.data.now.timestamp())
    received = env.receipt(
        {
            "iss": "demo-hospital",
            "aud": "svagrant-gateway",
            "jti": str(uuid4()),
            "iat": now,
            "exp": now + 300,
            "workflow_id": workflow["workflow_id"],
            "consent_request_id": request_id,
            "verification_request_id": str(verification.id),
            "challenge_ref": str(stored.verifier_challenge_ref),
            "operation": "book_appointment",
            "service_subject_ref": str(uuid4()),
            "policy_version": "1.0.0",
            "verification_method": "sd_jwt_demo",
            "assurance_level": "credential_demo",
            "result": result,
        }
    )
    assert received.status_code == 200, received.text
    return workflow, stored


def test_a_demonstration_is_marked_for_its_owner_and_ends_in_15_minutes(env) -> None:
    workflow, grant = started(env)
    record = env.repo.workflows[UUID(workflow["workflow_id"])]
    assert record.demonstration is True
    assert record.expires_at - record.created_at == timedelta(minutes=15)
    assert view(env, workflow)["demonstration"] is True
    assert trace(env, workflow)["workflow_id"] == workflow["workflow_id"]
    items = env.client.get("/api/v1/citizen/activity").json()["items"]
    marks = [
        item["demonstration"]
        for item in items
        if item["workflow_id"] == workflow["workflow_id"]
    ]
    assert marks and all(mark is True for mark in marks)
    # The agent's own view carries no such field.
    agent = env.client.get(
        f"/api/v1/workflows/{workflow['workflow_id']}",
        headers=env.data.agent_headers(),
    )
    assert "demonstration" not in agent.json()
    env.data.advance(timedelta(minutes=15))
    late = env.client.post(
        f"/api/v1/citizen/delegations/{grant}/approve", headers=env.owner_headers
    )
    assert late.status_code != 200
    assert env.request(workflow["workflow_id"]).status_code != 201


def test_the_visit_list_leaves_demonstrations_out(env) -> None:
    normal = env.active_workflow()
    workflow, _ = started(env)
    items = env.client.get("/api/v1/citizen/workflows").json()["items"]
    assert [item["workflow_id"] for item in items] == [normal["workflow_id"]]
    assert "demonstration" not in items[0]
    assert "demonstration" not in view(env, normal)


def test_only_a_practice_copy_that_has_not_ended_gets_one(env) -> None:
    real = create(env)
    assert real.status_code == 404
    assert real.json()["error"]["code"] == "NOT_FOUND"
    practice(env, hours=0)
    assert create(env).status_code == 404
    assert env.repo.workflows == {}


@pytest.mark.parametrize("value", ["yes", 1, None])
def test_the_mark_is_a_boolean_and_no_other_field_is_taken(env, value) -> None:
    practice(env)
    assert create(env, demonstration=value).status_code == 422
    assert create(env, refuse=True).status_code == 422
    assert env.repo.workflows == {}


def test_asking_for_more_than_the_policy_names_is_refused(env) -> None:
    env.client.app.state.call_repository = MemoryCalls()
    workflow, _ = started(env)
    response = env.request(
        workflow["workflow_id"],
        requested_claims=["full_name", "date_of_birth", "residential_address"],
    )
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "VALIDATION_ERROR"
    assert env.repo.consents == {}
    recorded = trace(env, workflow)
    call = recorded["calls"][-1]
    assert call["route"] == "POST /api/v1/consents/request"
    assert (call["status"], call["code"]) == (422, "VALIDATION_ERROR")
    assert call["sent"]["requested_claims"]
    text = json.dumps(recorded)
    private = [*markers(), "TEST_NONCE", "Bearer"]
    assert not any(word in text for word in private)


def test_after_the_permission_is_taken_back_the_agent_cannot_go_on(env) -> None:
    workflow, grant = started(env)
    permission(env, grant, "approve")
    permission(env, grant, "revoke")
    response = env.request(workflow["workflow_id"])
    assert response.status_code == 403
    assert response.json()["error"]["code"] in {"GRANT_REQUIRED", "GRANT_REVOKED"}
    assert env.repo.consents == {}


def test_a_refused_check_reads_failed_and_is_on_record(env) -> None:
    workflow, _ = checked(env, "REJECTED")
    assert view(env, workflow)["operations"][0]["state"] == "FAILED"
    assert EventType.VERIFICATION_FAILED in [
        row.event_type for row in env.repo.audit_events
    ]


def test_the_last_yes_is_refused_and_nothing_is_booked(env) -> None:
    workflow, stored = checked(env)
    response = env.approve(stored.operation_ref)
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "POLICY_DENIED"
    assert env.execute(workflow).status_code == 403
    assert env.data.service.calls == []
    assert not any(
        grant.grant_type == "OPERATION_AUTHORIZATION"
        for grant in env.repo.grants.values()
    )


def test_a_booking_is_refused_even_with_a_complete_approval(env) -> None:
    workflow, _, _ = env.prepared()
    ref = UUID(workflow["workflow_id"])
    env.repo.workflows[ref] = replace(env.repo.workflows[ref], demonstration=True)
    response = env.execute(workflow)
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "POLICY_DENIED"
    assert env.data.service.calls == []


def test_nobody_can_be_invited_to_a_demonstration(env) -> None:
    workflow = env.executed()
    ref = UUID(workflow["workflow_id"])
    env.repo.workflows[ref] = replace(env.repo.workflows[ref], demonstration=True)
    by_agent = env.invite(workflow)
    by_owner = env.client.post(
        f"/api/v1/citizen/workflows/{workflow['workflow_id']}/invitations",
        json=ATTENDANT,
        headers=env.owner_headers,
    )
    for response in (by_agent, by_owner):
        assert response.status_code == 403, response.text
        assert response.json()["error"]["code"] == "POLICY_DENIED"
    assert env.repo.invitations == {}


def ticket(env: InviteFlow, **body):
    return env.client.post(
        TICKETS,
        json={"purpose": "demonstration", **body},
        headers=env.owner_headers,
    )


def test_a_practice_copy_gets_a_demonstration_ticket(env) -> None:
    practice(env)
    response = ticket(env)
    assert response.status_code == 201, response.text
    claims = jwt.decode(response.json()["ticket"], options={"verify_signature": False})
    assert claims["purpose"] == "demonstration"
    assert claims["sub"] == str(env.data.owner.user_id)
    assert claims["exp"] - claims["iat"] == 60
    assert "workflow_id" not in claims


def test_no_demonstration_ticket_for_a_real_account_or_with_a_workflow(env) -> None:
    real = ticket(env)
    assert real.status_code == 404
    workflow, _ = started(env)
    named = ticket(env, workflow_id=workflow["workflow_id"])
    assert named.status_code == 422
    for purpose in ("book_appointment", "issue_attendant_pass"):
        response = ticket(env, purpose=purpose, workflow_id=workflow["workflow_id"])
        assert response.status_code == 404
    assert ticket(env, subject_ref=str(env.data.other.user_id)).status_code == 422
