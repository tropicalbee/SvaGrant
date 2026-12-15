"""PRIV-05/AGENT-06: MCP-only additions preserve the model's tool boundary."""

import json
from uuid import UUID

import httpx
import pytest
from conftest import TOKEN, WORKFLOW

from svagrant_agent.tools import Gateway, parse_arguments, tool_schemas

NEW = {
    "invite_participant": {
        "workflow_id": WORKFLOW,
        "service_id": "demo-attendant",
        "operation": "issue_attendant_pass",
    },
    "cancel_workflow": {"workflow_id": WORKFLOW},
    "get_private_input_link": {
        "workflow_id": WORKFLOW,
        "operation": "book_appointment",
    },
    "request_operation_approval": {
        "workflow_id": WORKFLOW,
        "operation": "book_appointment",
    },
}
RESULTS = {
    "invite_participant": {
        "invitation_id": WORKFLOW,
        "status": "PENDING_OWNER_APPROVAL",
        "expires_at": "2026-12-14T12:00:00Z",
    },
    "cancel_workflow": {
        "workflow_id": WORKFLOW,
        "state": "CANCELLED",
        "operations": [],
    },
    "get_private_input_link": {
        "workflow_id": WORKFLOW,
        "operation": "book_appointment",
        "input_url": "https://hospital.test/input",
    },
    "request_operation_approval": {
        "workflow_id": WORKFLOW,
        "operation_ref": WORKFLOW,
        "operation": "book_appointment",
        "state": "AWAITING_OPERATION_APPROVAL",
    },
}


def test_AGENT_06_loop_catalog_unchanged():
    assert {s["function"]["name"] for s in tool_schemas()} == {
        "discover_services",
        "get_service_requirements",
        "get_alternative_methods",
        "create_workflow",
        "request_delegation",
        "get_workflow",
        "request_consent",
        "get_consent",
        "execute_operation",
        "reconcile_operation",
        "wait_for_human",
        "get_pending_actions",
    }


@pytest.mark.parametrize("name", NEW)
def test_AGENT_06_extra_arguments_rejected(name):
    assert parse_arguments(name, NEW[name]) == NEW[name]
    for field in ("token", "url", "subject_ref", "claims", "intent", "approved"):
        with pytest.raises(ValueError):
            parse_arguments(name, {**NEW[name], field: "TEST_PRIVATE_INJECTION"})


@pytest.mark.parametrize("name", NEW)
def test_PRIV_05_extra_tool_projection_drops_private_fields(name, capsys, caplog):
    requests = []

    def handle(request):
        requests.append(request)
        return httpx.Response(
            200,
            json={
                **RESULTS[name],
                **{
                    k: "TEST_PRIVATE_INJECTION"
                    for k in (
                        "token",
                        "claims",
                        "department",
                        "private_intent_ref",
                        "nonce",
                        "subject_ref",
                    )
                },
            },
        )

    with_gateway = Gateway(
        "https://gateway.test",
        TOKEN,
        UUID(WORKFLOW),
        transport=httpx.MockTransport(handle),
    )
    if name == "cancel_workflow":
        with_gateway.workflow_states[WORKFLOW] = "READY_FOR_EXECUTION"
    try:
        result = with_gateway.call(name, NEW[name])
        if name == "cancel_workflow":
            refused = with_gateway.call(
                "execute_operation", NEW["request_operation_approval"]
            )
            assert refused.data == {"error": {"code": "VALIDATION_ERROR"}}
    finally:
        with_gateway.close()
    assert "error" not in result.data, result.data
    captured = capsys.readouterr()
    assert "TEST_PRIVATE_" not in (
        json.dumps(result.data) + captured.out + captured.err + caplog.text
    )
    assert len(requests) == 1
    if name == "invite_participant":
        assert set(result.data) == {"invitation_id", "status", "expires_at"}
    if name == "request_operation_approval":
        assert result.data["human_action"] == "approve_operation"


@pytest.mark.parametrize(
    "url",
    [
        "http://foreign.example/input",
        "https://user@hospital.test/input",
        "https://hospital.test/input?q=x",
        "https://hospital.test/input#x",
    ],
)
def test_PRIV_05_link_tool_refuses_unsafe_url(url):
    gateway = Gateway(
        "https://gateway.test",
        TOKEN,
        UUID(WORKFLOW),
        transport=httpx.MockTransport(
            lambda r: httpx.Response(
                200, json={**RESULTS["get_private_input_link"], "input_url": url}
            )
        ),
    )
    try:
        assert gateway.call(
            "get_private_input_link", NEW["get_private_input_link"]
        ).data == {"error": {"code": "INVALID_RESPONSE"}}
    finally:
        gateway.close()
