"""AUTH-08, AGENT-06/12, PRIV-05: the adapter authenticates only as the agent."""

import json
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from typing import Any

import anyio
import httpx
import pytest
from conftest import AGENT, OPERATION, SUBJECT, TOKEN, WORKFLOW, FakeGateway
from mcp import ClientSession, types
from mcp.shared.memory import create_client_server_memory_streams
from test_PRIV_MCP import FORBIDDEN, NAMES

from svagrant_mcp import cli

ORIGIN = "http://gateway.svagrant.localhost:3000"
MARKER_TOKEN = "sga_" + "TESTMARKERAUTHLEAK".ljust(43, "q")
OTHER_AGENT = "7c1e3b7a-5a0f-4c8e-9d52-0f4b1d6e2a94"
Calls = list[tuple[str, dict[str, Any]]]


class Run:
    def __init__(self) -> None:
        self.code = -1
        self.names: list[str] = []
        self.results: list[types.CallToolResult] = []
        self.initialize: str = ""


def run_cli(
    monkeypatch: pytest.MonkeyPatch,
    fake: FakeGateway,
    env: dict[str, str | None],
    calls: Calls | None = None,
) -> Run:
    base = {
        "SVAGRANT_AGENT_TOKEN": TOKEN,
        "SVAGRANT_GATEWAY_URL": ORIGIN,
        "SVAGRANT_MCP_SUBJECT_REF": SUBJECT,
        "SVAGRANT_MCP_AGENT_REF": AGENT,
        **env,
    }
    for name, value in base.items():
        if value is None:
            monkeypatch.delenv(name, raising=False)
        else:
            monkeypatch.setenv(name, value)
    run = Run()

    @asynccontextmanager
    async def memory_stdio() -> AsyncIterator[Any]:
        async with create_client_server_memory_streams() as (client_streams, server):

            async def interact() -> None:
                async with ClientSession(
                    *client_streams, read_timeout_seconds=10
                ) as client:
                    run.initialize = (await client.initialize()).model_dump_json()
                    run.names = [t.name for t in (await client.list_tools()).tools]
                    for name, args in calls or []:
                        run.results.append(await client.call_tool(name, args))
                await client_streams[1].aclose()

            async with anyio.create_task_group() as tasks:
                tasks.start_soon(interact)
                yield server

    monkeypatch.setattr(cli, "stdio_server", memory_stdio)
    run.code = cli.main([], transport=httpx.MockTransport(fake.handle))
    return run


GENERIC = "MCP startup or transport failed"
MISMATCH = "MCP startup failed: SVAGRANT_MCP_AGENT_REF does not match this agent token"
REFUSED = "MCP startup failed: the gateway refused the agent token"
UNREACHABLE = "MCP startup failed: the gateway cannot be reached"


def refused(run: Run, capsys: pytest.CaptureFixture[str], line: str = GENERIC) -> None:
    output = capsys.readouterr()
    assert run.code == 1
    assert run.names == [] and run.initialize == ""
    assert output.out == ""
    assert output.err == line + "\n"
    for private in (TOKEN, ORIGIN, "gateway.svagrant", AGENT, "TEST_PRIVATE"):
        assert private not in output.err


JWT_SHAPED = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl"


@pytest.mark.parametrize(
    "token",
    [
        None,
        "",
        "sga_short",
        "sga_" + "a" * 44,
        "sgw_" + "a" * 43,
        "sgs_" + "a" * 43,
        "sgg_" + "a" * 43,
        "a" * 43,
        "Bearer " + TOKEN,
        JWT_SHAPED,
    ],
)
def test_AUTH_MCP_unauthenticated_or_malformed_token_never_starts(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    fake: FakeGateway,
    token: str | None,
) -> None:
    run = run_cli(monkeypatch, fake, {"SVAGRANT_AGENT_TOKEN": token})
    refused(run, capsys)
    assert fake.requests == []


