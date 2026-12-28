"""U3 gateway hop: the cross-device request reaches the wallet service only."""

from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.parse import urlencode
from uuid import UUID

import pytest
from consent_support import ConsentFixture, FakeVerifier
from fastapi.testclient import TestClient
from test_consent import CLAIMS, Flow

from svagrant_gateway.consent import Challenge, ChallengeRequest, VerifierError
from svagrant_gateway.consent.verifier import check_cross_device
from svagrant_gateway.registry import load_registry
from svagrant_gateway.registry.models import ServiceRecord

ROOT = Path(__file__).resolve().parents[3]
ORIGIN = "http://hospital.svagrant.localhost"
REQUEST_URI = ORIGIN + "/oid4vp/requests/TEST_PRIVATE_REQUEST_" + "r" * 24
STATE = "TEST_PRIVATE_STATE_" + "s" * 24
NONCE = "TEST_PRIVATE_NONCE_" + "n" * 24


def link(request_uri: str = REQUEST_URI) -> str:
    return "openid4vp://?" + urlencode(
        {"client_id": "demo-hospital", "request_uri": request_uri}
    )


class CrossDeviceVerifier(FakeVerifier):
    """Returns the three request fields when asked, or whatever a test overrides."""

    def __init__(self, fixture: ConsentFixture) -> None:
        super().__init__(fixture)
        self.nonce = NONCE
        self.request_uri: str | None = REQUEST_URI
        self.openid4vp_uri: str | None = link()
        self.state: str | None = STATE
        self.always = False

    def create_challenge(
        self, service: ServiceRecord, request: ChallengeRequest
    ) -> Challenge:
        base = super().create_challenge(service, request)
        if not (request.cross_device or self.always):
            return base
        return Challenge(
            base.nonce,
            base.audience,
            base.expires_at,
            self.request_uri,
            self.openid4vp_uri,
            self.state,
        )


@pytest.fixture
def env():
    data = ConsentFixture()
    data.verifier = CrossDeviceVerifier(data)
    with TestClient(data.app(), base_url="https://gateway.test") as client:
        flow = Flow(data, client)
        yield flow
        flow.close()


def agent_surfaces(env: Flow, workflow_id: str, request_id: str) -> list[str]:
    headers = env.data.agent_headers()
    texts = [
        env.client.get(f"/api/v1/consents/{request_id}", headers=headers).text,
        env.client.get(f"/api/v1/workflows/{workflow_id}", headers=headers).text,
        env.client.get("/api/v1/citizen/activity", headers=env.owner_headers).text,
        env.client.get(
            f"/api/v1/citizen/consents/{request_id}", headers=env.owner_headers
        ).text,
        env.client.get(
            "/api/v1/wallet/consents/pending",
            params={"account_ref": str(env.data.owner.wallet_account)},
            headers=env.data.wallet_headers,
        ).text,
        repr(env.data.repository.audit_events),
    ]
    return texts


def test_VC_01_U3_hop_roundtrip(env: Flow) -> None:
    _, view = env.consent()
    response = env.decide(view["request_id"], cross_device=True)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["status"] == "APPROVED"
    assert body["request_uri"] == REQUEST_URI
    assert body["openid4vp_uri"] == link()
    assert body["state"] == STATE
    assert body["nonce"] == NONCE
    (_, asked) = env.data.verifier.calls[-1]
    assert asked.cross_device is True
    assert env.stored(view["request_id"]).state == "APPROVED"


def test_VC_08_U3_default_unchanged(env: Flow) -> None:
    _, view = env.consent()
    env.data.verifier.always = False
    response = env.decide(view["request_id"])
    assert response.status_code == 200
    body = response.json()
    assert set(body) == {
        "request_id",
        "status",
        "challenge_ref",
        "nonce",
        "audience",
        "expires_at",
    }
    (_, asked) = env.data.verifier.calls[-1]
    assert asked.cross_device is False


def test_VC_08_U3_rejection_carries_no_request_fields(env: Flow) -> None:
    _, view = env.consent()
    response = env.decide(
        view["request_id"], decision="REJECTED", approved_claims=[], cross_device=True
    )
    assert response.status_code == 200
    assert set(response.json()) == {
        "request_id",
        "status",
        "challenge_ref",
        "nonce",
        "audience",
        "expires_at",
    }
    assert response.json()["nonce"] is None
    assert env.data.verifier.calls == []


