"""AUTH-05/AUTH-12: real route authorization, reservation and reconciliation."""

from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import timedelta
from threading import Event, Lock
from uuid import uuid4

import jwt
import pytest
from auth_support import keypair
from execution_support import ExecutionFixture
from fastapi.testclient import TestClient
from test_consent import Flow

from svagrant_gateway.execution.client import (
    Failure,
    NotRecorded,
    Success,
    Unknown,
)
from svagrant_gateway.execution.records import Intent
from svagrant_gateway.registry import Registry


class ExecutionFlow(Flow):
    def prepared(self, *, receipt=True, approved=True):
        workflow, consent = self.consent()
        assert self.decide(consent["request_id"]).status_code == 200
        stored = self.stored(consent["request_id"])
        verification = next(
            v
            for v in self.data.repository.verifications.values()
            if v.consent_request_id == stored.id
        )
        claims = {
            "iss": "demo-hospital",
            "aud": "svagrant-gateway",
            "jti": str(uuid4()),
            "iat": int(self.data.now.timestamp()),
            "exp": int(self.data.now.timestamp()) + 300,
            "workflow_id": workflow["workflow_id"],
            "consent_request_id": consent["request_id"],
            "verification_request_id": str(verification.id),
            "challenge_ref": str(stored.verifier_challenge_ref),
            "operation": "book_appointment",
            "service_subject_ref": str(uuid4()),
            "policy_version": "1.0.0",
            "verification_method": "sd_jwt_demo",
            "assurance_level": "credential_demo",
            "result": "VERIFIED",
        }
        if receipt:
            response = self.receipt(claims)
            assert response.status_code == 200, response.text
            if approved:
                response = self.approve(stored.operation_ref)
                assert response.status_code == 200, response.text
        return workflow, stored, claims

    def receipt(self, claims, *, service="hospital", token=None):
        token = token or jwt.encode(
            claims,
            self.data.receipt_key,
            algorithm="ES256",
            headers={"typ": "svagrant-receipt+jwt"},
        )
        return self.client.post(
            "/api/v1/verifications/receipt",
            json={"receipt": token},
            headers={"Authorization": "Bearer " + self.data.auth.tokens[service]},
        )

    def approve(self, ref, *, client=None, headers=None):
        return (client or self.client).post(
            f"/api/v1/citizen/operations/{ref}/approve",
            headers=headers or self.owner_headers,
        )

    def execute(self, workflow, *, key=None, **changes):
        return self.client.post(
            "/api/v1/operations/execute",
            json={
                "workflow_id": workflow["workflow_id"],
                "operation": "book_appointment",
                **changes,
            },
            headers=self.data.agent_headers(key=key),
        )


@pytest.fixture
def env():
    data = ExecutionFixture()
    data.receipt_key, public = keypair()
    with TestClient(data.app(), base_url="https://gateway.test") as client:
        flow = ExecutionFlow(data, client)
        state = client.app.state
        from svagrant_gateway.registry import Registry
        from svagrant_gateway.registry.models import ReceiptPublicJwk

        records = [
            state.registry.private(s.service_id) for s in state.registry.public_list()
        ]
        # A real independent key for each service.
        state.registry = Registry(
            {
                r.service_id: r.model_copy(
                    update={
                        "receipt_public_jwk": ReceiptPublicJwk(
                            **(
                                public
                                if r.service_id == "demo-hospital"
                                else keypair()[1]
                            )
                        )
                    }
                )
                for r in records
            }
        )
        yield flow
        flow.close()


def test_AUTH_05_single_use_and_idempotent_replay(env):
    workflow, consent, claims = env.prepared()
    key = uuid4()
    result = env.execute(workflow, key=key)
    assert result.status_code == 200, result.text
    assert result.json()["state"] == "SUCCEEDED"
    assert env.execute(workflow, key=key).json() == result.json()
    assert env.execute(workflow).json()["error"]["code"] == "GRANT_CONSUMED"
    assert len(env.data.service.calls) == 1
    assert env.branch_state(workflow["workflow_id"]) == "COMPLETED"
    assert env.workflow_state(workflow["workflow_id"]) == "COMPLETED"
    assert set(result.json()) == {
        "execution_id",
        "workflow_id",
        "operation",
        "state",
        "updated_at",
    }
    assert env.execute(workflow, key=key, operation="other").status_code == 409