@pytest.mark.parametrize("agent_ref", [None, "", "not-a-uuid"])
def test_AUTH_MCP_missing_agent_binding_never_starts(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    fake: FakeGateway,
    agent_ref: str | None,
) -> None:
    run = run_cli(monkeypatch, fake, {"SVAGRANT_MCP_AGENT_REF": agent_ref})
    refused(run, capsys)
    assert fake.requests == []


def whoami(status: int = 200, **body: Any) -> Callable[[httpx.Request], httpx.Response]:
    return lambda request: httpx.Response(status, json=body)


def broken(request: httpx.Request) -> httpx.Response:
    raise httpx.ConnectError("TEST_PRIVATE_down")


@pytest.mark.parametrize(
    "answer,line",
    [
        (whoami(401, error={"code": "TEST_PRIVATE_BODY"}), REFUSED),
        (whoami(403, error={"code": "FORBIDDEN"}), REFUSED),
        (whoami(500, error={"code": "INTERNAL_ERROR"}), GENERIC),
        (whoami(principal_ref="wallet-auth", kind="wallet_service"), GENERIC),
        (whoami(principal_ref=AGENT, kind="wallet_service"), GENERIC),
        (whoami(principal_ref=AGENT, kind="citizen"), GENERIC),
        (whoami(principal_ref="demo-hospital", kind="service"), GENERIC),
        (whoami(principal_ref=OTHER_AGENT, kind="agent"), MISMATCH),
        (whoami(principal_ref=AGENT, kind="agent", session="x"), GENERIC),
        (whoami(kind="agent"), GENERIC),
        (lambda request: httpx.Response(200, content=b"not json"), GENERIC),
        (lambda request: httpx.Response(200, json=["agent"]), GENERIC),
        (broken, UNREACHABLE),
    ],
)
def test_AUTH_MCP_wrong_audience_or_agent_is_refused_after_one_check(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    fake: FakeGateway,
    answer: Callable[[httpx.Request], httpx.Response],
    line: str,
) -> None:
    fake.whoami = answer
    run = run_cli(monkeypatch, fake, {})
    assert OTHER_AGENT not in line
    refused(run, capsys, line)
    assert [request.url.path for request in fake.requests] == ["/api/v1/agent/whoami"]


@pytest.mark.parametrize(
    "name",
    [
        "SVAGRANT_SESSION_COOKIE",
        "SVAGRANT_CSRF_TOKEN",
        "SVAGRANT_CITIZEN_SESSION",
        "SVAGRANT_WALLET_TOKEN",
        "SVAGRANT_WALLET_ASSERTION",
    ],
)
def test_AUTH_MCP_citizen_credential_variable_stops_startup(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    fake: FakeGateway,
    name: str,
) -> None:
    run = run_cli(monkeypatch, fake, {name: "TEST_PRIVATE_citizen_credential"})
    refused(run, capsys)
    assert fake.requests == []
    assert "TEST_PRIVATE_citizen_credential" not in capsys.readouterr().err


def test_AUTH_MCP_valid_token_serves_same_tools_with_agent_header_only(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    fake: FakeGateway,
) -> None:
    calls: Calls = [
        ("discover_services", {}),
        (
            "create_workflow",
            {"service_id": "demo-hospital", "operation": "book_appointment"},
        ),
    ]
    run = run_cli(monkeypatch, fake, {}, calls)
    assert run.code == 0
    assert set(run.names) == NAMES and len(run.names) == 14
    assert not any(result.is_error for result in run.results)
    assert fake.requests[0].url.path == "/api/v1/agent/whoami"
    assert len(fake.requests) == 3
    for request in fake.requests:
        assert request.headers["authorization"] == "Bearer " + TOKEN
        assert request.url.scheme + "://" + request.url.netloc.decode() == ORIGIN
        assert "cookie" not in request.headers
        assert "x-csrf-token" not in request.headers
    assert capsys.readouterr().err == ""


