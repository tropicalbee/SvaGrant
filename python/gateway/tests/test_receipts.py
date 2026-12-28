"""ADR-021 receipt cryptography and exact claims, using real ES256 keys."""

from datetime import UTC, datetime, timedelta
from uuid import uuid4

import jwt
import pytest
from auth_support import keypair

from svagrant_gateway.receipts import verify
from svagrant_gateway.registry.errors import ApiError


class ReceiptRegistry:
    def __init__(self, public):
        self.public = public

    def private(self, service):
        from types import SimpleNamespace

        return SimpleNamespace(receipt_public_jwk=self.public)


@pytest.fixture
def receipt_data():
    private, public = keypair()
    now = datetime.now(UTC)
    claims = {
        "iss": "demo-hospital",
        "aud": "svagrant-gateway",
        "jti": str(uuid4()),
        "iat": int(now.timestamp()),
        "exp": int(now.timestamp()) + 300,
        "workflow_id": str(uuid4()),
        "consent_request_id": str(uuid4()),
        "verification_request_id": str(uuid4()),
        "challenge_ref": str(uuid4()),
        "operation": "book_appointment",
        "service_subject_ref": str(uuid4()),
        "policy_version": "1.0.0",
        "verification_method": "sd_jwt_demo",
        "assurance_level": "credential_demo",
        "result": "VERIFIED",
    }
    return private, ReceiptRegistry(public), now, claims


def signed(private, claims, typ="svagrant-receipt+jwt"):
    return jwt.encode(claims, private, algorithm="ES256", headers={"typ": typ})


def test_AUTH_05_valid_receipt(receipt_data):
    private, registry, now, claims = receipt_data
    result = verify(signed(private, claims), "demo-hospital", registry, now)
    assert str(result.jti) == claims["jti"]
    assert result.result == "VERIFIED"


@pytest.mark.parametrize(
    "field,value,code",
    [
        ("unexpected", "TEST_PRIVATE_value", "INVALID_SIGNATURE"),
        ("iss", "demo-attendant", "VERIFIER_MISMATCH"),
        ("aud", "other", "VERIFIER_MISMATCH"),
        ("exp", 1, "INVALID_SIGNATURE"),
        ("iat", True, "INVALID_SIGNATURE"),
        ("result", "other", "INVALID_SIGNATURE"),
    ],
)
def test_AUTH_05_invalid_claim_changes(receipt_data, field, value, code):
    private, registry, now, claims = receipt_data
    claims[field] = value
    with pytest.raises(ApiError) as error:
        verify(signed(private, claims), "demo-hospital", registry, now)
    assert error.value.code == code


@pytest.mark.parametrize(
    "missing",
    [
        "iss",
        "aud",
        "jti",
        "iat",
        "exp",
        "workflow_id",
        "consent_request_id",
        "verification_request_id",
        "challenge_ref",
        "operation",
        "service_subject_ref",
        "policy_version",
        "verification_method",
        "assurance_level",
        "result",
    ],
)
def test_AUTH_05_missing_claim(receipt_data, missing):
    private, registry, now, claims = receipt_data
    claims.pop(missing)
    with pytest.raises(ApiError) as error:
        verify(signed(private, claims), "demo-hospital", registry, now)
    assert error.value.code == "INVALID_SIGNATURE"


@pytest.mark.parametrize("mode", ["other_key", "typ", "none", "HS256", "lifetime"])
def test_AUTH_05_signature_header_and_lifetime(receipt_data, mode):
    private, registry, now, claims = receipt_data
    if mode == "other_key":
        private = keypair()[0]
    if mode == "lifetime":
        claims["exp"] += 601
    token = signed(private, claims, "JWT" if mode == "typ" else "svagrant-receipt+jwt")
    if mode in {"none", "HS256"}:
        token = jwt.encode(
            claims,
            "" if mode == "none" else "x" * 32,
            algorithm=mode,
            headers={"typ": "svagrant-receipt+jwt"},
        )
    with pytest.raises(ApiError) as error:
        verify(token, "demo-hospital", registry, now)
    assert error.value.code == "INVALID_SIGNATURE"


def test_AUTH_05_receipt_lifetime_limit_is_900_seconds(receipt_data):
    private, registry, now, claims = receipt_data
    claims["exp"] = claims["iat"] + 900
    token = signed(private, claims)
    assert verify(token, "demo-hospital", registry, now).exp == claims["exp"]
    with pytest.raises(ApiError) as expired:
        verify(token, "demo-hospital", registry, now + timedelta(seconds=906))
    assert expired.value.code == "INVALID_SIGNATURE"
    claims["exp"] += 1
    with pytest.raises(ApiError) as too_long:
        verify(signed(private, claims), "demo-hospital", registry, now)
    assert too_long.value.code == "INVALID_SIGNATURE"
