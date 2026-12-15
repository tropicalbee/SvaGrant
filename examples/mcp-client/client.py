"""Example external MCP client: Meera's hospital booking through MCP tools only.

This is a plain MCP client. It imports nothing from svagrant_mcp or
svagrant_agent, reads the tool list from the server, builds every call from the
schema the server advertises, never approves anything for the citizen, and
prints only identifiers, states and error codes.

Exit codes: 0 operation SUCCEEDED, 2 a tool returned an error, 3 timed out
waiting for the citizen, 4 server lacks a needed tool or has an unexpected
required field (or could not be reached), 5 a forbidden key appeared in a tool
result, 6 the workflow stopped in a state this client cannot continue from.
"""

import argparse
import os
import sys
import time
from collections.abc import Awaitable, Callable, Mapping, Sequence
from pathlib import Path
from typing import Any
from uuid import UUID

import anyio
from mcp import ClientSession, StdioServerParameters, stdio_client, types
from mcp.shared.exceptions import MCPError

SERVICE = "demo-hospital"
OPERATION = "book_appointment"

EXIT_OK = 0
EXIT_TOOL_ERROR = 2
EXIT_TIMEOUT = 3
EXIT_SERVER = 4
EXIT_LEAK = 5
EXIT_STOPPED = 6

# Tools the story calls, by the names the server advertises.
REQUIRED_TOOLS = (
    "discover_services",
    "get_service_requirements",
    "create_workflow",
    "request_delegation",
    "request_identity_verification",
    "get_workflow_status",
    "get_pending_actions",
    "execute_authorized_operation",
)
# Tools that create a record. Each runs at most once per run.
RECORD_TOOLS = frozenset(
    {
        "create_workflow",
        "request_delegation",
        "request_identity_verification",
        "execute_authorized_operation",
    }
)
FORBIDDEN_KEYS = (
    "credential",
    "presentation",
    "claims",
    "nonce",
    "token",
    "private_key",
    "authorization",
)
# Protocol vocabulary from docs/api-reference.md. Anything else is not printed.
KNOWN_STATES = frozenset(
    {
        "DRAFT",
        "AWAITING_DELEGATION",
        "ACTIVE",
        "AWAITING_PRIVATE_INPUT",
        "AWAITING_CONSENT",
        "AWAITING_VERIFICATION",
        "AWAITING_OPERATION_APPROVAL",
        "READY_FOR_EXECUTION",
        "EXECUTING",
        "COMPLETED",
        "PARTIALLY_COMPLETED",
        "CANCELLED",
        "FAILED",
        "EXPIRED",
        "PROPOSED",
        "REVOKED",
        "RESERVED",
        "CONSUMED",
        "PENDING",
        "APPROVED",
        "REJECTED",
        "SUPERSEDED",
        "NOT_STARTED",
        "REQUEST_CREATED",
        "AWAITING_PRESENTATION",
        "PRESENTATION_RECEIVED",
        "VERIFIED",
        "AUTHORIZED",
        "IN_PROGRESS",
        "SUCCEEDED",
        "UNKNOWN",
    }
)
KNOWN_CODES = frozenset(
    {
        "VALIDATION_ERROR",
        "UNAUTHENTICATED",
        "FORBIDDEN",
        "NOT_FOUND",
        "METHOD_NOT_ALLOWED",
        "CONFLICT",
        "INTERNAL_ERROR",
        "CONSENT_REQUIRED",
        "CONSENT_REJECTED",
        "CONSENT_EXPIRED",
        "GRANT_REQUIRED",
        "GRANT_REVOKED",
        "GRANT_CONSUMED",
        "POLICY_DENIED",
        "POLICY_CHANGED",
        "CLAIM_NOT_ALLOWED",
        "SUBJECT_MISMATCH",
        "VERIFIER_MISMATCH",
        "INVALID_SIGNATURE",
        "UNTRUSTED_ISSUER",
        "NONCE_REPLAY",
        "CREDENTIAL_EXPIRED",
        "PRIVATE_REFERENCE_INVALID",
        "SLOT_UNAVAILABLE",
        "EXECUTION_UNKNOWN",
        "GATEWAY_UNAVAILABLE",
        "INVALID_RESPONSE",
        "FINAL_STATE_REQUIRED",
    }
)
KNOWN_ACTIONS = frozenset(
    {"approve_delegation", "approve_consent", "approve_operation", "none"}
)
STOPPED_STATES = frozenset(
    {"CANCELLED", "FAILED", "EXPIRED", "PARTIALLY_COMPLETED", "REVOKED", "REJECTED"}
)
ID_KEYS = ("workflow_id", "grant_id", "request_id", "execution_id")