def test_AUTH_05_authorization_matches_public_jwks_and_stays_private(env):
    workflow, consent, claims = env.prepared()
    result = env.execute(workflow)
    token = env.data.service.calls[0][1]
    jwks = env.client.get("/.well-known/jwks.json").json()
    assert len(jwks["keys"]) == 1 and "d" not in jwks["keys"][0]
    payload = jwt.decode(
        token,
        jwt.PyJWKSet.from_dict(jwks)[jwt.get_unverified_header(token)["kid"]].key,
        algorithms=["ES256"],
        audience="demo-hospital",
        issuer="svagrant-gateway",
        options={"verify_exp": False, "verify_iat": False},
    )
    assert 0 < payload["exp"] - payload["iat"] <= 60
    assert payload["jti"] == result.json()["execution_id"]
    assert payload["receipt_ref"] == claims["jti"]
    assert payload["service_subject_ref"] == claims["service_subject_ref"]
    assert payload["intent_ref"] is None and payload["intent_version"] is None
    assert set(payload) == {
        "iss",
        "aud",
        "jti",
        "iat",
        "exp",
        "idempotency_key",
        "workflow_id",
        "operation",
        "receipt_ref",
        "service_subject_ref",
        "intent_ref",
        "intent_version",
    }
    assert token not in result.text and claims["service_subject_ref"] not in result.text


@pytest.mark.parametrize("result", ["success", "failure", "unknown"])
def test_AUTH_12_unknown_requires_reconciliation(env, result):
    workflow, consent, claims = env.prepared()
    env.data.service.result = TimeoutError("TEST_PRIVATE_timeout")
    response = env.execute(workflow)
    assert response.json()["state"] == "UNKNOWN"
    assert env.branch_state(workflow["workflow_id"]) == "EXECUTING"
    assert env.execute(workflow).json()["error"]["code"] == "EXECUTION_UNKNOWN"
    env.data.service.status_result = {
        "success": Success(status="SUCCEEDED", service_result_ref=uuid4()),
        "failure": Failure(status="FAILED", code="SLOT_UNAVAILABLE"),
        "unknown": Unknown(),
    }[result]
    execution_id = response.json()["execution_id"]
    reconciled = env.client.post(
        f"/api/v1/operations/{execution_id}/reconcile", headers=env.data.agent_headers()
    )
    assert (
        reconciled.json()["state"]
        == {"success": "SUCCEEDED", "failure": "FAILED", "unknown": "UNKNOWN"}[result]
    )
    assert (
        env.branch_state(workflow["workflow_id"])
        == {
            "success": "COMPLETED",
            "failure": "READY_FOR_EXECUTION",
            "unknown": "EXECUTING",
        }[result]
    )
    if result == "failure":
        env.data.service.result = Success(
            status="SUCCEEDED", service_result_ref=uuid4()
        )
        assert env.execute(workflow).json()["state"] == "SUCCEEDED"
    assert "TEST_PRIVATE_" not in reconciled.text


def test_AUTH_12_two_concurrent_keys_only_one_dispatch(env):
    workflow, consent, claims = env.prepared()
    entered, release = Event(), Event()

    def pause():
        entered.set()
        assert release.wait(10)

    env.data.service.on_execute = pause
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(env.execute, workflow)
        assert entered.wait(10)
        try:
            second = pool.submit(env.execute, workflow).result(timeout=10)
            assert second.status_code == 409
            assert second.json()["error"]["code"] == "CONFLICT"
        finally:
            release.set()
        assert first.result(timeout=10).json()["state"] == "SUCCEEDED"
    assert len(env.data.service.calls) == 1
    assert len(env.data.repository.execution_rows) == 1


