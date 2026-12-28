"""CONS-01..04, 06..08, CONS-10 and AUTH-11: real routes, rules and policy engine."""

import json
from dataclasses import replace
from datetime import timedelta
from uuid import UUID, uuid4

import pytest
from consent_support import ConsentFixture
from fastapi.testclient import TestClient

from svagrant_gateway.consent import policy_consent_view
from svagrant_gateway.policy import GrantView, ReceiptView

CLAIMS = ["date_of_birth", "full_name"]
HOSPITAL = {"service_id": "demo-hospital", "operation": "book_appointment"}


class Flow:
    def __init__(self, data: ConsentFixture, client: TestClient) -> None:
        self.data = data
        self.client = client
        self.owner_headers = data.login(client, data.owner)
        self.other_client = TestClient(client.app, base_url="https://gateway.test")
        self.other_client.__enter__()
        data.login(self.other_client, data.other)

    def close(self) -> None:
        self.other_client.__exit__(None, None, None)

    def active_workflow(self) -> dict:
        created = self.client.post(
            "/api/v1/workflows",
            json={"subject_ref": str(self.data.owner.user_id), **HOSPITAL},
            headers=self.data.agent_headers(),
        ).json()
        grant = self.client.post(
            "/api/v1/delegations/request",
            json={
                "workflow_id": created["workflow_id"],
                "operation": "book_appointment",
                "purpose": "patient_registration",
            },
            headers=self.data.agent_headers(),
        ).json()
        approved = self.client.post(
            f"/api/v1/citizen/delegations/{grant['grant_id']}/approve",
            headers=self.owner_headers,
        )
        assert approved.status_code == 200
        return created

    def request(self, workflow_id: str, *, headers: dict | None = None, **changes):
        body = {"workflow_id": workflow_id, "operation": "book_appointment", **changes}
        return self.client.post(
            "/api/v1/consents/request",
            json=body,
            headers=headers or self.data.agent_headers(),
        )

    def consent(self) -> tuple[dict, dict]:
        workflow = self.active_workflow()
        response = self.request(workflow["workflow_id"])
        assert response.status_code == 201, response.text
        return workflow, response.json()

    def decide(self, request_id: str, **changes: object):
        body = {
            "wallet_account_ref": str(self.data.owner.wallet_account),
            "wallet_event_ref": str(uuid4()),
            "decision": "APPROVED",
            "approved_claims": CLAIMS,
            **changes,
        }
        return self.client.post(
            f"/api/v1/wallet/consents/{request_id}/decision",
            json=body,
            headers=self.data.wallet_headers,
        )

    def stored(self, request_id: str):
        return self.data.repository.consents[UUID(request_id)]

    def branch_state(self, workflow_id: str) -> str:
        return next(
            item.state
            for item in self.data.repository.operations.values()
            if str(item.workflow_id) == workflow_id
        )

    def workflow_state(self, workflow_id: str) -> str:
        return self.client.get(f"/api/v1/citizen/workflows/{workflow_id}").json()[
            "state"
        ]


@pytest.fixture
def env():
    data = ConsentFixture()
    with TestClient(data.app(), base_url="https://gateway.test") as client:
        flow = Flow(data, client)
        yield flow
        flow.close()


def test_PRIV_01_agent_consent_views_hide_wallet_challenge(env: Flow) -> None:
    _, created = env.consent()
    request_id = created["request_id"]
    challenge = str(env.stored(request_id).verifier_challenge_ref)
    read = env.client.get(
        f"/api/v1/consents/{request_id}", headers=env.data.agent_headers()
    )
    assert read.status_code == 200
    for body in (created, read.json()):
        assert "verifier_challenge_ref" not in body
        assert challenge not in json.dumps(body)
    citizen = env.client.get(
        f"/api/v1/citizen/consents/{request_id}", headers=env.owner_headers
    )
    assert citizen.status_code == 200
    assert citizen.json()["verifier_challenge_ref"] == challenge
    wallet = env.client.get(
        "/api/v1/wallet/consents/pending",
        params={"account_ref": str(env.data.owner.wallet_account)},
        headers=env.data.wallet_headers,
    )
    assert wallet.status_code == 200
    assert wallet.json()["items"][0]["verifier_challenge_ref"] == challenge


