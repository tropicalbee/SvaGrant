"""HELD-05: forged or misdirected service receipts (story.md 38.5, 29; ADR-021)."""

import base64
import hashlib
import hmac
import json
from uuid import uuid4

import jwt
import pytest
from auth_support import keypair
from cryptography.hazmat.primitives import serialization

TYP = "svagrant-receipt+jwt"


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def sign(claims, key, *, algorithm="ES256", typ=TYP, **headers):
    return jwt.encode(claims, key, algorithm=algorithm, headers={"typ": typ, **headers})


def hs256_with_public_key(claims, public_key_bytes):
    """Algorithm confusion: an HS256 token keyed with the public key bytes."""
    header = b64(json.dumps({"alg": "HS256", "typ": TYP}).encode())
    payload = b64(json.dumps(claims).encode())
    signing_input = f"{header}.{payload}".encode()
    mac = hmac.new(public_key_bytes, signing_input, hashlib.sha256).digest()
    return f"{header}.{payload}.{b64(mac)}"


def snapshot(flow):
    repo = flow.data.repository
    return repr(
        (
            repo.receipt_rows,
            repo.verifications,
            repo.consents,
            repo.operations,
            repo.grants,
            repo.execution_rows,
            repo.events,
        )
    )


def assert_refused_and_unusable(flow, workflow, response, code, before):
    assert response.status_code in range(400, 500), response.text
    assert response.json()["error"]["code"] == code, response.text
    assert snapshot(flow) == before
    assert flow.data.repository.receipt_rows == {}
    assert flow.branch_state(workflow["workflow_id"]) == "AWAITING_VERIFICATION"
    # Nothing can be executed afterwards, and the service is never called.
    attempt = flow.execute(workflow)
    assert attempt.status_code in range(400, 500), attempt.text
    assert attempt.json()["error"]["code"] in {"CONSENT_REQUIRED", "GRANT_REQUIRED"}
    assert flow.data.repository.execution_rows == {}
    assert flow.data.service.calls == []


