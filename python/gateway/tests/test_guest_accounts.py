"""AUTH-01 / PRIV-08: practice accounts the wallet service makes, ended on time."""

from datetime import timedelta
from uuid import UUID, uuid4

from auth_support import AuthFixture
from fastapi.testclient import TestClient
from test_auth import auth_app

ACCOUNTS = "/api/v1/wallet/accounts"


def setup() -> tuple[AuthFixture, TestClient]:
    data = AuthFixture()
    return data, TestClient(auth_app(data), base_url="https://testserver")


def wallet(data: AuthFixture) -> dict:
    return {"Authorization": "Bearer " + data.tokens["wallet"]}


def body(data: AuthFixture, account: str, hours: float = 24) -> dict:
    return {
        "account_ref": account,
        "guest_expires_at": (data.now + timedelta(hours=hours)).isoformat(),
    }


def test_AUTH_01_guest_account_is_made_once_and_the_call_repeats() -> None:
    data, client = setup()
    account = str(uuid4())
    with client:
        first = client.post(ACCOUNTS, json=body(data, account), headers=wallet(data))
        again = client.post(ACCOUNTS, json=body(data, account), headers=wallet(data))
        assert (first.status_code, again.status_code) == (201, 200)
        assert first.json() == again.json() == {"status": "READY"}
        moved = client.post(
            ACCOUNTS, json=body(data, account, 25), headers=wallet(data)
        )
        assert moved.status_code == 409
    user = data.repository.users[UUID(account)]
    assert user.calendar_ref not in (None, user.ref)


def test_AUTH_01_account_route_refuses_other_callers_and_real_accounts() -> None:
    data, client = setup()
    with client:
        for kind in ("agent", "hospital"):
            refused = client.post(
                ACCOUNTS,
                json=body(data, str(uuid4())),
                headers={"Authorization": "Bearer " + data.tokens[kind]},
            )
            assert refused.status_code == 401
        real = client.post(
            ACCOUNTS,
            json=body(data, str(data.wallet_account)),
            headers=wallet(data),
        )
        assert real.status_code == 409
        for hours in (-1, 0, 26):
            out = client.post(
                ACCOUNTS, json=body(data, str(uuid4()), hours), headers=wallet(data)
            )
            assert out.status_code == 422
        extra = body(data, str(uuid4())) | {"calendar_ref": str(uuid4())}
        assert (
            client.post(ACCOUNTS, json=extra, headers=wallet(data)).status_code == 422
        )
    assert data.repository.users[data.wallet_account].guest_expires_at is None


def test_AUTH_01_an_expired_guest_loses_sign_in_and_live_session() -> None:
    data, client = setup()
    data.wallet_account = uuid4()
    with client:
        client.post(
            ACCOUNTS,
            json=body(data, str(data.wallet_account)),
            headers=wallet(data),
        )
        data.now += timedelta(hours=23, minutes=50)
        signed_in = client.post(
            "/api/v1/citizen-sessions", json={"assertion": data.assertion()}
        )
        assert signed_in.status_code == 201
        assert client.get("/test/citizen").status_code == 200
        data.now += timedelta(minutes=10)
        assert client.get("/test/citizen").status_code == 401
        late = client.post(
            "/api/v1/citizen-sessions", json={"assertion": data.assertion()}
        )
        assert late.status_code == 401