def test_CONS_01_request_builds_claims_from_policy_and_asks_no_verifier(
    env: Flow,
) -> None:
    workflow, view = env.consent()
    assert view["status"] == "PENDING"
    assert view["requested_claims"] == CLAIMS
    assert view["service_id"] == "demo-hospital"
    assert view["purpose"] == "patient_registration"
    assert view["policy_version"] == "1.0.0"
    assert view["workflow_id"] == workflow["workflow_id"]
    challenge = str(env.stored(view["request_id"]).verifier_challenge_ref)
    assert UUID(challenge)
    assert set(view) == {
        "request_id",
        "workflow_id",
        "service_id",
        "purpose",
        "requested_claims",
        "policy_version",
        "status",
        "expires_at",
        "verification_method",
        "assurance_level",
    }
    assert view["verification_method"] == "sd_jwt_demo"
    assert view["assurance_level"] == "credential_demo"
    assert env.data.verifier.calls == []
    assert env.branch_state(workflow["workflow_id"]) == "AWAITING_CONSENT"
    stored = env.stored(view["request_id"])
    assert stored.claims == tuple(CLAIMS)
    assert stored.verifier_id == "demo-hospital"
    verification = next(iter(env.data.repository.verifications.values()))
    assert verification.state == "REQUEST_CREATED"
    assert str(verification.verifier_challenge_ref) == challenge


def test_CONS_01_subject_wallet_approves_exact_claims_and_gets_the_challenge(
    env: Flow,
) -> None:
    workflow, view = env.consent()
    response = env.decide(view["request_id"])
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["status"] == "APPROVED"
    assert result["nonce"] == "TEST_NONCE_" + "n" * 32
    assert result["audience"] == "demo-hospital"
    assert result["challenge_ref"] == str(
        env.stored(view["request_id"]).verifier_challenge_ref
    )
    assert env.stored(view["request_id"]).state == "APPROVED"
    assert [item.decision for item in env.data.repository.events] == ["APPROVED"]
    assert env.branch_state(workflow["workflow_id"]) == "AWAITING_VERIFICATION"
    assert env.workflow_state(workflow["workflow_id"]) == "AWAITING_VERIFICATION"
    verification = next(iter(env.data.repository.verifications.values()))
    assert verification.state == "AWAITING_PRESENTATION"
    service, call = env.data.verifier.calls[0]
    assert service.service_id == "demo-hospital"
    assert str(call.challenge_ref) == str(
        env.stored(view["request_id"]).verifier_challenge_ref
    )
    assert call.consent_request_id == UUID(view["request_id"])
    assert call.verification_request_id == verification.id
    assert str(call.workflow_id) == workflow["workflow_id"]
    assert (call.operation, call.policy_version) == ("book_appointment", "1.0.0")
    assert call.required_claims == tuple(CLAIMS)


def test_CONS_01_nonce_is_only_in_the_approval_response(env: Flow) -> None:
    _, view = env.consent()
    pending = env.client.get(
        "/api/v1/wallet/consents/pending",
        params={"account_ref": str(env.data.owner.wallet_account)},
        headers=env.data.wallet_headers,
    )
    assert pending.status_code == 200
    item = pending.json()["items"][0]
    assert item["request_id"] == view["request_id"]
    assert item["audience"] == "demo-hospital"
    approved = env.decide(view["request_id"])
    nonce = approved.json()["nonce"]
    texts = [
        pending.text,
        env.client.get(
            f"/api/v1/consents/{view['request_id']}",
            headers=env.data.agent_headers(keyed=False),
        ).text,
        env.client.get(f"/api/v1/citizen/consents/{view['request_id']}").text,
        repr(env.data.repository.consents),
        repr(env.data.repository.verifications),
        repr(env.data.repository.events),
    ]
    assert all(nonce not in text and "nonce" not in text for text in texts)
    agent_view = env.client.get(
        f"/api/v1/consents/{view['request_id']}",
        headers=env.data.agent_headers(keyed=False),
    ).json()
    assert agent_view["status"] == "APPROVED"


