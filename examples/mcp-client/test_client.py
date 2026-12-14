"""Offline tests: the example client against a fake MCP server over memory streams."""

import json
import re
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import anyio
import client
import pytest
from client import run_story
from mcp import ClientSession, types
from mcp.server.context import ServerRequestContext
from mcp.server.lowlevel import Server
from mcp.shared.memory import create_client_server_memory_streams

WORKFLOW = "cb891214-e44b-4627-88e6-cfe19339ec7b"
GRANT = "1f938d4c-411e-48c5-8774-837a75cf1abf"
CONSENT = "acc96ee9-764a-4cf1-8373-3bc88488a202"
EXECUTION = "dd02d9dd-42f8-44e6-9a99-baa7eb792abd"
MARKER = "TEST_PRIVATE_CLIENT_MARKER"
HERE = Path(__file__).resolve().parent

NINE = (
    "discover_services",
    "get_service_requirements",
    "get_alternative_methods",
    "create_workflow",
    "request_delegation",
    "request_identity_verification",
    "get_workflow_status",
    "get_pending_actions",
    "execute_authorized_operation",
)
FIELDS = {
    "discover_services": (),
    "get_service_requirements": ("service_id", "operation"),
    "get_alternative_methods": ("service_id", "operation"),
    "create_workflow": ("service_id", "operation"),
    "request_delegation": ("workflow_id", "operation"),
    "request_identity_verification": ("workflow_id", "operation"),
    "get_workflow_status": ("workflow_id",),
    "get_pending_actions": ("workflow_id",),
    "execute_authorized_operation": ("workflow_id", "operation"),
}
ACTIONS = {
    "AWAITING_DELEGATION": "approve_delegation",
    "AWAITING_CONSENT": "approve_consent",
    "AWAITING_OPERATION_APPROVAL": "approve_operation",
}
# The fake citizen acts after this many status polls in each waiting state.
CITIZEN_NEXT = {
    "AWAITING_DELEGATION": "ACTIVE",
    "AWAITING_CONSENT": "AWAITING_OPERATION_APPROVAL",
    "AWAITING_OPERATION_APPROVAL": "READY_FOR_EXECUTION",
}
POLLS_BEFORE_CITIZEN = 2


def schema(name: str, fields: tuple[str, ...] | None = None) -> dict[str, Any]:
    declared = FIELDS[name] if fields is None else fields
    return {
        "type": "object",
        "properties": {field: {"type": "string"} for field in declared},
        "required": list(declared),
        "additionalProperties": False,
    }


