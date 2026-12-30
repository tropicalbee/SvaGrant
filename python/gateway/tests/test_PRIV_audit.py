"""PRIV-03/07/11: real transitions and subject-only reference audit views."""

import json
from collections import Counter
from contextlib import contextmanager
from copy import deepcopy
from uuid import uuid4

import pytest
from consent_support import MemoryConsentRepository
from delegation_support import MemoryDelegationRepository
from privacy_support import assert_no_markers, marker_values
from test_execution import ExecutionFlow
from test_execution import env as env

KINDS = [
    "WORKFLOW_CREATED",
    "DELEGATION_REQUESTED",
    "DELEGATION_APPROVED",
    "DELEGATION_REJECTED",
    "CONSENT_REQUESTED",
    "CONSENT_APPROVED",
    "CONSENT_REJECTED",
    "POLICY_DENIAL",
    "VERIFICATION_SUCCEEDED",
    "VERIFICATION_FAILED",
    "OPERATION_AUTHORIZED",
    "OPERATION_EXECUTED",
    "GRANT_REVOKED",
    "GRANT_CONSUMED",
]


@pytest.mark.parametrize("marker", marker_values())
def test_PRIV_11_marker_assertion_blocks_fixture_values(marker):
    with pytest.raises(AssertionError):
        assert_no_markers(json.dumps({"value": marker}))


def create(flow: ExecutionFlow) -> dict:
    response = flow.client.post(
        "/api/v1/workflows",
        json={
            "subject_ref": str(flow.data.owner.user_id),
            "service_id": "demo-hospital",
            "operation": "book_appointment",
        },
        headers=flow.data.agent_headers(),
    )
    assert response.status_code == 201
    return response.json()


def delegation(
    flow: ExecutionFlow, workflow: dict, purpose: str = "patient_registration"
):
    return flow.client.post(
        "/api/v1/delegations/request",
        json={
            "workflow_id": workflow["workflow_id"],
            "operation": "book_appointment",
            "purpose": purpose,
        },
        headers=flow.data.agent_headers(),
    )


def action(flow: ExecutionFlow, kind: str):
    if kind == "WORKFLOW_CREATED":
        return lambda: create(flow)
    if kind in {
        "DELEGATION_REQUESTED",
        "POLICY_DENIAL",
        "DELEGATION_APPROVED",
        "DELEGATION_REJECTED",
        "GRANT_REVOKED",
    }:
        workflow = create(flow)
        if kind in {"DELEGATION_REQUESTED", "POLICY_DENIAL"}:
            return lambda: delegation(
                flow,
                workflow,
                "wrong_purpose" if kind == "POLICY_DENIAL" else "patient_registration",
            )
        grant = delegation(flow, workflow).json()["grant_id"]

        def decide(decision):
            return flow.client.post(
                f"/api/v1/citizen/delegations/{grant}/{decision}",
                headers=flow.owner_headers,
            )

        if kind == "GRANT_REVOKED":
            assert decide("approve").status_code == 200
        return lambda: decide(
            {
                "DELEGATION_APPROVED": "approve",
                "DELEGATION_REJECTED": "reject",
                "GRANT_REVOKED": "revoke",
            }[kind]
        )
    if kind == "CONSENT_REQUESTED":
        workflow = flow.active_workflow()
        return lambda: flow.request(workflow["workflow_id"])
    if kind in {"CONSENT_APPROVED", "CONSENT_REJECTED"}:
        _, consent = flow.consent()
        return lambda: flow.decide(
            consent["request_id"],
            decision="APPROVED" if kind == "CONSENT_APPROVED" else "REJECTED",
        )
    if kind in {"VERIFICATION_SUCCEEDED", "VERIFICATION_FAILED"}:
        _, _, claims = flow.prepared(receipt=False)
        claims["result"] = (
            "VERIFIED" if kind == "VERIFICATION_SUCCEEDED" else "REJECTED"
        )
        return lambda: flow.receipt(claims)
    if kind == "OPERATION_AUTHORIZED":
        _, consent, _ = flow.prepared(approved=False)
        return lambda: flow.approve(consent.operation_ref)
    workflow, _, _ = flow.prepared()
    return lambda: flow.execute(workflow)


