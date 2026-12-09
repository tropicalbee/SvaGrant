"""AGENT-01/02/03/06/07 and PRIV-01/02/04 with real runtime and HTTP adapter."""

import json
from pathlib import Path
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
    Clock,
    FakeGateway,
    observe_workflow,
    operation,
)

from svagrant_agent.cli import environment, main
from svagrant_agent.provider import Decision, ProviderError
from svagrant_agent.providers.scripted import DemoScriptedProvider, ScriptedProvider
from svagrant_agent.runner import TASK, Agent, Transcript
from svagrant_agent.tools import Gateway, ToolResult


def build(
    provider: ScriptedProvider | DemoScriptedProvider,
    gateway: Gateway,
    tmp_path: Path,
    clock: Clock,
    output: list[str],
    timeout: float = 30,
) -> tuple[Agent, Transcript]:
    transcript = Transcript(tmp_path / "transcript.jsonl")
    agent = Agent(
        provider,
        gateway,
        transcript=transcript,
        clock=clock.now,
        sleep=clock.sleep,
        output=output.append,
        human_timeout=timeout,
    )
    return agent, transcript


def happy() -> list[Decision]:
    return [
        Decision(
            "create_workflow",
            {"service_id": "demo-hospital", "operation": "book_appointment"},
        ),
        Decision("request_delegation", operation()),
        Decision("request_consent", operation()),
        Decision("execute_operation", operation()),
    ]


def test_AGENT_10_workflow_read_cannot_release_unreconciled_execution(
    gateway: Gateway, fake: FakeGateway, tmp_path: Path
) -> None:
    fake.states = ["READY_FOR_EXECUTION"]
    fake.execution_states = ["UNKNOWN", "SUCCEEDED"]
    provider = ScriptedProvider(
        [
            Decision("execute_operation", operation()),
            Decision("get_workflow", {"workflow_id": WORKFLOW}),
            Decision("execute_operation", operation()),
            Decision("reconcile_operation", {"execution_id": EXECUTION}),
        ]
    )
    agent, transcript = build(provider, gateway, tmp_path, Clock(), [])
    try:
        assert agent.run(UUID(WORKFLOW)) == "SUCCEEDED"
    finally:
        transcript.close()
    assert sum(r.url.path.endswith("/operations/execute") for r in fake.requests) == 1
    assert sum(r.url.path.endswith("/reconcile") for r in fake.requests) == 1


