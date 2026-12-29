"""Workflow routes; agent and citizen reads use separate paths (ADR-020)."""

from typing import Annotated
from uuid import UUID

from fastapi import Depends, FastAPI, Request, Response

from svagrant_gateway.audit.routes import Cursor, Limit, keyset_page
from svagrant_gateway.auth import (
    AgentPrincipal,
    CitizenPrincipal,
    agent_principal,
    citizen_principal,
)
from svagrant_gateway.delegation.context import context, idempotency_key
from svagrant_gateway.delegation.idempotency import run_idempotent
from svagrant_gateway.execution.routes import context as execution_context
from svagrant_gateway.registry.pagination import Page, Paginator

from .schemas import (
    CancelBody,
    CitizenWorkflowResponse,
    InputLinkResponse,
    WorkflowCreate,
    WorkflowResponse,
)
from .service import (
    cancel_workflow,
    citizen_view,
    citizen_workflows,
    create_workflow,
    private_input_link,
    read_workflow,
)

Agent = Annotated[AgentPrincipal, Depends(agent_principal)]
Citizen = Annotated[CitizenPrincipal, Depends(citizen_principal)]


def install_workflow_routes(app: FastAPI, paginator: Paginator | None = None) -> None:
    sealer = paginator or Paginator()

    @app.get(
        "/api/v1/citizen/workflows",
        response_model=Page[CitizenWorkflowResponse],
        # A participant's absent references stay absent; next_cursor is always set.
        response_model_exclude_unset=True,
    )
    def citizen_list(
        request: Request,
        response: Response,
        citizen: Citizen,
        limit: Limit = 20,
        cursor: Cursor = None,
    ) -> Page[CitizenWorkflowResponse]:
        ctx = context(request)

        def public(row: tuple) -> CitizenWorkflowResponse:
            with ctx.repository.transaction() as tx:
                return citizen_view(ctx, tx, citizen, *row)

        return keyset_page(
            response,
            sealer,
            f"citizen.workflows:{citizen.ref}",
            limit,
            cursor,
            fetch=lambda after: citizen_workflows(ctx, citizen, after, limit),
            position=lambda row: (row[0].created_at, row[0].id),
            public=public,
        )

    @app.post(
        "/api/v1/citizen/workflows/{workflow_id}/cancel",
        response_model=CitizenWorkflowResponse,
        response_model_exclude_unset=True,
    )
    def citizen_cancel(
        workflow_id: UUID, body: CancelBody, request: Request, citizen: Citizen
    ) -> CitizenWorkflowResponse:
        cancel_workflow(execution_context(request), citizen, workflow_id)
        return read_workflow(context(request), citizen, workflow_id)

    @app.post(
        "/api/v1/workflows/{workflow_id}/cancel",
        response_model=WorkflowResponse,
        response_model_exclude_unset=True,
    )
    def cancel(
        workflow_id: UUID,
        body: CancelBody,
        request: Request,
        agent: Agent,
        key: Annotated[UUID, Depends(idempotency_key)],
    ) -> WorkflowResponse:
        ctx = context(request)
        return run_idempotent(
            ctx.idempotency,
            agent.ref,
            f"workflows.cancel.{workflow_id}",
            key,
            body,
            lambda: cancel_workflow(execution_context(request), agent, workflow_id),
            lambda ref: read_workflow(
                ctx, agent, ref, request.app.state.execution_repository
            ),
        )

    @app.get(
        "/api/v1/workflows/{workflow_id}/private-input-link",
        response_model=InputLinkResponse,
    )
    def input_link(
        workflow_id: UUID, operation: str, request: Request, agent: Agent
    ) -> dict:
        return private_input_link(
            execution_context(request), agent, workflow_id, operation
        )

    @app.post(
        "/api/v1/workflows",
        status_code=201,
        response_model=WorkflowResponse,
        response_model_exclude_unset=True,
    )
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

    @app.get(
        "/api/v1/workflows/{workflow_id}",
        response_model=WorkflowResponse,
        response_model_exclude_unset=True,
    )
    def agent_workflow(
        workflow_id: UUID, request: Request, agent: Agent
    ) -> WorkflowResponse:
        return read_workflow(
            context(request),
            agent,
            workflow_id,
            request.app.state.execution_repository,
        )

    @app.get(
        "/api/v1/citizen/workflows/{workflow_id}",
        response_model=CitizenWorkflowResponse,
        response_model_exclude_unset=True,
    )
    def citizen_workflow(
        workflow_id: UUID, request: Request, citizen: Citizen
    ) -> CitizenWorkflowResponse:
        return read_workflow(context(request), citizen, workflow_id)
