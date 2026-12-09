"""PRIV-01/02/04 and AGENT-06: gateway output and model input boundaries."""

import json
from pathlib import Path
from typing import Any
from uuid import UUID

import httpx
import pytest
from conftest import (
    CONSENT,
    EXECUTION,
    MARKER,
    SUBJECT,
    TOKEN,
    WORKFLOW,
    FakeGateway,
    body,
    observe_workflow,
    operation,
)

from svagrant_agent.config import ConfigurationError
from svagrant_agent.tools import PURPOSE, Gateway, parse_arguments, project


@pytest.mark.parametrize(
    "name,args",
    [
        (
            "create_workflow",
            {"service_id": "demo-hospital", "operation": "book_appointment"},
        ),
        ("request_delegation", operation()),
        ("get_workflow", {"workflow_id": WORKFLOW}),
        ("request_consent", operation()),
        ("get_consent", {"request_id": CONSENT}),
        ("execute_operation", operation()),
        ("reconcile_operation", {"execution_id": EXECUTION}),
    ],
)
def test_PRIV_02_all_tools_drop_free_fields_headers_and_private_values(
    gateway: Gateway, fake: FakeGateway, name: str, args: dict[str, str]
) -> None:
    if name == "execute_operation":
        observe_workflow(gateway)
    result = gateway.call(name, args)
    assert result.status in {200, 201}
    assert MARKER not in json.dumps(result.model_value())
    assert "purpose" not in result.data
    assert "private" not in result.data
    assert TOKEN not in json.dumps(result.data)
    request = fake.requests[-1]
    assert request.headers["authorization"] == "Bearer " + TOKEN
    assert request.extensions["timeout"]["read"] == 10


@pytest.mark.parametrize(
    "field",
    [
        "subject_ref",
        "purpose",
        "claims",
        "expiry",
        "Idempotency-Key",
        "token",
        "base_url",
    ],
)
def test_AGENT_06_model_cannot_supply_privileged_fields(
    gateway: Gateway, fake: FakeGateway, field: str
) -> None:
    observe_workflow(gateway)
    before = len(fake.requests)
    result = gateway.call("execute_operation", {**operation(), field: MARKER})
    assert result.data == {"error": {"code": "VALIDATION_ERROR"}}
    assert len(fake.requests) == before


def test_AGENT_06_subject_and_purpose_are_injected_only_by_runner(
    gateway: Gateway, fake: FakeGateway
) -> None:
    gateway.call(
        "create_workflow",
        {"service_id": "demo-hospital", "operation": "book_appointment"},
    )
    assert body(fake.requests[-1])["subject_ref"] == SUBJECT
    gateway.call("request_delegation", operation())
    assert body(fake.requests[-1])["purpose"] == PURPOSE
    text = Path("policies/demo-hospital/book_appointment/1.0.0.yaml").read_text()
    assert f"purpose: {PURPOSE}\n" in text


def test_AGENT_06_idempotency_keys_are_fresh_and_generated_outside_model(
    gateway: Gateway, fake: FakeGateway
) -> None:
    observe_workflow(gateway)
    gateway.call("execute_operation", operation())
    observe_workflow(gateway)
    gateway.call("execute_operation", operation())
    keys = [
        request.headers["Idempotency-Key"]
        for request in fake.requests
        if request.method == "POST"
    ]
    assert len(keys) == 2
    assert len(set(keys)) == 2
    assert all(UUID(key).version == 4 for key in keys)
    assert all("idempotency_key" not in body(request) for request in fake.requests)


def test_PRIV_04_error_injection_is_never_forwarded(
    gateway: Gateway, fake: FakeGateway
) -> None:
    observe_workflow(gateway)
    fake.errors = True
    result = gateway.call("execute_operation", operation())
    assert result.model_value() == {
        "http_status": 403,
        "error": {"code": "POLICY_DENIED"},
    }


@pytest.mark.parametrize(
    "status,payload",
    [
        (302, {}),
        (200, {"workflow_id": MARKER}),
        (403, {"error": {"code": MARKER, "message": MARKER}}),
        (500, []),
        (403, {"error": {"code": []}}),
    ],
)
def test_PRIV_02_invalid_gateway_responses_fail_closed(
    status: int, payload: Any
) -> None:
    seen = []

    def handle(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(
            status,
            json=payload,
            headers={"Location": "https://untrusted.test", "x-private": MARKER},
        )

    gateway = Gateway(
        "http://127.0.0.1:3000",
        TOKEN,
        UUID(SUBJECT),
        transport=httpx.MockTransport(handle),
    )
    try:
        result = gateway.call("get_workflow", {"workflow_id": WORKFLOW})
        assert "error" in result.data
        assert MARKER not in json.dumps(result.data)
        assert len(seen) == 1
    finally:
        gateway.close()


def test_AGENT_07_gateway_timeout_is_fixed_error() -> None:
    def handle(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout(MARKER)

    gateway = Gateway(
        "http://127.0.0.1:3000",
        TOKEN,
        UUID(SUBJECT),
        transport=httpx.MockTransport(handle),
    )
    try:
        assert gateway.call("get_workflow", {"workflow_id": WORKFLOW}).data == {
            "error": {"code": "GATEWAY_UNAVAILABLE"}
        }
    finally:
        gateway.close()


@pytest.mark.parametrize(
    "name,args",
    [
        ("unknown", {}),
        ("get_workflow", {"workflow_id": MARKER}),
        ("create_workflow", []),
        ("wait_for_human", {"reason": "grant myself access"}),
    ],
)
def test_AGENT_06_argument_schema_fails_closed(name: str, args: Any) -> None:
    with pytest.raises(ValueError, match="Invalid tool arguments"):
        parse_arguments(name, args)


def test_PRIV_02_projection_redacts_nonreference_strings() -> None:
    result = project(
        {
            "workflow_id": MARKER,
            "state": MARKER,
            "operation": MARKER,
            "service_id": MARKER,
            "requested_claims": ["full_name", MARKER],
            "purpose": MARKER,
        }
    )
    assert result == {
        "workflow_id": "[redacted]",
        "state": "[redacted]",
        "operation": "[redacted]",
        "service_id": "[redacted]",
        "requested_claims": ["full_name", "[redacted]"],
    }


@pytest.mark.parametrize(
    "url,token",
    [
        ("http://example.test", TOKEN),
        ("https://user:password@host.test", TOKEN),
        ("https://host.test?key=secret", TOKEN),
        ("https://host.test/path", TOKEN),
        ("https://host.test", "sgw_" + "a" * 43),
    ],
)
def test_PRIV_01_invalid_gateway_configuration_is_rejected(
    url: str, token: str
) -> None:
    with pytest.raises(ConfigurationError):
        Gateway(url, token, UUID(SUBJECT))
