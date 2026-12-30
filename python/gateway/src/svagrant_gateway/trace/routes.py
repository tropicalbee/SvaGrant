"""The workflow owner's trace: recorded calls, audit rows and receipt claims."""

from dataclasses import replace
from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import Depends, FastAPI, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from svagrant_gateway.auth import CitizenPrincipal, citizen_principal
from svagrant_gateway.delegation.rules import displayed_workflow_state
from svagrant_gateway.receipts import VerifiedReceipt
from svagrant_gateway.registry.errors import ApiError
from svagrant_gateway.workflows.service import citizen_branch

from .store import CallRecord


class Call(BaseModel):
    model_config = ConfigDict(populate_by_name=True)
    id: UUID
    at: datetime
    source: Literal["agent", "wallet", "hospital", "attendant", "citizen"] = Field(
        alias="from"
    )
    name: str
    route: str
    status: int
    code: str | None
    sent: dict
    received: dict
    rule: str | None
    policy_lines: list[tuple[int, int]]


class Trace(BaseModel):
    workflow_id: UUID
    state: str
    calls: list[Call]
    # True when the oldest calls have been dropped.
    truncated: bool
    # The fields of audit/chain.py, written as they are hashed, plus both hashes.
    audit: list[dict[str, int | str | None]]
    receipts: list[VerifiedReceipt]


def without(value: object, branches: set[str]) -> object:
    """A recorded view minus the list entries of another person's branches."""
    if isinstance(value, list):
        return [
            without(item, branches)
            for item in value
            if not (isinstance(item, dict) and item.get("operation_ref") in branches)
        ]
    if isinstance(value, dict):
        return {name: without(item, branches) for name, item in value.items()}
    return value


def own_calls(
    calls: list[CallRecord], owner: UUID, branches: set[str]
) -> list[CallRecord]:
    """story.md 25.14: nothing of another person's history reaches the owner."""
    kept: list[CallRecord] = []
    for call in calls:
        if call.subject_ref not in (None, owner):
            continue
        call = replace(call, received=without(call.received, branches))
        # Reads that differed only in the other person's part would show when it moved.
        if call.route.startswith("GET ") and any(call.same_as(item) for item in kept):
            continue
        kept.append(call)
    return kept


def install_trace_routes(app: FastAPI) -> None:
    @app.get("/api/v1/citizen/workflows/{workflow_id}/trace", response_model=Trace)
    def trace(
        workflow_id: UUID,
        request: Request,
        response: Response,
        citizen: Annotated[CitizenPrincipal, Depends(citizen_principal)],
    ) -> Trace:
        state = request.app.state
        with state.execution_repository.transaction() as tx:
            workflow = tx.workflow(workflow_id)
            if workflow is None or workflow.owner_ref != citizen.ref:
                raise ApiError("NOT_FOUND")
            operations = tx.operations(workflow_id)
            others = {
                str(item.id) for item in operations if item.subject_ref != citizen.ref
            }
            audit = [
                row
                for row in tx.audit_rows(workflow_id)
                if row["subject_ref"] in (None, str(citizen.ref))
                and row["operation_ref"] not in others
            ]
            receipts = [
                record.receipt
                for item in operations
                if item.subject_ref == citizen.ref
                for record in tx.receipts(item.id)
            ]
            now = state.auth_clock()
            # The same reading as the visit page.
            shown = displayed_workflow_state(
                workflow,
                [citizen_branch(tx, workflow, item, now) for item in operations],
                now,
            )
        repository = state.call_repository
        calls = repository.calls(workflow_id) if repository else []
        truncated = bool(repository) and repository.truncated(workflow_id)
        calls = own_calls(calls, citizen.ref, others)
        response.headers["Cache-Control"] = "no-store"
        return Trace(
            workflow_id=workflow_id,
            state=shown,
            calls=[
                Call(
                    id=item.id,
                    at=item.at,
                    source=item.source,
                    name=item.name,
                    route=item.route,
                    status=item.status,
                    code=item.code,
                    sent=item.sent,
                    received=item.received,
                    rule=item.rule,
                    policy_lines=list(item.policy_lines),
                )
                for item in calls
            ],
            truncated=truncated,
            audit=audit,
            receipts=sorted(receipts, key=lambda item: item.iat),
        )
