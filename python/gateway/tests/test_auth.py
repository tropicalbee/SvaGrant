"""PRIV-08 / CONS-10: actual JWT, prefix, session, CSRF and object guards."""

import json
import logging
from dataclasses import replace
from datetime import timedelta
from pathlib import Path
from typing import Annotated
from uuid import uuid4

import jwt
import pytest
import yaml
from auth_support import AuthFixture, keypair
from cryptography.hazmat.primitives import serialization
from fastapi import Depends
from fastapi.testclient import TestClient

from svagrant_gateway.auth import (
    AgentPrincipal,
    AuthConfigurationError,
    CitizenPrincipal,
    ServicePrincipal,
    WalletServicePrincipal,
    agent_principal,
    citizen_principal,
    service_principal,
    wallet_service_principal,
)
from svagrant_gateway.auth.authorization import (
    ConsentAccess,
    WorkflowAccess,
    can_agent_view_consent_request,
    can_view_consent,
    can_view_consent_history,
    can_view_workflow,
    require_visible,
)
from svagrant_gateway.auth.config import AgentRecord, load_auth_config
from svagrant_gateway.auth.principals import COOKIE, digest
from svagrant_gateway.auth.repository import Identity
from svagrant_gateway.main import create_app
from svagrant_gateway.registry import load_registry
from svagrant_gateway.registry.errors import ApiError

ROOT = Path(__file__).resolve().parents[3]


def auth_app(data: AuthFixture):
    app = create_app(
        auth_repository=data.repository, auth_config=data.config, auth_clock=data.clock
    )

    @app.api_route("/test/citizen", methods=["GET", "POST", "PUT", "PATCH", "DELETE"])
    def citizen(
        principal: Annotated[CitizenPrincipal, Depends(citizen_principal)],
    ) -> dict:
        return {"kind": principal.kind, "ref": str(principal.ref)}

    @app.get("/test/agent")
    def agent(principal: Annotated[AgentPrincipal, Depends(agent_principal)]) -> dict:
        return {"kind": principal.kind, "ref": str(principal.ref)}

    @app.get("/test/wallet")
    def wallet(
        principal: Annotated[WalletServicePrincipal, Depends(wallet_service_principal)],
    ) -> dict:
        return {"kind": principal.kind, "ref": principal.ref}

    @app.get("/test/service")
    def service(
        principal: Annotated[ServicePrincipal, Depends(service_principal)],
    ) -> dict:
        return {"kind": principal.kind, "ref": principal.ref}

    return app


def login(client: TestClient, data: AuthFixture) -> tuple[str, str]:
    response = client.post(
        "/api/v1/citizen-sessions", json={"assertion": data.assertion()}
    )
    assert response.status_code == 201
    return client.cookies[COOKIE], response.json()["csrf_token"]


@pytest.mark.parametrize(
    "kind", ["agent", "wallet", "hospital", "attendant", "citizen"]
)
@pytest.mark.parametrize("context", ["agent", "wallet", "service", "citizen"])
def test_PRIV_08_four_contexts_are_isolated(kind: str, context: str) -> None:
    data = AuthFixture()
    with TestClient(auth_app(data), base_url="https://gateway.test") as client:
        if kind == "citizen":
            login(client, data)
            headers = {}
        else:
            headers = {"Authorization": "Bearer " + data.tokens[kind]}
        response = client.get("/test/" + context, headers=headers)
    expected = {
        "agent": "agent",
        "wallet": "wallet",
        "hospital": "service",
        "attendant": "service",
        "citizen": "citizen",
    }[kind]
    assert response.status_code == (200 if context == expected else 401)
    if context == expected:
        ref = {
            "agent": str(data.agent_id),
            "wallet": "wallet-auth",
            "hospital": "demo-hospital",
            "attendant": "demo-attendant",
            "citizen": str(data.user_id),
        }[kind]
        assert response.json()["ref"] == ref
    else:
        assert response.json() == {
            "error": {"code": "UNAUTHENTICATED", "message": "Authentication required"}
        }
    assert data.repository.closed


