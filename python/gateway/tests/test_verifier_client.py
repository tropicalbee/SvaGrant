"""CONS-06 verifier client: redirects, response shape, timeout and credential scope."""

import io
import json
import urllib.parse
import urllib.request
from datetime import UTC, datetime, timedelta, timezone
from http.client import HTTPMessage
from pathlib import Path
from uuid import uuid4

import pytest

from svagrant_gateway.consent import (
    ChallengeRequest,
    HttpVerifierClient,
    VerifierError,
)
from svagrant_gateway.registry import load_registry

ROOT = Path(__file__).resolve().parents[3]
TOKEN = "sgg_" + "T" * 43
NONCE = "TEST_NONCE_" + "n" * 32
# A consent end with microseconds, given in another zone than UTC.
EXPIRES = datetime(2026, 12, 4, 12, 0, 0, 123456, timezone(timedelta(hours=2)))


class Reply(io.BytesIO):
    def __init__(self, code: int, body: bytes, headers: dict[str, str]) -> None:
        super().__init__(body)
        self.code = code
        self.status = code
        self.msg = "reply"
        self.url = "http://hospital.svagrant.localhost/verifications/challenges"
        self.message = HTTPMessage()
        for name, value in headers.items():
            self.message[name] = value

    def info(self) -> HTTPMessage:
        return self.message

    def geturl(self) -> str:
        return self.url


class FakeHttp(urllib.request.HTTPHandler):
    def __init__(self, *replies: Reply | Exception) -> None:
        super().__init__()
        self.replies = list(replies)
        self.requests: list[urllib.request.Request] = []

    def http_open(self, req: urllib.request.Request) -> Reply:
        self.requests.append(req)
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply


def good(**changes: object) -> Reply:
    body = {
        "nonce": NONCE,
        "audience": "demo-hospital",
        "expires_at": (datetime.now(UTC) + timedelta(minutes=5)).isoformat(),
        **changes,
    }
    return Reply(200, json.dumps(body).encode(), {"Content-Type": "application/json"})


def call(
    http: FakeHttp,
    *,
    credentials: dict | None = None,
    endpoint: str | None = None,
    cross_device: bool = False,
):
    service = load_registry(ROOT / "registry/services").private("demo-hospital")
    if endpoint is not None:
        service = service.model_copy(update={"verification_endpoint": endpoint})
    client = HttpVerifierClient(
        {"demo-hospital": TOKEN} if credentials is None else credentials, [http]
    )
    return client.create_challenge(
        service,
        ChallengeRequest(
            challenge_ref=uuid4(),
            consent_request_id=uuid4(),
            verification_request_id=uuid4(),
            workflow_id=uuid4(),
            operation="book_appointment",
            policy_version="1.0.0",
            required_claims=("date_of_birth", "full_name"),
            cross_device=cross_device,
            expires_at=EXPIRES,
        ),
    )


def test_CONS_06_challenge_request_goes_to_the_registered_origin_only() -> None:
    http = FakeHttp(good())
    challenge = call(http)
    assert (challenge.nonce, challenge.audience) == (NONCE, "demo-hospital")
    assert challenge.expires_at.utcoffset() is not None
    (sent,) = http.requests
    assert (
        sent.full_url == "http://hospital.svagrant.localhost/verifications/challenges"
    )
    assert sent.get_method() == "POST"
    assert sent.get_header("Authorization") == "Bearer " + TOKEN
    assert set(json.loads(sent.data)) == {
        "challenge_ref",
        "consent_request_id",
        "verification_request_id",
        "workflow_id",
        "operation",
        "policy_version",
        "required_claims",
        "expires_at",
    }
    assert json.loads(sent.data)["expires_at"] == "2026-12-04T10:00:00.123456+00:00"
    assert json.loads(sent.data)["required_claims"] == ["date_of_birth", "full_name"]
    assert TOKEN not in sent.data.decode()


def test_CONS_06_challenge_uses_the_private_configured_endpoint() -> None:
    http = FakeHttp(good())
    endpoint = "http://registered.test/custom-challenge"
    call(http, endpoint=endpoint)
    assert http.requests[0].full_url == endpoint
    assert http.requests[0].get_header("Authorization") == "Bearer " + TOKEN


def test_CONS_06_invalid_nonce_characters_are_rejected() -> None:
    with pytest.raises(VerifierError):
        call(FakeHttp(good(nonce="TEST_PRIVATE_!" + "n" * 32)))


