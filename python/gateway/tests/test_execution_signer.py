"""AUTH-05: signing key configuration fails closed."""

import json

import jwt
import pytest
from auth_support import keypair
from fastapi.testclient import TestClient

from svagrant_gateway.execution.signer import Signer, SigningConfigurationError
from svagrant_gateway.main import create_app
from svagrant_gateway.workflow import IllegalTransition, transition


def test_AUTH_05_missing_signer_stops_startup(monkeypatch):
    monkeypatch.delenv("SVAGRANT_GATEWAY_SIGNING_JWK_FILE")
    with pytest.raises(SigningConfigurationError):
        with TestClient(create_app()):
            pass


@pytest.mark.parametrize(
    "mode",
    [
        "missing",
        "bad_json",
        "public",
        "wrong_alg",
        "wrong_curve",
        "null",
        "bad_kid",
        "empty_kid",
    ],
)
def test_AUTH_05_invalid_signing_file(tmp_path, mode):
    path = tmp_path / "key.jwk"
    private, public = keypair()
    value = json.loads(jwt.algorithms.ECAlgorithm.to_jwk(private))
    if mode == "public":
        value = public
    elif mode == "wrong_alg":
        value["alg"] = "HS256"
    elif mode == "wrong_curve":
        value["crv"] = "P-384"
    elif mode == "null":
        value = None
    elif mode == "bad_kid":
        value["kid"] = 1
    elif mode == "empty_kid":
        value["kid"] = ""
    if mode != "missing":
        path.write_text(
            "{" if mode == "bad_json" else json.dumps(value), encoding="utf-8"
        )
    with pytest.raises(SigningConfigurationError):
        Signer(path)


def test_AUTH_12_only_definite_failure_allows_branch_retry():
    assert (
        transition(
            "branch", "EXECUTING", "READY_FOR_EXECUTION", execution_state="FAILED"
        )
        == "READY_FOR_EXECUTION"
    )
    for outcome in (None, "UNKNOWN", "SUCCEEDED", "IN_PROGRESS"):
        with pytest.raises(IllegalTransition):
            transition(
                "branch", "EXECUTING", "READY_FOR_EXECUTION", execution_state=outcome
            )
