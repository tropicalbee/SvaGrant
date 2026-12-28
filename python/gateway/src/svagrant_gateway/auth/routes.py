"""Wallet assertion exchange; cookie and CSRF values leave only via login response."""

import secrets
from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal
from uuid import UUID, uuid4

import jwt
from fastapi import Depends, FastAPI, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from svagrant_gateway.registry.errors import ApiError

from .principals import (
    COOKIE,
    AgentPrincipal,
    CitizenPrincipal,
    agent_principal,
    citizen_principal,
    current_session,
    digest,
)
from .repository import AuthRepository, SessionRecord


class Login(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    assertion: str = Field(min_length=1, max_length=8192)


class LoginResult(BaseModel):
    csrf_token: str
    expires_at: datetime


class AgentIdentity(BaseModel):
    principal_ref: str
    kind: Literal["agent"] = "agent"


def install_auth_routes(app: FastAPI) -> None:
    @app.post("/api/v1/citizen-sessions", status_code=201, response_model=LoginResult)
    def login(body: Login, request: Request, response: Response) -> LoginResult:
        config = request.app.state.auth_config
        now = request.app.state.auth_clock()
        try:
            claims = jwt.decode(
                body.assertion,
                key=config.wallet_key,
                algorithms=["ES256"],
                audience="svagrant-gateway",
                issuer="wallet-auth",
                options={
                    "require": ["aud", "iss", "exp", "iat", "sub", "jti"],
                    "verify_iat": False,
                    "verify_exp": False,
                },
            )
            issued, expires = claims["iat"], claims["exp"]
            auth_time = claims.get("auth_time")
            if "auth_time" in claims and (
                type(auth_time) is not int or not issued - 300 <= auth_time <= issued
            ):
                raise ValueError
            if (
                type(issued) is not int
                or type(expires) is not int
                or not 0 < expires - issued <= 60
                or issued > now.timestamp()
                or expires <= now.timestamp()
                or not isinstance(claims["jti"], str)
                or not 1 <= len(claims["jti"]) <= 255
            ):
                raise ValueError
            account_ref = UUID(claims["sub"])
            assertion_expiry = datetime.fromtimestamp(expires, UTC)
        except (jwt.PyJWTError, ValueError, TypeError, OverflowError, KeyError):
            raise ApiError("UNAUTHENTICATED") from None
        repository: AuthRepository = request.app.state.auth_repository
        user = repository.user_by_wallet(account_ref)
        if user is None or not user.is_active:
            raise ApiError("UNAUTHENTICATED")
        token, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        session = SessionRecord(
            uuid4(),
            user.ref,
            digest(token),
            digest(csrf),
            now,
            now + timedelta(minutes=30),
            None,
            True,
            datetime.fromtimestamp(auth_time, UTC) if auth_time is not None else None,
        )
        if not repository.issue_session(
            session, digest(claims["jti"]), assertion_expiry
        ):
            raise ApiError("UNAUTHENTICATED")
        response.set_cookie(
            COOKIE,
            token,
            max_age=1800,
            secure=True,
            httponly=True,
            samesite="strict",
            path="/",
        )
        response.headers["Cache-Control"] = "no-store"
        return LoginResult(csrf_token=csrf, expires_at=session.expires_at)

    @app.get("/api/v1/agent/whoami", response_model=AgentIdentity)
    def whoami(
        principal: Annotated[AgentPrincipal, Depends(agent_principal)],
        response: Response,
    ) -> AgentIdentity:
        response.headers["Cache-Control"] = "no-store"
        return AgentIdentity(principal_ref=str(principal.registered_ref))

    @app.delete("/api/v1/citizen-sessions/current", status_code=204)
    def logout(
        request: Request,
        _principal: Annotated[CitizenPrincipal, Depends(citizen_principal)],
    ) -> Response:
        session = current_session(request)
        repository: AuthRepository = request.app.state.auth_repository
        repository.revoke_session(session.token_sha256, request.app.state.auth_clock())
        response = Response(status_code=204, headers={"Cache-Control": "no-store"})
        response.delete_cookie(
            COOKIE, path="/", secure=True, httponly=True, samesite="strict"
        )
        return response