def test_AUTH_12_transaction_lock_serializes_competing_grant_reads(env):
    workflow, consent, claims = env.prepared()
    repository = env.data.repository
    grant_id = next(
        g.id
        for g in repository.grants.values()
        if g.operation_ref == consent.operation_ref
        and g.grant_type == "OPERATION_AUTHORIZATION"
    )
    first_read, second_attempt, second_read, release = (
        Event(),
        Event(),
        Event(),
        Event(),
    )
    observed = Lock()
    attempts = reads = 0

    def attempting():
        nonlocal attempts
        with observed:
            attempts += 1
            if attempts == 2:
                second_attempt.set()

    def reading(grant):
        nonlocal reads
        if grant is None or grant.id != grant_id:
            return
        with observed:
            reads += 1
            current = reads
        if current == 1:
            assert grant.state == "ACTIVE"
            first_read.set()
            assert release.wait(10)
        elif current == 2:
            second_read.set()

    repository.on_transaction_attempt = attempting
    repository.on_grant_read = reading
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(env.execute, workflow)
        assert first_read.wait(10)
        second = pool.submit(env.execute, workflow)
        try:
            assert second_attempt.wait(10)
            # A competing transaction has started. With the lock it cannot read
            # the grant while the first transaction holds its ACTIVE snapshot.
            assert not second_read.wait(0.2)
        finally:
            release.set()
        results = [first.result(timeout=10), second.result(timeout=10)]
    repository.on_transaction_attempt = repository.on_grant_read = None
    assert sorted(result.status_code for result in results) == [200, 409]
    assert len(env.data.service.calls) == 1
    assert len(repository.execution_rows) == 1


@pytest.mark.parametrize(
    "field", ["workflow_id", "consent_request_id", "challenge_ref", "operation"]
)
def test_AUTH_05_receipt_binding_mismatch_changes_nothing(env, field):
    workflow, consent, claims = env.prepared(receipt=False)
    claims[field] = "other" if field == "operation" else str(uuid4())
    response = env.receipt(claims)
    assert response.json()["error"]["code"] == "VERIFIER_MISMATCH"
    assert env.data.repository.receipt_rows == {}
    assert env.branch_state(workflow["workflow_id"]) == "AWAITING_VERIFICATION"


def test_AUTH_05_receipt_replay_and_second_receipt_conflict(env):
    workflow, consent, claims = env.prepared(approved=False)
    assert env.receipt(claims).status_code == 409
    claims["jti"] = str(uuid4())
    assert env.receipt(claims).status_code == 409
    assert len(env.data.repository.receipt_rows) == 1


def test_AUTH_05_cross_service_signature_rejected(env):
    workflow, consent, claims = env.prepared(receipt=False)
    assert (
        env.receipt(claims, service="attendant").json()["error"]["code"]
        == "INVALID_SIGNATURE"
    )
    assert not env.data.repository.receipt_rows


@pytest.mark.parametrize("mode", ["approval", "receipt_expired", "delegation_revoked"])
def test_AUTH_05_missing_authority_never_calls_service(env, mode):
    workflow, consent, claims = env.prepared(approved=mode != "approval")
    if mode == "receipt_expired":
        env.data.advance(timedelta(seconds=301))
    if mode == "delegation_revoked":
        grant = next(
            g
            for g in env.data.repository.grants.values()
            if g.grant_type == "WORKFLOW_DELEGATION"
        )
        response = env.client.post(
            f"/api/v1/citizen/delegations/{grant.id}/revoke", headers=env.owner_headers
        )
        assert response.status_code == 200
    response = env.execute(workflow)
    assert (
        response.json()["error"]["code"]
        == {
            "approval": "GRANT_REQUIRED",
            "receipt_expired": "CONSENT_REQUIRED",
            "delegation_revoked": "GRANT_REVOKED",
        }[mode]
    )
    assert not env.data.service.calls


def test_AUTH_12_reserved_operation_cannot_be_revoked(env):
    workflow, consent, claims = env.prepared()
    env.data.service.result = Unknown()
    env.execute(workflow)
    grant = next(
        g
        for g in env.data.repository.grants.values()
        if g.grant_type == "OPERATION_AUTHORIZATION"
    )
    response = env.client.post(
        f"/api/v1/citizen/delegations/{grant.id}/revoke", headers=env.owner_headers
    )
    assert response.status_code == 409
    assert env.data.repository.grants[grant.id].state == "RESERVED"