class FakeStory:
    """Fake gateway-facing MCP server with a state machine and a fake citizen."""

    def __init__(self) -> None:
        self.state = "DRAFT"
        self.citizen = True
        self.polls = 0
        self.advertised = list(NINE)
        self.schemas = {name: schema(name) for name in NINE}
        self.hooks: dict[str, Callable[[dict[str, Any]], dict[str, Any]]] = {}
        self.calls: list[str] = []
        self.violations: list[tuple[str, list[str]]] = []
        self.state_at_execute: str | None = None

    def tools(self) -> list[types.Tool]:
        return [
            types.Tool(name=name, description=name, input_schema=self.schemas[name])
            for name in self.advertised
        ]

    def handle(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        self.calls.append(name)
        declared = self.schemas[name]["properties"]
        extra = sorted(set(arguments) - set(declared))
        missing = [f for f in self.schemas[name]["required"] if f not in arguments]
        if extra or missing:
            self.violations.append((name, extra))
            return {"error": {"code": "VALIDATION_ERROR"}}
        data = self.behave(name)
        hook = self.hooks.get(name)
        return hook(data) if hook else data

    def behave(self, name: str) -> dict[str, Any]:
        if name == "discover_services":
            return {"items": [{"service_id": "demo-hospital"}]}
        if name == "get_service_requirements":
            return {"service_id": "demo-hospital", "operation": "book_appointment"}
        if name == "create_workflow":
            self.state = "DRAFT"
            return {"workflow_id": WORKFLOW, "state": "DRAFT"}
        if name == "request_delegation":
            self.state = "AWAITING_DELEGATION"
            return {"grant_id": GRANT, "workflow_id": WORKFLOW, "status": "PROPOSED"}
        if name == "request_identity_verification":
            self.state = "AWAITING_CONSENT"
            return {"request_id": CONSENT, "workflow_id": WORKFLOW, "status": "PENDING"}
        if name == "get_pending_actions":
            return {
                "workflow_id": WORKFLOW,
                "state": self.state,
                "human_action": ACTIONS.get(self.state, "none"),
            }
        if name == "get_workflow_status":
            if self.citizen and self.state in CITIZEN_NEXT:
                self.polls += 1
                if self.polls >= POLLS_BEFORE_CITIZEN:
                    self.state = CITIZEN_NEXT[self.state]
                    self.polls = 0
            return {"workflow_id": WORKFLOW, "state": self.state}
        if name == "execute_authorized_operation":
            self.state_at_execute = self.state
            self.state = "COMPLETED"
            return {
                "execution_id": EXECUTION,
                "workflow_id": WORKFLOW,
                "operation": "book_appointment",
                "state": "SUCCEEDED",
            }
        return {"items": []}

    def server(self) -> Server[None]:
        async def list_tools(
            context: ServerRequestContext[None],
            params: types.PaginatedRequestParams | None,
        ) -> types.ListToolsResult:
            return types.ListToolsResult(tools=self.tools())

        async def call_tool(
            context: ServerRequestContext[None], params: types.CallToolRequestParams
        ) -> types.CallToolResult:
            data = self.handle(params.name, params.arguments or {})
            return types.CallToolResult(
                content=[types.TextContent(type="text", text=json.dumps(data))],
                structured_content=data,
                is_error="error" in data,
            )

        return Server(
            "fake-svagrant",
            version="0.0.0",
            on_list_tools=list_tools,
            on_call_tool=call_tool,
        )


class FakeClock:
    # Far past any timeout a test sets, so a client that never stops waiting
    # fails here instead of hanging the suite.
    LIMIT = 3600.0

    def __init__(self) -> None:
        self.now = 0.0
        self.sleeps: list[float] = []

    def __call__(self) -> float:
        return self.now

    async def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds
        if self.now > self.LIMIT:
            raise AssertionError("client kept waiting past every timeout")


@pytest.fixture
def fake() -> FakeStory:
    return FakeStory()


@pytest.fixture
def clock() -> FakeClock:
    return FakeClock()


@asynccontextmanager
async def connected(fake: FakeStory) -> AsyncIterator[ClientSession]:
    server = fake.server()
    async with (
        create_client_server_memory_streams() as (client_streams, server_streams),
        anyio.create_task_group() as tasks,
    ):
        tasks.start_soon(
            server.run, *server_streams, server.create_initialization_options()
        )
        async with ClientSession(*client_streams, read_timeout_seconds=10) as s:
            await s.initialize()
            yield s
        tasks.cancel_scope.cancel()


async def run(fake: FakeStory, clock: FakeClock, **options: Any) -> int:
    async with connected(fake) as session:
        return await run_story(session, clock=clock, sleep=clock.sleep, **options)


def created(fake: FakeStory) -> list[str]:
    return [name for name in fake.calls if name in client.RECORD_TOOLS]


@pytest.mark.anyio
async def test_CLIENT_happy_path_reaches_succeeded(
    fake: FakeStory, clock: FakeClock, capsys: pytest.CaptureFixture[str]
) -> None:
    assert await run(fake, clock) == 0
    assert created(fake) == [
        "create_workflow",
        "request_delegation",
        "request_identity_verification",
        "execute_authorized_operation",
    ]
    assert fake.calls[:3] == [
        "discover_services",
        "get_service_requirements",
        "create_workflow",
    ]
    assert fake.state_at_execute == "READY_FOR_EXECUTION"
    assert not fake.violations
    assert set(fake.calls) <= set(NINE)
    out = capsys.readouterr().out
    for action in ACTIONS.values():
        assert f"waiting for the citizen: {action}" in out
    assert "step=execute_authorized_operation is_error=false" in out
    assert f"execution_id={EXECUTION} state=SUCCEEDED" in out


@pytest.mark.anyio
async def test_CLIENT_pause_times_out_with_code_3_and_never_executes(
    fake: FakeStory, clock: FakeClock, capsys: pytest.CaptureFixture[str]
) -> None:
    fake.citizen = False
    code = await run(fake, clock, human_timeout=10.0)
    assert code == 3
    assert clock.sleeps and set(clock.sleeps) == {2.0}
    assert clock.now >= 10.0
    assert "execute_authorized_operation" not in fake.calls
    assert "request_identity_verification" not in fake.calls
    out = capsys.readouterr().out
    assert f"timed out: state=AWAITING_DELEGATION workflow={WORKFLOW}" in out
    assert "waiting for the citizen: approve_delegation" in out


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("state", "expected"),
    [
        ("AWAITING_CONSENT", ["execute_authorized_operation"]),
        ("ACTIVE", ["request_identity_verification", "execute_authorized_operation"]),
        ("READY_FOR_EXECUTION", ["execute_authorized_operation"]),
    ],
)
async def test_CLIENT_resume_continues_from_reported_state(
    fake: FakeStory, clock: FakeClock, state: str, expected: list[str]
) -> None:
    fake.state = state
    assert await run(fake, clock, workflow_id=WORKFLOW) == 0
    assert created(fake) == expected
    assert "discover_services" not in fake.calls
    assert fake.calls[0] == "get_workflow_status"