def forged(case, flow, claims):
    """Return (token, expected error code) for one forgery."""
    now = int(flow.data.now.timestamp())
    good = sign(claims, flow.data.receipt_key)
    if case == "wrong_signing_key":
        return sign(claims, keypair()[0]), "INVALID_SIGNATURE"
    if case == "alg_none":
        return jwt.encode(claims, None, algorithm="none", headers={"typ": TYP}), (
            "INVALID_SIGNATURE"
        )
    if case == "hs256_public_key_as_secret":
        public = flow.data.receipt_key.public_key()
        pem = public.public_bytes(
            serialization.Encoding.PEM,
            serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        return hs256_with_public_key(claims, pem), "INVALID_SIGNATURE"
    if case == "typ_changed":
        return sign(claims, flow.data.receipt_key, typ="JWT"), "INVALID_SIGNATURE"
    if case == "typ_missing":
        return sign(claims, flow.data.receipt_key, typ=None), "INVALID_SIGNATURE"
    if case == "embedded_jwk_header":
        attacker, public = keypair()
        return sign(claims, attacker, jwk=public), "INVALID_SIGNATURE"
    if case == "wrong_aud":
        return (
            sign({**claims, "aud": "demo-attendant"}, flow.data.receipt_key),
            "VERIFIER_MISMATCH",
        )
    if case == "wrong_iss":
        return (
            sign({**claims, "iss": "demo-attendant"}, flow.data.receipt_key),
            "VERIFIER_MISMATCH",
        )
    if case == "expired":
        old = {**claims, "iat": now - 600, "exp": now - 300}
        return sign(old, flow.data.receipt_key), "INVALID_SIGNATURE"
    if case == "lifetime_too_long":
        long = {**claims, "exp": now + 3600}
        return sign(long, flow.data.receipt_key), "INVALID_SIGNATURE"
    if case == "claim_changed_after_signing":
        head, _payload, signature = good.split(".")
        changed = {**claims, "result": "VERIFIED", "service_subject_ref": str(uuid4())}
        return f"{head}.{b64(json.dumps(changed).encode())}.{signature}", (
            "INVALID_SIGNATURE"
        )
    if case == "extra_unknown_claim":
        extra = {**claims, "role": "admin"}
        return sign(extra, flow.data.receipt_key), "INVALID_SIGNATURE"
    if case == "missing_claim":
        short = {k: v for k, v in claims.items() if k != "challenge_ref"}
        return sign(short, flow.data.receipt_key), "INVALID_SIGNATURE"
    if case == "not_a_jws":
        return "not-a-token", "INVALID_SIGNATURE"
    raise AssertionError(case)


CASES = [
    "wrong_signing_key",
    "alg_none",
    "hs256_public_key_as_secret",
    "typ_changed",
    "typ_missing",
    "embedded_jwk_header",
    "wrong_aud",
    "wrong_iss",
    "expired",
    "lifetime_too_long",
    "claim_changed_after_signing",
    "extra_unknown_claim",
    "missing_claim",
    "not_a_jws",
]


@pytest.mark.parametrize("case", CASES)
def test_HELD_05_forged_receipt_is_refused_and_changes_nothing(env, case):
    """Expected: a forged receipt (see the case name) is refused with the ADR-021
    code (bad token, signature, header, claim set or expiry is INVALID_SIGNATURE;
    wrong iss or aud is VERIFIER_MISMATCH), stores nothing, leaves the branch
    awaiting verification and no execution can follow (ADR-021 receipt codes)."""
    workflow, _consent, claims = env.prepared(receipt=False)
    token, code = forged(case, env, claims)
    before = snapshot(env)

    response = env.receipt(claims, token=token)

    assert_refused_and_unusable(env, workflow, response, code, before)


@pytest.mark.parametrize(
    "field", ["workflow_id", "consent_request_id", "verification_request_id"]
)
def test_HELD_05_receipt_for_another_workflow_is_refused(env, field):
    """Expected: a correctly signed receipt that names another workflow, consent
    or verification request is refused VERIFIER_MISMATCH and changes nothing
    (ADR-021: 'a workflow, consent ... that differs from the stored verification
    request is VERIFIER_MISMATCH')."""
    workflow, _consent, claims = env.prepared(receipt=False)
    other_workflow, _other_consent, other_claims = env.prepared(receipt=False)
    claims[field] = other_claims[field]
    before = snapshot(env)

    response = env.receipt(claims)

    assert_refused_and_unusable(env, workflow, response, "VERIFIER_MISMATCH", before)
    assert env.branch_state(other_workflow["workflow_id"]) == "AWAITING_VERIFICATION"


def other_citizen_claims(env):
    """Approved consent and verification of a different citizen, as receipt claims."""
    created = env.client.post(
        "/api/v1/workflows",
        json={
            "subject_ref": str(env.data.other.user_id),
            "service_id": "demo-hospital",
            "operation": "book_appointment",
        },
        headers=env.data.agent_headers(),
    ).json()
    other_headers = env.data.login(env.other_client, env.data.other)
    grant = env.client.post(
        "/api/v1/delegations/request",
        json={
            "workflow_id": created["workflow_id"],
            "operation": "book_appointment",
            "purpose": "patient_registration",
        },
        headers=env.data.agent_headers(),
    ).json()
    approved = env.other_client.post(
        f"/api/v1/citizen/delegations/{grant['grant_id']}/approve",
        headers=other_headers,
    )
    assert approved.status_code == 200, approved.text
    consent = env.request(created["workflow_id"]).json()
    decided = env.decide(
        consent["request_id"], wallet_account_ref=str(env.data.other.wallet_account)
    )
    assert decided.status_code == 200, decided.text
    stored = env.stored(consent["request_id"])
    verification = next(
        v
        for v in env.data.repository.verifications.values()
        if v.consent_request_id == stored.id
    )
    return created, stored, verification


def test_HELD_05_receipt_for_another_citizens_consent_is_refused(env):
    """Expected: a receipt signed by the service but built from another citizen's
    approved consent and verification request cannot satisfy this citizen's
    branch: VERIFIER_MISMATCH, nothing stored, no execution (ADR-021; CONS-06,
    CONS-07)."""
    workflow, _consent, claims = env.prepared(receipt=False)
    created, stored, verification = other_citizen_claims(env)
    claims["consent_request_id"] = str(stored.id)
    claims["verification_request_id"] = str(verification.id)
    claims["challenge_ref"] = str(stored.verifier_challenge_ref)
    before = snapshot(env)

    response = env.receipt(claims)

    assert_refused_and_unusable(env, workflow, response, "VERIFIER_MISMATCH", before)
    assert env.branch_state(created["workflow_id"]) == "AWAITING_VERIFICATION"


def test_HELD_05_replayed_jti_cannot_satisfy_a_second_workflow(env):
    """Expected: a jti already used for one workflow gives 409 CONFLICT on any
    second request, stores nothing and cannot lead to execution (ADR-021: 'a
    reused jti ... is 409 CONFLICT')."""
    first, _consent, first_claims = env.prepared()
    second, _second_consent, second_claims = env.prepared(receipt=False)
    second_claims["jti"] = first_claims["jti"]
    before = snapshot(env)

    response = env.receipt(second_claims)

    assert response.status_code == 409, response.text
    assert response.json()["error"]["code"] == "CONFLICT"
    assert snapshot(env) == before
    assert len(env.data.repository.receipt_rows) == 1
    assert env.branch_state(second["workflow_id"]) == "AWAITING_VERIFICATION"
    attempt = env.execute(second)
    assert attempt.status_code in range(400, 500)
    assert env.data.service.calls == []
    # The very same token again for the first workflow is also a conflict.
    assert env.receipt(first_claims).status_code == 409
    assert env.branch_state(first["workflow_id"]) == "READY_FOR_EXECUTION"


def test_HELD_05_control_a_valid_receipt_is_accepted(env):
    """Expected: the same setup with an unmodified receipt is accepted, stored
    once, and moves the branch to operation approval (positive control)."""
    workflow, _consent, claims = env.prepared(receipt=False)

    accepted = env.receipt(claims)

    assert accepted.status_code == 200, accepted.text
    assert accepted.json() == {"receipt_ref": claims["jti"], "status": "VERIFIED"}
    assert len(env.data.repository.receipt_rows) == 1
    assert env.branch_state(workflow["workflow_id"]) == "AWAITING_OPERATION_APPROVAL"