def test_AUTH_05_approval_subject_and_context_only(env):
    workflow, consent, claims = env.prepared(approved=False)
    other_headers = env.data.login(env.other_client, env.data.other)
    assert (
        env.approve(
            consent.operation_ref, client=env.other_client, headers=other_headers
        ).status_code
        == 404
    )
    assert (
        env.approve(consent.operation_ref, headers=env.data.agent_headers()).status_code
        == 401
    )
    assert env.approve(consent.operation_ref).status_code == 200
    assert env.approve(consent.operation_ref).status_code == 409


def test_AUTH_05_only_requesting_agent_reads_or_reconciles(env):
    workflow, consent, claims = env.prepared()
    result = env.execute(workflow).json()
    path = "/api/v1/operations/" + result["execution_id"]
    assert (
        env.client.get(path, headers=env.data.agent_headers(other=True)).status_code
        == 404
    )
    assert (
        env.client.post(
            path + "/reconcile", headers=env.data.agent_headers(other=True)
        ).status_code
        == 404
    )
    assert (
        env.client.post(
            path + "/reconcile", headers=env.data.agent_headers()
        ).status_code
        == 409
    )


def test_AUTH_05_rejected_receipt_does_not_advance_branch(env):
    workflow, consent, claims = env.prepared(receipt=False)
    claims["result"] = "REJECTED"
    assert env.receipt(claims).json()["status"] == "REJECTED"
    assert env.branch_state(workflow["workflow_id"]) == "AWAITING_VERIFICATION"


@pytest.mark.parametrize(
    "mode", ["request_policy", "active_policy", "subject", "verification", "service"]
)
def test_AUTH_05_receipt_policy_and_subject_bindings(env, mode):
    workflow, consent, claims = env.prepared(receipt=False)
    store = env.data.repository
    verification = next(iter(store.verifications.values()))
    expected = "POLICY_CHANGED"
    if mode == "request_policy":
        claims["policy_version"] = "2.0.0"
    elif mode == "active_policy":
        state = env.client.app.state
        state.registry = Registry(
            {
                s.service_id: state.registry.private(s.service_id).model_copy(
                    update={"policy_version": "2.0.0"}
                    if s.service_id == "demo-hospital"
                    else {}
                )
                for s in state.registry.public_list()
            }
        )
    elif mode == "subject":
        store.verifications[verification.id] = replace(
            verification, subject_ref=uuid4()
        )
        expected = "SUBJECT_MISMATCH"
    elif mode == "service":
        store.verifications[verification.id] = replace(
            verification, service_id="demo-attendant", verifier_id="demo-attendant"
        )
        expected = "VERIFIER_MISMATCH"
    else:
        claims["verification_request_id"] = str(uuid4())
        expected = "VERIFIER_MISMATCH"
    response = env.receipt(claims)
    assert response.json()["error"]["code"] == expected
    assert not store.receipt_rows
    assert store.verifications[verification.id].state == "AWAITING_PRESENTATION"


def test_AUTH_05_same_jti_cannot_satisfy_a_second_request(env):
    first, consent, claims = env.prepared()
    second, second_consent, second_claims = env.prepared(receipt=False)
    second_claims["jti"] = claims["jti"]
    response = env.receipt(second_claims)
    assert response.status_code == 409
    assert len(env.data.repository.receipt_rows) == 1
    assert env.branch_state(second["workflow_id"]) == "AWAITING_VERIFICATION"


def test_AUTH_05_intent_bound_to_citizen_approval(env):
    workflow, consent, claims = env.prepared(approved=False)
    intent = Intent(uuid4(), 1)
    env.data.repository.intents[consent.operation_ref] = intent
    assert env.approve(consent.operation_ref).status_code == 200
    env.data.repository.intents[consent.operation_ref] = replace(intent, version=2)
    denied = env.execute(workflow)
    assert denied.json()["error"]["code"] == "PRIVATE_REFERENCE_INVALID"
    assert env.data.service.calls == []
    env.data.repository.intents[consent.operation_ref] = intent
    assert env.execute(workflow).status_code == 200
    token = env.data.service.calls[0][1]
    payload = jwt.decode(token, options={"verify_signature": False})
    assert payload["intent_ref"] == str(intent.ref) and payload["intent_version"] == 1


