"""Ensure the configured fresh scratch basetemp has its parent directory."""

import json
from pathlib import Path

import jwt
import pytest
from auth_support import keypair

from svagrant_gateway.auth.principals import digest


def pytest_sessionstart(session: pytest.Session) -> None:
    basetemp = session.config.getoption("basetemp")
    if basetemp:
        Path(basetemp).parent.mkdir(parents=True, exist_ok=True)


@pytest.fixture(scope="session")
def auth_public_jwk() -> dict:
    return keypair()[1]


@pytest.fixture(autouse=True)
def auth_environment(
    monkeypatch: pytest.MonkeyPatch, auth_public_jwk: dict, gateway_signing_file: Path
) -> None:
    # Valid configuration is always parsed at startup. Constructing an engine is
    # lazy; these existing public-route tests never connect to this dummy URL.
    monkeypatch.setenv("SVAGRANT_WALLET_AUTH_PUBLIC_JWK", json.dumps(auth_public_jwk))
    monkeypatch.setenv("SVAGRANT_GATEWAY_SIGNING_JWK_FILE", str(gateway_signing_file))
    monkeypatch.setenv(
        "SVAGRANT_WALLET_SERVICE_TOKEN_SHA256", digest("test-wallet-config")
    )
    monkeypatch.setenv(
        "SVAGRANT_HOSPITAL_SERVICE_TOKEN_SHA256", digest("test-hospital-config")
    )
    monkeypatch.setenv(
        "SVAGRANT_ATTENDANT_SERVICE_TOKEN_SHA256", digest("test-attendant-config")
    )
    monkeypatch.setenv("TEST_PRIVATE_REGISTRY_AUTH_ENV", digest("test-custom-config"))
    monkeypatch.setenv(
        "DATABASE_URL_GATEWAY",
        "postgresql+psycopg://gateway_app@127.0.0.1/svagrant_gateway",
    )


@pytest.fixture(scope="session")
def gateway_signing_file(tmp_path_factory: pytest.TempPathFactory) -> Path:
    path = tmp_path_factory.mktemp("gateway-key") / "key.jwk"
    path.write_text(
        jwt.algorithms.ECAlgorithm.to_jwk(keypair()[0], as_dict=False), encoding="utf-8"
    )
    return path
