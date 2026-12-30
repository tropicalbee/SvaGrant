"""AUTH-13/PRIV-04: service-owned intent versions require fresh approval."""

import json
from copy import deepcopy
from dataclasses import replace
from datetime import timedelta
from uuid import uuid4

import jwt
import pytest
from test_execution import env as env

from svagrant_gateway.execution.client import Failure, Success
from svagrant_gateway.execution.intent_routes import HttpIntentInputClient
from svagrant_gateway.registry.errors import ApiError


def sync(flow, workflow, ref, version, *, service="hospital", **extra):
    return flow.client.post(
        "/api/v1/services/intents",
        json={
            "workflow_id": workflow["workflow_id"],
            "operation": "book_appointment",
            "intent_ref": str(ref),
            "intent_version": version,
            **extra,
        },
        headers={"Authorization": "Bearer " + flow.data.auth.tokens[service]},
    )


def test_AUTH_13_changed_intent_needs_fresh_approval(env):
    flow = env
    workflow, consent, _ = flow.prepared(approved=False)
    ref = uuid4()
    assert sync(flow, workflow, ref, 1).status_code == 200
    assert flow.approve(consent.operation_ref).status_code == 200
    old = next(
        g
        for g in flow.data.repository.grants.values()
        if g.grant_type == "OPERATION_AUTHORIZATION"
    )
    assert sync(flow, workflow, ref, 2).status_code == 200
    assert flow.data.repository.grants[old.id].state == "REVOKED"
    assert (
        flow.data.repository.operations[consent.operation_ref].state
        == "AWAITING_OPERATION_APPROVAL"
    )
    response = flow.execute(workflow)
    assert response.json()["error"]["code"] == "GRANT_REQUIRED"
    assert not flow.data.service.calls
    assert flow.approve(consent.operation_ref).status_code == 200
    # SQL may order grants with equal timestamps by random UUID, not insertion.
    grants = flow.data.repository.grants
    flow.data.repository.grants = {
        **{key: value for key, value in grants.items() if key != old.id},
        old.id: grants[old.id],
    }
    assert flow.execute(workflow).status_code == 200
    payload = jwt.decode(
        flow.data.service.calls[0][1], options={"verify_signature": False}
    )
    assert payload["intent_ref"] == str(ref) and payload["intent_version"] == 2
    events = [
        e
        for e in flow.data.repository.audit_events
        if e.event_type == "OPERATION_INTENT_CHANGED"
    ]
    assert len(events) == 2 and events[-1].grant_id == old.id
    assert not hasattr(events[-1], "intent_ref")
    assert not hasattr(events[-1], "intent_version")


def test_AUTH_13_sync_is_idempotent_and_rejects_jumps_and_ref_changes(env):
    flow = env
    workflow = flow.active_workflow()
    ref = uuid4()
    assert sync(flow, workflow, ref, 1).status_code == 200
    count = len(flow.data.repository.audit_events)
    assert sync(flow, workflow, ref, 1).status_code == 200
    assert len(flow.data.repository.audit_events) == count
    assert sync(flow, workflow, ref, 3).status_code == 409
    assert sync(flow, workflow, uuid4(), 2).status_code == 409
    assert (
        sync(flow, workflow, ref, 2, department="TEST_PRIVATE_DEPARTMENT").status_code
        == 422
    )


@pytest.mark.parametrize("state", ["RESERVED", "CONSUMED"])
def test_AUTH_13_intent_change_refused_while_reserved(env, state):
    flow = env
    workflow, _, _ = flow.prepared(approved=False)
    ref = uuid4()
    assert sync(flow, workflow, ref, 1).status_code == 200
    branch = next(iter(flow.data.repository.operations.values()))
    assert flow.approve(branch.id).status_code == 200
    for key, grant in flow.data.repository.grants.items():
        if grant.grant_type == "OPERATION_AUTHORIZATION":
            flow.data.repository.grants[key] = replace(grant, state=state)
    before = deepcopy(flow.data.repository.intents)
    assert sync(flow, workflow, ref, 2).status_code == 409
    assert flow.data.repository.intents == before


def test_AUTH_13_sync_other_service_and_agent_refused(env):
    flow = env
    workflow = flow.active_workflow()
    ref = uuid4()
    assert sync(flow, workflow, ref, 1, service="attendant").status_code == 404
    assert (
        flow.client.post(
            "/api/v1/services/intents",
            json={
                "workflow_id": workflow["workflow_id"],
                "operation": "book_appointment",
                "intent_ref": str(ref),
                "intent_version": 1,
            },
            headers=flow.data.agent_headers(),
        ).status_code
        == 401
    )
    assert not flow.data.repository.intents


def test_AGENT_08_slot_failure_then_new_intent_needs_fresh_approval(env):
    flow = env
    workflow, consent, _ = flow.prepared(approved=False)
    ref = uuid4()
    assert sync(flow, workflow, ref, 1).status_code == 200
    assert flow.approve(consent.operation_ref).status_code == 200
    key = uuid4()
    flow.data.service.result = Failure(status="FAILED", code="SLOT_UNAVAILABLE")
    failed = flow.execute(workflow, key=key)
    assert failed.json()["state"] == "FAILED"
    assert sync(flow, workflow, ref, 2).status_code == 200
    assert flow.execute(workflow).json()["error"]["code"] == "GRANT_REQUIRED"
    assert flow.approve(consent.operation_ref).status_code == 200
    flow.data.service.result = Success(status="SUCCEEDED", service_result_ref=uuid4())
    assert flow.execute(workflow).json()["state"] == "SUCCEEDED"
    assert flow.execute(workflow, key=key).json() == failed.json()


