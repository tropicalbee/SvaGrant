"""Protocol adapters only; schemas, HTTP and projections belong to shared tools."""

import json

import anyio
from mcp import types
from mcp.server.context import ServerRequestContext
from mcp.server.lowlevel import Server
from svagrant_agent.tools import ARGUMENTS, Gateway

TOOL_ALIASES = {
    "discover_services": "discover_services",
    "get_service_requirements": "get_service_requirements",
    "get_alternative_methods": "get_alternative_methods",
    "create_workflow": "create_workflow",
    "request_delegation": "request_delegation",
    "request_identity_verification": "request_consent",
    "get_workflow_status": "get_workflow",
    "get_pending_actions": "get_pending_actions",
    "execute_authorized_operation": "execute_operation",
}


def build_server(gateway: Gateway) -> Server[None]:
    async def list_tools(
        context: ServerRequestContext[None], params: types.PaginatedRequestParams | None
    ) -> types.ListToolsResult:
        return types.ListToolsResult(
            tools=[
                types.Tool(
                    name=name,
                    description=name.replace("_", " "),
                    input_schema=ARGUMENTS[target].model_json_schema(),
                )
                for name, target in TOOL_ALIASES.items()
            ]
        )

    async def call_tool(
        context: ServerRequestContext[None], params: types.CallToolRequestParams
    ) -> types.CallToolResult:
        result = await anyio.to_thread.run_sync(
            gateway.call, TOOL_ALIASES.get(params.name, ""), params.arguments or {}
        )
        return types.CallToolResult(
            content=[types.TextContent(type="text", text=json.dumps(result.data))],
            structured_content=result.data,
            is_error="error" in result.data,
        )

    return Server(
        "svagrant",
        version="0.0.0",
        on_list_tools=list_tools,
        on_call_tool=call_tool,
    )