def test_CONS_06_environment_proxy_never_receives_the_credential(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for name in ("HTTP_PROXY", "http_proxy"):
        monkeypatch.setenv(name, "http://proxy.test:8080")
    for name in ("NO_PROXY", "no_proxy"):
        monkeypatch.setenv(name, "")
    http = FakeHttp(good())
    call(http)
    assert http.requests[0].host == "hospital.svagrant.localhost"
    assert not http.requests[0].has_proxy()


def test_CONS_06_timeout_comes_from_the_registry() -> None:
    http = FakeHttp(good())
    call(http)
    service = load_registry(ROOT / "registry/services").private("demo-hospital")
    assert http.requests[0].timeout == service.timeout_seconds == 10


def test_CONS_06_a_timeout_or_connection_error_is_a_fixed_verifier_error() -> None:
    for failure in (TimeoutError(TOKEN), ConnectionResetError(TOKEN)):
        with pytest.raises(VerifierError) as caught:
            call(FakeHttp(failure))
        assert TOKEN not in str(caught.value)


@pytest.mark.parametrize("code", [301, 302, 303, 307, 308])
def test_CONS_06_redirects_are_refused_and_never_followed(code: int) -> None:
    http = FakeHttp(
        Reply(code, b"", {"Location": "http://elsewhere.test/steal"}), good()
    )
    with pytest.raises(VerifierError):
        call(http)
    assert len(http.requests) == 1


@pytest.mark.parametrize(
    "reply",
    [
        good(extra="x"),
        good(nonce=12345678901234567890),
        good(nonce="short"),
        good(audience=""),
        good(audience=5),
        good(expires_at="2026-12-04T12:00:00"),
        good(expires_at="not a date"),
        Reply(200, b"not json", {}),
        Reply(200, b"[]", {}),
        Reply(200, b"{}", {}),
        Reply(200, b"x" * 20000, {}),
        Reply(500, b"{}", {}),
        Reply(401, b"{}", {}),
    ],
)
def test_CONS_06_wrong_response_shape_or_status_is_rejected(reply: Reply) -> None:
    with pytest.raises(VerifierError) as caught:
        call(FakeHttp(reply))
    assert str(caught.value) == "Verifier challenge failed"


@pytest.mark.parametrize(
    "credentials",
    [
        {},
        {"demo-hospital": None},
        {"demo-hospital": ""},
        {"demo-hospital": "sgs_" + "T" * 43},
        {"demo-hospital": "sgg_short"},
        {"demo-hospital": TOKEN + "\r\nX-Evil: 1"},
        {"demo-attendant": TOKEN},
    ],
)
def test_CONS_06_missing_or_malformed_credential_sends_nothing(
    credentials: dict,
) -> None:
    http = FakeHttp(good())
    with pytest.raises(VerifierError):
        call(http, credentials=credentials)
    assert http.requests == []


REQUEST_URI = "http://hospital.svagrant.localhost/oid4vp/requests/" + "r" * 43
LINK = "openid4vp://?client_id=demo-hospital&request_uri=" + urllib.parse.quote(
    REQUEST_URI, safe=""
)
STATE = "s" * 43


def cross(**changes: object) -> Reply:
    fields = {"request_uri": REQUEST_URI, "openid4vp_uri": LINK, "state": STATE}
    return good(**(fields | changes))


def test_VC_01_U3_cross_device_is_requested_and_the_fields_are_returned() -> None:
    http = FakeHttp(cross())
    challenge = call(http, cross_device=True)
    assert json.loads(http.requests[0].data)["cross_device"] is True
    assert (challenge.request_uri, challenge.openid4vp_uri, challenge.state) == (
        REQUEST_URI,
        LINK,
        STATE,
    )


def test_VC_08_U3_default_request_has_no_flag_and_no_fields() -> None:
    http = FakeHttp(good())
    challenge = call(http)
    assert "cross_device" not in json.loads(http.requests[0].data)
    assert (challenge.request_uri, challenge.openid4vp_uri, challenge.state) == (
        None,
        None,
        None,
    )


@pytest.mark.parametrize(
    ("reply", "asked"),
    [
        (good(), True),
        (cross(state=None), True),
        (cross(request_uri=None), True),
        (cross(openid4vp_uri=None), True),
        (cross(request_uri="https://other.test/oid4vp/requests/x"), True),
        (cross(state="short"), True),
        (cross(extra="x"), True),
        (cross(), False),
        (good(state=STATE), False),
    ],
)
def test_VC_04_U3_cross_device_fields_must_match_the_ask(
    reply: Reply, asked: bool
) -> None:
    with pytest.raises(VerifierError):
        call(FakeHttp(reply), cross_device=asked)
