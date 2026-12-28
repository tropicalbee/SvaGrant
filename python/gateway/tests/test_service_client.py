"""AUTH-05: bounded HTTP dispatch, credentials and untrusted result handling."""

import json
from uuid import UUID, uuid4

import pytest
from test_verifier_client import ROOT, TOKEN, FakeHttp, Reply

from svagrant_gateway.execution.client import HttpServiceClient, Success, Unknown
from svagrant_gateway.registry import load_registry


def call(http, *, status=False, credentials=None, endpoint=None):
    service = load_registry(ROOT / "registry/services").private("demo-hospital")
    if endpoint is not None:
        service = service.model_copy(
            update={"status_endpoint" if status else "execution_endpoint": endpoint}
        )
    client = HttpServiceClient(
        {"demo-hospital": TOKEN} if credentials is None else credentials, [http]
    )
    key = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
    return (
        client.status(service, key)
        if status
        else client.execute(service, "signed-authorization", key)
    )


def reply(body, code=200, **headers):
    return Reply(code, json.dumps(body).encode(), headers)


@pytest.mark.parametrize("status", [False, True])
def test_AUTH_05_service_credential_only_to_registered_endpoint(status):
    ref = str(uuid4())
    http = FakeHttp(reply({"status": "SUCCEEDED", "service_result_ref": ref}))
    result = call(http, status=status)
    assert isinstance(result, Success) and str(result.service_result_ref) == ref
    (sent,) = http.requests
    expected = (
        "http://hospital.svagrant.localhost/operations/status?idempotency_key=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
        if status
        else "http://hospital.svagrant.localhost/operations/execute"
    )
    assert sent.full_url == expected
    assert sent.get_header("Authorization") == "Bearer " + TOKEN
    assert sent.timeout == 10
    if not status:
        assert json.loads(sent.data) == {"authorization": "signed-authorization"}
    else:
        assert sent.data is None


@pytest.mark.parametrize(
    "response",
    [
        {"status": "SUCCEEDED"},
        {"status": "SUCCEEDED", "service_result_ref": "TEST_PRIVATE_ref"},
        {"status": "FAILED", "code": "TEST_PRIVATE_error"},
        {"status": "UNKNOWN", "error": "TEST_PRIVATE_body"},
        {"status": "OTHER"},
        {
            "status": "SUCCEEDED",
            "service_result_ref": str(uuid4()),
            "extra": "TEST_PRIVATE_extra",
        },
    ],
)
def test_AUTH_05_untrusted_body_maps_to_unknown(response):
    http = FakeHttp(reply(response, **{"X-Private": "TEST_PRIVATE_header"}))
    assert call(http) == Unknown()


@pytest.mark.parametrize("code", [301, 302, 303, 307, 308, 400, 500, 503])
def test_AUTH_05_redirects_and_errors_unknown_never_followed(code):
    http = FakeHttp(
        reply(
            {"error": "TEST_PRIVATE_body"},
            code,
            Location="http://other.test/TEST_PRIVATE_location",
        )
    )
    assert call(http) == Unknown()
    assert len(http.requests) == 1


@pytest.mark.parametrize(
    "error", [TimeoutError("TEST_PRIVATE_timeout"), OSError("TEST_PRIVATE_error")]
)
def test_AUTH_05_transport_failure_is_unknown(error):
    assert call(FakeHttp(error)) == Unknown()


@pytest.mark.parametrize("credentials", [{}, {"demo-hospital": "sgs_" + "x" * 43}])
def test_AUTH_05_missing_or_wrong_direction_credential_sends_nothing(credentials):
    http = FakeHttp()
    assert call(http, credentials=credentials) == Unknown()
    assert http.requests == []


def test_AUTH_05_oversized_response_is_unknown():
    assert call(FakeHttp(Reply(200, b"x" * 16385, {}))) == Unknown()


@pytest.mark.parametrize("status", [False, True])
def test_AUTH_05_uses_private_configured_service_endpoint(status):
    endpoint = "http://registered.test/custom-operation?fixed=1"
    http = FakeHttp(reply({"status": "UNKNOWN"}))
    call(http, status=status, endpoint=endpoint)
    assert http.requests[0].full_url == endpoint + (
        "&idempotency_key=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" if status else ""
    )
    assert http.requests[0].get_header("Authorization") == "Bearer " + TOKEN


def test_AUTH_05_environment_proxy_never_receives_service_credential(monkeypatch):
    for name in ("HTTP_PROXY", "http_proxy"):
        monkeypatch.setenv(name, "http://proxy.test:8080")
    for name in ("NO_PROXY", "no_proxy"):
        monkeypatch.setenv(name, "")
    http = FakeHttp(reply({"status": "UNKNOWN"}))
    call(http, endpoint="http://registered.test/execute")
    assert len(http.requests) == 1
    request = http.requests[0]
    assert request.host == "registered.test"
    assert not request.has_proxy()
    assert request.get_header("Authorization") == "Bearer " + TOKEN


def test_AUTH_05_attendant_unlinked_appointment_failure_is_a_definite_result():
    body = {"status": "FAILED", "code": "APPOINTMENT_NOT_LINKED"}
    assert call(FakeHttp(reply(body))).model_dump() == body


@pytest.mark.parametrize("status", [False, True])
def test_AUTH_05_missing_private_form_failure_is_a_definite_result(status):
    body = {"status": "FAILED", "code": "PRIVATE_REFERENCE_INVALID"}
    assert call(FakeHttp(reply(body)), status=status).model_dump() == body


def test_AUTH_12_not_recorded_is_a_status_answer_only():
    body = {"status": "NOT_RECORDED"}
    assert call(FakeHttp(reply(body)), status=True).model_dump() == body
    assert call(FakeHttp(reply(body))) == Unknown()


@pytest.mark.parametrize(
    "response",
    [
        reply({"status": "NOT_RECORDED"}, 404),
        reply({"status": "NOT_RECORDED", "extra": "TEST_PRIVATE_extra"}),
        Reply(200, b"NOT_RECORDED", {}),
    ],
)
def test_AUTH_12_untrusted_status_answer_is_unknown(response):
    assert call(FakeHttp(response), status=True) == Unknown()
