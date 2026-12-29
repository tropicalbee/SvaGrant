"""AUTH-08 / PRIV-08: run tickets for the agent runner and the practice desk."""

import json
from dataclasses import replace
from datetime import timedelta
from uuid import uuid4

import jwt
import pytest
from test_execution import env as env_execution
from test_invitations import env as env

from svagrant_gateway.execution.intent_routes import HttpIntentInputClient
from svagrant_gateway.registry.errors import ApiError

__all__ = ["env", "env_execution"]

TICKETS = "/api/v1/citizen/run-tickets"
DESK = "/api/v1/citizen/practice-desk"
# What services/agent-runner accepts in a ticket.
RUNNER_CLAIMS = set("iss aud sub jti purpose workflow_id exp iat nbf".split())


def decode(env, token: str, audience: str) -> dict:
    jwks = env.client.get("/.well-known/jwks.json").json()
    key = jwt.PyJWKSet.from_dict(jwks)[jwt.get_unverified_header(token)["kid"]].key
    return jwt.decode(
        token,
        key,
        algorithms=["ES256"],
        audience=audience,
        issuer="svagrant-gateway",
        options={"verify_exp": False, "verify_iat": False},
    )


def ask(env, purpose="book_appointment", workflow=None, *, client=None, headers=None):
    body = {"purpose": purpose}
    if workflow is not None:
        body["workflow_id"] = workflow["workflow_id"]
    return (client or env.client).post(
        TICKETS, json=body, headers=headers or env.owner_headers
    )


def as_other(env, purpose, workflow):
    return ask(
        env, purpose, workflow, client=env.other_client, headers=env.other_headers
    )


def test_AUTH_08_a_ticket_names_its_citizen_for_sixty_seconds(env) -> None:
    response = ask(env)
    assert response.status_code == 201, response.text
    assert response.headers["cache-control"] == "no-store"
    claims = decode(env, response.json()["ticket"], "agent-runner")
    assert claims["sub"] == str(env.data.owner.user_id)
    assert claims["purpose"] == "book_appointment"
    assert claims["exp"] - claims["iat"] == 60
    assert set(claims) <= RUNNER_CLAIMS and "workflow_id" not in claims
    again = decode(env, ask(env).json()["ticket"], "agent-runner")
    assert again["jti"] != claims["jti"]


def test_AUTH_08_a_ticket_says_in_its_header_what_it_is(env) -> None:
    token = ask(env).json()["ticket"]
    assert jwt.get_unverified_header(token)["typ"] == "run-ticket+jwt"


def test_AUTH_08_a_ticket_and_an_authorization_are_never_each_other(env) -> None:
    env.executed()
    authorization = env.data.service.calls[0][1]
    ticket = ask(env).json()["ticket"]
    with pytest.raises(jwt.InvalidAudienceError):
        decode(env, ticket, "demo-hospital")
    with pytest.raises(jwt.InvalidAudienceError):
        decode(env, authorization, "agent-runner")
    claims = decode(env, authorization, "demo-hospital")
    assert "purpose" not in claims and "sub" not in claims
    assert not set(claims) <= RUNNER_CLAIMS
    assert "idempotency_key" not in decode(env, ticket, "agent-runner")


def test_AUTH_08_an_owner_continues_only_their_own_unfinished_visit(env) -> None:
    workflow = env.active_workflow()
    response = ask(env, workflow=workflow)
    assert response.status_code == 201, response.text
    claims = decode(env, response.json()["ticket"], "agent-runner")
    assert claims["workflow_id"] == workflow["workflow_id"]
    assert as_other(env, "book_appointment", workflow).status_code == 404
    unknown = {"workflow_id": str(uuid4())}
    assert ask(env, workflow=unknown).status_code == 404
    assert ask(env, "issue_attendant_pass", workflow).status_code == 404
    finished = env.executed()
    assert ask(env, workflow=finished).status_code == 404