class InputClient:
    def __init__(self, now):
        self.calls = []
        self.token = "sgi_" + "x" * 43
        self.expires = now + timedelta(minutes=15)

    def create(self, service, workflow_id, operation, now):
        self.calls.append((service.service_id, workflow_id, operation))
        return {"input_token": self.token, "expires_at": self.expires}


def test_PRIV_04_intent_input_token_is_citizen_only(env, caplog):
    flow = env
    workflow = flow.active_workflow()
    fake = InputClient(flow.data.now)
    flow.client.app.state.intent_input_client = fake
    path = f"/api/v1/citizen/workflows/{workflow['workflow_id']}/intent-input"
    body = {"operation": "book_appointment"}
    assert (
        flow.client.post(path, json=body, headers=flow.data.agent_headers()).status_code
        == 401
    )
    assert flow.client.post(path, json=body).status_code == 403
    branch = next(iter(flow.data.repository.operations.values()))
    other_branch = replace(
        branch, id=uuid4(), participant_id=uuid4(), subject_ref=flow.data.other.user_id
    )
    flow.data.repository.operations[other_branch.id] = other_branch
    assert (
        flow.other_client.post(
            path, json=body, headers=flow.data.login(flow.other_client, flow.data.other)
        ).status_code
        == 404
    )
    response = flow.client.post(path, json=body, headers=flow.owner_headers)
    assert response.status_code == 200, response.text
    assert response.json()["input_token"] == fake.token
    assert len(fake.calls) == 1
    assert fake.token not in caplog.text
    assert fake.token not in repr([vars(e) for e in flow.data.repository.audit_events])


@pytest.mark.parametrize(
    "bad", [None, "token", "expired", "future", "oversized", "redirect"]
)
def test_PRIV_04_input_client_bounds_and_sanitizes_service_response(
    env, monkeypatch, bad
):
    flow = env
    service = flow.client.app.state.registry.private("demo-hospital")
    credential = "sgg_" + "a" * 43
    monkeypatch.setenv(service.gateway_auth_env, credential)
    calls = []
    data = {
        "input_token": "sgi_" + "b" * 43,
        "expires_at": (flow.data.now + timedelta(minutes=15)).isoformat(),
    }
    if bad == "token":
        data["input_token"] = "TEST_PRIVATE_UPSTREAM_TOKEN"
    if bad == "expired":
        data["expires_at"] = (flow.data.now - timedelta(seconds=1)).isoformat()
    if bad == "future":
        data["expires_at"] = (flow.data.now + timedelta(hours=1)).isoformat()
    raw = json.dumps(data).encode()
    if bad == "oversized":
        raw += b" " * (2049 - len(raw))

    class Reply:
        status = 302 if bad == "redirect" else 200

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return None

        def read(self, size):
            assert size == 2049
            return raw[:size]

    class Network:
        def open(self, request, timeout):
            calls.append(request)
            assert timeout == service.timeout_seconds
            return Reply()

    monkeypatch.setattr("urllib.request.build_opener", lambda *handlers: Network())
    client = HttpIntentInputClient()
    if bad is None:
        result = client.create(service, uuid4(), "book_appointment", flow.data.now)
        assert result["input_token"] == data["input_token"]
    else:
        with pytest.raises(ApiError) as caught:
            client.create(service, uuid4(), "book_appointment", flow.data.now)
        assert caught.value.code == "INTERNAL_ERROR"
        assert "TEST_PRIVATE_" not in str(caught.value)
    assert len(calls) == 1
    assert calls[0].full_url == service.trusted_origin + "/intents/inputs"
    assert calls[0].get_header("Authorization") == "Bearer " + credential
    assert set(json.loads(calls[0].data)) == {"workflow_id", "operation"}


def test_AUTH_13_missing_private_form_fails_releases_and_can_be_retried(env):
    flow = env
    workflow, consent, _ = flow.prepared()
    flow.data.service.result = Failure(
        status="FAILED", code="PRIVATE_REFERENCE_INVALID"
    )
    assert flow.execute(workflow).json()["state"] == "FAILED"
    assert flow.branch_state(workflow["workflow_id"]) == "READY_FOR_EXECUTION"
    assert sync(flow, workflow, uuid4(), 1).status_code == 200
    assert flow.branch_state(workflow["workflow_id"]) == "AWAITING_OPERATION_APPROVAL"
    assert flow.approve(consent.operation_ref).status_code == 200
    flow.data.service.result = Success(status="SUCCEEDED", service_result_ref=uuid4())
    assert flow.execute(workflow).json()["state"] == "SUCCEEDED"
    assert flow.execute(workflow).json()["error"]["code"] == "GRANT_CONSUMED"
    assert len(flow.data.service.calls) == 2
    states = [e.state for e in flow.data.repository.execution_rows.values()]
    assert states.count("SUCCEEDED") == 1