def test_AUTH_05_definite_failure_allows_a_new_key(env):
    workflow, consent, claims = env.prepared()
    env.data.service.result = Failure(status="FAILED", code="SLOT_UNAVAILABLE")
    key = uuid4()
    result = env.execute(workflow, key=key)
    assert result.json()["state"] == "FAILED"
    assert env.execute(workflow, key=key).json() == result.json()
    assert len(env.data.service.calls) == 1
    env.data.service.result = Success(status="SUCCEEDED", service_result_ref=uuid4())
    assert env.execute(workflow).json()["state"] == "SUCCEEDED"
    assert len(env.data.service.calls) == 2


def test_AUTH_05_private_markers_never_reach_agent(env):
    workflow, consent, claims = env.prepared()
    env.data.service.result = OSError(
        "TEST_PRIVATE_body TEST_PRIVATE_header TEST_PRIVATE_error"
    )
    result = env.execute(workflow)
    assert result.json()["state"] == "UNKNOWN"
    for response in (
        result,
        env.client.get(
            "/api/v1/operations/" + result.json()["execution_id"],
            headers=env.data.agent_headers(),
        ),
        env.execute(workflow),
    ):
        assert "TEST_PRIVATE_" not in response.text + str(response.headers)
        assert claims["service_subject_ref"] not in response.text
        assert env.data.service.calls[0][1] not in response.text


def test_AUTH_05_approval_requires_csrf_and_execute_requires_uuid_key(env):
    workflow, consent, claims = env.prepared(approved=False)
    assert (
        env.client.post(
            f"/api/v1/citizen/operations/{consent.operation_ref}/approve"
        ).status_code
        == 403
    )
    for key in (None, "TEST_PRIVATE_key"):
        headers = env.data.agent_headers(keyed=False)
        if key:
            headers["Idempotency-Key"] = key
        response = env.client.post(
            "/api/v1/operations/execute",
            json={
                "workflow_id": workflow["workflow_id"],
                "operation": "book_appointment",
            },
            headers=headers,
        )
        assert response.status_code == 422
        assert "TEST_PRIVATE_" not in response.text


@pytest.mark.parametrize("source", ["signer", "client"])
def test_AUTH_05_unexpected_dispatch_error_is_reconcilable(env, source):
    workflow, consent, claims = env.prepared()
    if source == "signer":

        class BrokenSigner:
            def sign(self, *args):
                raise RuntimeError("TEST_PRIVATE_signing_failure")

        env.client.app.state.gateway_signer = BrokenSigner()
    else:
        env.data.service.result = RuntimeError("TEST_PRIVATE_dispatch_failure")
    result = env.execute(workflow)
    assert result.status_code == 200
    assert result.json()["state"] == "UNKNOWN"
    assert "TEST_PRIVATE_" not in result.text
    assert env.branch_state(workflow["workflow_id"]) == "EXECUTING"
    execution = next(iter(env.data.repository.execution_rows.values()))
    assert env.data.repository.grants[execution.grant_id].state == "RESERVED"
    env.data.service.status_result = Success(
        status="SUCCEEDED", service_result_ref=uuid4()
    )
    settled = env.client.post(
        f"/api/v1/operations/{execution.id}/reconcile", headers=env.data.agent_headers()
    )
    assert settled.json()["state"] == "SUCCEEDED"
    assert env.branch_state(workflow["workflow_id"]) == "COMPLETED"


def test_AUTH_05_approval_without_policy_fails_closed(env):
    workflow, consent, claims = env.prepared(approved=False)
    env.client.app.state.policies = {}
    response = env.approve(consent.operation_ref)
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "CONFLICT"
    assert env.branch_state(workflow["workflow_id"]) == "AWAITING_OPERATION_APPROVAL"


