"""Explicit opt-in only: stop at the first required citizen approval."""

import os
import sys
from pathlib import Path

import pytest
from mcp import ClientSession, StdioServerParameters, stdio_client, types


@pytest.mark.anyio
async def test_AGENT_02_live_mcp_stops_for_delegation_approval() -> None:
    assert os.environ.get("SVAGRANT_LIVE") == "1", "SVAGRANT_LIVE=1 is required"
    root = Path.cwd()
    env = {
        name: value
        for name, value in os.environ.items()
        if name
        in {
            "SVAGRANT_AGENT_TOKEN",
            "SVAGRANT_GATEWAY_URL",
            "SVAGRANT_MCP_AGENT_REF",
            "SVAGRANT_MCP_SUBJECT_REF",
        }
        or name.upper() in {"PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP"}
    }
    assert all(
        env.get(name)
        for name in (
            "SVAGRANT_AGENT_TOKEN",
            "SVAGRANT_GATEWAY_URL",
            "SVAGRANT_MCP_AGENT_REF",
            "SVAGRANT_MCP_SUBJECT_REF",
        )
    ), "MCP host configuration is required"
    env["PYTHONPATH"] = os.pathsep.join(
        [str(root / "python/mcp/src"), str(root / "python/agent/src")]
    )
    parameters = StdioServerParameters(
        command=sys.executable,
        args=["-m", "svagrant_mcp.cli"],
        env=env,
        cwd=str(root),
    )
    async with stdio_client(parameters) as streams:
        async with ClientSession(*streams) as client:
            await client.initialize()
            services = await client.call_tool("discover_services", {})
            assert isinstance(services, types.CallToolResult) and not services.is_error
            created = await client.call_tool(
                "create_workflow",
                {"service_id": "demo-hospital", "operation": "book_appointment"},
            )
            assert (
                isinstance(created, types.CallToolResult) and created.structured_content
            )
            workflow_id = created.structured_content["workflow_id"]
            operation = {"workflow_id": workflow_id, "operation": "book_appointment"}
            delegation = await client.call_tool("request_delegation", operation)
            assert (
                isinstance(delegation, types.CallToolResult)
                and delegation.structured_content
            )
            assert delegation.structured_content["status"] == "PROPOSED"
            consent = await client.call_tool("request_identity_verification", operation)
            assert isinstance(consent, types.CallToolResult)
            assert consent.structured_content == {"error": {"code": "GRANT_REQUIRED"}}
            status = await client.call_tool(
                "get_workflow_status", {"workflow_id": workflow_id}
            )
            assert (
                isinstance(status, types.CallToolResult) and status.structured_content
            )
            assert status.structured_content["state"] == "AWAITING_DELEGATION"
            pending = await client.call_tool(
                "get_pending_actions", {"workflow_id": workflow_id}
            )
            assert (
                isinstance(pending, types.CallToolResult) and pending.structured_content
            )
            assert pending.structured_content["human_action"] == "approve_delegation"
