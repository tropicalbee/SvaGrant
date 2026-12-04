"""Request-scoped access to the repository, registry, policy engine and clock."""

from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime
from typing import Annotated
from uuid import UUID

from fastapi import Header, Request

from svagrant_gateway.auth.authorization import WorkflowAccess
from svagrant_gateway.policy import PolicyEngine
from svagrant_gateway.policy.models import Policy
from svagrant_gateway.registry import Registry
from svagrant_gateway.registry.errors import ApiError

from .idempotency import IdempotencyStore
from .records import WorkflowRecord
from .repository import DelegationRepository, Transaction


@dataclass(frozen=True)
class Context:
    repository: DelegationRepository
    registry: Registry
    engine: PolicyEngine
    policies: Mapping[tuple[str, str, str], Policy]
    idempotency: IdempotencyStore
    now: datetime


def context(request: Request) -> Context:
    state = request.app.state
    return Context(
        state.delegation_repository,
        state.registry,
        state.policy_engine,
        state.policies,
        state.idempotency,
        state.auth_clock(),
    )


def workflow_access(tx: Transaction, workflow: WorkflowRecord) -> WorkflowAccess:
    return WorkflowAccess(
        workflow.owner_ref, workflow.agent_ref, tx.participant_refs(workflow.id)
    )


def idempotency_key(
    value: Annotated[str | None, Header(alias="Idempotency-Key")] = None,
) -> UUID:
    try:
        return UUID(value or "")
    except ValueError:
        raise ApiError("VALIDATION_ERROR") from None