@pytest.mark.parametrize("state", ["AUTHORIZED", "IN_PROGRESS"])
def test_AUTH_05_stale_reservation_reconciles_after_authorization_lifetime(env, state):
    workflow, consent, claims = env.prepared()
    env.data.service.result = Unknown()
    assert env.execute(workflow).json()["state"] == "UNKNOWN"
    execution = next(iter(env.data.repository.execution_rows.values()))
    env.data.repository.execution_rows[execution.id] = replace(execution, state=state)
    path = f"/api/v1/operations/{execution.id}/reconcile"
    env.data.auth.now += timedelta(seconds=60)
    assert env.client.post(path, headers=env.data.agent_headers()).status_code == 409
    env.data.auth.now += timedelta(seconds=1)
    env.data.service.status_result = Failure(status="FAILED", code="SLOT_UNAVAILABLE")
    recovered = env.client.post(path, headers=env.data.agent_headers())
    assert recovered.status_code == 200
    assert recovered.json()["state"] == "FAILED"
    assert env.branch_state(workflow["workflow_id"]) == "READY_FOR_EXECUTION"
    assert env.data.repository.grants[execution.grant_id].state == "ACTIVE"


def test_AUTH_12_crash_claim_recovers_same_execution_without_redispatch(env):
    from uuid import UUID

    from svagrant_gateway.delegation.idempotency import request_digest
    from svagrant_gateway.execution.routes import ExecuteBody
    from svagrant_gateway.execution.service import ExecutionContext, reserve

    workflow, consent, claims = env.prepared()
    state = env.client.app.state
    key = uuid4()
    body = ExecuteBody(
        workflow_id=UUID(workflow["workflow_id"]), operation="book_appointment"
    )
    digest = request_digest(body)
    store = state.idempotency
    assert (
        store.claim(env.data.agent_id, "operations.execute", key, digest).outcome
        == "NEW"
    )
    ctx = ExecutionContext(
        state.execution_repository,
        state.registry,
        state.policy_engine,
        state.policies,
        state.gateway_signer,
        state.service_client,
        state.auth_clock(),
    )
    execution, _, _ = reserve(
        ctx, env.data.agent_id, body.workflow_id, body.operation, key
    )
    assert env.execute(workflow, key=key).status_code == 409
    env.data.auth.now += timedelta(seconds=60)
    assert env.execute(workflow, key=key).status_code == 409
    env.data.auth.now += timedelta(seconds=1)
    assert (
        store.claim(env.data.agent_id, "operations.execute", key, "b" * 64).outcome
        == "CONFLICT"
    )
    recovered = env.execute(workflow, key=key)
    assert recovered.status_code == 200
    assert recovered.json()["execution_id"] == str(execution.id)
    assert recovered.json()["state"] == "AUTHORIZED"
    assert env.data.service.calls == []
    assert len(env.data.repository.execution_rows) == 1
    assert env.execute(workflow, key=key).json() == recovered.json()
    env.data.service.status_result = Success(
        status="SUCCEEDED", service_result_ref=uuid4()
    )
    result = env.client.post(
        f"/api/v1/operations/{execution.id}/reconcile", headers=env.data.agent_headers()
    )
    assert result.json()["state"] == "SUCCEEDED"
    assert env.data.repository.grants[execution.grant_id].execution_count == 1


def test_AUTH_05_confirmation_ten_minutes_after_sharing_executes(env):
    workflow, consent, claims = env.prepared(receipt=False)
    claims["exp"] = claims["iat"] + 900
    assert env.receipt(claims).status_code == 200
    env.data.advance(timedelta(seconds=600))
    env.owner_headers = env.data.login(env.client, env.data.owner)
    assert env.approve(consent.operation_ref).status_code == 200
    assert env.execute(workflow).json()["state"] == "SUCCEEDED"


def unknown_execution(env, state="UNKNOWN"):
    workflow, _, _ = env.prepared()
    env.data.service.result = Unknown()
    key = uuid4()
    assert env.execute(workflow, key=key).json()["state"] == "UNKNOWN"
    execution = next(iter(env.data.repository.execution_rows.values()))
    env.data.repository.execution_rows[execution.id] = replace(execution, state=state)
    return workflow, key, execution