# The only variables the server child process receives. Add a name here only
# after python/mcp/src/svagrant_mcp/cli.py or auth.py starts reading it.
SERVER_VARIABLES = frozenset(
    {
        "SVAGRANT_AGENT_TOKEN",
        "SVAGRANT_GATEWAY_URL",
        "SVAGRANT_MCP_SUBJECT_REF",
        "SVAGRANT_MCP_AGENT_REF",
    }
)
SYSTEM_VARIABLES = frozenset({"PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP"})

Output = Callable[[str], None]
Sleep = Callable[[float], Awaitable[None]]


class StoryExit(Exception):
    """Ends the run with an exit code; the reason was already printed."""

    def __init__(self, code: int) -> None:
        super().__init__(code)
        self.code = code


def find_forbidden_key(value: Any) -> str | None:
    """Return the forbidden key name found at any depth, or None."""
    stack = [value]
    while stack:
        item = stack.pop()
        if isinstance(item, dict):
            for key, child in item.items():
                if isinstance(key, str) and key.lower() in FORBIDDEN_KEYS:
                    return key.lower()
                stack.append(child)
        elif isinstance(item, list):
            stack.extend(item)
    return None


def _state(value: Any) -> str:
    return value if isinstance(value, str) and value in KNOWN_STATES else "[unknown]"


def _code(value: Any) -> str:
    return value if isinstance(value, str) and value in KNOWN_CODES else "[unknown]"


def _action(value: Any) -> str:
    return value if isinstance(value, str) and value in KNOWN_ACTIONS else "unknown"


