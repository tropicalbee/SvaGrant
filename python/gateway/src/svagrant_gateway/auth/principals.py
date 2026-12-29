"""Four isolated authentication dependencies and small immutable principals."""

import hashlib
import hmac
import re
from dataclasses import dataclass
from typing import Literal
from uuid import UUID

from fastapi import Request

from svagrant_gateway.registry.errors import ApiError

from .repository import AuthRepository, SessionRecord

COOKIE = "__Host-svagrant_session"
OPAQUE = re.compile(r"^[A-Za-z0-9_-]{43}$")


def digest(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class CitizenPrincipal:
    ref: UUID
    kind: Literal["citizen"] = "citizen"


@dataclass(frozen=True)
class AgentPrincipal:
    ref: UUID
    kind: Literal["agent"] = "agent"
    # The agent file's ref, reported by whoami; `ref` is the database row id.
    registered_ref: UUID | None = None


@dataclass(frozen=True)
class WalletServicePrincipal:
    ref: Literal["wallet-auth"] = "wallet-auth"
    kind: Literal["wallet_service"] = "wallet_service"


@dataclass(frozen=True)
class ServicePrincipal:
    ref: str
    kind: Literal["service"] = "service"


Principal = (
    CitizenPrincipal | AgentPrincipal | WalletServicePrincipal | ServicePrincipal
)


def bearer(request: Request, prefix: str) -> str:
    value = request.headers.get("authorization", "")
    expected = "Bearer " + prefix
    if not value.startswith(expected) or not OPAQUE.fullmatch(value[len(expected) :]):
        raise ApiError("UNAUTHENTICATED")
    return digest(value[len("Bearer ") :])


def _named(request: Request, principal: "Principal") -> "Principal":
    """Lets the call recorder see who was authenticated."""
    request.state.principal = principal
    return principal


def current_session(request: Request) -> SessionRecord:
    token = request.cookies.get(COOKIE, "")
    if not OPAQUE.fullmatch(token) or request.headers.get("authorization"):
        raise ApiError("UNAUTHENTICATED")
    repository: AuthRepository = request.app.state.auth_repository
    session = repository.find_session(digest(token))
    now = request.app.state.auth_clock()
    if (
        session is None
        or not session.user_active
        or session.revoked_at is not None
        or session.expires_at <= now
        or session.issued_at > now
        or (session.guest_expires_at is not None and session.guest_expires_at <= now)
    ):
        raise ApiError("UNAUTHENTICATED")
    return session


def citizen_principal(request: Request) -> CitizenPrincipal:
    session = current_session(request)
    if request.method in {"POST", "PUT", "PATCH", "DELETE"}:
        csrf = request.headers.get("x-csrf-token", "")
        if not OPAQUE.fullmatch(csrf) or not hmac.compare_digest(
            digest(csrf), session.csrf_sha256
        ):
            raise ApiError("FORBIDDEN")
    return _named(request, CitizenPrincipal(session.user_id))


def fresh_citizen_principal(request: Request) -> CitizenPrincipal:
    principal = citizen_principal(request)
    session = current_session(request)
    now = request.app.state.auth_clock()
    if (
        session.reauthenticated_at is None
        or session.reauthenticated_at > now
        or (now - session.reauthenticated_at).total_seconds() > 300
    ):
        raise ApiError("REAUTH_REQUIRED")
    return principal


def agent_principal(request: Request) -> AgentPrincipal:
    token_hash = bearer(request, "sga_")
    for agent in request.app.state.auth_config.agents:
        if hmac.compare_digest(token_hash, agent.credential_sha256):
            repository: AuthRepository = request.app.state.auth_repository
            identity = repository.agent_by_principal(agent.principal_ref)
            if identity is not None and identity.is_active:
                return _named(
                    request,
                    AgentPrincipal(identity.ref, registered_ref=agent.principal_ref),
                )
    raise ApiError("UNAUTHENTICATED")


def wallet_service_principal(request: Request) -> WalletServicePrincipal:
    token_hash = bearer(request, "sgw_")
    if not hmac.compare_digest(
        token_hash, request.app.state.auth_config.wallet_service_sha256
    ):
        raise ApiError("UNAUTHENTICATED")
    return _named(request, WalletServicePrincipal())


def service_principal(request: Request) -> ServicePrincipal:
    token_hash = bearer(request, "sgs_")
    for service_id, expected in request.app.state.auth_config.services.items():
        if hmac.compare_digest(token_hash, expected):
            return _named(request, ServicePrincipal(service_id))
    raise ApiError("UNAUTHENTICATED")
