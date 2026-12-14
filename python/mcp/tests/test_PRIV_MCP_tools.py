"""PRIV-05: new tools use the shared projection over actual MCP transports."""

from uuid import UUID

import httpx
import pytest
from conftest import TOKEN, WORKFLOW, session
from svagrant_agent.tools import Gateway

CASES = {
    "invite_participant": (
        {
            "workflow_id": WORKFLOW,
            "service_id": "demo-attendant",
            "operation": "issue_attendant_pass",
        },
        {
            "invitation_id": WORKFLOW,
            "status": "PENDING_OWNER_APPROVAL",
            "expires_at": "2026-12-14T12:00:00Z",
        },
    ),
    "cancel_pending_workflow": (
        {"workflow_id": WORKFLOW},
        {"workflow_id": WORKFLOW, "state": "CANCELLED", "operations": []},
    ),
    "get_private_input_link": (
        {"workflow_id": WORKFLOW, "operation": "book_appointment"},
        {
            "workflow_id": WORKFLOW,
            "operation": "book_appointment",
            "input_url": "https://hospital.test/input",
        },
    ),
    "request_operation_authorization": (
        {"workflow_id": WORKFLOW, "operation": "book_appointment"},
        {
            "workflow_id": WORKFLOW,
            "operation_ref": WORKFLOW,
            "operation": "book_appointment",
            "state": "AWAITING_OPERATION_APPROVAL",
        },
    ),
}


@pytest.mark.anyio
@pytest.mark.parametrize("name", CASES)
async def test_PRIV_05_new_tools_drop_private_gateway_values(name, capsys, caplog):
    arguments, body = CASES[name]
    calls = []

    def handle(request):
        calls.append(request)
        return httpx.Response(
            200,
            json={
                **body,
                **{
                    key: "TEST_PRIVATE_MCP"
                    for key in (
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

    gateway = Gateway(
        "https://gateway.test",
        TOKEN,
        UUID(WORKFLOW),
        transport=httpx.MockTransport(handle),
    )
    try:
        async with session(gateway) as client:
            result = await client.call_tool(name, arguments)
            assert not result.is_error, result
            assert result.structured_content
            captured = capsys.readouterr()
            assert "TEST_PRIVATE_" not in (
                result.model_dump_json() + captured.out + captured.err + caplog.text
            )
            if name == "invite_participant":
                assert set(result.structured_content) == {
                    "invitation_id",
                    "status",
                    "expires_at",
                }
                assert calls[0].url.path == f"/api/v1/workflows/{WORKFLOW}/invitations"
                assert "Idempotency-Key" in calls[0].headers
            if name == "request_operation_authorization":
                assert result.structured_content["human_action"] == "approve_operation"
            for field in ("token", "url", "claims", "subject_ref"):
                invalid = await client.call_tool(
                    name, {**arguments, field: "TEST_PRIVATE_MCP"}
                )
                assert invalid.is_error
            unknown = await client.call_tool("TEST_PRIVATE_TOOL", {})
            assert unknown.is_error
            assert len(calls) == 1
    finally:
        gateway.close()
