"""Deterministic provider for offline tests and explicit scripted runs."""

import json
from collections.abc import Iterable
from copy import deepcopy
from typing import Any

from svagrant_agent.provider import Decision, ProviderError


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
            args = {
                "workflow_id": result["workflow_id"],
                "operation": "book_appointment",
            }
            state = result.get("state")
            if state == "DRAFT":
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