def test_CONS_01_pending_list_is_paginated_and_excludes_decided_and_expired(
    env: Flow,
) -> None:
    _, first = env.consent()
    _, second = env.consent()
    params = {"account_ref": str(env.data.owner.wallet_account), "limit": 1}
    page = env.client.get(
        "/api/v1/wallet/consents/pending",
        params=params,
        headers=env.data.wallet_headers,
    ).json()
    assert len(page["items"]) == 1 and page["next_cursor"]
    rest = env.client.get(
        "/api/v1/wallet/consents/pending",
        params={**params, "cursor": page["next_cursor"]},
        headers=env.data.wallet_headers,
    ).json()
    seen = {page["items"][0]["request_id"], rest["items"][0]["request_id"]}
    assert seen == {first["request_id"], second["request_id"]}
    assert env.decide(first["request_id"], decision="REJECTED").status_code == 200
    env.data.advance(timedelta(seconds=901))
    after = env.client.get(
        "/api/v1/wallet/consents/pending",
        params={"account_ref": str(env.data.owner.wallet_account)},
        headers=env.data.wallet_headers,
    ).json()
    assert after["items"] == []
    other = env.client.get(
        "/api/v1/wallet/consents/pending",
        params={"account_ref": str(env.data.other.wallet_account)},
        headers=env.data.wallet_headers,
    ).json()
    assert other["items"] == []
    unknown = env.client.get(
        "/api/v1/wallet/consents/pending",
        params={"account_ref": str(uuid4())},
        headers=env.data.wallet_headers,
    )
    assert unknown.status_code == 404


def test_CONS_02_rejection_stores_event_and_a_new_request_can_follow(env: Flow) -> None:
    workflow, view = env.consent()
    response = env.decide(view["request_id"], decision="REJECTED", approved_claims=[])
    assert response.status_code == 200
    assert response.json() == {
        "request_id": view["request_id"],
        "status": "REJECTED",
        "challenge_ref": None,
        "nonce": None,
        "audience": None,
        "expires_at": None,
    }
    assert env.stored(view["request_id"]).state == "REJECTED"
    assert [item.decision for item in env.data.repository.events] == ["REJECTED"]
    assert env.data.verifier.calls == []
    assert env.branch_state(workflow["workflow_id"]) == "AWAITING_CONSENT"
    assert env.workflow_state(workflow["workflow_id"]) == "AWAITING_CONSENT"
    again = env.request(workflow["workflow_id"])
    assert again.status_code == 201
    assert again.json()["request_id"] != view["request_id"]
    assert (
        env.stored(again.json()["request_id"]).verifier_challenge_ref
        != env.stored(view["request_id"]).verifier_challenge_ref
    )


def test_CONS_03_decision_after_expiry_is_consent_expired_and_approves_nothing(
    env: Flow,
) -> None:
    workflow, view = env.consent()
    env.data.advance(timedelta(seconds=901))
    response = env.decide(view["request_id"])
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "CONSENT_EXPIRED"
    assert env.stored(view["request_id"]).state == "EXPIRED"
    assert env.data.repository.events == []
    assert env.data.verifier.calls == []
    assert env.branch_state(workflow["workflow_id"]) == "AWAITING_CONSENT"
    assert env.decide(view["request_id"]).status_code == 409


def test_CONS_03_expired_pending_consent_reads_as_expired(env: Flow) -> None:
    _, view = env.consent()
    env.data.advance(timedelta(seconds=901))
    read = env.client.get(
        f"/api/v1/consents/{view['request_id']}",
        headers=env.data.agent_headers(keyed=False),
    )
    assert read.json()["status"] == "EXPIRED"