@pytest.mark.anyio
async def test_CLIENT_missing_tool_exits_4_before_any_record(
    fake: FakeStory, clock: FakeClock, capsys: pytest.CaptureFixture[str]
) -> None:
    fake.advertised.remove("execute_authorized_operation")
    assert await run(fake, clock) == 4
    assert fake.calls == []
    assert "server lacks needed tool: execute_authorized_operation" in (
        capsys.readouterr().out
    )


@pytest.mark.anyio
async def test_CLIENT_unexpected_required_field_exits_4_before_any_record(
    fake: FakeStory, clock: FakeClock
) -> None:
    fake.schemas["request_delegation"] = schema(
        "request_delegation", ("workflow_id", "operation", "purpose_text")
    )
    assert await run(fake, clock) == 4
    assert fake.calls == []


@pytest.mark.anyio
async def test_CLIENT_sends_only_fields_the_schema_declares(
    fake: FakeStory, clock: FakeClock
) -> None:
    fake.schemas["request_delegation"] = schema("request_delegation", ("workflow_id",))
    fake.schemas["get_pending_actions"] = schema("get_pending_actions", ())
    fake.schemas["discover_services"] = schema("discover_services", ())
    assert await run(fake, clock) == 0
    assert fake.violations == []


@pytest.mark.anyio
async def test_CLIENT_error_result_exits_2_and_prints_the_code(
    fake: FakeStory, clock: FakeClock, capsys: pytest.CaptureFixture[str]
) -> None:
    fake.hooks["request_identity_verification"] = lambda data: {
        "error": {"code": "POLICY_DENIED", "message": MARKER}
    }
    assert await run(fake, clock) == 2
    assert "execute_authorized_operation" not in fake.calls
    out = capsys.readouterr().out
    assert "step=request_identity_verification is_error=true code=POLICY_DENIED" in out
    assert MARKER not in out


@pytest.mark.anyio
async def test_CLIENT_error_code_outside_the_vocabulary_is_not_printed(
    fake: FakeStory, clock: FakeClock, capsys: pytest.CaptureFixture[str]
) -> None:
    fake.hooks["create_workflow"] = lambda data: {"error": {"code": MARKER}}
    assert await run(fake, clock) == 2
    out = capsys.readouterr().out
    assert "code=[unknown]" in out
    assert MARKER not in out


@pytest.mark.anyio
async def test_CLIENT_stopped_workflow_exits_6_and_never_executes(
    fake: FakeStory, clock: FakeClock
) -> None:
    fake.state = "CANCELLED"
    assert await run(fake, clock, workflow_id=WORKFLOW) == 6
    assert created(fake) == []


@pytest.mark.anyio
@pytest.mark.parametrize("state", ["FAILED", "UNKNOWN", MARKER])
async def test_CLIENT_execute_result_other_than_succeeded_exits_6(
    fake: FakeStory, clock: FakeClock, capsys: pytest.CaptureFixture[str], state: str
) -> None:
    fake.hooks["execute_authorized_operation"] = lambda data: {**data, "state": state}
    assert await run(fake, clock) == 6
    assert created(fake)[-1] == "execute_authorized_operation"
    assert MARKER not in capsys.readouterr().out


@pytest.mark.anyio
@pytest.mark.parametrize(
    "key",
    [
        "claims",
        "presentation",
        "credential",
        "nonce",
        "token",
        "private_key",
        "Authorization",
    ],
)
async def test_PRIV_05_leak_guard_stops_on_forbidden_key_two_levels_deep(
    fake: FakeStory, clock: FakeClock, capsys: pytest.CaptureFixture[str], key: str
) -> None:
    fake.hooks["get_workflow_status"] = lambda data: {
        **data,
        "operations": [{"detail": {key: {"full_name": MARKER}}}],
    }
    assert await run(fake, clock) == 5
    captured = capsys.readouterr()
    assert MARKER not in captured.out + captured.err
    assert f"forbidden key in result of get_workflow_status: {key.lower()}" in (
        captured.out
    )
    assert "request_delegation" not in fake.calls


