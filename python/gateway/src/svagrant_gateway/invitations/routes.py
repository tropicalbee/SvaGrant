"""Invitation routes; each declares exactly one authentication context (ADR-020)."""

from typing import Annotated
from uuid import UUID

from fastapi import Depends, FastAPI, Request
from sqlalchemy.exc import IntegrityError

from svagrant_gateway.auth import (
    AgentPrincipal,
    CitizenPrincipal,
    agent_principal,
    citizen_principal,
)
from svagrant_gateway.auth.principals import fresh_citizen_principal
from svagrant_gateway.delegation.context import context, idempotency_key
from svagrant_gateway.delegation.idempotency import run_idempotent
from svagrant_gateway.registry.errors import ApiError

from .schemas import (
    AcceptRequest,
    AcceptResponse,
    DecisionRequest,
    DecisionResponse,
    InvitationCreate,
    InvitationResponse,
)
from .service import (
    accept_invitation,
    create_invitation,
    decide_invitation,
    read_invitation,
)

Agent = Annotated[AgentPrincipal, Depends(agent_principal)]
Citizen = Annotated[CitizenPrincipal, Depends(citizen_principal)]


def install_invitation_routes(app: FastAPI) -> None:
    @app.post(
        "/api/v1/workflows/{workflow_id}/invitations",
        status_code=201,
        response_model=InvitationResponse,
    )
    def create(
        workflow_id: UUID,
        body: InvitationCreate,
        request: Request,
        agent: Agent,
        key: Annotated[UUID, Depends(idempotency_key)],
    ) -> InvitationResponse:
        ctx = context(request)
        return run_idempotent(
            ctx.idempotency,
            agent.ref,
            f"invitations.create:{workflow_id}",
            key,
            body,
            lambda: create_invitation(ctx, agent, workflow_id, body),
            lambda invitation_id: read_invitation(
                ctx, agent, workflow_id, invitation_id
            ),
        )

    @app.post(
        "/api/v1/citizen/invitations/{invitation_id}/decision",
        response_model=DecisionResponse,
        # A rejection has no token; the field must be absent, not null.
        response_model_exclude_none=True,
    )
    def decide(
        invitation_id: UUID,
        body: DecisionRequest,
        request: Request,
        citizen: Citizen,
    ) -> DecisionResponse:
        if body.decision == "APPROVED":
            fresh_citizen_principal(request)
        return decide_invitation(
            context(request),
            request.app.state.link_client,
            citizen,
            invitation_id,
            body.decision,
        )

    @app.post("/api/v1/citizen/invitations/accept", response_model=AcceptResponse)
    def accept(
        body: AcceptRequest, request: Request, citizen: Citizen
    ) -> AcceptResponse:
        try:
            return accept_invitation(context(request), citizen, body.token)
        except IntegrityError as error:
            diagnostic = getattr(error.orig, "diag", None)
            if getattr(diagnostic, "constraint_name", None) == (
                "uq_workflow_operations_workflow_operation"
            ):
                raise ApiError("CONFLICT") from None
            raise