def test_CONS_04_another_wallet_account_cannot_decide(env: Flow) -> None:
    _, view = env.consent()
    response = env.decide(
        view["request_id"], wallet_account_ref=str(env.data.other.wallet_account)
    )
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "SUBJECT_MISMATCH"
    unknown = env.decide(view["request_id"], wallet_account_ref=str(uuid4()))
    assert unknown.json()["error"]["code"] == "SUBJECT_MISMATCH"
    assert env.stored(view["request_id"]).state == "PENDING"
    assert env.data.repository.events == []
    assert env.data.verifier.calls == []


@pytest.mark.parametrize(
    "claims",
    [
        CLAIMS + ["gender"],
        ["full_name"],
        ["full_name", "residential_address"],
        [],
        CLAIMS + ["full_name"],
        ["full_name", "full_name"],
    ],
)
def test_CONS_08_approved_claims_must_equal_the_stored_set_exactly(
    env: Flow, claims: list[str]
) -> None:
    workflow, view = env.consent()
    response = env.decide(view["request_id"], approved_claims=claims)
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "CLAIM_NOT_ALLOWED"
    assert env.stored(view["request_id"]).state == "PENDING"
    assert env.stored(view["request_id"]).claims == tuple(CLAIMS)
    assert env.data.repository.events == []
    assert env.data.verifier.calls == []
    assert env.branch_state(workflow["workflow_id"]) == "AWAITING_CONSENT"


def test_CONS_08_claim_order_does_not_matter_but_the_stored_set_is_unchanged(
    env: Flow,
) -> None:
    _, view = env.consent()
    response = env.decide(view["request_id"], approved_claims=list(reversed(CLAIMS)))
    assert response.status_code == 200
    assert env.stored(view["request_id"]).claims == tuple(CLAIMS)


def test_CONS_06_decision_cannot_name_another_challenge_or_consent_field(
    env: Flow,
) -> None:
    _, view = env.consent()
    for extra in ("challenge_ref", "verifier_challenge_ref", "nonce", "audience"):
        response = env.decide(view["request_id"], **{extra: str(uuid4())})
        assert response.status_code == 422
    assert env.stored(view["request_id"]).state == "PENDING"
    assert env.data.verifier.calls == []


def policy_views(env: Flow, view: dict, **receipt_changes: object):
    consent = env.stored(view["request_id"])
    grant = next(iter(env.data.repository.grants.values()))
    grant_view = GrantView(
        service_id=grant.service_id,
        operation=grant.operation,
        workflow_id=str(grant.workflow_id),
        subject_ref=str(grant.subject_ref),
        policy_version=grant.policy_version,
        expires_at=grant.expires_at,
        status=grant.state,
        max_executions=grant.max_executions,
        execution_count=grant.execution_count,
    )
    consent_view = policy_consent_view(consent, env.data.now)
    receipt = ReceiptView(
        service_id=consent_view.service_id,
        operation=consent_view.operation,
        workflow_id=consent_view.workflow_id,
        subject_ref=consent_view.subject_ref,
        policy_version=consent_view.policy_version,
        expires_at=consent_view.expires_at,
        result="VERIFIED",
    )
    return grant_view, consent_view, replace(receipt, **receipt_changes)


def test_CONS_06_hospital_consent_does_not_satisfy_the_attendants_verification(
    env: Flow,
) -> None:
    _, view = env.consent()
    assert env.decide(view["request_id"]).status_code == 200
    grant, consent, receipt = policy_views(env, view)
    allowed = env.data.engine.check_execution(grant, consent, receipt, env.data.now)
    assert allowed.allowed, allowed
    other = replace(
        receipt, service_id="demo-attendant", operation="issue_attendant_pass"
    )
    denied = env.data.engine.check_execution(grant, consent, other, env.data.now)
    assert (denied.allowed, denied.code) == (False, "POLICY_DENIED")


def test_CONS_07_approved_consent_does_not_satisfy_another_workflow(env: Flow) -> None:
    _, view = env.consent()
    assert env.decide(view["request_id"]).status_code == 200
    grant, consent, receipt = policy_views(env, view, workflow_id=str(uuid4()))
    denied = env.data.engine.check_execution(grant, consent, receipt, env.data.now)
    assert (denied.allowed, denied.code) == (False, "POLICY_DENIED")