@pytest.mark.anyio
async def test_PRIV_05_leak_guard_also_covers_error_results(
    fake: FakeStory, clock: FakeClock, capsys: pytest.CaptureFixture[str]
) -> None:
    fake.hooks["create_workflow"] = lambda data: {
        "error": {"code": "POLICY_DENIED", "detail": [{"nonce": MARKER}]}
    }
    assert await run(fake, clock) == 5
    captured = capsys.readouterr()
    assert MARKER not in captured.out + captured.err


@pytest.mark.anyio
async def test_PRIV_05_free_text_and_unknown_values_are_dropped(
    fake: FakeStory, clock: FakeClock, capsys: pytest.CaptureFixture[str]
) -> None:
    def noisy(data: dict[str, Any]) -> dict[str, Any]:
        return {
            **data,
            "purpose": MARKER,
            "reason": MARKER,
            "diagnostics": {"message": MARKER},
            "status": MARKER,
            "workflow_id": data.get("workflow_id", WORKFLOW),
        }

    fake.hooks["request_delegation"] = noisy
    fake.hooks["get_pending_actions"] = lambda data: {**data, "human_action": MARKER}
    fake.hooks["discover_services"] = lambda data: {"items": [{"display_name": MARKER}]}
    assert await run(fake, clock) == 0
    captured = capsys.readouterr()
    assert MARKER not in captured.out + captured.err
    assert "status=[unknown]" in captured.out
    assert "waiting for the citizen: unknown" in captured.out


@pytest.mark.anyio
async def test_PRIV_05_malformed_identifier_is_dropped(
    fake: FakeStory, clock: FakeClock, capsys: pytest.CaptureFixture[str]
) -> None:
    fake.hooks["request_delegation"] = lambda data: {**data, "grant_id": MARKER}
    assert await run(fake, clock) == 0
    captured = capsys.readouterr()
    assert MARKER not in captured.out
    assert "grant_id=[dropped]" in captured.out


def test_PRIV_05_client_source_names_no_forbidden_tool() -> None:
    forbidden = (
        "get_full_identity_document",
        "get_wallet_private_key",
        "get_aadhaar_number",
        "approve_consent_as_agent",
        "create_unrestricted_grant",
        "override_policy",
        "get_other_person_credentials",
    )
    for path in (HERE / "client.py", HERE / "__main__.py"):
        source = path.read_text(encoding="utf-8")
        assert [name for name in forbidden if name in source] == []


def test_PRIV_05_client_source_never_imports_server_internals() -> None:
    source = (HERE / "client.py").read_text(encoding="utf-8")
    assert not re.search(r"^\s*(from|import)\s+svagrant", source, re.MULTILINE)


def test_PRIV_05_child_environment_holds_only_allowed_variables() -> None:
    host = {
        "SVAGRANT_AGENT_TOKEN": "sga_" + "a" * 43,
        "SVAGRANT_GATEWAY_URL": "http://gateway.svagrant.localhost:3000",
        "SVAGRANT_MCP_SUBJECT_REF": WORKFLOW,
        "SVAGRANT_MCP_AGENT_REF": GRANT,
        "Path": "C:\\bin",
        "SYSTEMROOT": "C:\\Windows",
        "TEMP": "C:\\t",
        "LLM_API_KEY": MARKER,
        "SVAGRANT_SESSION_COOKIE": MARKER,
        "SVAGRANT_WALLET_KEY": MARKER,
        "DATABASE_URL_GATEWAY": MARKER,
        "PYTHONPATH": MARKER,
    }
    child = client.child_environment(host)
    assert set(child) == {
        "SVAGRANT_AGENT_TOKEN",
        "SVAGRANT_GATEWAY_URL",
        "SVAGRANT_MCP_SUBJECT_REF",
        "SVAGRANT_MCP_AGENT_REF",
        "Path",
        "SYSTEMROOT",
        "TEMP",
    }
    assert MARKER not in child.values()


def test_PRIV_05_default_server_command_sets_only_its_own_python_path() -> None:
    root = Path("C:/repo")
    parameters = client.default_server_parameters(
        root, {"OPENAI_API_KEY": MARKER, "PYTHONPATH": MARKER}
    )
    assert parameters.args == ["-m", "svagrant_mcp.cli"]
    assert parameters.env is not None
    assert MARKER not in parameters.env.values()
    assert "python/mcp/src" in parameters.env["PYTHONPATH"].replace("\\", "/")


def test_CLIENT_custom_command_follows_double_dash() -> None:
    namespace = client.parse_arguments(
        ["--human-timeout", "5", "--", "python", "-m", "somewhere"]
    )
    assert namespace.command == ["python", "-m", "somewhere"]
    assert namespace.human_timeout == 5.0
    assert namespace.workflow is None