def test_AUTH_08_the_pass_run_is_for_the_person_who_accepted(env) -> None:
    workflow = env.executed()
    _, token = env.approved(workflow)
    assert as_other(env, "issue_attendant_pass", workflow).status_code == 404
    accepted = env.accept(token)
    assert accepted.status_code == 200
    mine = as_other(env, "issue_attendant_pass", workflow)
    assert mine.status_code == 201, mine.text
    claims = decode(env, mine.json()["ticket"], "agent-runner")
    assert claims["sub"] == str(env.data.other.user_id)
    assert claims["workflow_id"] == workflow["workflow_id"]
    assert ask(env, "issue_attendant_pass", workflow).status_code == 404
    third = ask(
        env,
        "issue_attendant_pass",
        workflow,
        client=env.third_client,
        headers=env.third_headers,
    )
    assert third.status_code == 404
    declined = env.other_client.post(
        f"/api/v1/citizen/operations/{accepted.json()['operation_ref']}/decline",
        headers=env.other_headers,
    )
    assert declined.status_code == 200
    assert as_other(env, "issue_attendant_pass", workflow).status_code == 404


def test_AUTH_08_ticket_requests_need_session_csrf_and_a_strict_body(env) -> None:
    body = {"purpose": "book_appointment"}
    agent = env.client.post(TICKETS, json=body, headers=env.data.agent_headers())
    assert agent.status_code == 401
    assert env.anonymous.post(TICKETS, json=body).status_code == 401
    assert env.client.post(TICKETS, json=body).status_code == 403
    for bad in (
        {"purpose": "issue_attendant_pass"},
        {"purpose": "anything"},
        {"purpose": "book_appointment", "sub": str(uuid4())},
    ):
        response = env.client.post(TICKETS, json=bad, headers=env.owner_headers)
        assert response.status_code == 422


class Desk:
    def __init__(self, now):
        self.calls = []
        self.now = now

    def practice_desk(self, service, calendar_ref, now):
        self.calls.append((service.service_id, calendar_ref))
        return {"token": "sgk_" + "d" * 43, "expires_at": self.now}


def test_PRIV_08_only_a_guest_gets_a_practice_desk_and_only_its_calendar(env) -> None:
    desk = Desk(env.data.now)
    env.client.app.state.intent_input_client = desk
    real = env.client.post(DESK, json={}, headers=env.owner_headers)
    assert real.status_code == 404 and desk.calls == []
    users = env.data.auth.repository.users
    account = env.data.owner.wallet_account
    calendar = uuid4()
    users[account] = replace(
        users[account],
        calendar_ref=calendar,
        guest_expires_at=env.data.now + timedelta(hours=1),
    )
    assert env.client.post(DESK, json={}).status_code == 403
    extra = env.client.post(
        DESK, json={"calendar_ref": str(uuid4())}, headers=env.owner_headers
    )
    assert extra.status_code == 422 and desk.calls == []
    made = env.client.post(DESK, json={}, headers=env.owner_headers)
    assert made.status_code == 201, made.text
    assert made.headers["cache-control"] == "no-store"
    assert desk.calls == [("demo-hospital", calendar)]


@pytest.mark.parametrize("bad", [None, "status", "token", "far"])
def test_PRIV_08_the_hospitals_desk_answer_is_checked(env, monkeypatch, bad) -> None:
    service = env.client.app.state.registry.private("demo-hospital")
    monkeypatch.setenv(service.gateway_auth_env, "sgg_" + "a" * 43)
    later = env.data.now + timedelta(hours=9 if bad == "far" else 7)
    token = "sga_" if bad == "token" else "sgk_"
    raw = json.dumps({"token": token + "b" * 43, "expires_at": later.isoformat()})
    sent = []

    class Reply:
        status = 200 if bad == "status" else 201

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return None

        def read(self, size):
            return raw.encode()

    class Network:
        def open(self, request, timeout):
            sent.append(request)
            return Reply()

    monkeypatch.setattr("urllib.request.build_opener", lambda *handlers: Network())
    calendar = uuid4()
    call = HttpIntentInputClient().practice_desk
    if bad is None:
        assert call(service, calendar, env.data.now)["token"].startswith("sgk_")
    else:
        with pytest.raises(ApiError):
            call(service, calendar, env.data.now)
    assert sent[0].full_url == service.trusted_origin + "/staff/practice-sessions"
    assert json.loads(sent[0].data) == {"calendar_ref": str(calendar)}


def test_PRIV_08_a_real_account_has_no_practice_desk_even_with_a_calendar(env) -> None:
    desk = Desk(env.data.now)
    env.client.app.state.intent_input_client = desk
    users = env.data.auth.repository.users
    account = env.data.owner.wallet_account
    users[account] = replace(users[account], calendar_ref=uuid4())
    assert users[account].guest_expires_at is None
    response = env.client.post(DESK, json={}, headers=env.owner_headers)
    assert response.status_code == 404
    assert desk.calls == []