def _uuid(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    try:
        return str(UUID(value))
    except ValueError:
        return None


def summarize(data: Mapping[str, Any]) -> str:
    """Render only identifiers and states from a tool result."""
    parts = []
    for key in ID_KEYS:
        if key in data:
            parts.append(f"{key}={_uuid(data[key]) or '[dropped]'}")
    for key in ("state", "status"):
        if key in data:
            parts.append(f"{key}={_state(data[key])}")
    if isinstance(data.get("items"), list):
        parts.append(f"items={len(data['items'])}")
    return " ".join(parts)


def child_environment(
    env: Mapping[str, str], *, python_path: Sequence[str] = ()
) -> dict[str, str]:
    """Build the server child environment from an allow-list; never pass the rest."""
    child = {
        name: value
        for name, value in env.items()
        if name in SERVER_VARIABLES or name.upper() in SYSTEM_VARIABLES
    }
    if python_path:
        child["PYTHONPATH"] = os.pathsep.join(python_path)
    return child


def default_server_parameters(
    root: Path, env: Mapping[str, str]
) -> StdioServerParameters:
    scripts = "Scripts" if os.name == "nt" else "bin"
    executable = "python.exe" if os.name == "nt" else "python"
    return StdioServerParameters(
        command=str(root / ".venv" / scripts / executable),
        args=["-m", "svagrant_mcp.cli"],
        env=child_environment(
            env,
            python_path=[str(root / "python/mcp/src"), str(root / "python/agent/src")],
        ),
        cwd=str(root),
    )


def custom_server_parameters(
    command: Sequence[str], root: Path, env: Mapping[str, str]
) -> StdioServerParameters:
    return StdioServerParameters(
        command=command[0],
        args=list(command[1:]),
        env=child_environment(env),
        cwd=str(root),
    )


class _Story:
    def __init__(
        self,
        session: ClientSession,
        *,
        workflow_id: str | None,
        human_timeout: float,
        poll_interval: float,
        clock: Callable[[], float],
        sleep: Sleep,
        out: Output,
    ) -> None:
        self.session = session
        self.workflow_id = workflow_id
        self.human_timeout = human_timeout
        self.poll_interval = poll_interval
        self.clock = clock
        self.sleep = sleep
        self.out = out
        self.schemas: dict[str, dict[str, Any]] = {}
        self.created: set[str] = set()
        self.last_state: str | None = None

    async def run(self) -> int:
        await self._load_tools()
        if self.workflow_id is None:
            await self._call("discover_services")
            await self._call("get_service_requirements")
            created = await self._call("create_workflow")
            self.workflow_id = _uuid(created.get("workflow_id"))
            if self.workflow_id is None:
                self.out("stopped: create_workflow returned no workflow id")
                raise StoryExit(EXIT_STOPPED)
        state = await self._status()
        while True:
            if state == "READY_FOR_EXECUTION":
                return await self._execute()
            if state == "COMPLETED":
                self.out("workflow already completed")
                return EXIT_OK
            if state in STOPPED_STATES:
                self.out(f"stopped: workflow state {state}")
                return EXIT_STOPPED
            if state == "DRAFT" and "request_delegation" not in self.created:
                await self._call("request_delegation")
                state = await self._status()
            elif (
                state == "ACTIVE"
                and "request_identity_verification" not in self.created
            ):
                await self._call("request_identity_verification")
                state = await self._status()
            else:
                state = await self._wait(state)

    async def _load_tools(self) -> None:
        cursor: str | None = None
        while True:
            params = types.PaginatedRequestParams(cursor=cursor) if cursor else None
            page = await self.session.list_tools(params=params)
            for tool in page.tools:
                self.schemas[tool.name] = tool.input_schema or {}
            cursor = page.next_cursor
            if not cursor:
                break
        missing = [name for name in REQUIRED_TOOLS if name not in self.schemas]
        if missing:
            self.out(f"server lacks needed tool: {missing[0]}")
            raise StoryExit(EXIT_SERVER)
        known = {"service_id", "operation", "workflow_id"}
        for name in REQUIRED_TOOLS:
            required = self.schemas[name].get("required") or []
            extra = [field for field in required if field not in known]
            if extra:
                self.out(f"unexpected required field in schema of {name}")
                raise StoryExit(EXIT_SERVER)

    def _arguments(self, name: str) -> dict[str, Any]:
        """Send only fields the advertised schema declares."""
        context = {"service_id": SERVICE, "operation": OPERATION}
        if self.workflow_id is not None:
            context["workflow_id"] = self.workflow_id
        declared = self.schemas[name].get("properties") or {}
        return {field: value for field, value in context.items() if field in declared}

    async def _call(self, name: str) -> dict[str, Any]:
        if name in RECORD_TOOLS:
            if name in self.created:
                raise RuntimeError("record tool called twice")
            self.created.add(name)
        try:
            result = await self.session.call_tool(name, self._arguments(name))
        except MCPError:
            self.out(f"step={name} is_error=true code=PROTOCOL_ERROR")
            raise StoryExit(EXIT_TOOL_ERROR) from None
        data = (
            result.structured_content
            if isinstance(result, types.CallToolResult)
            else None
        )
        if not isinstance(data, dict):
            self.out(f"step={name} is_error=unknown")
            self.out("stopped: tool returned no structured result")
            raise StoryExit(EXIT_STOPPED)
        leaked = find_forbidden_key(data)
        if leaked is not None:
            self.out(f"stopped: forbidden key in result of {name}: {leaked}")
            raise StoryExit(EXIT_LEAK)
        error = data.get("error")
        if result.is_error or error is not None:
            code = _code(error.get("code")) if isinstance(error, dict) else "[unknown]"
            self.out(f"step={name} is_error=true code={code}")
            raise StoryExit(EXIT_TOOL_ERROR)
        if name not in {"get_workflow_status", "get_pending_actions"}:
            self.out(f"step={name} is_error=false {summarize(data)}".rstrip())
        return data

    async def _status(self) -> str:
        data = await self._call("get_workflow_status")
        state = data.get("state")
        if not isinstance(state, str) or state not in KNOWN_STATES:
            self.out("stopped: workflow status has no known state")
            raise StoryExit(EXIT_STOPPED)
        if state != self.last_state:
            self.out(f"step=get_workflow_status is_error=false state={state}")
            self.last_state = state
        return state

    async def _wait(self, entry_state: str) -> str:
        deadline = self.clock() + self.human_timeout
        shown: str | None = None
        while True:
            pending = await self._call("get_pending_actions")
            action = _action(pending.get("human_action"))
            if action != shown:
                self.out(f"waiting for the citizen: {action}")
                shown = action
            state = await self._status()
            if state != entry_state:
                return state
            if self.clock() >= deadline:
                self.out(f"timed out: state={state} workflow={self.workflow_id}")
                raise StoryExit(EXIT_TIMEOUT)
            await self.sleep(self.poll_interval)

    async def _execute(self) -> int:
        data = await self._call("execute_authorized_operation")
        state = _state(data.get("state"))
        return EXIT_OK if state == "SUCCEEDED" else EXIT_STOPPED


async def run_story(
    session: ClientSession,
    *,
    workflow_id: str | None = None,
    human_timeout: float = 300.0,
    poll_interval: float = 2.0,
    clock: Callable[[], float] = time.monotonic,
    sleep: Sleep = anyio.sleep,
    out: Output = print,
) -> int:
    """Run the booking story on an initialized session and return the exit code."""
    story = _Story(
        session,
        workflow_id=workflow_id,
        human_timeout=human_timeout,
        poll_interval=poll_interval,
        clock=clock,
        sleep=sleep,
        out=out,
    )
    try:
        return await story.run()
    except StoryExit as stop:
        return stop.code


async def _run_with_server(
    parameters: StdioServerParameters, workflow_id: str | None, human_timeout: float
) -> int:
    async with stdio_client(parameters) as streams, ClientSession(*streams) as session:
        await session.initialize()
        return await run_story(
            session, workflow_id=workflow_id, human_timeout=human_timeout
        )


def parse_arguments(argv: Sequence[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="mcp-client",
        description="Run Meera's hospital booking through a SvaGrant MCP server.",
        epilog="Server command after --; default is the local svagrant_mcp server.",
    )
    parser.add_argument("--workflow", help="resume this workflow instead of creating")
    parser.add_argument(
        "--human-timeout",
        type=float,
        default=300.0,
        help="seconds to wait for each citizen step (default 300)",
    )
    arguments = list(argv)
    command: list[str] = []
    if "--" in arguments:
        split = arguments.index("--")
        command = arguments[split + 1 :]
        arguments = arguments[:split]
    namespace = parser.parse_args(arguments)
    namespace.command = command
    return namespace


def main(argv: Sequence[str] | None = None) -> int:
    namespace = parse_arguments(sys.argv[1:] if argv is None else argv)
    if namespace.workflow is not None and _uuid(namespace.workflow) is None:
        print("--workflow must be a workflow id")
        return EXIT_SERVER
    root = Path(__file__).resolve().parents[2]
    if namespace.command:
        parameters = custom_server_parameters(namespace.command, root, os.environ)
    else:
        parameters = default_server_parameters(root, os.environ)
    try:
        return anyio.run(
            _run_with_server, parameters, namespace.workflow, namespace.human_timeout
        )
    except (
        OSError,
        MCPError,
        anyio.ClosedResourceError,
        anyio.BrokenResourceError,
        ExceptionGroup,
    ) as failure:
        # Only the exception type is shown; its message could carry host values.
        print(f"server could not be started or reached: {type(failure).__name__}")
        return EXIT_SERVER