def test_PRIV_08_login_cookie_absolute_session_and_hash_only_storage() -> None:
    data = AuthFixture()
    with TestClient(auth_app(data), base_url="https://gateway.test") as client:
        assertion = data.assertion(jti="PRIVACY_JTI_MARKER")
        response = client.post(
            "/api/v1/citizen-sessions", json={"assertion": assertion}
        )
        assert response.status_code == 201
        header = response.headers["set-cookie"]
        assert header.startswith(COOKIE + "=")
        for attribute in (
            "HttpOnly",
            "Secure",
            "SameSite=strict",
            "Path=/",
            "Max-Age=1800",
        ):
            assert attribute in header
        assert "Domain=" not in header
        assert response.headers["cache-control"] == "no-store"
        token = client.cookies[COOKIE]
        csrf = response.json()["csrf_token"]
        stored = data.repository.sessions[digest(token)]
        assert stored.csrf_sha256 == digest(csrf)
        assert stored.expires_at - stored.issued_at == timedelta(minutes=30)
        assert digest("PRIVACY_JTI_MARKER") in data.repository.assertions
        persisted = repr(data.repository.sessions) + repr(data.repository.assertions)
        assert all(
            value not in persisted
            for value in (token, csrf, assertion, "PRIVACY_JTI_MARKER")
        )
        assert client.get("/test/citizen").status_code == 200
        data.now += timedelta(minutes=30)
        assert client.get("/test/citizen").status_code == 401


@pytest.mark.parametrize(
    "case",
    [
        "aud",
        "iss",
        "expired",
        "too_long",
        "future_iat",
        "missing_jti",
        "empty_jti",
        "missing_exp",
        "unknown_key",
        "none",
        "hs256",
        "bad_sub",
        "unknown_user",
        "inactive_user",
        "iat_type",
    ],
)
def test_PRIV_08_invalid_assertions_are_rejected(case: str) -> None:
    data = AuthFixture()
    issued = int(data.now.timestamp())
    claims = {
        "iss": "wallet-auth",
        "aud": "svagrant-gateway",
        "sub": str(data.wallet_account),
        "jti": str(uuid4()),
        "iat": issued,
        "exp": issued + 60,
    }
    key, algorithm = data.key, "ES256"
    if case in {"aud", "iss"}:
        claims[case] = "PRIVACY_ASSERTION_MARKER"
    elif case == "expired":
        claims.update(iat=issued - 61, exp=issued - 1)
    elif case == "too_long":
        claims["exp"] = issued + 61
    elif case == "future_iat":
        claims.update(iat=issued + 10, exp=issued + 60)
    elif case == "missing_jti":
        claims.pop("jti")
    elif case == "empty_jti":
        claims["jti"] = ""
    elif case == "missing_exp":
        claims.pop("exp")
    elif case == "unknown_key":
        key = keypair()[0]
    elif case == "none":
        key, algorithm = "", "none"
    elif case == "hs256":
        key = data.key.public_key().public_bytes(
            serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
        )
        algorithm = "HS256"
    elif case == "bad_sub":
        claims["sub"] = "PRIVACY_ASSERTION_MARKER"
    elif case == "unknown_user":
        claims["sub"] = str(uuid4())
    elif case == "inactive_user":
        data.repository.users[data.wallet_account] = Identity(data.user_id, False)
    elif case == "iat_type":
        claims["iat"] = str(issued)
    if algorithm == "HS256":
        # Adversarial construction uses PyJWT's real HMAC signer directly:
        # encode() itself refuses asymmetric key bytes before an attack is sent.
        encoded = b".".join(
            jwt.utils.base64url_encode(json.dumps(value).encode())
            for value in ({"alg": "HS256", "typ": "JWT"}, claims)
        )
        signature = jwt.algorithms.get_default_algorithms()["HS256"].sign(encoded, key)
        assertion = (encoded + b"." + jwt.utils.base64url_encode(signature)).decode()
    else:
        assertion = jwt.encode(claims, key, algorithm=algorithm)
    with TestClient(auth_app(data), base_url="https://gateway.test") as client:
        response = client.post(
            "/api/v1/citizen-sessions", json={"assertion": assertion}
        )
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "UNAUTHENTICATED"
    assert (
        assertion not in response.text
        and "PRIVACY_ASSERTION_MARKER" not in response.text
    )
    assert not data.repository.sessions


