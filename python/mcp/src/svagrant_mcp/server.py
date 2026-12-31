"""Protocol adapters only; schemas, HTTP and projections belong to shared tools."""

import json

import anyio
from mcp import types
from mcp.server.context import ServerRequestContext
from mcp.server.lowlevel import Server
from svagrant_agent.tools import ARGUMENTS, Gateway, Operation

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
    "invite_participant": "invite_participant",
    "cancel_pending_workflow": "cancel_workflow",
    "get_private_input_link": "get_private_input_link",
    "request_operation_authorization": "request_operation_approval",
    "reconcile_pending_operation": "reconcile_pending",
}
TOOL_DESCRIPTIONS = {
    "discover_services": "List public descriptions of available services.",
    "get_service_requirements": "Read reviewed service requirements.",
    "get_alternative_methods": "List supported alternative verification methods.",
    "create_workflow": "Create a proposed workflow for the configured citizen.",
    "request_delegation": "Create a delegation request for the citizen to decide.",
    "request_identity_verification": "Request policy-bound identity verification.",
    "get_workflow_status": "Read the restricted state of an accessible workflow.",
    "get_pending_actions": "List the workflow's required human action.",
    "execute_authorized_operation": "Execute a citizen-authorized operation.",
    "invite_participant": "Propose an invitation for the owner to approve.",
    "cancel_pending_workflow": "Cancel pending activity in the caller's workflow.",
    "get_private_input_link": "Read the reviewed public service input form URL.",
    "request_operation_authorization": "Request citizen operation approval.",
    "reconcile_pending_operation": "Ask the service how an unanswered booking ended.",
}
READ_ONLY = types.ToolAnnotations(read_only_hint=True)
CREATES_RECORD = types.ToolAnnotations(
    read_only_hint=False, destructive_hint=False, idempotent_hint=False
)
TOOL_ANNOTATIONS = {
    "invite_participant": CREATES_RECORD,
    "cancel_pending_workflow": types.ToolAnnotations(
        read_only_hint=False, destructive_hint=True, idempotent_hint=False
    ),
    "get_private_input_link": READ_ONLY,
    "request_operation_authorization": CREATES_RECORD,
    "discover_services": READ_ONLY,
    "get_service_requirements": READ_ONLY,
    "get_alternative_methods": READ_ONLY,
    "create_workflow": CREATES_RECORD,
    "request_delegation": CREATES_RECORD,
    "request_identity_verification": CREATES_RECORD,
    "get_workflow_status": READ_ONLY,
    "get_pending_actions": READ_ONLY,
    "execute_authorized_operation": types.ToolAnnotations(
        read_only_hint=False, destructive_hint=True, idempotent_hint=False
    ),
    # Settles a booking already sent; it never sends one.
    "reconcile_pending_operation": types.ToolAnnotations(
        read_only_hint=False, destructive_hint=False, idempotent_hint=True
    ),
}
INSTRUCTIONS = (
    "The person decides in their own wallet, never in this chat. The top-level state "
    "of a workflow shows the answers: ACTIVE means that the owner gave the permission "
    "you asked for, and READY_FOR_EXECUTION that the person concerned said yes to the "
    "operation itself. SvaGrant sets neither without them. ACTIVE says nothing about "
    "an invited second person, and nothing when it is the state inside an operation. "
    "Names, dates of birth, ID numbers and the reason for a visit are never returned."
)


def build_server(gateway: Gateway) -> Server[None]:
    async def list_tools(
        context: ServerRequestContext[None], params: types.PaginatedRequestParams | None
    ) -> types.ListToolsResult:
        return types.ListToolsResult(
            tools=[
                types.Tool(
                    name=name,
                    description=TOOL_DESCRIPTIONS[name],
                    annotations=TOOL_ANNOTATIONS[name],
                    input_schema=(
                        Operation
                        if target == "reconcile_pending"
                        else ARGUMENTS[target]
                    ).model_json_schema(),
                )
                for name, target in TOOL_ALIASES.items()
            ]
        )

    async def call_tool(
        context: ServerRequestContext[None], params: types.CallToolRequestParams
    ) -> types.CallToolResult:
        target = TOOL_ALIASES.get(params.name, "")
        arguments = params.arguments or {}
        if target == "reconcile_pending":
            result = await anyio.to_thread.run_sync(
                gateway.reconcile_pending, arguments
            )
        else:
            result = await anyio.to_thread.run_sync(gateway.call, target, arguments)
        return types.CallToolResult(
            content=[types.TextContent(type="text", text=json.dumps(result.data))],
            structured_content=result.data,
            is_error="error" in result.data,
        )

    return Server(
        "svagrant",
        version="0.0.0",
        instructions=INSTRUCTIONS,
        on_list_tools=list_tools,
        on_call_tool=call_tool,
    )