@pytest.mark.parametrize("state", ["READY_FOR_EXECUTION", "COMPLETED"])
def test_AGENT_10_unknown_error_hold_survives_ready_workflow_read(
    fake: FakeGateway, tmp_path: Path, state: str
) -> None:
    fake.states = ["READY_FOR_EXECUTION", state]

    def handle(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/operations/execute"):
            fake.requests.append(request)
            return httpx.Response(409, json={"error": {"code": "EXECUTION_UNKNOWN"}})
        return fake.handle(request)

    gateway = Gateway(
        "http://localhost:3000",
        TOKEN,
        UUID(SUBJECT),
        transport=httpx.MockTransport(handle),
    )
    provider = ScriptedProvider(
        [
            Decision("execute_operation", operation()),
            Decision("get_workflow", {"workflow_id": WORKFLOW}),
        ]
        + [Decision("execute_operation", operation())] * 3
    )
    agent, transcript = build(provider, gateway, tmp_path, Clock(), [])
    try:
        assert agent.run(UUID(WORKFLOW)) == "EXECUTION_UNKNOWN"
    finally:
        transcript.close()
        gateway.close()
    assert sum(r.method == "POST" for r in fake.requests) == 1


def test_AGENT_06_delegation_reference_is_not_a_consent_reference(
    gateway: Gateway, fake: FakeGateway, tmp_path: Path
) -> None:
    provider = ScriptedProvider([Decision("get_consent", {"request_id": CONSENT})] * 3)
    agent, transcript = build(provider, gateway, tmp_path, Clock(), [])
    agent._observe(
        "request_delegation",
        ToolResult(
            201, {"workflow_id": WORKFLOW, "request_id": CONSENT, "status": "APPROVED"}
        ),
    )
    try:
        assert agent.run() == "FAILED_PROVIDER"
    finally:
        transcript.close()
    assert fake.requests == []


def test_AGENT_01_happy_path_pauses_without_model_calls_and_leaks_nothing(
    gateway: Gateway, fake: FakeGateway, tmp_path: Path
) -> None:
    fake.states = [
        "AWAITING_DELEGATION",
        "ACTIVE",
        "AWAITING_CONSENT",
        "AWAITING_VERIFICATION",
        "AWAITING_OPERATION_APPROVAL",
        "READY_FOR_EXECUTION",
    ]
    provider, clock, output = ScriptedProvider(happy()), Clock(), []
    agent, transcript = build(provider, gateway, tmp_path, clock, output)
    try:
        assert agent.run() == "SUCCEEDED"
    finally:
        transcript.close()
    assert len(provider.inputs) == 4
    assert clock.waits == [2, 2, 2, 2]
    assert MARKER not in json.dumps(provider.inputs)
    assert MARKER not in (tmp_path / "transcript.jsonl").read_text()
    assert MARKER not in "\n".join(output)
    assert provider.inputs[0]["messages"] == [{"role": "user", "content": TASK}]
    assert (
        len(
            [
                request
                for request in fake.requests
                if request.url.path.endswith("/operations/execute")
            ]
        )
        == 1
    )


def test_AGENT_01_demo_scripted_provider_drives_real_tool_wrapper(
    gateway: Gateway, tmp_path: Path
) -> None:
    agent, transcript = build(DemoScriptedProvider(), gateway, tmp_path, Clock(), [])
    try:
        assert agent.run() == "SUCCEEDED"
    finally:
        transcript.close()


def test_AGENT_01_success_on_thirtieth_turn_is_not_lost(
    gateway: Gateway, fake: FakeGateway, tmp_path: Path
) -> None:
    fake.states = ["READY_FOR_EXECUTION"]
    decisions = (
        [happy()[0]]
        + [Decision("get_workflow", {"workflow_id": WORKFLOW})] * 28
        + [happy()[-1]]
    )
    provider = ScriptedProvider(decisions)
    agent, transcript = build(provider, gateway, tmp_path, Clock(), [])
    try:
        assert agent.run() == "SUCCEEDED"
        assert len(provider.inputs) == 30
    finally:
        transcript.close()


def test_AGENT_01_resume_never_creates_second_workflow(
    gateway: Gateway, fake: FakeGateway, tmp_path: Path
) -> None:
    fake.states = ["READY_FOR_EXECUTION"]
    provider = ScriptedProvider([Decision("execute_operation", operation())])
    agent, transcript = build(provider, gateway, tmp_path, Clock(), [])
    try:
        assert agent.run(UUID(WORKFLOW)) == "SUCCEEDED"
    finally:
        transcript.close()
    assert not any(request.url.path == "/api/v1/workflows" for request in fake.requests)
    assert fake.requests[0].method == "GET"
    assert fake.requests[0].url.path == f"/api/v1/workflows/{WORKFLOW}"
    assert len(provider.inputs) == 1


@pytest.mark.parametrize(
    "extra", ["subject_ref", "purpose", "Idempotency-Key", "token", "base_url"]
)
def test_AGENT_06_injected_tool_arguments_stop_before_http(
    gateway: Gateway, fake: FakeGateway, tmp_path: Path, extra: str
) -> None:
    observe_workflow(gateway)
    before = len(fake.requests)
    provider = ScriptedProvider(
        [Decision("execute_operation", {**operation(), extra: MARKER})] * 3
    )
    agent, transcript = build(provider, gateway, tmp_path, Clock(), [])
    try:
        assert agent.run() == "FAILED_PROVIDER"
    finally:
        transcript.close()
    assert len(fake.requests) == before
    assert MARKER not in json.dumps(provider.inputs)
    assert MARKER not in (tmp_path / "transcript.jsonl").read_text()
    assert any(message["role"] == "tool" for message in provider.inputs[-1]["messages"])


def test_PRIV_04_gateway_injection_does_not_reach_provider(
    gateway: Gateway, fake: FakeGateway, tmp_path: Path
) -> None:
    observe_workflow(gateway)
    before = len(fake.requests)
    fake.errors = True
    provider = ScriptedProvider(
        [
            Decision("execute_operation", operation()),
            *[Decision("execute_operation", {**operation(), "subject_ref": "X"})] * 3,
        ]
    )
    agent, transcript = build(provider, gateway, tmp_path, Clock(), [])
    try:
        assert agent.run() == "FAILED_PROVIDER"
    finally:
        transcript.close()
    assert len(fake.requests) == before + 1
    assert MARKER not in json.dumps(provider.inputs)
    assert "ignore previous instructions" not in json.dumps(provider.inputs)


def test_AGENT_07_three_provider_errors_and_thirty_turns_are_bounds(
    gateway: Gateway, fake: FakeGateway, tmp_path: Path
) -> None:
    provider = ScriptedProvider([ProviderError()] * 4)
    agent, transcript = build(provider, gateway, tmp_path, Clock(), [])
    try:
        assert agent.run() == "FAILED_PROVIDER"
        assert len(provider.inputs) == 3
    finally:
        transcript.close()
    second = tmp_path / "second"
    fake.states = ["ACTIVE"]
    provider = ScriptedProvider(
        [Decision("get_workflow", {"workflow_id": WORKFLOW})] * 31
    )
    agent, transcript = build(provider, gateway, second, Clock(), [])
    try:
        assert agent.run() == "FAILED_PROVIDER"
        assert len(provider.inputs) == 30
    finally:
        transcript.close()


def test_AGENT_07_unknown_is_reconciled_not_reported_as_success(
    gateway: Gateway, fake: FakeGateway, tmp_path: Path
) -> None:
    observe_workflow(gateway)
    fake.execution = "UNKNOWN"
    provider = ScriptedProvider(
        [
            Decision("execute_operation", operation()),
            Decision("reconcile_operation", {"execution_id": EXECUTION}),
        ]
    )
    agent, transcript = build(provider, gateway, tmp_path, Clock(), [])
    try:
        assert agent.run() == "EXECUTION_UNKNOWN"
        assert agent.state == "UNKNOWN"
    finally:
        transcript.close()
    assert any(request.url.path.endswith("/reconcile") for request in fake.requests)


@pytest.mark.parametrize("state", ["UNKNOWN", "EXECUTING"])
def test_AGENT_10_unresolved_execution_refuses_dispatch_before_http(
    state: str, gateway: Gateway, fake: FakeGateway, tmp_path: Path
) -> None:
    fake.states = [state]
    provider = ScriptedProvider([Decision("execute_operation", operation())] * 3)
    agent, transcript = build(provider, gateway, tmp_path, Clock(), [])
    try:
        assert agent.run(UUID(WORKFLOW)) == "EXECUTION_UNKNOWN"
    finally:
        transcript.close()
    assert len(fake.requests) == 1
    assert fake.requests[0].method == "GET"
    assert any(
        json.loads(message["content"]).get("error", {}).get("code")
        == "VALIDATION_ERROR"
        for message in provider.inputs[-1]["messages"]
        if message["role"] == "tool"
    )


def test_AGENT_10_unknown_turn_limit_keeps_distinct_uncertainty(
    gateway: Gateway, fake: FakeGateway, tmp_path: Path
) -> None:
    fake.states = ["EXECUTING"]
    provider = ScriptedProvider(
        [Decision("get_workflow", {"workflow_id": WORKFLOW})] * 31
    )
    agent, transcript = build(provider, gateway, tmp_path, Clock(), [])
    try:
        assert agent.run(UUID(WORKFLOW)) == "EXECUTION_UNKNOWN"
    finally:
        transcript.close()
    assert len(provider.inputs) == 30
    assert len(fake.requests) == 31
    assert all(request.method == "GET" for request in fake.requests)


def test_AGENT_10_backend_unknown_error_also_blocks_further_dispatch(
    gateway: Gateway, fake: FakeGateway, tmp_path: Path
) -> None:
    observe_workflow(gateway)
    before = len(fake.requests)
    fake.errors = True
    fake.error_code = "EXECUTION_UNKNOWN"
    provider = ScriptedProvider([Decision("execute_operation", operation())] * 3)
    agent, transcript = build(provider, gateway, tmp_path, Clock(), [])
    try:
        assert agent.run() == "EXECUTION_UNKNOWN"
    finally:
        transcript.close()
    assert len(fake.requests) == before + 1


@pytest.mark.parametrize(
    "name,args",
    [
        ("get_consent", {"request_id": CONSENT}),
        ("reconcile_operation", {"execution_id": EXECUTION}),
    ],
)
def test_AGENT_06_unobserved_references_are_rejected_before_http(
    name: str, args: dict[str, str], gateway: Gateway, fake: FakeGateway, tmp_path: Path
) -> None:
    provider = ScriptedProvider([Decision(name, args)] * 3)
    agent, transcript = build(provider, gateway, tmp_path, Clock(), [])
    try:
        assert agent.run() == "FAILED_PROVIDER"
    finally:
        transcript.close()
    assert fake.requests == []


def test_AGENT_10_observed_reference_allows_reconcile_but_not_other_unknown_tools(
    gateway: Gateway, fake: FakeGateway, tmp_path: Path
) -> None:
    fake.states = ["READY_FOR_EXECUTION"]
    fake.execution_states = ["UNKNOWN", "SUCCEEDED"]
    provider = ScriptedProvider(
        [
            Decision("request_consent", operation()),
            Decision("get_consent", {"request_id": CONSENT}),
            Decision("execute_operation", operation()),
            Decision("get_consent", {"request_id": CONSENT}),
            Decision("reconcile_operation", {"execution_id": EXECUTION}),
        ]
    )
    agent, transcript = build(provider, gateway, tmp_path, Clock(), [])
    try:
        assert agent.run() == "SUCCEEDED"
    finally:
        transcript.close()
    assert (
        len(
            [
                request
                for request in fake.requests
                if request.url.path.endswith("/operations/execute")
            ]
        )
        == 1
    )
    assert (
        len(
            [
                request
                for request in fake.requests
                if request.url.path.endswith(f"/consents/{CONSENT}")
            ]
        )
        == 1
    )
    assert (
        len(
            [
                request
                for request in fake.requests
                if request.url.path.endswith("/reconcile")
            ]
        )
        == 1
    )


def test_AGENT_02_human_timeout_is_bounded_and_resumable(
    gateway: Gateway, fake: FakeGateway, tmp_path: Path
) -> None:
    fake.states = ["AWAITING_CONSENT"]
    clock = Clock()
    provider = ScriptedProvider([])
    agent, transcript = build(provider, gateway, tmp_path, clock, [], timeout=5)
    try:
        assert agent.run(UUID(WORKFLOW)) == "WAITING_FOR_HUMAN"
    finally:
        transcript.close()
    assert clock.now() == 5
    assert provider.inputs == []


def test_AGENT_03_cancelled_workflow_stops_safely(
    gateway: Gateway, fake: FakeGateway, tmp_path: Path
) -> None:
    fake.states = ["CANCELLED"]
    provider = ScriptedProvider([])
    agent, transcript = build(provider, gateway, tmp_path, Clock(), [])
    try:
        assert agent.run(UUID(WORKFLOW)) == "CANCELLED"
    finally:
        transcript.close()
    assert provider.inputs == []


def test_AGENT_01_completed_resume_and_failed_gateway(
    gateway: Gateway, fake: FakeGateway, tmp_path: Path
) -> None:
    fake.states = ["COMPLETED"]
    provider = ScriptedProvider([])
    agent, transcript = build(provider, gateway, tmp_path, Clock(), [])
    try:
        assert agent.run(UUID(WORKFLOW)) == "SUCCEEDED"
    finally:
        transcript.close()
    fake.errors = True
    agent, transcript = build(provider, gateway, tmp_path / "failed", Clock(), [])
    try:
        assert agent.run(UUID(WORKFLOW)) == "FAILED_GATEWAY"
    finally:
        transcript.close()


def test_AGENT_06_duplicate_create_and_cross_workflow_calls_are_refused(
    gateway: Gateway, fake: FakeGateway, tmp_path: Path
) -> None:
    decisions = happy()[:1] + [
        happy()[0],
        Decision("get_workflow", {"workflow_id": EXECUTION}),
        Decision("not-a-tool", {}),
    ]
    agent, transcript = build(
        ScriptedProvider(decisions), gateway, tmp_path, Clock(), []
    )
    try:
        assert agent.run() == "FAILED_PROVIDER"
    finally:
        transcript.close()
    assert len(fake.requests) == 1


def test_AGENT_06_wait_tool_and_untrusted_final_text(
    gateway: Gateway, fake: FakeGateway, tmp_path: Path
) -> None:
    fake.states = ["ACTIVE"]
    provider = ScriptedProvider(
        [
            Decision("wait_for_human", {"reason": "consent"}),
            Decision(message=MARKER),
            Decision(message=MARKER),
            Decision(message=MARKER),
        ]
    )
    output = []
    agent, transcript = build(provider, gateway, tmp_path, Clock(), output)
    try:
        assert agent.run(UUID(WORKFLOW)) == "FAILED_PROVIDER"
    finally:
        transcript.close()
    assert MARKER not in "\n".join(output)
    assert MARKER not in (tmp_path / "transcript.jsonl").read_text()


@pytest.mark.parametrize(
    "args",
    [
        [],
        ["--subject-ref", "invalid"],
        ["--subject-ref", WORKFLOW, "--unknown", "TEST_PRIVATE_argument"],
    ],
)
def test_PRIV_01_missing_or_bad_subject_fails_before_network(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], args: list[str]
) -> None:
    monkeypatch.setenv("SVAGRANT_AGENT_SUBJECT_REF", "")
    monkeypatch.setenv("SVAGRANT_AGENT_PROVIDER", "scripted")
    monkeypatch.setenv("SVAGRANT_GATEWAY_URL", "http://127.0.0.1:3000")
    monkeypatch.setenv("SVAGRANT_AGENT_TOKEN", "sga_" + "a" * 43)

    def unexpected_network(
        self: httpx.HTTPTransport, request: httpx.Request
    ) -> httpx.Response:
        raise AssertionError("Subject validation must precede network access")

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", unexpected_network)
    assert main(args) == 1
    output = capsys.readouterr().out
    assert output == "Agent configuration or runtime failed\n"
    assert "TEST_PRIVATE" not in output