def settle(env, execution):
    return env.client.post(
        f"/api/v1/operations/{execution.id}/reconcile", headers=env.data.agent_headers()
    )


@pytest.mark.parametrize("state", ["UNKNOWN", "AUTHORIZED", "IN_PROGRESS"])
def test_AUTH_12_no_record_settles_only_after_120_seconds(env, state):
    workflow, key, execution = unknown_execution(env, state)
    env.data.service.status_result = NotRecorded(status="NOT_RECORDED")
    env.data.advance(timedelta(seconds=120))
    assert settle(env, execution).json()["state"] == "UNKNOWN"
    assert env.branch_state(workflow["workflow_id"]) == "EXECUTING"
    assert env.data.repository.grants[execution.grant_id].state == "RESERVED"
    if state != "UNKNOWN":
        # The move to UNKNOWN restarted the wait, which only delays the release.
        env.data.advance(timedelta(seconds=120))
    env.data.advance(timedelta(microseconds=1))
    assert settle(env, execution).json()["state"] == "FAILED"
    assert env.branch_state(workflow["workflow_id"]) == "READY_FOR_EXECUTION"
    assert env.data.repository.grants[execution.grant_id].state == "ACTIVE"
    assert env.execute(workflow, key=key).json()["state"] == "FAILED"
    assert len(env.data.service.calls) == 1
    env.data.service.result = Success(status="SUCCEEDED", service_result_ref=uuid4())
    assert env.execute(workflow).json()["state"] == "SUCCEEDED"
    assert env.execute(workflow, key=key).json()["state"] == "FAILED"
    assert len(env.data.service.calls) == 2


@pytest.mark.parametrize("state", ["AUTHORIZED", "IN_PROGRESS"])
def test_AUTH_12_stale_reservation_with_no_record_settles_past_120_seconds(env, state):
    workflow, _, execution = unknown_execution(env, state)
    env.data.service.status_result = NotRecorded(status="NOT_RECORDED")
    env.data.advance(timedelta(seconds=121))
    assert settle(env, execution).json()["state"] == "FAILED"
    assert env.branch_state(workflow["workflow_id"]) == "READY_FOR_EXECUTION"


@pytest.mark.parametrize(
    "answer,expected",
    [
        (TimeoutError("TEST_PRIVATE_status"), "UNKNOWN"),
        (Unknown(), "UNKNOWN"),
        (
            Success(status="SUCCEEDED", service_result_ref=uuid4()),
            "SUCCEEDED",
        ),
    ],
)
def test_AUTH_12_age_alone_never_settles_a_booking(env, answer, expected):
    workflow, _, execution = unknown_execution(env)
    if isinstance(answer, Exception):

        def fail(*args):
            raise answer

        env.data.service.status = fail
    else:
        env.data.service.status_result = answer
    env.data.advance(timedelta(days=1))
    assert settle(env, execution).json()["state"] == expected
    assert env.data.repository.grants[execution.grant_id].state == (
        "CONSUMED" if expected == "SUCCEEDED" else "RESERVED"
    )


def test_AUTH_12_no_record_from_execute_stays_unknown(env):
    workflow, _, _ = env.prepared()
    env.data.service.result = NotRecorded(status="NOT_RECORDED")
    response = env.execute(workflow)
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "UNKNOWN"
    assert env.branch_state(workflow["workflow_id"]) == "EXECUTING"


def view(env, workflow):
    body = env.client.get(
        f"/api/v1/workflows/{workflow['workflow_id']}",
        headers=env.data.agent_headers(),
    ).json()
    return body["state"], sorted(item["state"] for item in body["operations"])


def test_AUTH_03_abandoned_workflow_reads_expired_from_its_expiry(env):
    workflow, _, _ = env.prepared()
    stored = next(iter(env.data.repository.workflows.values()))
    env.data.auth.now = stored.expires_at - timedelta(microseconds=1)
    assert view(env, workflow) == ("READY_FOR_EXECUTION", ["READY_FOR_EXECUTION"])
    env.data.auth.now = stored.expires_at
    before = dict(env.data.repository.operations)
    assert view(env, workflow) == ("EXPIRED", ["EXPIRED"])
    assert env.data.repository.operations == before


