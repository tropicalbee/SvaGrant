"""A participant ends their own branch; the workflow owner's branch is untouched.

A consent rejection alone leaves a branch waiting. Declining is the separate, explicit
step that closes it, so the parent can settle as partly completed (ADR-035).
"""

from typing import Annotated
from uuid import UUID

from fastapi import Depends, FastAPI, Request

from svagrant_gateway.audit import EventType, References
from svagrant_gateway.auth import CitizenPrincipal, citizen_principal
from svagrant_gateway.delegation.records import INVITED_ROLE
from svagrant_gateway.delegation.rules import move
from svagrant_gateway.registry.errors import ApiError
from svagrant_gateway.workflow import BRANCH_TERMINAL

from .routes import context
from .service import ExecutionContext

Citizen = Annotated[CitizenPrincipal, Depends(citizen_principal)]
FINISHED_WORKFLOW = frozenset(
    {"COMPLETED", "PARTIALLY_COMPLETED", "CANCELLED", "FAILED", "EXPIRED"}
)
IN_FLIGHT_BRANCH = frozenset({"EXECUTING", "UNKNOWN"})
SPENT_GRANT = frozenset({"RESERVED", "CONSUMED"})


def decline_operation(
    ctx: ExecutionContext, subject_ref: UUID, operation_ref: UUID
) -> dict:
    with ctx.repository.transaction() as tx:
        branch = tx.operation(operation_ref)
        if (
            branch is None
            or branch.subject_ref != subject_ref
            or branch.participant_role != INVITED_ROLE
        ):
            raise ApiError("NOT_FOUND")
        workflow = tx.workflow(branch.workflow_id, lock=True)
        if workflow is None:
            raise ApiError("NOT_FOUND")
        branch = tx.operation(operation_ref, lock=True)
        if branch is None:
            raise ApiError("NOT_FOUND")
        grants = tx.grants(branch.id)
        if (
            branch.state in BRANCH_TERMINAL | IN_FLIGHT_BRANCH
            or workflow.state in FINISHED_WORKFLOW
            or any(grant.state in SPENT_GRANT for grant in grants)
        ):
            raise ApiError("CONFLICT")
        for grant in grants:
            if grant.state == "PROPOSED":
                if not tx.set_grant_state(
                    grant.id, grant.state, move("grant", grant.state, "CANCELLED")
                ):
                    raise ApiError("CONFLICT")
            elif grant.state == "ACTIVE":
                if not tx.set_grant_state(
                    grant.id,
                    grant.state,
                    move("grant", grant.state, "REVOKED"),
                    ctx.now,
                ):
                    raise ApiError("CONFLICT")
                tx.audit(
                    EventType.GRANT_REVOKED,
                    References(
                        subject_ref=subject_ref,
                        agent_ref=workflow.agent_ref,
                        workflow_id=workflow.id,
                        operation_ref=branch.id,
                        service_id=branch.service_id,
                        grant_id=grant.id,
                    ),
                )
        for consent in tx.consents_for_operation(branch.id):
            consent = tx.consent(consent.id, lock=True)
            if consent is None:
                raise ApiError("CONFLICT")
            if consent.state == "PENDING":
                if not tx.set_consent_state(
                    consent.id,
                    consent.state,
                    move("consent", consent.state, "CANCELLED"),
                ):
                    raise ApiError("CONFLICT")
        if not tx.set_operation_state(
            branch.id, branch.state, move("branch", branch.state, "CANCELLED")
        ):
            raise ApiError("CONFLICT")
        tx.audit(
            EventType.OPERATION_DECLINED,
            References(
                subject_ref=subject_ref,
                agent_ref=workflow.agent_ref,
                workflow_id=workflow.id,
                operation_ref=branch.id,
                service_id=branch.service_id,
            ),
        )
    return {"operation_ref": str(operation_ref), "status": "CANCELLED"}


def install_decline_routes(app: FastAPI) -> None:
    @app.post("/api/v1/citizen/operations/{operation_ref}/decline")
    def decline(operation_ref: UUID, request: Request, citizen: Citizen) -> dict:
        return decline_operation(context(request), citizen.ref, operation_ref)
