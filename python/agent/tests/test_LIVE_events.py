"""LIVE3-01..05 with PRIV-01/02: the --events stream carries allow-listed data only."""

import io
import json
import sys
from pathlib import Path

import httpx
import pytest
from conftest import (
    CONSENT,
    EXECUTION,
    GRANT,
    MARKER,
    SUBJECT,
    TOKEN,
    WORKFLOW,
    Clock,
    FakeGateway,
    operation,
)

from svagrant_agent import cli, runner
from svagrant_agent.provider import Decision, ProviderError
from svagrant_agent.providers.scripted import ScriptedProvider
from svagrant_agent.tools import Gateway, ToolResult


class Pipe(io.StringIO):
    """Standard output that remembers what had been written at each flush."""

    def __init__(self) -> None:
        super().__init__()
        self.flushed: list[str] = []

    def flush(self) -> None:
        self.flushed.append(self.getvalue())


def run_cli(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    fake: FakeGateway,
    args: list[str],
) -> tuple[int, Pipe]:
    """The real CLI and scripted provider; only the HTTP boundary is faked."""
    fake.states = ["ACTIVE", "READY_FOR_EXECUTION"]
    monkeypatch.setenv("SVAGRANT_AGENT_PROVIDER", "scripted")
    monkeypatch.setenv("SVAGRANT_GATEWAY_URL", "http://127.0.0.1:3000")
    monkeypatch.setenv("SVAGRANT_AGENT_TOKEN", TOKEN)
    monkeypatch.setenv("SVAGRANT_AGENT_HUMAN_TIMEOUT_SECONDS", "30")
    # Moves the root that holds .env and transcripts into the test folder.
    monkeypatch.setattr(cli, "__file__", str(tmp_path / "a/b/c/d/cli.py"))
    monkeypatch.setattr(
        httpx.HTTPTransport,
        "handle_request",
        lambda self, request: fake.handle(request),
    )
    pipe = Pipe()
    monkeypatch.setattr(sys, "stdout", pipe)
    return cli.main([*args, "--subject-ref", SUBJECT]), pipe


def step(tool: str, status: int, state: str, **extra: str) -> dict[str, object]:
    return {"type": "step", "tool": tool, "status": status, "state": state, **extra}


def test_LIVE3_01_scripted_run_emits_flushed_events_and_nothing_else(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, fake: FakeGateway
) -> None:
    code, pipe = run_cli(monkeypatch, tmp_path, fake, ["--events"])
    assert code == 0
    lines = pipe.getvalue().splitlines(keepends=True)
    ref = {"workflow_id": WORKFLOW}
    assert [json.loads(line) for line in lines] == [
        step("create_workflow", 201, "DRAFT", **ref),
        step(
            "request_delegation",
            201,
            "AWAITING_DELEGATION",
            grant_id=GRANT,
            **ref,
        ),
        step("wait_for_human", 200, "ACTIVE", **ref),
        step("request_consent", 201, "AWAITING_CONSENT", request_id=CONSENT, **ref),
        step("wait_for_human", 200, "READY_FOR_EXECUTION", **ref),
        step("execute_operation", 200, "SUCCEEDED", execution_id=EXECUTION, **ref),
        {"type": "end", "result": "SUCCEEDED"},
    ]
    for count in range(1, len(lines) + 1):
        assert "".join(lines[:count]) in pipe.flushed


def test_LIVE3_02_PRIV_01_token_subject_and_private_fields_never_reach_stdout(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, fake: FakeGateway
) -> None:
    _, pipe = run_cli(monkeypatch, tmp_path, fake, ["--events"])
    assert fake.requests[0].headers["authorization"] == "Bearer " + TOKEN
    assert json.loads(fake.requests[0].content)["subject_ref"] == SUBJECT
    for private in (TOKEN, SUBJECT, MARKER, "full_name", "date_of_birth", "http://"):
        assert private not in pipe.getvalue()


def test_LIVE3_02_PRIV_02_marker_planted_in_every_field_is_dropped() -> None:
    keys = (
        "workflow_id grant_id request_id execution_id operation_ref state status "
        "service_id operation requested_claims input_url message purpose human_action"
    ).split()
    planted = {key: MARKER for key in keys}
    planted["error"] = {"code": MARKER, "message": MARKER}
    event = runner.step_event("get_workflow", ToolResult(MARKER, planted), MARKER)
    assert event == {"type": "step", "tool": "get_workflow"}
    assert runner.step_event(MARKER, ToolResult(200, {}), "ACTIVE") is None


def test_LIVE3_03_allowed_error_code_is_kept_without_its_message() -> None:
    result = ToolResult(403, {"error": {"code": "POLICY_DENIED", "message": MARKER}})
    assert runner.step_event("request_consent", result, "ACTIVE") == step(
        "request_consent", 403, "ACTIVE", error="POLICY_DENIED"
    )


def test_LIVE3_04_PRIV_01_output_without_events_is_unchanged(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, fake: FakeGateway
) -> None:
    code, pipe = run_cli(monkeypatch, tmp_path, fake, [])
    assert code == 0
    assert pipe.getvalue() == (
        "create_workflow 201 DRAFT\n"
        "request_delegation 201 AWAITING_DELEGATION\n"
        "wait_for_human 200 ACTIVE\n"
        "request_consent 201 AWAITING_CONSENT\n"
        "wait_for_human 200 READY_FOR_EXECUTION\n"
        "execute_operation 200 SUCCEEDED\n"
        "SUCCEEDED\n"
    )


def test_LIVE3_05_refused_decisions_print_no_text_lines_in_events_mode(
    gateway: Gateway, tmp_path: Path
) -> None:
    provider = ScriptedProvider(
        [
            Decision(MARKER, {}),
            Decision("execute_operation", {**operation(), "token": MARKER}),
            ProviderError(),
        ]
    )
    text: list[str] = []
    events: list[dict[str, object]] = []
    transcript = runner.Transcript(tmp_path / "transcript.jsonl")
    clock = Clock()
    agent = runner.Agent(
        provider,
        gateway,
        transcript=transcript,
        clock=clock.now,
        sleep=clock.sleep,
        output=text.append,
        events=events.append,
    )
    try:
        assert agent.run() == "FAILED_PROVIDER"
    finally:
        transcript.close()
    assert text == []
    assert events == [
        step("execute_operation", 0, "NOT_STARTED", error="VALIDATION_ERROR")
    ]


@pytest.mark.parametrize(
    "args", [["--events", "--unknown", MARKER], ["--events", "--workflow", MARKER]]
)
def test_LIVE3_05_PRIV_01_startup_failure_is_one_end_event(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    fake: FakeGateway,
    args: list[str],
) -> None:
    code, pipe = run_cli(monkeypatch, tmp_path, fake, args)
    assert code == 1
    assert pipe.getvalue() == '{"type": "end", "result": "FAILED_RUNTIME"}\n'
    assert pipe.flushed[-1] == pipe.getvalue()
    assert fake.requests == []