def referenced(uri: str) -> dict[str, str]:
    return {"request_uri": uri, "openid4vp_uri": link(uri)}


FAULTS = {
    "other_origin": referenced(
        "http://evil.svagrant.localhost/oid4vp/requests/" + "x" * 43
    ),
    "other_port": referenced(ORIGIN + ":9999/oid4vp/requests/" + "x" * 43),
    "bad_scheme": referenced("ftp://hospital.svagrant.localhost/r"),
    "plain_http_non_local": referenced("http://hospital.example/r"),
    "credentials_in_url": referenced("http://user:pw@hospital.svagrant.localhost/r"),
    "fragment": referenced(REQUEST_URI + "#frag"),
    "too_long": referenced(REQUEST_URI + "/" + "a" * 600),
    "missing_state": {"state": None},
    "short_state": {"state": "TEST_PRIVATE_short"},
    "state_bad_characters": {"state": STATE + " !"},
    "missing_request_uri": {"request_uri": None},
    "missing_link": {"openid4vp_uri": None},
    "link_other_scheme": {"openid4vp_uri": "https://wallet.example/?x=1"},
    "link_other_request_uri": {
        "openid4vp_uri": link(ORIGIN + "/oid4vp/requests/OTHER")
    },
}


@pytest.mark.parametrize("fault", sorted(FAULTS))
def test_VC_04_U3_bad_request_reference_is_refused_and_consent_stays_pending(
    env: Flow, fault: str
) -> None:
    workflow, view = env.consent()
    for name, value in FAULTS[fault].items():
        setattr(env.data.verifier, name, value)
    response = env.decide(view["request_id"], cross_device=True)
    assert response.status_code == 500
    assert response.json()["error"]["code"] == "INTERNAL_ERROR"
    text = response.text
    for secret in (REQUEST_URI, STATE, NONCE):
        assert secret not in text
    assert env.stored(view["request_id"]).state == "PENDING"
    assert env.data.repository.events == []
    assert env.branch_state(workflow["workflow_id"]) == "AWAITING_CONSENT"
    # The challenge reference was not consumed: a plain approval still works.
    retry = env.decide(view["request_id"])
    assert retry.status_code == 200
    assert "request_uri" not in retry.json()
    assert env.stored(view["request_id"]).state == "APPROVED"


def test_VC_04_U3_request_fields_without_ask_are_refused(env: Flow) -> None:
    _, view = env.consent()
    env.data.verifier.always = True
    response = env.decide(view["request_id"])
    assert response.status_code == 500
    assert response.json()["error"]["code"] == "INTERNAL_ERROR"
    assert env.stored(view["request_id"]).state == "PENDING"


def test_VC_04_U3_same_origin_reference_on_https_is_accepted() -> None:
    """Positive control for the origin rule: the registered https origin passes."""
    service = load_registry(ROOT / "registry/services").private("demo-hospital")
    secure = service.model_copy(
        update={"verification_endpoint": "https://hospital.svagrant.test/v"}
    )
    uri = "https://hospital.svagrant.test/oid4vp/requests/" + "q" * 43
    asked = ChallengeRequest(
        challenge_ref=UUID(int=1),
        consent_request_id=UUID(int=2),
        verification_request_id=UUID(int=3),
        workflow_id=UUID(int=4),
        operation="book_appointment",
        policy_version="1.0.0",
        required_claims=("date_of_birth",),
        expires_at=datetime.now(UTC) + timedelta(minutes=15),
        cross_device=True,
    )
    expires = datetime.now(UTC) + timedelta(minutes=5)
    check_cross_device(
        secure, asked, Challenge("n", "a", expires, uri, link(uri), STATE)
    )
    with pytest.raises(VerifierError):
        check_cross_device(
            secure, asked, Challenge("n", "a", expires, REQUEST_URI, link(), STATE)
        )


