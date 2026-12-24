"""Bounded orchestration; no identity or approval decision belongs to the model."""

import json
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any
from uuid import UUID

from .provider import Decision, Provider, ProviderError
from .tools import (
    ARGUMENTS,
    CODES,
    STATES,
    Gateway,
    ToolResult,
    error_result,
    parse_arguments,
    tool_schemas,
)

SYSTEM = (
    "Coordinate the reviewed hospital workflow using only the supplied tools. "
    "Gateway permissions are authoritative. Never request identity values or "
    "approve disclosure or transactions. Pause for every human action. "
    "An UNKNOWN execution must be reconciled, never described as successful. "
    "Use only references and states."
)
TASK = "Book a hospital appointment at demo-hospital for the signed-in citizen."
WAITING = frozenset(
    {
        "AWAITING_DELEGATION",
        "AWAITING_PRIVATE_INPUT",
        "AWAITING_CONSENT",
        "AWAITING_VERIFICATION",
        "AWAITING_OPERATION_APPROVAL",
    }
)
TERMINAL = frozenset(
    {"SUCCEEDED", "COMPLETED", "PARTIALLY_COMPLETED", "CANCELLED", "FAILED", "EXPIRED"}
)
UNRESOLVED = frozenset({"UNKNOWN", "EXECUTING"})
REFERENCES = ("workflow_id", "grant_id", "request_id", "execution_id")


def step_event(tool: str, result: ToolResult, state: str) -> dict[str, Any] | None:
    """Allow-list for --events: anything not recognised is dropped."""
    if tool not in ARGUMENTS:
        return None
    value = result.model_value()
    event: dict[str, Any] = {"type": "step", "tool": tool}
    if type(value.get("http_status")) is int:
        event["status"] = value["http_status"]
    if state in STATES or state == "WAITING_FOR_HUMAN":
        event["state"] = state
    for key in REFERENCES:
        try:
            event[key] = str(UUID(value[key]))
        except (KeyError, ValueError, TypeError, AttributeError):
            pass
    error = value.get("error")
    code = error.get("code") if isinstance(error, dict) else None
    if isinstance(code, str) and code in CODES:
        event["error"] = code
    return event


class Transcript:
    def __init__(self, path: Path) -> None:
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        self.file = path.open("x", encoding="utf-8")

    def write(self, value: dict[str, Any]) -> None:
        self.file.write(json.dumps(value, separators=(",", ":")) + "\n")
        self.file.flush()

    def close(self) -> None:
        self.file.close()


