"""Request-scoped dependencies for the consent use cases."""

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime

from fastapi import Request

from svagrant_gateway.auth import AuthRepository
from svagrant_gateway.delegation.idempotency import IdempotencyStore
from svagrant_gateway.policy import PolicyEngine
from svagrant_gateway.policy.models import Policy
from svagrant_gateway.registry import Registry

from .repository import ConsentRepository
from .verifier import VerifierClient


@dataclass(frozen=True)
class ConsentContext:
    repository: ConsentRepository
    registry: Registry
    engine: PolicyEngine
    policies: Mapping[tuple[str, str, str], Policy]
    idempotency: IdempotencyStore
    verifier: VerifierClient
    auth: AuthRepository
    now: datetime
    # A second transaction after an outbound call reads the time again.
    clock: Callable[[], datetime]


def consent_context(request: Request) -> ConsentContext:
    state = request.app.state
    return ConsentContext(
        state.consent_repository,
        state.registry,
        state.policy_engine,
        state.policies,
        state.idempotency,
        state.verifier_client,
        state.auth_repository,
        state.auth_clock(),
        state.auth_clock,
    )