def test_CONS_03_expired_approved_consent_is_not_usable_at_execution(env: Flow) -> None:
    _, view = env.consent()
    assert env.decide(view["request_id"]).status_code == 200
    env.data.advance(timedelta(seconds=901))
    assert policy_consent_view(env.stored(view["request_id"]), env.data.now).status == (
        "EXPIRED"
    )


def test_AUTH_11_policy_change_between_request_and_decision_supersedes(
    env: Flow,
) -> None:
    workflow, view = env.consent()
    stored = env.stored(view["request_id"])
    env.data.repository.consents[stored.id] = replace(stored, policy_version="0.9.0")
    response = env.decide(view["request_id"])
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "POLICY_CHANGED"
    assert env.stored(view["request_id"]).state == "SUPERSEDED"
    assert env.data.repository.events == []
    assert env.data.verifier.calls == []
    assert env.branch_state(workflow["workflow_id"]) == "AWAITING_CONSENT"
    assert env.decide(view["request_id"]).status_code == 409


def test_consent_request_naming_claims_or_other_fields_is_422(env: Flow) -> None:
    workflow = env.active_workflow()
    for extra in (
        {"requested_claims": ["full_name"]},
        {"claims": CLAIMS},
        {"purpose": "patient_registration"},
        {"verifier_id": "demo-hospital"},
        {"policy_version": "1.0.0"},
        {"expires_at": "2099-01-01T00:00:00Z"},
    ):
        response = env.request(workflow["workflow_id"], **extra)
        assert response.status_code == 422
    assert env.data.repository.consents == {}


def test_wallet_routes_reject_agent_citizen_and_service_tokens(env: Flow) -> None:
    _, view = env.consent()
    body = {
        "wallet_account_ref": str(env.data.owner.wallet_account),
        "wallet_event_ref": str(uuid4()),
        "decision": "APPROVED",
        "approved_claims": CLAIMS,
    }
    pending = {"account_ref": str(env.data.owner.wallet_account)}
    for headers in (
        env.data.agent_headers(keyed=False),
        {"Authorization": "Bearer " + env.data.auth.tokens["hospital"]},
        {},
    ):
        decision = env.client.post(
            f"/api/v1/wallet/consents/{view['request_id']}/decision",
            json=body,
            headers=headers,
        )
        listing = env.client.get(
            "/api/v1/wallet/consents/pending", params=pending, headers=headers
        )
        assert decision.status_code == 401
        assert listing.status_code == 401
    assert env.stored(view["request_id"]).state == "PENDING"
    assert env.data.verifier.calls == []


def test_wallet_token_cannot_use_the_agent_or_citizen_consent_routes(env: Flow) -> None:
    workflow = env.active_workflow()
    posted = env.client.post(
        "/api/v1/consents/request",
        json={"workflow_id": workflow["workflow_id"], "operation": "book_appointment"},
        headers={**env.data.wallet_headers, "Idempotency-Key": str(uuid4())},
    )
    assert posted.status_code == 401
    assert env.data.repository.consents == {}


def test_CONS_10_only_the_subject_reads_consent_history(env: Flow) -> None:
    _, view = env.consent()
    path = f"/api/v1/citizen/consents/{view['request_id']}"
    assert env.client.get(path).json()["request_id"] == view["request_id"]
    assert env.other_client.get(path).status_code == 404
    with TestClient(env.client.app, base_url="https://gateway.test") as bare:
        assert (
            bare.get(path, headers=env.data.agent_headers(keyed=False)).status_code
            == 401
        )
    assert env.client.get(f"/api/v1/citizen/consents/{uuid4()}").status_code == 404


def test_CONS_10_other_agent_cannot_read_or_request_consent(env: Flow) -> None:
    workflow, view = env.consent()
    other = env.data.agent_headers(other=True, keyed=False)
    assert (
        env.client.get(
            f"/api/v1/consents/{view['request_id']}", headers=other
        ).status_code
        == 404
    )
    refused = env.request(
        workflow["workflow_id"], headers=env.data.agent_headers(other=True)
    )
    assert refused.status_code == 404
    assert len(env.data.repository.consents) == 1


