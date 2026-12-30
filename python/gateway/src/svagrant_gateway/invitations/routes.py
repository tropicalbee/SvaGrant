"""Invitation routes; each declares exactly one authentication context (ADR-020)."""

from datetime import datetime
from typing import Annotated
from uuid import UUID

from fastapi import Depends, FastAPI, Request, Response
from sqlalchemy.exc import IntegrityError

from svagrant_gateway.audit.routes import Cursor, Limit, keyset_page
from svagrant_gateway.auth import (
    AgentPrincipal,
    CitizenPrincipal,
    agent_principal,
    citizen_principal,
)
from svagrant_gateway.auth.principals import fresh_citizen_principal
from svagrant_gateway.delegation.context import context, idempotency_key
from svagrant_gateway.delegation.idempotency import run_idempotent
from svagrant_gateway.execution.routes import context as execution_context
from svagrant_gateway.registry.errors import ApiError
from svagrant_gateway.registry.pagination import Page, Paginator
from svagrant_gateway.workflows.schemas import CancelBody, CitizenWorkflowResponse
from svagrant_gateway.workflows.service import read_workflow

from .schemas import (
    AcceptRequest,
    AcceptResponse,
    CitizenInvitation,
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
from .visit import cancel_visit

Agent = Annotated[AgentPrincipal, Depends(agent_principal)]
Citizen = Annotated[CitizenPrincipal, Depends(citizen_principal)]


def install_invitation_routes(app: FastAPI, paginator: Paginator | None = None) -> None:
    sealer = paginator or Paginator()

    @app.get("/api/v1/citizen/invitations", response_model=Page[CitizenInvitation])
    def citizen_invitations(
        request: Request,
        response: Response,
        citizen: Citizen,
        limit: Limit = 20,
        cursor: Cursor = None,
    ) -> Page[CitizenInvitation]:
        ctx = context(request)

        def fetch(after: tuple[datetime, UUID] | None) -> list:
            with ctx.repository.transaction() as tx:
                return tx.citizen_invitations(citizen.ref, after=after, limit=limit)

        return keyset_page(
            response,
            sealer,
            f"citizen.invitations:{citizen.ref}",
            limit,
            cursor,
            fetch=fetch,
            position=lambda item: (item.issued_at, item.id),
            public=lambda item: CitizenInvitation(
                invitation_id=item.id,
                workflow_id=item.workflow_id,
                service_id=item.service_id,
                operation=item.operation,
                status=item.status(ctx.now),
                role="INVITER" if item.inviter_ref == citizen.ref else "INVITEE",
                issued_at=item.issued_at,
                expires_at=item.expires_at,
            ),
        )

    @app.post(
        "/api/v1/citizen/workflows/{workflow_id}/visit/cancel",
        response_model=CitizenWorkflowResponse,
        response_model_exclude_unset=True,
    )
    def visit_cancel(
        workflow_id: UUID,
        body: CancelBody,
        request: Request,
        response: Response,
        citizen: Annotated[CitizenPrincipal, Depends(fresh_citizen_principal)],
    ) -> CitizenWorkflowResponse:
        cancel_visit(
            execution_context(request),
            request.app.state.link_client,
            citizen,
            workflow_id,
        )
        response.headers["Cache-Control"] = "no-store"
        return read_workflow(context(request), citizen, workflow_id)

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
        "/api/v1/citizen/workflows/{workflow_id}/invitations",
        status_code=201,
        response_model=DecisionResponse,
    )
    def create_and_approve(
        workflow_id: UUID,
        body: InvitationCreate,
        request: Request,
        response: Response,
        citizen: Annotated[CitizenPrincipal, Depends(fresh_citizen_principal)],
    ) -> DecisionResponse:
        ctx = context(request)
        invitation_id = create_invitation(ctx, citizen, workflow_id, body)
        response.headers["Cache-Control"] = "no-store"
        return decide_invitation(
            ctx, request.app.state.link_client, citizen, invitation_id, "APPROVED"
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
        response: Response,
        citizen: Citizen,
    ) -> DecisionResponse:
        response.headers["Cache-Control"] = "no-store"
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
