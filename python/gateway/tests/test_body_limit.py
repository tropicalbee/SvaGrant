"""BODY: real request parsing stops oversized input before auth or storage."""

import json
from collections.abc import Iterator
from unittest.mock import Mock
from uuid import uuid4

import pytest
from auth_support import AuthFixture
from fastapi.testclient import TestClient

from svagrant_gateway.delegation.idempotency import IdempotencyStore
from svagrant_gateway.main import create_app

LIMIT = 65536
TOO_LARGE = {"error": {"code": "PAYLOAD_TOO_LARGE", "message": "Request too large"}}


@pytest.fixture
def boundary() -> Iterator[tuple[TestClient, Mock, Mock, AuthFixture]]:
    data = AuthFixture()
    auth = Mock(wraps=data.repository)
    idempotency = Mock(wraps=IdempotencyStore())
    app = create_app()
    app.state.auth_repository = auth
    app.state.auth_config = data.config
    app.state.auth_clock = data.clock
    app.state.idempotency = idempotency
    # These checks use parsing and real auth dependencies without starting SQL.
    client = TestClient(app, raise_server_exceptions=False)
    try:
        yield client, auth, idempotency, data
    finally:
        client.close()


def body_of_size(value: dict[str, str], size: int) -> bytes:
    encoded = json.dumps(value).encode("ascii")
    assert len(encoded) <= size
    return encoded + b" " * (size - len(encoded))


def test_BODY_01_content_length_rejected_before_auth_repository(
    boundary: tuple[TestClient, Mock, Mock, AuthFixture],
) -> None:
    client, auth, idempotency, data = boundary
    response = client.post(
        "/api/v1/citizen-sessions",
        content=body_of_size({"assertion": data.assertion()}, LIMIT + 1),
        headers={"Content-Type": "application/json"},
    )
    assert response.request.headers["content-length"] == str(LIMIT + 1)
    assert response.status_code == 413
    assert response.json() == TOO_LARGE
    assert auth.mock_calls == []
    assert idempotency.mock_calls == []


def test_BODY_02_stream_without_content_length_is_rejected(
    boundary: tuple[TestClient, Mock, Mock, AuthFixture],
) -> None:
    client, auth, idempotency, data = boundary
    body = body_of_size({"assertion": data.assertion()}, LIMIT + 1)

    def chunks() -> Iterator[bytes]:
        yield body[:32768]
        yield body[32768:]

    response = client.post(
        "/api/v1/citizen-sessions",
        content=chunks(),
        headers={"Content-Type": "application/json"},
    )
    assert "content-length" not in response.request.headers
    assert response.status_code == 413
    assert response.json() == TOO_LARGE
    assert auth.mock_calls == []
    assert idempotency.mock_calls == []


def test_BODY_03_exact_limit_is_accepted_for_real_login(
    boundary: tuple[TestClient, Mock, Mock, AuthFixture],
) -> None:
    client, auth, _idempotency, data = boundary
    response = client.post(
        "/api/v1/citizen-sessions",
        content=body_of_size({"assertion": data.assertion()}, LIMIT),
        headers={"Content-Type": "application/json"},
    )
    assert response.request.headers["content-length"] == str(LIMIT)
    assert response.status_code == 201
    assert set(response.json()) == {"csrf_token", "expires_at"}
    auth.user_by_wallet.assert_called_once_with(data.wallet_account)
    assert len(data.repository.sessions) == 1


@pytest.mark.parametrize("authenticated", [False, True])
def test_BODY_04_agent_body_rejected_before_auth_and_idempotency(
    boundary: tuple[TestClient, Mock, Mock, AuthFixture], authenticated: bool
) -> None:
    client, auth, idempotency, data = boundary
    headers = {
        "Content-Type": "application/json",
        "Idempotency-Key": str(uuid4()),
    }
    if authenticated:
        headers["Authorization"] = "Bearer " + data.tokens["agent"]
    response = client.post(
        "/api/v1/workflows",
        content=body_of_size(
            {
                "subject_ref": str(data.user_id),
                "service_id": "demo-hospital",
                "operation": "book_appointment",
            },
            LIMIT + 1,
        ),
        headers=headers,
    )
    assert response.status_code == 413
    assert response.json() == TOO_LARGE
    assert auth.mock_calls == []
    assert idempotency.mock_calls == []