def test_CONS_U3_flag_only_via_wallet_route(env: Flow) -> None:
    workflow, view = env.consent()
    request_id = view["request_id"]
    citizen = env.client.post(
        f"/api/v1/citizen/consents/{request_id}/method",
        json={"method": "assisted_manual_registration", "cross_device": True},
        headers=env.owner_headers,
    )
    assert citizen.status_code == 422
    agent_decision = env.client.post(
        f"/api/v1/wallet/consents/{request_id}/decision",
        json={
            "wallet_account_ref": str(env.data.owner.wallet_account),
            "wallet_event_ref": "00000000-0000-4000-8000-000000000001",
            "decision": "APPROVED",
            "approved_claims": CLAIMS,
            "cross_device": True,
        },
        headers=env.data.agent_headers(),
    )
    assert agent_decision.status_code in {401, 403}
    agent_request = env.request(workflow["workflow_id"], cross_device=True)
    assert agent_request.status_code == 422
    assert env.data.verifier.calls == []
    assert env.stored(request_id).state == "PENDING"


def test_CONS_U3_citizen_method_choice_never_sends_the_flag(env: Flow) -> None:
    _, view = env.consent()
    chosen = env.client.post(
        f"/api/v1/citizen/consents/{view['request_id']}/method",
        json={"method": "assisted_manual_registration"},
        headers=env.owner_headers,
    )
    assert chosen.status_code == 200, chosen.text
    (_, asked) = env.data.verifier.calls[-1]
    assert asked.cross_device is False
    assert asked.verification_method == "assisted_manual"
    assert "request_uri" not in chosen.text


def test_PRIV_02_U3_agent_never_sees_request(env: Flow) -> None:
    workflow, view = env.consent()
    approved = env.decide(view["request_id"], cross_device=True)
    assert approved.status_code == 200
    # Positive control: the wallet response has every value.
    for value in (REQUEST_URI, STATE, NONCE, "openid4vp://"):
        assert value in approved.text
    headers = env.data.agent_headers()
    for path in (
        f"/api/v1/consents/{view['request_id']}",
        f"/api/v1/workflows/{workflow['workflow_id']}",
    ):
        reply = env.client.get(path, headers=headers)
        assert reply.status_code == 200
        for value in (REQUEST_URI, STATE, NONCE, "openid4vp", "TEST_PRIVATE_"):
            assert value not in reply.text


def test_PRIV_05_U3_no_agent_surface_leak(env: Flow) -> None:
    workflow, view = env.consent()
    assert env.decide(view["request_id"], cross_device=True).status_code == 200
    for text in agent_surfaces(env, workflow["workflow_id"], view["request_id"]):
        for value in (REQUEST_URI, STATE, NONCE, "openid4vp://", "TEST_PRIVATE_"):
            assert value not in text


def test_PRIV_05_U3_request_fields_are_not_stored(env: Flow) -> None:
    _, view = env.consent()
    assert env.decide(view["request_id"], cross_device=True).status_code == 200
    stored = repr(
        (
            env.data.repository.consents,
            env.data.repository.verifications,
            env.data.repository.events,
            env.data.repository.operations,
        )
    )
    for value in (REQUEST_URI, STATE, NONCE):
        assert value not in stored


def test_VC_08_U3_expired_challenge_is_still_refused_with_cross_device(
    env: Flow,
) -> None:
    _, view = env.consent()
    env.data.verifier.expires_at = env.data.now + timedelta(days=30)
    response = env.decide(view["request_id"], cross_device=True)
    assert response.status_code == 500
    assert env.stored(view["request_id"]).state == "PENDING"


def test_ISSUE_011_CONS_U3_reissue_carries_the_cross_device_request(env: Flow) -> None:
    _, view = env.consent()
    assert env.decide(view["request_id"], cross_device=True).status_code == 200
    response = env.client.post(
        f"/api/v1/wallet/consents/{view['request_id']}/challenge",
        json={
            "wallet_account_ref": str(env.data.owner.wallet_account),
            "cross_device": True,
        },
        headers=env.data.wallet_headers,
    )
    assert response.status_code == 200, response.text
    assert response.json()["request_uri"] == REQUEST_URI
    assert response.json()["state"] == STATE
    assert env.data.verifier.calls[-1][1].cross_device is True
