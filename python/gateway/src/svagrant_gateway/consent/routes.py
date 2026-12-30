"""Consent routes; one authentication context per route (ADR-020)."""

from typing import Annotated
from uuid import UUID

from fastapi import Depends, FastAPI, Query, Request

from svagrant_gateway.auth import (
    AgentPrincipal,
    CitizenPrincipal,
    WalletServicePrincipal,
    agent_principal,
    citizen_principal,
    wallet_service_principal,
)
from svagrant_gateway.delegation.context import idempotency_key
from svagrant_gateway.delegation.idempotency import run_idempotent
from svagrant_gateway.registry.pagination import Page, Paginator

from .context import consent_context
from .schemas import (
    AgentConsentView,
    CitizenConsentView,
    ConsentRequestBody,
    DecisionBody,
    DecisionResult,
    MethodBody,
    ReissueBody,
    WalletConsentView,
)
from .service import (
    choose_method,
    decide_consent,
    pending_for_wallet,
    read_agent_consent,
    read_citizen_consent,
    reissue_challenge,
    request_consent,
)

Agent = Annotated[AgentPrincipal, Depends(agent_principal)]
Citizen = Annotated[CitizenPrincipal, Depends(citizen_principal)]
Wallet = Annotated[WalletServicePrincipal, Depends(wallet_service_principal)]


def install_consent_routes(app: FastAPI) -> None:
    paginator = Paginator()

    @app.post(
        "/api/v1/consents/request", status_code=201, response_model=AgentConsentView
    )
    def create_consent(
        body: ConsentRequestBody,
        request: Request,
        agent: Agent,
        key: Annotated[UUID, Depends(idempotency_key)],
    ) -> AgentConsentView:
        ctx = consent_context(request)
        return run_idempotent(
            ctx.idempotency,
            agent.ref,
            "consents.request",
            key,
            body,
            lambda: request_consent(ctx, agent, body),
            lambda request_id: read_agent_consent(ctx, agent, request_id),
        )

    @app.get("/api/v1/consents/{request_id}", response_model=AgentConsentView)
    def agent_consent(
        request_id: UUID, request: Request, agent: Agent
    ) -> AgentConsentView:
        return read_agent_consent(consent_context(request), agent, request_id)

    @app.get("/api/v1/wallet/consents/pending", response_model=Page[WalletConsentView])
    def pending(
        request: Request,
        _wallet: Wallet,
        account_ref: UUID,
        limit: int = Query(default=20, ge=1, le=100),
        cursor: str | None = Query(default=None, max_length=256),
    ) -> Page[WalletConsentView]:
        items = pending_for_wallet(consent_context(request), account_ref)
        return paginator.page(
            items,
            limit,
            cursor,
            lambda item: str(item.request_id),
            namespace=f"consents-pending-{account_ref}",
        )

    @app.post(
        "/api/v1/wallet/consents/{request_id}/decision", response_model=DecisionResult
    )
    def decision(
        request_id: UUID, body: DecisionBody, request: Request, _wallet: Wallet
    ) -> DecisionResult:
        return decide_consent(consent_context(request), request_id, body)

    # Never idempotency-cached: the response carries a nonce.
    @app.post(
        "/api/v1/wallet/consents/{request_id}/challenge", response_model=DecisionResult
    )
    def challenge(
        request_id: UUID, body: ReissueBody, request: Request, _wallet: Wallet
    ) -> DecisionResult:
        return reissue_challenge(consent_context(request), request_id, body)

    @app.post(
        "/api/v1/citizen/consents/{request_id}/method",
        response_model=CitizenConsentView,
        response_model_exclude_none=True,
    )
    def choose(
        request_id: UUID, body: MethodBody, request: Request, citizen: Citizen
    ) -> CitizenConsentView:
        ctx = consent_context(request)
        choose_method(ctx, citizen, request_id, body)
        return read_citizen_consent(ctx, citizen, request_id)

    @app.get(
        "/api/v1/citizen/consents/{request_id}",
        response_model=CitizenConsentView,
        response_model_exclude_none=True,
    )
    def citizen_consent(
        request_id: UUID, request: Request, citizen: Citizen
    ) -> CitizenConsentView:
        return read_citizen_consent(consent_context(request), citizen, request_id)