def test_PRIV_08_assertion_replay_remains_blocked_after_logout() -> None:
    data = AuthFixture()
    assertion = data.assertion()
    with TestClient(auth_app(data), base_url="https://gateway.test") as client:
        response = client.post(
            "/api/v1/citizen-sessions", json={"assertion": assertion}
        )
        csrf = response.json()["csrf_token"]
        assert response.status_code == 201
        assert (
            client.post(
                "/api/v1/citizen-sessions", json={"assertion": assertion}
            ).status_code
            == 401
        )
        old_token = client.cookies[COOKIE]
        response = client.delete(
            "/api/v1/citizen-sessions/current", headers={"X-CSRF-Token": csrf}
        )
        assert response.status_code == 204
        assert COOKIE not in client.cookies
        assert data.repository.sessions[digest(old_token)].revoked_at is not None
        client.cookies.set(COOKIE, old_token, domain="gateway.test", path="/")
        assert client.get("/test/citizen").status_code == 401
        assert (
            client.post(
                "/api/v1/citizen-sessions", json={"assertion": assertion}
            ).status_code
            == 401
        )
        assert len(data.repository.sessions) == 1


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE"])
@pytest.mark.parametrize("csrf_case", ["correct", "missing", "wrong", "other_session"])
def test_PRIV_08_csrf_required_on_every_state_change(
    method: str, csrf_case: str
) -> None:
    data = AuthFixture()
    with TestClient(auth_app(data), base_url="https://gateway.test") as client:
        _, other_csrf = login(client, data)
        _, csrf = login(client, data)
        headers = {
            "X-CSRF-Token": csrf
            if csrf_case == "correct"
            else other_csrf
            if csrf_case == "other_session"
            else "PRIVACY_CSRF_MARKER"
        }
        if csrf_case == "missing":
            headers = {}
        response = client.request(method, "/test/citizen", headers=headers)
        assert response.status_code == (200 if csrf_case == "correct" else 403)
        assert "PRIVACY_CSRF_MARKER" not in response.text
        assert client.get("/test/citizen").status_code == 200


@pytest.mark.parametrize("kind", ["citizen", "agent"])
def test_PRIV_08_deactivated_identity_and_unknown_agent_are_rejected(kind: str) -> None:
    data = AuthFixture()
    with TestClient(auth_app(data), base_url="https://gateway.test") as client:
        login(client, data)
        if kind == "citizen":
            data.repository.users[data.wallet_account] = Identity(data.user_id, False)
            response = client.get("/test/citizen")
        else:
            data.repository.agents[data.agent_ref] = Identity(data.agent_id, False)
            headers = {"Authorization": "Bearer " + data.tokens["agent"]}
            response = client.get("/test/agent", headers=headers)
            data.repository.agents.clear()
            assert client.get("/test/agent", headers=headers).status_code == 401
    assert response.status_code == 401


@pytest.mark.parametrize(
    "header",
    [
        "",
        "Bearer garbage",
        "Basic PRIVACY_TOKEN_MARKER",
        "Bearer sga_" + "x" * 42,
        "Bearer sgw_" + "x" * 43,
        "Bearer sgs_" + "x" * 43,
    ],
)
def test_PRIV_08_unknown_and_malformed_tokens_fail_closed(header: str) -> None:
    data = AuthFixture()
    with TestClient(auth_app(data), base_url="https://gateway.test") as client:
        for context in ("agent", "wallet", "service", "citizen"):
            response = client.get("/test/" + context, headers={"Authorization": header})
            assert response.status_code == 401
            assert "PRIVACY_TOKEN_MARKER" not in response.text