@pytest.mark.parametrize("kind", KINDS)
def test_PRIV_03_each_transition_records_exactly_one_reference_event(env, kind):
    perform = action(env, kind)
    before = Counter(row.event_type for row in env.data.repository.audit_events)
    result = perform()
    if kind == "POLICY_DENIAL":
        assert result.json()["error"]["code"] == "POLICY_DENIED"
    elif not isinstance(result, dict):
        assert result.status_code in {200, 201}
    rows = env.data.repository.audit_events
    assert Counter(row.event_type for row in rows)[kind] - before[kind] == 1
    row = next(row for row in reversed(rows) if row.event_type == kind)
    assert row.subject_ref == env.data.owner.user_id
    assert row.agent_ref == env.data.agent_id
    assert row.workflow_id in env.data.repository.workflows
    assert env.data.repository.audit_service_ids[row.service_ref] == "demo-hospital"
    assert row.operation_ref in env.data.repository.operations
    if kind.startswith("DELEGATION_") or kind in {
        "GRANT_REVOKED",
        "GRANT_CONSUMED",
        "OPERATION_AUTHORIZED",
        "OPERATION_EXECUTED",
    }:
        grant = env.data.repository.grants[row.grant_id]
        assert grant.workflow_id == row.workflow_id
        assert grant.grant_type == (
            "OPERATION_AUTHORIZATION"
            if kind in {"GRANT_CONSUMED", "OPERATION_AUTHORIZED", "OPERATION_EXECUTED"}
            else "WORKFLOW_DELEGATION"
        )
    if kind.startswith(("CONSENT_", "VERIFICATION_")):
        assert (
            env.data.repository.consents[row.consent_request_id].workflow_id
            == row.workflow_id
        )
        assert (
            env.data.repository.verifications[
                row.verification_request_id
            ].consent_request_id
            == row.consent_request_id
        )
    if kind in {"OPERATION_EXECUTED", "GRANT_CONSUMED"}:
        assert (
            env.data.repository.execution_rows[row.execution_id].grant_id
            == row.grant_id
        )
    expected = {
        "WORKFLOW_CREATED": "CREATED",
        "DELEGATION_REQUESTED": "REQUESTED",
        "DELEGATION_APPROVED": "APPROVED",
        "DELEGATION_REJECTED": "REJECTED",
        "CONSENT_REQUESTED": "REQUESTED",
        "CONSENT_APPROVED": "APPROVED",
        "CONSENT_REJECTED": "REJECTED",
        "POLICY_DENIAL": "DENIED",
        "VERIFICATION_SUCCEEDED": "SUCCEEDED",
        "VERIFICATION_FAILED": "FAILED",
        "OPERATION_AUTHORIZED": "AUTHORIZED",
        "OPERATION_EXECUTED": "EXECUTED",
        "GRANT_REVOKED": "REVOKED",
        "GRANT_CONSUMED": "CONSUMED",
    }
    view = env.client.get("/api/v1/citizen/activity").json()["items"]
    assert (
        next(item for item in view if item["event_type"] == kind)["result"]
        == expected[kind]
    )
    assert_no_markers(
        json.dumps(
            {
                key: str(value)
                for key, value in vars(row).items()
                if key != "_sa_instance_state"
            }
        )
    )


@pytest.mark.parametrize("kind", KINDS)
def test_PRIV_03_rolled_back_transition_has_no_event(env, kind, monkeypatch):
    perform = action(env, kind)
    repository = env.data.repository
    names = (
        "workflows",
        "operations",
        "grants",
        "consents",
        "verifications",
        "events",
        "receipt_rows",
        "execution_rows",
    )
    before = {name: deepcopy(getattr(repository, name)) for name in names}
    count = len(repository.audit_events)
    transaction = repository.transaction

    @contextmanager
    def failing_commit():
        with transaction() as tx:
            yield tx
            if any(row.event_type == kind for row in repository.audit_events[count:]):
                raise RuntimeError("TEST_PRIVATE_commit_failure")

    monkeypatch.setattr(repository, "transaction", failing_commit)
    if kind == "POLICY_DENIAL":
        assert perform().json()["error"]["code"] == "POLICY_DENIED"
    else:
        with pytest.raises(RuntimeError, match="TEST_PRIVATE_commit_failure"):
            perform()
    assert len(repository.audit_events) == count
    # Execute reserves in an earlier committed transaction. Its result rollback
    # must preserve that reservation, rather than claim it was never dispatched.
    if kind not in {"OPERATION_EXECUTED", "GRANT_CONSUMED"}:
        assert all(getattr(repository, name) == value for name, value in before.items())
    else:
        assert all(
            row.state == "AUTHORIZED" for row in repository.execution_rows.values()
        )
        assert any(grant.state == "RESERVED" for grant in repository.grants.values())


def test_PRIV_03_denial_rolls_back_business_and_commits_one_event(env):
    workflow = create(env)
    before = deepcopy((env.data.repository.workflows, env.data.repository.operations))
    response = delegation(env, workflow, "wrong_purpose")
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "POLICY_DENIED"
    assert not env.data.repository.grants
    assert (env.data.repository.workflows, env.data.repository.operations) == before
    assert (
        sum(
            row.event_type == "POLICY_DENIAL"
            for row in env.data.repository.audit_events
        )
        == 1
    )


