"""What a signed-in citizen takes to the agent runner and to the practice desk."""

from datetime import UTC, datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import Depends, FastAPI, Request, Response
from pydantic import BaseModel, ConfigDict

from svagrant_gateway.auth import CitizenPrincipal, citizen_principal
from svagrant_gateway.delegation.records import INVITED_ROLE
from svagrant_gateway.delegation.rules import displayed_operations
from svagrant_gateway.registry.errors import ApiError
from svagrant_gateway.workflow import BRANCH_TERMINAL

Citizen = Annotated[CitizenPrincipal, Depends(citizen_principal)]

# The service whose staff desk a practice copy can open.
DESK_SERVICE = "demo-hospital"


class RunTicketBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    purpose: Literal["book_appointment", "issue_attendant_pass", "demonstration"]
    workflow_id: UUID | None = None


class RunTicket(BaseModel):
    ticket: str
    expires_at: datetime


class EmptyBody(BaseModel):
    model_config = ConfigDict(extra="forbid")


class DeskSession(BaseModel):
    token: str
    expires_at: datetime


def can_run(
    request: Request, citizen_ref: UUID, purpose: str, workflow_id: UUID, now: datetime
) -> bool:
    """The caller's own unfinished part: the owner's visit, or an accepted pass."""
    with request.app.state.execution_repository.transaction() as tx:
        workflow = tx.workflow(workflow_id)
        if (
            workflow is None
            or workflow.state == "CANCELLED"
            # A demonstration is driven by its own ticket, never by a run.
            or workflow.demonstration
            or tx.visit_cancelled(workflow_id)
        ):
            return False
        branches = displayed_operations(workflow, tx.operations(workflow_id), now)
    return any(
        item.subject_ref == citizen_ref
        and item.operation == purpose
        and item.state not in BRANCH_TERMINAL
        and (item.participant_role == INVITED_ROLE)
        == (purpose == "issue_attendant_pass")
        for item in branches
    )


def install_run_routes(app: FastAPI) -> None:
    @app.post("/api/v1/citizen/run-tickets", status_code=201, response_model=RunTicket)
    def run_ticket(
        body: RunTicketBody, request: Request, response: Response, citizen: Citizen
    ) -> RunTicket:
        state = request.app.state
        now = state.auth_clock()
        if body.purpose == "demonstration":
            if body.workflow_id is not None:
                raise ApiError("VALIDATION_ERROR")
            user = state.auth_repository.user(citizen.ref)
            # For a practice copy only; to a real account the purpose is unknown.
            if (
                user is None
                or user.guest_expires_at is None
                or user.guest_expires_at <= now
            ):
                raise ApiError("NOT_FOUND")
        elif body.workflow_id is None:
            if body.purpose == "issue_attendant_pass":
                raise ApiError("VALIDATION_ERROR")
        elif not can_run(request, citizen.ref, body.purpose, body.workflow_id, now):
            raise ApiError("NOT_FOUND")
        ticket, expires = state.gateway_signer.run_ticket(
            citizen.ref, body.purpose, body.workflow_id, now
        )
        response.headers["Cache-Control"] = "no-store"
        return RunTicket(ticket=ticket, expires_at=datetime.fromtimestamp(expires, UTC))

    @app.post(
        "/api/v1/citizen/practice-desk", status_code=201, response_model=DeskSession
    )
    def practice_desk(
        body: EmptyBody, request: Request, response: Response, citizen: Citizen
    ) -> dict:
        state = request.app.state
        user = state.auth_repository.user(citizen.ref)
        # Only a practice copy has a desk; to a real account the route is unknown.
        if user is None or user.guest_expires_at is None or user.calendar_ref is None:
            raise ApiError("NOT_FOUND")
        result = state.intent_input_client.practice_desk(
            state.registry.private(DESK_SERVICE), user.calendar_ref, state.auth_clock()
        )
        response.headers["Cache-Control"] = "no-store"
        return result