def test_PRIV_08_tokens_assertions_and_cookies_never_reach_logs_or_errors(
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.DEBUG)
    data = AuthFixture()
    assertion = data.assertion()
    with TestClient(auth_app(data), base_url="https://gateway.test") as client:
        response = client.post(
            "/api/v1/citizen-sessions", json={"assertion": assertion}
        )
        token, csrf = client.cookies[COOKIE], response.json()["csrf_token"]
        responses = [
            client.post(
                "/test/citizen", headers={"X-CSRF-Token": "PRIVACY_CSRF_MARKER"}
            ),
            client.get(
                "/test/agent",
                headers={"Authorization": "Bearer " + data.tokens["wallet"]},
            ),
            client.post(
                "/api/v1/citizen-sessions",
                json={"assertion": assertion, "unexpected": "PRIVACY_BODY_MARKER"},
            ),
        ]
    text = caplog.text + "".join(
        response.text + str(response.headers) for response in responses
    )
    for value in [
        token,
        csrf,
        assertion,
        *data.tokens.values(),
        "PRIVACY_CSRF_MARKER",
        "PRIVACY_BODY_MARKER",
    ]:
        assert value not in text
    assert [response.status_code for response in responses] == [403, 401, 422]


@pytest.mark.parametrize(
    "case",
    [
        "missing_key",
        "missing_hash",
        "private_key",
        "bad_curve",
        "bad_hash",
        "missing_service",
        "bad_agent",
        "missing_agents",
        "missing_database",
    ],
)
def test_PRIV_08_missing_or_invalid_auth_config_stops_startup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    if case == "missing_key":
        monkeypatch.delenv("SVAGRANT_WALLET_AUTH_PUBLIC_JWK")
    elif case == "missing_hash":
        monkeypatch.delenv("SVAGRANT_WALLET_SERVICE_TOKEN_SHA256")
    elif case in {"private_key", "bad_curve"}:
        _, public = keypair()
        public["d" if case == "private_key" else "crv"] = "PRIVACY_CONFIG_MARKER"
        monkeypatch.setenv("SVAGRANT_WALLET_AUTH_PUBLIC_JWK", json.dumps(public))
    elif case == "bad_hash":
        monkeypatch.setenv(
            "SVAGRANT_WALLET_SERVICE_TOKEN_SHA256", "PRIVACY_CONFIG_MARKER"
        )
    elif case == "missing_service":
        monkeypatch.delenv("SVAGRANT_HOSPITAL_SERVICE_TOKEN_SHA256")
    elif case == "bad_agent":
        (tmp_path / "bad-agent.yaml").write_text(
            yaml.safe_dump(
                {
                    "principal_ref": str(uuid4()),
                    "credential_sha256": "PRIVACY_CONFIG_MARKER",
                }
            ),
            encoding="utf-8",
        )
        monkeypatch.setenv("SVAGRANT_AGENTS_DIR", str(tmp_path))
    elif case == "missing_agents":
        monkeypatch.setenv("SVAGRANT_AGENTS_DIR", str(tmp_path / "missing"))
    elif case == "missing_database":
        monkeypatch.delenv("DATABASE_URL_GATEWAY")
    with pytest.raises(AuthConfigurationError) as caught:
        with TestClient(create_app()):
            pass
    assert str(caught.value) == "Invalid authentication configuration"


def test_PRIV_08_environment_config_uses_hashes_only() -> None:
    registry = load_registry(ROOT / "registry/services")
    config = load_auth_config(ROOT, registry)
    assert len(config.agents) == 1
    assert set(config.services) == {"demo-hospital", "demo-attendant"}
    assert len(config.wallet_service_sha256) == 64


@pytest.mark.parametrize("context", ["agent", "wallet", "service"])
def test_PRIV_08_prefix_is_required_even_when_configured_hash_matches_other_context(
    context: str,
) -> None:
    data = AuthFixture()
    if context == "agent":
        token = data.tokens["wallet"]
        data.config = replace(
            data.config,
            agents=(
                AgentRecord(
                    principal_ref=data.agent_ref, credential_sha256=digest(token)
                ),
            ),
            wallet_service_sha256=digest("other-wallet-configuration"),
        )
    elif context == "wallet":
        token = data.tokens["agent"]
        data.config = replace(
            data.config, agents=(), wallet_service_sha256=digest(token)
        )
    else:
        token = data.tokens["agent"]
        data.config = replace(
            data.config,
            agents=(),
            services={
                "demo-hospital": digest(token),
                "demo-attendant": data.config.services["demo-attendant"],
            },
        )
    with TestClient(auth_app(data), base_url="https://gateway.test") as client:
        response = client.get(
            "/test/" + context, headers={"Authorization": "Bearer " + token}
        )
    assert response.status_code == 401


