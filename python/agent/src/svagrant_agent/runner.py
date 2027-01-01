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
    BRANCH_TOOLS,
    CODES,
    JOBS,
    OPERATION,
    STATES,
    Gateway,
    ToolResult,
    branch_state,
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
TASKS = {
    OPERATION: TASK,
    "issue_attendant_pass": (
        "Get the attendant pass at demo-attendant for the signed-in citizen, "
        "in the existing workflow."
    ),
}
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
OPEN_EXECUTIONS = frozenset({"AUTHORIZED", "IN_PROGRESS", "UNKNOWN"})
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


def unsettled(result: ToolResult) -> bool:
    """A reconcile worth trying again: no answer yet, too early, or unreachable."""
    error = result.data.get("error", {})
    return result.data.get("state") in OPEN_EXECUTIONS or error.get("code") in {
        "CONFLICT",
        "GATEWAY_UNAVAILABLE",
    }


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
        job: str = OPERATION,
    ) -> None:
        self.provider, self.gateway, self.transcript = provider, gateway, transcript
        self.human_timeout, self.clock, self.sleep = human_timeout, clock, sleep
        self.output, self.events = output, events
        self.job = job
        self.messages: list[dict[str, Any]] = [{"role": "user", "content": TASKS[job]}]
        self.pending_grant: str | None = None
        # Set while a released operation waits for the citizen's private form.
        self.awaiting_form = False
        # Set once the person's last yes was seen: a refusal after it is final.
        self.approval_seen = False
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
            # A pass shares the visit with the booking, so its run follows its own
            # branch. A booking is finished before anyone else joins.
            if self.job != OPERATION:
                own = branch_state(result.data, self.job, JOBS[self.job].service_id)
                self.state = own or self.state
                waiting = next(
                    (
                        branch["pending_grant_id"]
                        for branch in result.data.get("operations", [])
                        if branch.get("operation") == self.job
                        and "pending_grant_id" in branch
                    ),
                    None,
                )
                if waiting:
                    # Asked by an earlier run; the answer is still outstanding.
                    self.pending_grant = waiting
                    self.state = "AWAITING_DELEGATION"
            open_execution = next(
                (
                    branch["pending_execution_id"]
                    for branch in result.data.get("operations", [])
                    if branch.get("operation") == self.job
                    and "pending_execution_id" in branch
                ),
                None,
            )
            if open_execution:
                # Left by an earlier run, which alone was given its execution_id.
                self.execution_ids.add(open_execution)
                self.state = "UNKNOWN"
        elif result.data.get("error", {}).get("code") == "EXECUTION_UNKNOWN":
            self.state = "UNKNOWN"
        elif name == "request_delegation" and result.data.get("status") == "PROPOSED":
            self.state = "AWAITING_DELEGATION"
            if self.job != OPERATION:
                # The visit is already active, so only the request itself shows
                # whether the citizen has decided.
                self.pending_grant = result.data.get("grant_id")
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
            if self.pending_grant:
                status = self.gateway.grant_status(self.pending_grant)
                if status in {"PROPOSED", None}:
                    self.sleep(min(2, max(0, deadline - self.clock())))
                    continue
                self.pending_grant = None
                if status != "ACTIVE":
                    self.state = "CANCELLED" if status == "CANCELLED" else "EXPIRED"
                    return ToolResult(0, {"state": self.state})
            result = self.gateway.call(
                "get_workflow", {"workflow_id": self.workflow_id}
            )
            self._observe("wait_for_human", result, emit=False)
            if self.awaiting_form and self.state == "READY_FOR_EXECUTION":
                # Nothing has changed yet: the form is still missing.
                # shortcut: a form saved and approved within one poll is missed and
                # the run times out; a new run then books it.
                self.state = "AWAITING_PRIVATE_INPUT"
            elif result.status == 200:
                # The form has arrived once the branch moves at all.
                self.awaiting_form = False
                if self.state not in WAITING:
                    self.approval_seen = self.state == "READY_FOR_EXECUTION"
                    return result
            self.sleep(min(2, max(0, deadline - self.clock())))
        self.state = "WAITING_FOR_HUMAN"
        return ToolResult(0, {"state": self.state})

    def _reconcile(self, arguments: dict[str, Any]) -> ToolResult:
        """One turn of the model: ask until it is settled or the time is up."""
        deadline = self.clock() + self.human_timeout
        while True:
            result = self.gateway.call("reconcile_operation", arguments)
            if result.data.get("error", {}).get("code") == "CONFLICT":
                # Too early, or already settled: then no reconcile will ever pass.
                result = self.gateway.settled(arguments["execution_id"]) or result
            if not unsettled(result) or self.clock() >= deadline:
                return result
            self.sleep(min(2, max(0, deadline - self.clock())))

    def _released(self, name: str, result: ToolResult) -> None:
        """A failed booking opened again is resent, or waits for a new form."""
        if (
            name == "execute_operation"
            and self.approval_seen
            and self.state == "READY_FOR_EXECUTION"
            and result.status >= 400
            and result.status != 429
        ):
            # Refused, and the same call would be refused again: the approval
            # ran out or was taken back. Only the person can change that.
            self.awaiting_form = True
            self.state = "AWAITING_PRIVATE_INPUT"
            return
        if (
            name not in {"execute_operation", "reconcile_operation"}
            or result.data.get("state") != "FAILED"
            or not self.workflow_id
        ):
            return
        view = self.gateway.call("get_workflow", {"workflow_id": self.workflow_id})
        own = branch_state(view.data, self.job, JOBS[self.job].service_id)
        if own != "READY_FOR_EXECUTION":
            return
        if name == "reconcile_operation":
            # It may never have arrived: send it again. A bad form is refused
            # at once, and that answer waits for a new one.
            self.state = own
            self.approval_seen = True
            self.messages.append(
                {"role": "user", "content": json.dumps(view.model_value())}
            )
        else:
            self.awaiting_form = True
            self.state = "AWAITING_PRIVATE_INPUT"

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
            self.approval_seen = self.state == "READY_FOR_EXECUTION"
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
                if decision.name in BRANCH_TOOLS and arguments["operation"] != self.job:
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
            if decision.name == "wait_for_human":
                result = self._human()
            elif decision.name == "reconcile_operation":
                result = self._reconcile(arguments)
            else:
                result = self.gateway.call(decision.name, arguments)
            if result.status == 429:
                self.sleep(2)
            if (
                self.workflow_id
                and result.data.get("workflow_id", self.workflow_id) != self.workflow_id
            ):
                result = error_result("INVALID_RESPONSE", result.status)
            self._observe(decision.name, result)
            self._history(turn, decision.name, arguments, result)
            self._released(decision.name, result)
            if decision.name == "reconcile_operation" and unsettled(result):
                return "EXECUTION_UNKNOWN"
            if self.state in TERMINAL and not self.unreconciled:
                return "SUCCEEDED" if self.state == "COMPLETED" else self.state
        return self._bounded_result()
