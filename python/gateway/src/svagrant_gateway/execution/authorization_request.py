"""Agent requests identify pending citizen approval and never grant it."""

from typing import Annotated
from uuid import UUID

from fastapi import Depends, FastAPI, Request
from pydantic import BaseModel, ConfigDict

from svagrant_gateway.auth import AgentPrincipal, agent_principal
from svagrant_gateway.delegation.context import idempotency_key
from svagrant_gateway.delegation.idempotency import run_idempotent
from svagrant_gateway.delegation.schemas import Name
from svagrant_gateway.registry.errors import ApiError


class ApprovalRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    workflow_id: UUID
    operation: Name


def inspect(
    request: Request,
    agent: AgentPrincipal,
    body: ApprovalRequest,
    *,
    replay: bool = False,
) -> dict:
    state = request.app.state
    with state.execution_repository.transaction() as tx:
        workflow = tx.workflow(body.workflow_id, lock=True)
        if workflow is None or workflow.agent_ref != agent.ref:
            raise ApiError("NOT_FOUND")
        branch = next(
            (b for b in tx.operations(workflow.id) if b.operation == body.operation),
            None,
        )
        if branch is None:
            raise ApiError("NOT_FOUND")
        if tx.user_ended(branch.subject_ref, state.auth_clock()):
            raise ApiError("GRANT_REQUIRED")
        if (
            branch.policy_version
            != state.registry.public(branch.service_id).policy_version
        ):
            raise ApiError("POLICY_CHANGED")
        if branch.state in {
            "COMPLETED",
            "CANCELLED",
            "FAILED",
            "EXPIRED",
        } or workflow.state in {
            "CANCELLED",
            "FAILED",
            "EXPIRED",
            "COMPLETED",
            "PARTIALLY_COMPLETED",
        }:
            raise ApiError("CONFLICT")
        if not replay:
            if branch.state in {
                "READY_FOR_EXECUTION",
                "EXECUTING",
                "UNKNOWN",
            }:
                raise ApiError("CONFLICT")
            if workflow.state != "ACTIVE" or not any(
                g.grant_type == "WORKFLOW_DELEGATION"
                and g.state == "ACTIVE"
                and g.expires_at > state.auth_clock()
                for g in tx.grants(branch.id)
            ):
                raise ApiError("GRANT_REQUIRED")
            if branch.state != "AWAITING_OPERATION_APPROVAL":
                raise ApiError("CONSENT_REQUIRED")
    return {
        "workflow_id": str(workflow.id),
        "operation_ref": str(branch.id),
        "operation": branch.operation,
        "state": "AWAITING_OPERATION_APPROVAL",
    }


def install_authorization_request(app: FastAPI) -> None:
    @app.post("/api/v1/operations/request-authorization")
    def request_authorization(
        body: ApprovalRequest,
        request: Request,
        agent: Annotated[AgentPrincipal, Depends(agent_principal)],
        key: Annotated[UUID, Depends(idempotency_key)],
    ) -> dict:
        def create() -> UUID:
            return UUID(inspect(request, agent, body)["operation_ref"])

        return run_idempotent(
            request.app.state.idempotency,
            agent.ref,
            "operations.request-authorization",
            key,
            body,
            create,
            lambda ref: inspect(request, agent, body, replay=True),
        )