@pytest.mark.parametrize(
    "field", ["token", "authorization", "audience", "url", "headers"]
)
@pytest.mark.parametrize(
    "tool,base",
    [
        ("discover_services", {}),
        (
            "create_workflow",
            {"service_id": "demo-hospital", "operation": "book_appointment"},
        ),
        ("get_workflow_status", {"workflow_id": WORKFLOW}),
        ("execute_authorized_operation", OPERATION),
    ],
)
def test_AUTH_MCP_tool_arguments_cannot_carry_credentials(
    monkeypatch: pytest.MonkeyPatch,
    fake: FakeGateway,
    field: str,
    tool: str,
    base: dict[str, Any],
) -> None:
    value = "Bearer " + MARKER_TOKEN if field == "authorization" else MARKER_TOKEN
    run = run_cli(monkeypatch, fake, {}, [(tool, {**base, field: value})])
    assert run.code == 0
    assert run.results[0].is_error
    assert run.results[0].structured_content == {"error": {"code": "VALIDATION_ERROR"}}
    assert [r.url.path for r in fake.requests] == ["/api/v1/agent/whoami"]


def test_AUTH_MCP_valid_token_grants_no_disclosure_or_execution_authority(
    monkeypatch: pytest.MonkeyPatch, fake: FakeGateway
) -> None:
    fake.state = "READY_FOR_EXECUTION"
    original = fake.handle

    def deny_execution(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/operations/execute":
            return httpx.Response(
                403, json={"error": {"code": "GRANT_REQUIRED", "message": "x"}}
            )
        return original(request)

    fake.handle = deny_execution  # type: ignore[method-assign]
    calls: Calls = [
        ("get_workflow_status", {"workflow_id": WORKFLOW}),
        ("request_identity_verification", OPERATION),
        ("execute_authorized_operation", OPERATION),
    ]
    run = run_cli(monkeypatch, fake, {}, calls)
    assert run.code == 0
    assert not set(run.names) & set(FORBIDDEN)
    assert not any(
        word in name
        for name in run.names
        for word in ("approve", "consent_as", "grant")
    )
    execution = run.results[2]
    assert execution.is_error
    assert execution.structured_content == {"error": {"code": "GRANT_REQUIRED"}}
    text = json.dumps([result.structured_content for result in run.results]).lower()
    for forbidden in ("credential", "presentation", "bearer", "sd-jwt", "holder_key"):
        assert forbidden not in text
    assert TOKEN not in text


def test_AUTH_MCP_token_never_appears_in_output_errors_or_logs(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    caplog: pytest.LogCaptureFixture,
    fake: FakeGateway,
) -> None:
    caplog.set_level(0)
    calls: Calls = [
        ("discover_services", {}),
        ("get_workflow_status", {"workflow_id": WORKFLOW}),
        (
            "create_workflow",
            {
                "service_id": "demo-hospital",
                "operation": "book_appointment",
                "token": MARKER_TOKEN,
            },
        ),
    ]
    run = run_cli(monkeypatch, fake, {"SVAGRANT_AGENT_TOKEN": MARKER_TOKEN}, calls)
    assert run.code == 0
    output = capsys.readouterr()
    everything = "".join(
        [
            output.out,
            output.err,
            caplog.text,
            run.initialize,
            *[result.model_dump_json() for result in run.results],
        ]
    )
    assert MARKER_TOKEN not in everything
    assert "TESTMARKERAUTHLEAK" not in everything

    fake.whoami = whoami(401, error={"code": "UNAUTHENTICATED"})
    failed = run_cli(monkeypatch, fake, {"SVAGRANT_AGENT_TOKEN": MARKER_TOKEN})
    output = capsys.readouterr()
    assert failed.code == 1
    assert "TESTMARKERAUTHLEAK" not in output.err + output.out + caplog.text
