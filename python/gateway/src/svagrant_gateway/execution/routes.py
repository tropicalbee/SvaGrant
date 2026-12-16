"""One auth context per route, with explicit public response schemas."""

from datetime import datetime
from typing import Annotated
from uuid import UUID

from fastapi import Depends, FastAPI, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.exc import IntegrityError

from svagrant_gateway.auth import (
    AgentPrincipal,
    CitizenPrincipal,
    agent_principal,
    citizen_principal,
)
from svagrant_gateway.auth.principals import (
    ServicePrincipal,
    fresh_citizen_principal,
    service_principal,
)
from svagrant_gateway.delegation.context import idempotency_key
from svagrant_gateway.delegation.idempotency import run_idempotent
from svagrant_gateway.registry.errors import ApiError

from .authorization_request import install_authorization_request
from .service import ExecutionContext, accept_receipt, approve, execute, read, reconcile

Agent = Annotated[AgentPrincipal, Depends(agent_principal)]
Citizen = Annotated[CitizenPrincipal, Depends(citizen_principal)]
Service = Annotated[ServicePrincipal, Depends(service_principal)]


class ReceiptBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    receipt: str = Field(min_length=1, max_length=4096)


class ExecuteBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    workflow_id: UUID
    operation: str = Field(min_length=1, max_length=64)


class ExecutionView(BaseModel):
    execution_id: UUID
    workflow_id: UUID
    operation: str
    state: str
    updated_at: datetime


def context(request: Request) -> ExecutionContext:
    state = request.app.state
    return ExecutionContext(
        state.execution_repository,
        state.registry,
        state.policy_engine,
        state.policies,
        state.gateway_signer,
        state.service_client,
        state.auth_clock(),
    )


def install_execution_routes(app: FastAPI) -> None:
    install_authorization_request(app)

    @app.get("/.well-known/jwks.json")
    def jwks(request: Request) -> dict:
        return {"keys": [request.app.state.gateway_signer.public]}

    @app.post("/api/v1/verifications/receipt")
    def receipt(body: ReceiptBody, request: Request, service: Service) -> dict:
        try:
            return accept_receipt(context(request), service.ref, body.receipt)
        except IntegrityError:
            raise ApiError("CONFLICT") from None

    @app.post(
        "/api/v1/citizen/operations/{operation_ref}/approve",
        dependencies=[Depends(fresh_citizen_principal)],
    )
    def approval(operation_ref: UUID, request: Request, citizen: Citizen) -> dict:
        return approve(context(request), citizen.ref, operation_ref)

    @app.post("/api/v1/operations/execute", response_model=ExecutionView)
    def execution(
        body: ExecuteBody,
        request: Request,
        agent: Agent,
        key: Annotated[UUID, Depends(idempotency_key)],
    ) -> dict:
        ctx = context(request)
        return run_idempotent(
            request.app.state.idempotency,
            agent.ref,
            "operations.execute",
            key,
            body,
            lambda: execute(ctx, agent.ref, body.workflow_id, body.operation, key),
            lambda ref: read(ctx, agent.ref, ref),
        )

    @app.get("/api/v1/operations/{execution_id}", response_model=ExecutionView)
    def status(execution_id: UUID, request: Request, agent: Agent) -> dict:
        return read(context(request), agent.ref, execution_id)

    @app.post(
        "/api/v1/operations/{execution_id}/reconcile", response_model=ExecutionView
    )
    def reconciliation(execution_id: UUID, request: Request, agent: Agent) -> dict:
        return reconcile(context(request), agent.ref, execution_id)
