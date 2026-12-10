"""Workflow routes; agent and citizen reads use separate paths (ADR-020)."""

from typing import Annotated
from uuid import UUID

from fastapi import Depends, FastAPI, Request

from svagrant_gateway.auth import (
    AgentPrincipal,
    CitizenPrincipal,
    agent_principal,
    citizen_principal,
)
from svagrant_gateway.delegation.context import context, idempotency_key
from svagrant_gateway.delegation.idempotency import run_idempotent

from .schemas import WorkflowCreate, WorkflowResponse
from .service import create_workflow, read_workflow

Agent = Annotated[AgentPrincipal, Depends(agent_principal)]
Citizen = Annotated[CitizenPrincipal, Depends(citizen_principal)]


def install_workflow_routes(app: FastAPI) -> None:
    @app.post("/api/v1/workflows", status_code=201, response_model=WorkflowResponse)
    def create(
        body: WorkflowCreate,
        request: Request,
        agent: Agent,
        key: Annotated[UUID, Depends(idempotency_key)],
    ) -> WorkflowResponse:
        ctx = context(request)
        return run_idempotent(
            ctx.idempotency,
            agent.ref,
            "workflows.create",
            key,
            body,
            lambda: create_workflow(ctx, agent, body),
            lambda workflow_id: read_workflow(ctx, agent, workflow_id),
        )

    @app.get("/api/v1/workflows/{workflow_id}", response_model=WorkflowResponse)
    def agent_workflow(
        workflow_id: UUID, request: Request, agent: Agent
    ) -> WorkflowResponse:
        return read_workflow(context(request), agent, workflow_id)

    @app.get(
        "/api/v1/citizen/workflows/{workflow_id}",
        response_model=WorkflowResponse,
        response_model_exclude_none=True,
    )
    def citizen_workflow(
        workflow_id: UUID, request: Request, citizen: Citizen
    ) -> WorkflowResponse:
        return read_workflow(context(request), citizen, workflow_id)