def test_PRIV_03_failed_denial_audit_write_leaves_one_fixed_log_line(
    env, monkeypatch, caplog
):
    workflow = create(env)
    expected = delegation(env, workflow, "wrong_purpose")
    assert expected.status_code == 403
    repository = env.data.repository
    count = len(repository.audit_events)
    transaction = repository.transaction

    @contextmanager
    def failing_commit():
        with transaction() as tx:
            yield tx
            if any(
                row.event_type == "POLICY_DENIAL"
                for row in repository.audit_events[count:]
            ):
                raise RuntimeError("TEST_PRIVATE_commit_failure")

    monkeypatch.setattr(repository, "transaction", failing_commit)
    caplog.clear()
    with caplog.at_level("DEBUG"):
        response = delegation(env, workflow, "wrong_purpose")
    assert len(repository.audit_events) == count
    assert response.status_code == expected.status_code
    assert response.json() == expected.json()
    errors = [record for record in caplog.records if record.levelname == "ERROR"]
    assert [(record.getMessage(), record.event_type) for record in errors] == [
        ("audit write failed", "POLICY_DENIAL")
    ]
    assert errors[0].exc_info is None
    assert_no_markers(caplog.text)


def test_PRIV_07_owner_activity_is_ordered_paginated_and_private(env, caplog):
    caplog.set_level("DEBUG")
    env.data.verifier.nonce = "TEST_PRIVATE_nonce_" + "n" * 32
    workflow, consent, claims = env.prepared()
    assert env.execute(workflow).status_code == 200
    response = env.client.get("/api/v1/citizen/activity?limit=2")
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    items = response.json()["items"]
    cursor = response.json()["next_cursor"]
    assert cursor
    while cursor:
        page = env.client.get(
            "/api/v1/citizen/activity", params={"limit": 2, "cursor": cursor}
        )
        assert page.status_code == 200
        items.extend(page.json()["items"])
        cursor = page.json()["next_cursor"]
    assert len(items) == 9
    assert [row["occurred_at"] for row in items] == sorted(
        [row["occurred_at"] for row in items], reverse=True
    )
    for item in items:
        assert set(item) == {
            "event_type",
            "occurred_at",
            "workflow_id",
            "service_id",
            "claim_categories",
            "result",
            "demonstration",
        }
        assert item["demonstration"] is False
        assert item["workflow_id"] == workflow["workflow_id"]
        if item["event_type"].startswith(("CONSENT_", "VERIFICATION_")):
            assert item["claim_categories"] == ["date_of_birth", "full_name"]
        else:
            assert item["claim_categories"] == []
    assert {item["result"] for item in items} == {
        "CREATED",
        "REQUESTED",
        "APPROVED",
        "SUCCEEDED",
        "AUTHORIZED",
        "EXECUTED",
        "CONSUMED",
    }
    assert env.other_client.get("/api/v1/citizen/activity").json()["items"] == []
    foreign = env.other_client.get(
        "/api/v1/citizen/activity", params={"cursor": response.json()["next_cursor"]}
    )
    assert foreign.status_code == 422
    serialized = json.dumps(items)
    for value in (
        claims["service_subject_ref"],
        str(consent.verifier_challenge_ref),
        env.data.verifier.nonce,
    ):
        assert value not in serialized
    assert_no_markers(serialized)
    assert_no_markers(caplog.text)
    assert "service_subject_ref" not in serialized
    for marker in marker_values():
        error = env.client.post(
            "/api/v1/workflows",
            json={"full_name": marker},
            headers=env.data.agent_headers(),
        )
        assert error.status_code == 422
        assert_no_markers(error.text)
    assert_no_markers(caplog.text)


@pytest.mark.parametrize("context", ["agent", "hospital", "wallet", "none"])
def test_PRIV_07_activity_rejects_other_auth_contexts(env, context):
    env.client.cookies.clear()
    headers = (
        {}
        if context == "none"
        else {"Authorization": "Bearer " + env.data.auth.tokens[context]}
    )
    assert (
        env.client.get("/api/v1/citizen/activity", headers=headers).status_code == 401
    )


@pytest.mark.parametrize(
    "repository_type", [MemoryDelegationRepository, MemoryConsentRepository]
)
def test_PRIV_03_memory_adapters_keep_audit_in_their_transaction(repository_type):
    from svagrant_gateway.audit import EventType, References

    repository = repository_type()
    with pytest.raises(RuntimeError):
        with repository.transaction() as tx:
            tx.audit(
                EventType.WORKFLOW_CREATED,
                References(subject_ref=uuid4(), service_id="demo-hospital"),
            )
            raise RuntimeError("rollback")
    assert repository.audit_events == []
    assert repository.audit_service_ids == {}
