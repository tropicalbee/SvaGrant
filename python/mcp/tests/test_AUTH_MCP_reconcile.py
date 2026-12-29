"""AUTH-12: an MCP caller can settle an unanswered booking after a restart."""

from typing import Any
from uuid import UUID

import httpx
import pytest
from conftest import EXECUTION, GRANT, SUBJECT, TOKEN, WORKFLOW, session
from svagrant_agent.tools import Gateway

OPERATION = {"workflow_id": WORKFLOW, "operation": "book_appointment"}


def build(pending: bool, calls: list[httpx.Request]) -> Gateway:
    """A fresh gateway client, as after a restart: it has seen nothing."""

    def handle(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if request.method == "GET":
            branch: dict[str, Any] = {
                "operation_ref": GRANT,
                "service_id": "demo-hospital",
                "operation": "book_appointment",
                "state": "EXECUTING" if pending else "READY_FOR_EXECUTION",
            }
            if pending:
                branch["pending_execution_id"] = EXECUTION
            return httpx.Response(
                200,
                json={
                    "workflow_id": WORKFLOW,
                    "state": branch["state"],
                    "operations": [branch],
                },
            )
        return httpx.Response(
            200,
            json={
                "execution_id": EXECUTION,
                "workflow_id": WORKFLOW,
                "operation": "book_appointment",
                "state": "SUCCEEDED",
                "updated_at": "2026-12-05T00:00:00Z",
            },
        )

    return Gateway(
        "https://gateway.test",
        TOKEN,
        UUID(SUBJECT),
        transport=httpx.MockTransport(handle),
    )


@pytest.mark.anyio
async def test_AUTH_12_the_status_names_the_execution_and_it_can_be_settled() -> None:
    calls: list[httpx.Request] = []
    gateway = build(True, calls)
    try:
        async with session(gateway) as client:
            seen = await client.call_tool(
                "get_workflow_status", {"workflow_id": WORKFLOW}
            )
            (branch,) = seen.structured_content["operations"]
            assert branch["pending_execution_id"] == EXECUTION
            refused = await client.call_tool("execute_authorized_operation", OPERATION)
            assert refused.is_error
            settled = await client.call_tool("reconcile_pending_operation", OPERATION)
            assert not settled.is_error, settled
            assert settled.structured_content["state"] == "SUCCEEDED"
    finally:
        gateway.close()
    assert [(r.method, r.url.path) for r in calls if r.method == "POST"] == [
        ("POST", f"/api/v1/operations/{EXECUTION}/reconcile")
    ]


@pytest.mark.anyio
@pytest.mark.parametrize(
    "arguments,pending,code",
    [
        (OPERATION, False, "CONFLICT"),
        ({**OPERATION, "execution_id": EXECUTION}, True, "VALIDATION_ERROR"),
        (
            {**OPERATION, "operation": "issue_attendant_pass"},
            True,
            "VALIDATION_ERROR",
        ),
    ],
)
async def test_AGENT_06_nothing_is_settled_without_the_callers_own_open_booking(
    arguments: dict[str, str], pending: bool, code: str
) -> None:
    """Nothing open; an id of the caller's choosing; an operation not its job."""
    calls: list[httpx.Request] = []
    gateway = build(pending, calls)
    try:
        async with session(gateway) as client:
            result = await client.call_tool("reconcile_pending_operation", arguments)
            assert result.is_error
            assert result.structured_content == {"error": {"code": code}}
    finally:
        gateway.close()
    assert not [r for r in calls if r.method == "POST"]
