"""AUTH-01: an ended practice copy is refused to the wallet and to its agent."""

from dataclasses import replace
from datetime import timedelta
from uuid import uuid4

import pytest
from test_execution import ExecutionFlow
from test_execution import env as env


def end_guest(env: ExecutionFlow) -> None:
    users = env.data.auth.repository.users
    account = env.data.owner.wallet_account
    users[account] = replace(users[account], guest_expires_at=env.data.now)
    env.data.repository.guest_ends[env.data.owner.user_id] = env.data.now


def code(response) -> str:
    return response.json()["error"]["code"]


def test_AUTH_01_an_ended_guest_cannot_answer_in_the_wallet(env) -> None:
    _, consent = env.consent()
    end_guest(env)
    decided = env.decide(consent["request_id"])
    assert (decided.status_code, code(decided)) == (403, "SUBJECT_MISMATCH")
    assert env.data.verifier.calls == []
    pending = env.client.get(
        "/api/v1/wallet/consents/pending",
        params={"account_ref": str(env.data.owner.wallet_account)},
        headers=env.data.wallet_headers,
    )
    assert pending.status_code == 404


AGENT_CALLS = {
    "delegation": (
        "/api/v1/delegations/request",
        {"operation": "book_appointment", "purpose": "patient_registration"},
    ),
    "consent": ("/api/v1/consents/request", {"operation": "book_appointment"}),
    "approval": (
        "/api/v1/operations/request-authorization",
        {"operation": "book_appointment"},
    ),
    "execution": ("/api/v1/operations/execute", {"operation": "book_appointment"}),
}


@pytest.mark.parametrize("name", AGENT_CALLS)
def test_AUTH_01_the_agent_cannot_act_for_an_ended_guest(env, name) -> None:
    workflow, _, _ = env.prepared(approved=name == "execution")
    end_guest(env)
    path, body = AGENT_CALLS[name]
    response = env.client.post(
        path,
        json={"workflow_id": workflow["workflow_id"], **body},
        headers=env.data.agent_headers(),
    )
    assert (response.status_code, code(response)) == (403, "GRANT_REQUIRED")
    assert env.data.service.calls == []


def test_AUTH_01_the_agent_gets_no_form_link_or_invitation_for_an_ended_guest(
    env,
) -> None:
    workflow, _, _ = env.prepared()
    end_guest(env)
    link = env.client.get(
        f"/api/v1/workflows/{workflow['workflow_id']}/private-input-link",
        params={"operation": "book_appointment"},
        headers=env.data.agent_headers(keyed=False),
    )
    assert (link.status_code, code(link)) == (403, "GRANT_REQUIRED")
    invited = env.client.post(
        f"/api/v1/workflows/{workflow['workflow_id']}/invitations",
        json={"service_id": "demo-attendant", "operation": "issue_attendant_pass"},
        headers=env.data.agent_headers(),
    )
    assert (invited.status_code, code(invited)) == (403, "GRANT_REQUIRED")


def test_AUTH_01_no_workflow_is_made_for_an_ended_guest(env) -> None:
    end_guest(env)
    response = env.client.post(
        "/api/v1/workflows",
        json={
            "subject_ref": str(env.data.owner.user_id),
            "service_id": "demo-hospital",
            "operation": "book_appointment",
        },
        headers=env.data.agent_headers(key=uuid4()),
    )
    assert response.status_code == 404
    assert env.data.repository.workflows == {}


def test_AUTH_01_a_live_guest_is_not_refused(env) -> None:
    env.data.repository.guest_ends[env.data.owner.user_id] = env.data.now + timedelta(
        hours=1
    )
    workflow, _, _ = env.prepared()
    assert env.execute(workflow).status_code == 200