def test_AUTH_03_expired_workflow_still_shows_an_executing_booking(env):
    workflow, _, _ = unknown_execution(env)
    env.data.advance(timedelta(days=1))
    assert view(env, workflow) == ("EXECUTING", ["EXECUTING"])


def test_AUTH_03_completed_booking_with_abandoned_branch_is_partly_completed(env):
    workflow, _, _ = env.prepared()
    assert env.execute(workflow).json()["state"] == "SUCCEEDED"
    store = env.data.repository
    ref, branch = next(iter(store.operations.items()))
    invited = replace(branch, id=uuid4(), participant_id=uuid4(), state="ACTIVE")
    store.operations[invited.id] = invited
    env.data.advance(timedelta(days=1))
    assert view(env, workflow) == ("PARTIALLY_COMPLETED", ["COMPLETED", "EXPIRED"])


def test_AUTH_03_workflow_expired_before_delegation_shows_expired_branches(env):
    created = env.client.post(
        "/api/v1/workflows",
        json={
            "subject_ref": str(env.data.owner.user_id),
            "service_id": "demo-hospital",
            "operation": "book_appointment",
        },
        headers=env.data.agent_headers(),
    ).json()
    env.data.advance(timedelta(days=1))
    assert view(env, created) == ("EXPIRED", ["EXPIRED"])


def signed_receipt(env, claims):
    return jwt.encode(
        claims,
        env.data.receipt_key,
        algorithm="ES256",
        headers={"typ": "svagrant-receipt+jwt"},
    )


def written(env):
    repository = env.data.repository
    return (
        len(repository.receipt_rows),
        [str(row.event_type) for row in repository.audit_events],
        {k: v.state for k, v in repository.verifications.items()},
        {k: v.state for k, v in repository.operations.items()},
    )


@pytest.mark.parametrize("result", ["VERIFIED", "REJECTED"])
def test_AUTH_05_an_identical_receipt_is_answered_again_and_writes_nothing(env, result):
    workflow, _, claims = env.prepared(receipt=False)
    token = signed_receipt(env, {**claims, "result": result})
    first = env.receipt(claims, token=token)
    assert first.status_code == 200
    before = written(env)
    again = env.receipt(claims, token=token)
    assert again.status_code == 200
    assert again.json() == first.json()
    assert again.json() == {"receipt_ref": claims["jti"], "status": result}
    assert written(env) == before


def test_AUTH_05_an_identical_receipt_after_a_cancel_leaves_it_cancelled(env):
    workflow, _, claims = env.prepared(receipt=False)
    token = signed_receipt(env, claims)
    first = env.receipt(claims, token=token)
    cancelled = env.client.post(
        f"/api/v1/workflows/{workflow['workflow_id']}/cancel",
        json={},
        headers=env.data.agent_headers(),
    )
    assert cancelled.status_code == 200, cancelled.text
    before = written(env)
    again = env.receipt(claims, token=token)
    assert again.status_code == 200
    assert again.json() == first.json()
    assert written(env) == before
    assert env.branch_state(workflow["workflow_id"]) == "CANCELLED"


def test_AUTH_05_a_changed_receipt_with_an_accepted_jti_is_refused(env):
    _, _, claims = env.prepared(receipt=False)
    assert env.receipt(claims).status_code == 200
    before = written(env)
    changed = env.receipt({**claims, "result": "REJECTED"})
    assert changed.status_code == 409
    assert changed.json()["error"]["code"] == "CONFLICT"
    assert written(env) == before


def test_AUTH_05_a_first_delivery_after_a_cancel_is_refused(env):
    workflow, _, claims = env.prepared(receipt=False)
    cancelled = env.client.post(
        f"/api/v1/workflows/{workflow['workflow_id']}/cancel",
        json={},
        headers=env.data.agent_headers(),
    )
    assert cancelled.status_code == 200, cancelled.text
    response = env.receipt(claims)
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "CONFLICT"
    assert env.data.repository.receipt_rows == {}
