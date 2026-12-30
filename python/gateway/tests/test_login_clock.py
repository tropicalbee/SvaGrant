"""AUTH-01 / ISSUE-064: a small clock difference signs in; expiry stays strict."""

import pytest
from auth_support import AuthFixture
from fastapi.testclient import TestClient
from test_auth import auth_app


@pytest.mark.parametrize(
    "ahead, expired_by, status",
    [(1, None, 201), (5, None, 201), (6, None, 401), (0, 0, 401), (0, 1, 401)],
)
def test_AUTH_01_assertion_clock_difference(ahead, expired_by, status) -> None:
    data = AuthFixture()
    now = int(data.now.timestamp())
    data.now = data.now.replace(microsecond=0)
    issued = now + ahead if expired_by is None else now - 30
    expires = issued + 30 if expired_by is None else now - expired_by
    assertion = data.assertion(iat=issued, exp=expires, auth_time=issued)
    with TestClient(auth_app(data), base_url="https://testserver") as client:
        response = client.post(
            "/api/v1/citizen-sessions", json={"assertion": assertion}
        )
        assert response.status_code == status
        if status == 201:
            session = next(iter(data.repository.sessions.values()))
            # Usable at once for an approval, which refuses a sign-in in the future.
            assert session.reauthenticated_at <= data.now