@pytest.mark.parametrize("cookie", ["", "PRIVACY_COOKIE_MARKER", "x" * 43])
def test_PRIV_08_unknown_or_malformed_cookie_is_rejected(cookie: str) -> None:
    data = AuthFixture()
    with TestClient(auth_app(data), base_url="https://gateway.test") as client:
        client.cookies.set(COOKIE, cookie, domain="gateway.test", path="/")
        response = client.get("/test/citizen")
    assert response.status_code == 401
    assert "PRIVACY_COOKIE_MARKER" not in response.text


@pytest.mark.parametrize(
    "kind,allowed",
    [
        ("owner", True),
        ("participant", True),
        ("stranger", False),
        ("agent", True),
        ("other_agent", False),
        ("wallet", False),
        ("service", False),
    ],
)
def test_PRIV_08_workflow_and_private_reference_access_returns_404(
    kind: str, allowed: bool
) -> None:
    owner, participant, agent = uuid4(), uuid4(), uuid4()
    row = WorkflowAccess(owner, agent, frozenset({participant}))
    principals = {
        "owner": CitizenPrincipal(owner),
        "participant": CitizenPrincipal(participant),
        "stranger": CitizenPrincipal(uuid4()),
        "agent": AgentPrincipal(agent),
        "other_agent": AgentPrincipal(uuid4()),
        "wallet": WalletServicePrincipal(),
        "service": ServicePrincipal("demo-hospital"),
    }
    result = can_view_workflow(principals[kind], row)
    assert result is allowed
    if allowed:
        require_visible(result)
    else:
        with pytest.raises(ApiError) as caught:
            require_visible(result)
        assert caught.value.code == "NOT_FOUND"


def test_CONS_10_consent_history_is_subject_only_with_separate_agent_status_view() -> (
    None
):
    subject, agent = uuid4(), uuid4()
    consent = ConsentAccess(subject)
    workflow = WorkflowAccess(subject, agent, frozenset())
    assert can_view_consent_history(CitizenPrincipal(subject), consent)
    assert can_view_consent(CitizenPrincipal(subject), consent)
    for principal in (
        CitizenPrincipal(uuid4()),
        AgentPrincipal(agent),
        WalletServicePrincipal(),
        ServicePrincipal("demo-hospital"),
    ):
        assert not can_view_consent(principal, consent)
        with pytest.raises(ApiError) as caught:
            require_visible(can_view_consent_history(principal, consent))
        assert caught.value.code == "NOT_FOUND"
    assert can_agent_view_consent_request(AgentPrincipal(agent), workflow)
    for principal in (
        CitizenPrincipal(subject),
        AgentPrincipal(uuid4()),
        WalletServicePrincipal(),
        ServicePrincipal("demo-hospital"),
    ):
        assert not can_agent_view_consent_request(principal, workflow)


def test_AUTH_MCP_whoami_returns_only_the_agent_identity() -> None:
    data = AuthFixture()
    with TestClient(auth_app(data), base_url="https://gateway.test") as client:
        response = client.get(
            "/api/v1/agent/whoami",
            headers={"Authorization": "Bearer " + data.tokens["agent"]},
        )
    assert response.status_code == 200
    # The registered ref, as the operator sees it in the agent file, not the row id.
    assert data.agent_ref != data.agent_id
    assert response.json() == {"principal_ref": str(data.agent_ref), "kind": "agent"}
    assert response.headers["cache-control"] == "no-store"


@pytest.mark.parametrize("kind", ["none", "wallet", "hospital", "attendant", "citizen"])
def test_AUTH_MCP_whoami_rejects_every_non_agent_credential(kind: str) -> None:
    data = AuthFixture()
    with TestClient(auth_app(data), base_url="https://gateway.test") as client:
        headers = {}
        if kind == "citizen":
            login(client, data)
        elif kind != "none":
            headers = {"Authorization": "Bearer " + data.tokens[kind]}
        response = client.get("/api/v1/agent/whoami", headers=headers)
    assert response.status_code == 401
    assert response.json() == {
        "error": {"code": "UNAUTHENTICATED", "message": "Authentication required"}
    }