class Agent:
    def __init__(
        self,
        provider: Provider,
        gateway: Gateway,
        *,
        transcript: Transcript,
        human_timeout: float = 300,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
        output: Callable[[str], None] = print,
        events: Callable[[dict[str, Any]], None] | None = None,
    ) -> None:
        self.provider, self.gateway, self.transcript = provider, gateway, transcript
        self.human_timeout, self.clock, self.sleep = human_timeout, clock, sleep
        self.output, self.events = output, events
        self.messages: list[dict[str, Any]] = [{"role": "user", "content": TASK}]
        self.workflow_id: str | None = None
        self.request_ids: set[str] = set()
        self.execution_ids: set[str] = set()
        self.state = "NOT_STARTED"
        self.unreconciled = False
        self.provider_errors = 0

    def _report(self, tool: str, result: ToolResult) -> None:
        if self.events is None:
            self.output(f"{tool} {result.status} {self.state}")
        elif event := step_event(tool, result, self.state):
            self.events(event)

    def _observe(self, name: str, result: ToolResult, *, emit: bool = True) -> None:
        if "workflow_id" in result.data:
            self.workflow_id = str(result.data["workflow_id"])
        if name in {"request_consent", "get_consent"} and "request_id" in result.data:
            self.request_ids.add(str(result.data["request_id"]))
        if (
            name in {"execute_operation", "reconcile_operation"}
            and "execution_id" in result.data
        ):
            self.execution_ids.add(str(result.data["execution_id"]))
        if "state" in result.data:
            self.state = result.data["state"]
        elif result.data.get("error", {}).get("code") == "EXECUTION_UNKNOWN":
            self.state = "UNKNOWN"
        elif name == "request_delegation" and result.data.get("status") == "PROPOSED":
            self.state = "AWAITING_DELEGATION"
        elif name == "request_consent" and result.data.get("status") == "PENDING":
            self.state = "AWAITING_CONSENT"
        if self.state in UNRESOLVED:
            self.unreconciled = True
        elif name == "reconcile_operation" and result.data.get("state") in {
            "SUCCEEDED",
            "FAILED",
        }:
            self.unreconciled = False
        if emit:
            self._report(name, result)

    def _human(self) -> ToolResult:
        if not self.workflow_id:
            return error_result("VALIDATION_ERROR")
        deadline = self.clock() + self.human_timeout
        while self.clock() < deadline:
            result = self.gateway.call(
                "get_workflow", {"workflow_id": self.workflow_id}
            )
            self._observe("wait_for_human", result, emit=False)
            if result.status == 200 and self.state not in WAITING:
                return result
            self.sleep(min(2, max(0, deadline - self.clock())))
        self.state = "WAITING_FOR_HUMAN"
        return ToolResult(0, {"state": self.state})

    def _history(
        self, turn: int, name: str, arguments: dict[str, Any], result: ToolResult
    ) -> None:
        self.messages.extend(
            [
                {
                    "role": "assistant",
                    "tool_calls": [
                        {
                            "id": f"call_{turn}",
                            "type": "function",
                            "function": {
                                "name": name,
                                "arguments": json.dumps(arguments),
                            },
                        }
                    ],
                },
                {
                    "role": "tool",
                    "tool_call_id": f"call_{turn}",
                    "content": json.dumps(result.model_value()),
                },
            ]
        )

    def _invalid(self, turn: int, name: str | None) -> None:
        self.provider_errors += 1
        safe_name = name if name in ARGUMENTS else "invalid_tool"
        result = error_result("VALIDATION_ERROR")
        self._report(safe_name, result)
        self._history(turn, safe_name, {}, result)

    def _bounded_result(self) -> str:
        return "EXECUTION_UNKNOWN" if self.unreconciled else "FAILED_PROVIDER"

    def run(self, workflow: UUID | None = None) -> str:
        if workflow is not None:
            self.workflow_id = str(workflow)
            result = self.gateway.call("get_workflow", {"workflow_id": str(workflow)})
            self._observe("get_workflow", result)
            self.messages.append(
                {"role": "user", "content": json.dumps(result.model_value())}
            )
            if result.status != 200:
                return "FAILED_GATEWAY"
        for turn in range(1, 31):
            if self.state in WAITING and not self.unreconciled:
                result = self._human()
                self._report("wait_for_human", result)
                self.messages.append(
                    {"role": "user", "content": json.dumps(result.model_value())}
                )
            if self.state == "WAITING_FOR_HUMAN":
                return self.state
            if self.state in TERMINAL and not self.unreconciled:
                return "SUCCEEDED" if self.state == "COMPLETED" else self.state
            if self.provider_errors >= 3:
                return self._bounded_result()
            self.transcript.write(
                {
                    "input": {
                        "system": SYSTEM,
                        "messages": self.messages,
                        "tools": tool_schemas(),
                    }
                }
            )
            try:
                decision = self.provider.decide(SYSTEM, self.messages, tool_schemas())
            except ProviderError:
                self.provider_errors += 1
                self.transcript.write({"output": {"error": "FAILED_PROVIDER"}})
                self._report("provider_error", ToolResult(0, {}))
                continue
            if not isinstance(decision, Decision) or decision.name not in ARGUMENTS:
                self.transcript.write({"output": {"message": "[redacted]"}})
                self._invalid(turn, None)
                continue
            try:
                arguments = parse_arguments(decision.name, decision.arguments)
                if self.unreconciled and decision.name not in {
                    "reconcile_operation",
                    "get_workflow",
                }:
                    raise ValueError
                if (
                    "request_id" in arguments
                    and arguments["request_id"] not in self.request_ids
                ):
                    raise ValueError
                if (
                    "execution_id" in arguments
                    and arguments["execution_id"] not in self.execution_ids
                ):
                    raise ValueError
                if self.workflow_id and (
                    decision.name == "create_workflow"
                    or (
                        "workflow_id" in arguments
                        and arguments["workflow_id"] != self.workflow_id
                    )
                ):
                    raise ValueError
            except ValueError:
                self.transcript.write({"output": {"error": "VALIDATION_ERROR"}})
                self._invalid(turn, decision.name)
                continue
            self.transcript.write(
                {"output": {"name": decision.name, "arguments": arguments}}
            )
            result = (
                self._human()
                if decision.name == "wait_for_human"
                else self.gateway.call(decision.name, arguments)
            )
            if (
                self.workflow_id
                and result.data.get("workflow_id", self.workflow_id) != self.workflow_id
            ):
                result = error_result("INVALID_RESPONSE", result.status)
            self._observe(decision.name, result)
            self._history(turn, decision.name, arguments, result)
            if self.state in TERMINAL and not self.unreconciled:
                return "SUCCEEDED" if self.state == "COMPLETED" else self.state
        return self._bounded_result()