def test_consent_requires_an_active_grant(env: Flow) -> None:
    created = env.client.post(
        "/api/v1/workflows",
        json={"subject_ref": str(env.data.owner.user_id), **HOSPITAL},
        headers=env.data.agent_headers(),
    ).json()
    refused = env.request(created["workflow_id"])
    assert refused.status_code == 403
    assert refused.json()["error"]["code"] == "GRANT_REQUIRED"
    assert env.data.repository.consents == {}


def test_consent_after_revocation_or_grant_expiry_needs_a_grant(env: Flow) -> None:
    workflow = env.active_workflow()
    grant = next(iter(env.data.repository.grants.values()))
    env.data.advance(timedelta(seconds=901))
    refused = env.request(workflow["workflow_id"])
    assert refused.json()["error"]["code"] == "GRANT_REQUIRED"
    assert grant.state == "ACTIVE"


def test_decision_after_grant_revocation_is_refused_and_approves_nothing(
    env: Flow,
) -> None:
    _, view = env.consent()
    grant = next(iter(env.data.repository.grants.values()))
    revoked = env.client.post(
        f"/api/v1/citizen/delegations/{grant.id}/revoke", headers=env.owner_headers
    )
    assert revoked.status_code == 200
    response = env.decide(view["request_id"])
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "GRANT_REQUIRED"
    assert env.stored(view["request_id"]).state == "PENDING"
    assert env.data.verifier.calls == []


def test_second_live_consent_for_the_same_operation_is_409(env: Flow) -> None:
    workflow, view = env.consent()
    assert env.request(workflow["workflow_id"]).status_code == 409
    assert env.decide(view["request_id"]).status_code == 200
    assert env.request(workflow["workflow_id"]).status_code == 409
    assert len(env.data.repository.consents) == 1


def test_consent_for_an_unplanned_operation_is_404(env: Flow) -> None:
    workflow = env.active_workflow()
    response = env.request(workflow["workflow_id"], operation="issue_attendant_pass")
    assert response.status_code == 404


def test_consent_request_is_idempotent_per_key(env: Flow) -> None:
    workflow = env.active_workflow()
    key = uuid4()
    body = {"workflow_id": workflow["workflow_id"], "operation": "book_appointment"}
    replies = [
        env.client.post(
            "/api/v1/consents/request",
            json=body,
            headers=env.data.agent_headers(key=key),
        )
        for _ in range(2)
    ]
    assert [item.status_code for item in replies] == [201, 201]
    assert replies[0].json() == replies[1].json()
    assert len(env.data.repository.consents) == 1
    changed = env.client.post(
        "/api/v1/consents/request",
        json={**body, "operation": "issue_attendant_pass"},
        headers=env.data.agent_headers(key=key),
    )
    assert changed.status_code == 409
    missing = env.client.post(
        "/api/v1/consents/request",
        json=body,
        headers=env.data.agent_headers(keyed=False),
    )
    assert missing.status_code == 422


def test_verifier_failure_commits_nothing_and_the_wallet_can_retry(env: Flow) -> None:
    workflow, view = env.consent()
    env.data.verifier.fail = True
    response = env.decide(view["request_id"])
    assert response.status_code == 500
    assert response.json()["error"]["code"] == "INTERNAL_ERROR"
    assert env.stored(view["request_id"]).state == "PENDING"
    assert env.data.repository.events == []
    assert env.branch_state(workflow["workflow_id"]) == "AWAITING_CONSENT"
    env.data.verifier.fail = False
    assert env.decide(view["request_id"]).status_code == 200


def test_verifier_audience_other_than_the_service_is_refused(env: Flow) -> None:
    _, view = env.consent()
    env.data.verifier.audience = "demo-attendant"
    response = env.decide(view["request_id"])
    assert response.status_code == 500
    assert env.stored(view["request_id"]).state == "PENDING"
    assert env.data.repository.events == []