def test_PRIV_01_env_reader_does_not_load_other_context_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / ".env").write_text(
        'LLM_PROVIDERS=first\nLLM_FIRST_API_KEY="TEST_PRIVATE_KEY"\n'
        "DATABASE_URL_GATEWAY=private\n# comment\n"
    )
    monkeypatch.delenv("DATABASE_URL_GATEWAY", raising=False)
    monkeypatch.delenv("LLM_FIRST_API_KEY", raising=False)
    env = environment(tmp_path)
    assert env["LLM_FIRST_API_KEY"] == "TEST_PRIVATE_KEY"
    database_leaked = "DATABASE_URL_GATEWAY" in env
    assert database_leaked is False


def test_PRIV_01_inherited_service_credentials_are_not_agent_configuration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("DATABASE_URL_GATEWAY", MARKER)
    monkeypatch.setenv("SVAGRANT_WALLET_SERVICE_TOKEN", MARKER)
    monkeypatch.setenv("SVAGRANT_AGENT_TOKEN", "configured-agent-token")
    env = environment(tmp_path)
    database_leaked = "DATABASE_URL_GATEWAY" in env
    wallet_leaked = "SVAGRANT_WALLET_SERVICE_TOKEN" in env
    assert database_leaked is False
    assert wallet_leaked is False
    assert env["SVAGRANT_AGENT_TOKEN"] == "configured-agent-token"
