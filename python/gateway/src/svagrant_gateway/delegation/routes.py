"""Delegation routes; each declares exactly one authentication context (ADR-020)."""

from typing import Annotated
from uuid import UUID

from fastapi import Depends, FastAPI, Request

from svagrant_gateway.auth import (
    AgentPrincipal,
    CitizenPrincipal,
    agent_principal,
    citizen_principal,
)
from svagrant_gateway.auth.principals import fresh_citizen_principal

from .context import context, idempotency_key
from .idempotency import run_idempotent
from .schemas import DelegationRequest, GrantResponse
from .service import Decision, decide_grant, read_grant, request_delegation

Agent = Annotated[AgentPrincipal, Depends(agent_principal)]
Citizen = Annotated[CitizenPrincipal, Depends(citizen_principal)]


def install_delegation_routes(app: FastAPI) -> None:
    @app.post(
        "/api/v1/delegations/request", status_code=201, response_model=GrantResponse
    )
    def request_grant(
        body: DelegationRequest,
        request: Request,
        agent: Agent,
        key: Annotated[UUID, Depends(idempotency_key)],
    ) -> GrantResponse:
        ctx = context(request)
        return run_idempotent(
            ctx.idempotency,
            agent.ref,
            "delegations.request",
            key,
            body,
            lambda: request_delegation(ctx, agent, body),
            lambda grant_id: read_grant(ctx, agent, grant_id),
        )

    @app.get("/api/v1/delegations/{grant_id}", response_model=GrantResponse)
    def agent_grant(grant_id: UUID, request: Request, agent: Agent) -> GrantResponse:
        return read_grant(context(request), agent, grant_id)

    @app.get("/api/v1/citizen/delegations/{grant_id}", response_model=GrantResponse)
    def citizen_grant(
        grant_id: UUID, request: Request, citizen: Citizen
    ) -> GrantResponse:
        return read_grant(context(request), citizen, grant_id)

    def decision_route(action: Decision) -> None:
        @app.post(
            f"/api/v1/citizen/delegations/{{grant_id}}/{action}",
            response_model=GrantResponse,
            name=f"{action}_delegation",
            dependencies=[Depends(fresh_citizen_principal)]
            if action == "approve"
            else [],
        )
        def decide(grant_id: UUID, request: Request, citizen: Citizen) -> GrantResponse:
            return decide_grant(context(request), citizen, grant_id, action)

    for action in ("approve", "reject", "revoke"):
        decision_route(action)