def test_second_decision_and_reused_wallet_event_are_409(env: Flow) -> None:
    _, first = env.consent()
    event = str(uuid4())
    assert env.decide(first["request_id"], wallet_event_ref=event).status_code == 200
    assert env.decide(first["request_id"]).status_code == 409
    assert env.decide(first["request_id"], decision="REJECTED").status_code == 409
    assert len(env.data.repository.events) == 1
    _, second = env.consent()
    reused = env.decide(second["request_id"], wallet_event_ref=event)
    assert reused.status_code == 409
    assert env.stored(second["request_id"]).state == "PENDING"


def test_unknown_consent_is_404_everywhere(env: Flow) -> None:
    missing = uuid4()
    assert env.decide(str(missing)).status_code == 404
    assert (
        env.client.get(
            f"/api/v1/consents/{missing}", headers=env.data.agent_headers(keyed=False)
        ).status_code
        == 404
    )


@pytest.mark.parametrize("expiry", ["past", "now", "after_consent"])
def test_CONS_03_verifier_expiry_is_bounded_by_the_consent(
    env: Flow, expiry: str
) -> None:
    workflow, view = env.consent()
    consent = env.stored(view["request_id"])
    env.data.verifier.expires_at = {
        "past": env.data.now - timedelta(seconds=1),
        "now": env.data.now,
        "after_consent": consent.expires_at + timedelta(seconds=1),
    }[expiry]
    response = env.decide(view["request_id"])
    assert response.status_code == 500
    assert response.json()["error"]["code"] == "INTERNAL_ERROR"
    assert env.stored(view["request_id"]).state == "PENDING"
    assert env.data.repository.events == []
    assert env.branch_state(workflow["workflow_id"]) == "AWAITING_CONSENT"
    assert (
        next(iter(env.data.repository.verifications.values())).state
        == "REQUEST_CREATED"
    )


def test_CONS_01_challenge_may_expire_exactly_with_the_consent(env: Flow) -> None:
    _, view = env.consent()
    consent = env.stored(view["request_id"])
    env.data.verifier.expires_at = consent.expires_at
    assert env.decide(view["request_id"]).status_code == 200
    assert (
        next(iter(env.data.repository.verifications.values())).expires_at
        == consent.expires_at
    )


def test_CONS_01_decision_requests_a_locked_delegation_read(env: Flow) -> None:
    _, view = env.consent()
    grant = next(iter(env.data.repository.grants.values()))
    before = len(env.data.repository.locked_grants)
    assert env.decide(view["request_id"]).status_code == 200
    assert grant.id in env.data.repository.locked_grants[before:]


def test_CONS_01_memory_transaction_rolls_back_writes_when_verifier_fails(
    env: Flow,
) -> None:
    from svagrant_gateway.consent import ChallengeRequest, VerifierError
    from svagrant_gateway.consent.records import ConsentEventRecord

    workflow, view = env.consent()
    consent = env.stored(view["request_id"])
    repository = env.data.repository
    verification = next(iter(repository.verifications.values()))
    env.data.verifier.fail = True
    with pytest.raises(VerifierError):
        with repository.transaction() as tx:
            assert tx.set_consent_state(consent.id, "PENDING", "APPROVED")
            assert tx.set_operation_state(
                consent.operation_ref, "AWAITING_CONSENT", "AWAITING_VERIFICATION"
            )
            tx.set_verification_state(verification.id, "AWAITING_PRESENTATION")
            tx.add_event(
                ConsentEventRecord(
                    uuid4(),
                    consent.id,
                    consent.subject_ref,
                    uuid4(),
                    "APPROVED",
                    env.data.now,
                )
            )
            env.data.verifier.create_challenge(
                env.client.app.state.registry.private(consent.service_id),
                ChallengeRequest(
                    consent.verifier_challenge_ref,
                    consent.id,
                    verification.id,
                    consent.workflow_id,
                    consent.operation,
                    consent.policy_version,
                    consent.claims,
                    consent.expires_at,
                ),
            )
    assert env.stored(view["request_id"]).state == "PENDING"
    assert repository.events == []
    assert env.branch_state(workflow["workflow_id"]) == "AWAITING_CONSENT"
    assert repository.verifications[verification.id].state == "REQUEST_CREATED"
