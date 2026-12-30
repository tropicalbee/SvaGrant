"""CONS-05/AUTH-10: real citizen sessions require fresh reauth for approvals."""

from dataclasses import replace
from datetime import timedelta

import pytest
from test_invitations import env as env
from test_workflow_cancel import stores

from svagrant_gateway.auth.principals import COOKIE, digest


def test_REAUTH_06_CONS_05_plain_assertion_logs_in_and_reads_without_approval(env):
    workflow = env.client.post(
        "/api/v1/workflows",
        json={
            "subject_ref": str(env.data.owner.user_id),
            "service_id": "demo-hospital",
            "operation": "book_appointment",
        },
        headers=env.data.agent_headers(),
    ).json()
    grant = env.client.post(
        "/api/v1/delegations/request",
        json={
            "workflow_id": workflow["workflow_id"],
            "operation": "book_appointment",
            "purpose": "patient_registration",
        },
        headers=env.data.agent_headers(),
    ).json()
    # The wallet omits auth_time when reauthentication has expired.
    login = env.client.post(
        "/api/v1/citizen-sessions", json={"assertion": env.data.auth.assertion()}
    )
    assert login.status_code == 201
    session = env.data.auth.repository.sessions[digest(env.client.cookies.get(COOKIE))]
    assert session.reauthenticated_at is None
    path = f"/api/v1/citizen/delegations/{grant['grant_id']}"
    read = env.client.get(path)
    assert read.status_code == 200
    assert read.json()["grant_id"] == grant["grant_id"]
    before = stores(env)
    denied = env.client.post(
        path + "/approve", headers={"X-CSRF-Token": login.json()["csrf_token"]}
    )
    assert denied.status_code == 403
    assert denied.json()["error"]["code"] == "REAUTH_REQUIRED"
    assert stores(env) == before


@pytest.mark.parametrize("case", ["expired", "future"])
def test_REAUTH_05_CONS_05_assertion_times_use_the_authentication_clock(env, case):
    data = env.data.auth
    issued = int(data.now.timestamp())
    if case == "expired":
        token = data.assertion(iat=issued, exp=issued + 60)
        data.now += timedelta(seconds=61)
    else:
        # Past the 5 seconds allowed for the wallet's clock (ISSUE-064).
        token = data.assertion(iat=issued + 7, exp=issued + 61)
    before = dict(data.repository.sessions)
    response = env.client.post("/api/v1/citizen-sessions", json={"assertion": token})
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "UNAUTHENTICATED"
    assert data.repository.sessions == before


def test_REAUTH_03_CONS_05_migration_stores_nullable_timezone_stamp():
    from test_schema import offline_sql

    from svagrant_gateway.db.models import CitizenSession

    assert "ADD COLUMN reauthenticated_at TIMESTAMP WITH TIME ZONE" in offline_sql()
    column = CitizenSession.__table__.c.reauthenticated_at
    assert column.nullable
    assert column.type.timezone


@pytest.mark.parametrize("action", ["reject", "revoke", "invitation_reject"])
def test_REAUTH_04_CONS_05_nonapproval_decisions_need_no_reauthentication(env, action):
    if action == "invitation_reject":
        invitation = env.invite(env.executed()).json()
        url = f"/api/v1/citizen/invitations/{invitation['invitation_id']}/decision"
        body = {"decision": "REJECTED"}
    else:
        workflow = env.client.post(
            "/api/v1/workflows",
            json={
                "subject_ref": str(env.data.owner.user_id),
                "service_id": "demo-hospital",
                "operation": "book_appointment",
            },
            headers=env.data.agent_headers(),
        ).json()
        grant = env.client.post(
            "/api/v1/delegations/request",
            json={
                "workflow_id": workflow["workflow_id"],
                "operation": "book_appointment",
                "purpose": "patient_registration",
            },
            headers=env.data.agent_headers(),
        ).json()
        if action == "revoke":
            assert (
                env.client.post(
                    f"/api/v1/citizen/delegations/{grant['grant_id']}/approve",
                    headers=env.owner_headers,
                ).status_code
                == 200
            )
        url = f"/api/v1/citizen/delegations/{grant['grant_id']}/{action}"
        body = None
    key = digest(env.client.cookies.get(COOKIE))
    env.data.auth.repository.sessions[key] = replace(
        env.data.auth.repository.sessions[key], reauthenticated_at=None
    )
    response = env.client.post(url, json=body, headers=env.owner_headers)
    assert response.status_code == 200, response.text


@pytest.mark.parametrize("route", ["delegation", "operation", "invitation"])
@pytest.mark.parametrize("age", [None, 301, -1, 0, 300])
def test_REAUTH_01_CONS_05_approval_requires_fresh_stamp_without_writes(
    env, route, age
):
    if route == "delegation":
        workflow = env.client.post(
            "/api/v1/workflows",
            json={
                "subject_ref": str(env.data.owner.user_id),
                "service_id": "demo-hospital",
                "operation": "book_appointment",
            },
            headers=env.data.agent_headers(),
        ).json()
        grant = env.client.post(
            "/api/v1/delegations/request",
            json={
                "workflow_id": workflow["workflow_id"],
                "operation": "book_appointment",
                "purpose": "patient_registration",
            },
            headers=env.data.agent_headers(),
        ).json()
        url = f"/api/v1/citizen/delegations/{grant['grant_id']}/approve"
        body = None
    elif route == "operation":
        _, consent, _ = env.prepared(approved=False)
        url = f"/api/v1/citizen/operations/{consent.operation_ref}/approve"
        body = None
    else:
        invitation = env.invite(env.executed()).json()
        url = f"/api/v1/citizen/invitations/{invitation['invitation_id']}/decision"
        body = {"decision": "APPROVED"}
    key = digest(env.client.cookies.get(COOKIE))
    session = env.data.auth.repository.sessions[key]
    env.data.auth.repository.sessions[key] = replace(
        session,
        reauthenticated_at=(
            None if age is None else env.data.now - timedelta(seconds=age)
        ),
    )
    before = stores(env)
    invitations_before = dict(env.repo.invitations)
    response = env.client.post(url, json=body, headers=env.owner_headers)
    if age is None or age > 300 or age < 0:
        assert response.status_code == 403
        assert response.json()["error"]["code"] == "REAUTH_REQUIRED"
        assert stores(env) == before
        assert env.repo.invitations == invitations_before
    else:
        assert response.status_code == 200, response.text


@pytest.mark.parametrize(
    "value", [True, "123", None, "future", "old", "fresh", "absent"]
)
def test_REAUTH_02_CONS_05_login_validates_signed_auth_time(env, value):
    data = env.data.auth
    issued = int(data.now.timestamp())
    claims = (
        {}
        if value == "absent"
        else {
            "auth_time": {
                "future": issued + 1,
                "old": issued - 301,
                "fresh": issued - 300,
            }.get(value, value)
        }
    )
    response = env.other_client.post(
        "/api/v1/citizen-sessions", json={"assertion": data.assertion(**claims)}
    )
    if value in ("fresh", "absent"):
        assert response.status_code == 201
        session = data.repository.sessions[digest(env.other_client.cookies.get(COOKIE))]
        assert session.reauthenticated_at == (
            None
            if value == "absent"
            else data.now.fromtimestamp(issued - 300, data.now.tzinfo)
        )
    else:
        assert response.status_code == 401
        assert response.json()["error"]["code"] == "UNAUTHENTICATED"
