"""AUTH-05: public routes are limited by address; machine credentials are not."""

from datetime import UTC, datetime, timedelta

import pytest
from auth_support import AuthFixture
from fastapi.testclient import TestClient

from svagrant_gateway.main import create_app
from svagrant_gateway.rate_limit import (
    Counter,
    RateLimiter,
    source_address,
    trusted_proxies,
)

SIGN_IN = "/api/v1/citizen-sessions"
NOW = datetime(2026, 1, 1, tzinfo=UTC)


def client(data: AuthFixture, **options) -> TestClient:
    app = create_app(
        auth_repository=data.repository,
        auth_config=data.config,
        auth_clock=data.clock,
        **options,
    )
    return TestClient(app, base_url="https://testserver")


@pytest.mark.parametrize(
    "method, path, allowed",
    [
        ("get", "/api/v1/services", 60),
        ("post", "/api/v1/workflows", 20),
        ("post", SIGN_IN, 10),
    ],
)
def test_AUTH_05_each_class_is_refused_past_its_limit(method, path, allowed) -> None:
    data = AuthFixture()
    with client(data, rate_limits=True) as http:
        for _ in range(allowed):
            assert http.request(method, path, json={}).status_code != 429
        refused = http.request(method, path, json={})
        assert refused.status_code == 429
        assert refused.json()["error"]["code"] == "RATE_LIMITED"
        assert refused.headers["retry-after"] == "60"
        assert http.get("/healthz").status_code == 200
        data.now += timedelta(seconds=60)
        assert http.request(method, path, json={}).status_code != 429


def test_AUTH_05_only_a_real_machine_credential_is_not_limited() -> None:
    data = AuthFixture()
    with client(data, rate_limits=True) as http:
        for kind in ("agent", "wallet", "hospital"):
            headers = {"Authorization": "Bearer " + data.tokens[kind]}
            for _ in range(25):
                response = http.post("/api/v1/workflows", json={}, headers=headers)
                assert response.status_code != 429
        forged = {"Authorization": "Bearer sga_" + "x" * 43}
        codes = [
            http.post("/api/v1/workflows", json={}, headers=forged).status_code
            for _ in range(21)
        ]
        assert codes[-1] == 429


@pytest.mark.parametrize("off", [False, True])
def test_AUTH_05_limits_can_be_switched_off(monkeypatch, off) -> None:
    if off:
        monkeypatch.setenv("SVAGRANT_RATE_LIMITS", "off")
    with client(AuthFixture(), rate_limits=True) as http:
        codes = {http.post(SIGN_IN, json={}).status_code for _ in range(12)}
    assert (429 in codes) is not off


def test_AUTH_05_a_forwarded_address_counts_only_from_a_trusted_proxy() -> None:
    proxies = trusted_proxies("127.0.0.1, 10.0.0.0/8")
    header = "203.0.113.9, 198.51.100.7, 10.0.0.2"
    assert source_address("127.0.0.1", header, ()) == "127.0.0.1"
    assert source_address("192.0.2.1", header, proxies) == "192.0.2.1"
    # The caller's own claim, left of what the proxy saw, is ignored.
    assert source_address("127.0.0.1", header, proxies) == "198.51.100.7"
    assert source_address("127.0.0.1", "not-an-address", proxies) == "127.0.0.1"


def test_AUTH_05_the_counters_stay_bounded() -> None:
    counter = Counter(1, 60, capacity=3)
    for number in range(10):
        assert counter.take(str(number), NOW) == 0
    assert len(counter.rows) == 3
    assert counter.take("9", NOW) == 60


def test_AUTH_05_every_forwarded_line_is_read(monkeypatch) -> None:
    """A proxy that adds its own header line, after one the caller made up."""
    monkeypatch.setenv("SVAGRANT_TRUSTED_PROXY", "127.0.0.1")
    limiter = RateLimiter()
    limiter.counters["read"] = Counter(1, 60)
    config = AuthFixture().config

    def wait(made_up: str) -> int:
        scope = {
            "method": "GET",
            "path": "/api/v1/services",
            "client": ("127.0.0.1", 50000),
            "headers": [
                (b"x-forwarded-for", made_up.encode()),
                (b"x-forwarded-for", b"198.51.100.7"),
            ],
        }
        return limiter.wait(scope, config, NOW)

    assert wait("203.0.113.1") == 0
    assert wait("203.0.113.2") > 0
