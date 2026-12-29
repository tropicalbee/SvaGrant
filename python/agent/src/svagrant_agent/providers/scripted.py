"""Deterministic provider for offline tests and explicit scripted runs."""

import json
from collections.abc import Iterable
from copy import deepcopy
from typing import Any

from svagrant_agent.provider import Decision, ProviderError


def _asked(messages: list[dict[str, Any]], tool: str) -> bool:
    return any(
        call["function"]["name"] == tool
        for message in messages
        for call in message.get("tool_calls", [])
    )


class ScriptedProvider:
    def __init__(self, decisions: Iterable[Decision | ProviderError]) -> None:
        self.decisions = iter(decisions)
        self.inputs: list[dict[str, Any]] = []

    def decide(
        self,
        system: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
    ) -> Decision:
        self.inputs.append(
            deepcopy({"system": system, "messages": messages, "tools": tools})
        )
        try:
            decision = next(self.decisions)
        except StopIteration:
            raise ProviderError() from None
        if isinstance(decision, ProviderError):
            raise decision
        return decision


class DemoScriptedProvider:
    # Also the default for a subclass that does not call this constructor.
    job = "book_appointment"

    def __init__(self, job: str = "book_appointment") -> None:
        self.job = job

    def decide(
        self,
        system: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
    ) -> Decision:
        for message in reversed(messages):
            try:
                result = json.loads(message.get("content", ""))
            except (ValueError, TypeError):
                continue
            if not isinstance(result, dict) or "workflow_id" not in result:
                continue
            args = {"workflow_id": result["workflow_id"], "operation": self.job}
            for branch in result.get("operations", []):
                if (
                    branch.get("operation") == self.job
                    and "pending_execution_id" in branch
                ):
                    return Decision(
                        "reconcile_operation",
                        {"execution_id": branch["pending_execution_id"]},
                    )
            state = result.get("state")
            if state not in {None, "DRAFT", "AWAITING_DELEGATION", "UNKNOWN"}:
                for branch in result.get("operations", []):
                    if (
                        branch.get("operation") == self.job
                        and branch.get("state") != "CANCELLED"
                    ):
                        state = branch.get("state")
            # An invited person's branch is active before it has any permission.
            if state == "DRAFT" or (
                state == "ACTIVE"
                and self.job != "book_appointment"
                and not _asked(messages, "request_delegation")
            ):
                return Decision("request_delegation", args)
            if state == "ACTIVE":
                return Decision("request_consent", args)
            if state == "READY_FOR_EXECUTION":
                return Decision("execute_operation", args)
            if state == "UNKNOWN" and "execution_id" in result:
                return Decision(
                    "reconcile_operation", {"execution_id": result["execution_id"]}
                )
            return Decision("get_workflow", {"workflow_id": result["workflow_id"]})
        return Decision(
            "create_workflow",
            {"service_id": "demo-hospital", "operation": "book_appointment"},
        )
