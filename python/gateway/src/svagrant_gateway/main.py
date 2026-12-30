import os
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from pathlib import Path

from fastapi import FastAPI, Query, Request
from sqlalchemy import create_engine
from starlette.datastructures import Headers
from starlette.types import ASGIApp, Receive, Scope, Send

from svagrant_gateway.audit.routes import install_audit_routes
from svagrant_gateway.auth import (
    AuthConfig,
    AuthConfigurationError,
    AuthRepository,
    SqlAuthRepository,
    install_auth_routes,
    load_auth_config,
)
from svagrant_gateway.consent import (
    ConsentRepository,
    HttpVerifierClient,
    SqlConsentRepository,
    VerifierClient,
    install_consent_routes,
)
from svagrant_gateway.delegation import (
    DelegationRepository,
    IdempotencyStore,
    SqlDelegationRepository,
    install_delegation_routes,
)
from svagrant_gateway.execution.client import HttpServiceClient, ServiceClient
from svagrant_gateway.execution.decline_routes import install_decline_routes
from svagrant_gateway.execution.intent_routes import (
    HttpIntentInputClient,
    install_intent_routes,
)
from svagrant_gateway.execution.repository import (
    ExecutionRepository,
    SqlExecutionRepository,
)
from svagrant_gateway.execution.routes import install_execution_routes
from svagrant_gateway.execution.run_routes import install_run_routes
from svagrant_gateway.execution.signer import Signer, SigningConfigurationError
from svagrant_gateway.idempotency import SqlIdempotencyStore
from svagrant_gateway.invitations import (
    HttpLinkClient,
    LinkClient,
    install_invitation_routes,
)
from svagrant_gateway.policy import PolicyEngine, load_policies
from svagrant_gateway.policy.models import Alternative, Policy, Requirements
from svagrant_gateway.rate_limit import RateLimit, RateLimiter
from svagrant_gateway.registry import PublicService, Registry, load_registry
from svagrant_gateway.registry.errors import (
    ApiError,
    error_handler,
    install_error_handler,
)
from svagrant_gateway.registry.pagination import Page, Paginator
from svagrant_gateway.trace import (
    CallRepository,
    SqlCallRepository,
    TraceRecorder,
    install_trace_routes,
)
from svagrant_gateway.workflows import install_workflow_routes

GATEWAY_MAX_BODY_BYTES = 65536


class HeaderBodyLimit:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http":
            try:
                length = int(Headers(scope=scope).get("content-length", ""))
            except ValueError:
                length = None
            if length is not None and length > GATEWAY_MAX_BODY_BYTES:
                response = await error_handler(
                    Request(scope), ApiError("PAYLOAD_TOO_LARGE")
                )
                await response(scope, receive, send)
                return
        await self.app(scope, receive, send)


class GatewayApp(FastAPI):
    def build_middleware_stack(self) -> ASGIApp:
        # Run outside the native limiter, which replaces advertised-size errors.
        return HeaderBodyLimit(super().build_middleware_stack())


def create_app(
    *,
    registry_directory: Path | None = None,
    policy_directory: Path | None = None,
    auth_repository: AuthRepository | None = None,
    auth_config: AuthConfig | None = None,
    auth_clock: Callable[[], datetime] | None = None,
    delegation_repository: DelegationRepository | None = None,
    consent_repository: ConsentRepository | None = None,
    verifier_client: VerifierClient | None = None,
    execution_repository: ExecutionRepository | None = None,
    service_client: ServiceClient | None = None,
    idempotency_store: IdempotencyStore | None = None,
    link_client: LinkClient | None = None,
    call_repository: CallRepository | None = None,
    rate_limits: bool | None = None,
) -> FastAPI:
    root = Path(__file__).resolve().parents[4]
    paginator = Paginator()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        directory = registry_directory or Path(
            os.environ.get("SVAGRANT_REGISTRY_DIR") or "registry/services"
        )
        app.state.registry = load_registry(
            directory if directory.is_absolute() else root / directory
        )
        policies_path = policy_directory or root / "policies"
        if not policies_path.is_absolute():
            policies_path = root / policies_path
        app.state.policy_directory = policies_path
        app.state.policies = load_policies(policies_path, app.state.registry)
        app.state.policy_engine = PolicyEngine(
            app.state.registry.public_list(), app.state.policies
        )
        app.state.auth_config = auth_config or load_auth_config(
            root, app.state.registry
        )
        expected_services = {
            item.service_id for item in app.state.registry.public_list()
        }
        if set(app.state.auth_config.services) != expected_services:
            raise AuthConfigurationError()
        app.state.auth_clock = auth_clock or (lambda: datetime.now(UTC))
        signing_file = os.environ.get("SVAGRANT_GATEWAY_SIGNING_JWK_FILE")
        if not signing_file:
            raise SigningConfigurationError()
        app.state.gateway_signer = Signer(root / signing_file)
        repository = auth_repository
        delegation = delegation_repository
        consents = consent_repository
        executions = execution_repository
        idempotency = idempotency_store
        calls = call_repository
        # Only a gateway wholly on the database records into it.
        stored = not any((repository, delegation, consents, executions))
        if (
            repository is None
            or delegation is None
            or consents is None
            or executions is None
            or idempotency is None
        ):
            url = os.environ.get("DATABASE_URL_GATEWAY")
            if not url:
                raise AuthConfigurationError()
            try:
                engine = create_engine(url, hide_parameters=True)
                services = app.state.registry.public_list()
                repository = repository or SqlAuthRepository(engine)
                delegation = delegation or SqlDelegationRepository(engine, services)
                consents = consents or SqlConsentRepository(engine, services)
                executions = executions or SqlExecutionRepository(engine, services)
                idempotency = idempotency or SqlIdempotencyStore(
                    engine, app.state.auth_clock
                )
                if stored:
                    calls = calls or SqlCallRepository(engine)
            except Exception:
                raise AuthConfigurationError() from None
        app.state.verifier_client = verifier_client or HttpVerifierClient(
            {
                item.service_id: os.environ.get(
                    app.state.registry.private(item.service_id).gateway_auth_env
                )
                for item in app.state.registry.public_list()
            }
        )
        app.state.consent_repository = consents
        app.state.auth_repository = repository
        app.state.delegation_repository = delegation
        app.state.idempotency = idempotency
        app.state.execution_repository = executions
        app.state.call_repository = calls
        # On by default on the database; test adapters ask for them.
        limited = stored if rate_limits is None else rate_limits
        if os.environ.get("SVAGRANT_RATE_LIMITS") == "off":
            limited = False
        app.state.rate_limiter = RateLimiter() if limited else None
        app.state.intent_input_client = HttpIntentInputClient()
        app.state.service_client = service_client or HttpServiceClient(
            {
                item.service_id: os.environ.get(
                    app.state.registry.private(item.service_id).gateway_auth_env
                )
                for item in app.state.registry.public_list()
            }
        )
        app.state.link_client = link_client or HttpLinkClient(
            {
                item.service_id: os.environ.get(
                    app.state.registry.private(item.service_id).gateway_auth_env
                )
                for item in app.state.registry.public_list()
            }
        )
        try:
            yield
        finally:
            repository.close()
            delegation.close()
            consents.close()
            executions.close()

    app = GatewayApp(lifespan=lifespan, max_body_size=GATEWAY_MAX_BODY_BYTES)
    install_error_handler(app)
    install_auth_routes(app)
    install_workflow_routes(app, paginator)
    install_delegation_routes(app, paginator)
    install_consent_routes(app)
    install_execution_routes(app, paginator)
    install_intent_routes(app)
    install_decline_routes(app)
    install_run_routes(app)
    install_trace_routes(app)
    app.add_middleware(TraceRecorder)
    app.add_middleware(RateLimit)
    install_invitation_routes(app, paginator)

    @app.get("/healthz")
    def healthz() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/api/v1/services", response_model=Page[PublicService])
    def services(
        request: Request,
        limit: int = Query(default=20, ge=1, le=100),
        cursor: str | None = Query(default=None, max_length=256),
    ) -> Page[PublicService]:
        registry: Registry = request.app.state.registry
        return paginator.page(
            registry.public_list(),
            limit,
            cursor,
            lambda item: item.service_id,
            namespace="services",
        )

    @app.get("/api/v1/services/{service_id}", response_model=PublicService)
    def service(service_id: str, request: Request) -> PublicService:
        registry: Registry = request.app.state.registry
        try:
            return registry.public(service_id)
        except KeyError:
            raise ApiError("NOT_FOUND") from None

    def active_policy(
        request: Request, service_id: str, operation: str | None
    ) -> Policy:
        registry: Registry = request.app.state.registry
        try:
            value = registry.public(service_id)
        except KeyError:
            raise ApiError("NOT_FOUND") from None
        if operation is None:
            if len(value.operations) != 1:
                raise ApiError("VALIDATION_ERROR")
            operation = value.operations[0]
        if operation not in value.operations:
            raise ApiError("NOT_FOUND")
        return request.app.state.policies[(service_id, operation, value.policy_version)]

    @app.get("/api/v1/services/{service_id}/requirements", response_model=Requirements)
    def requirements(
        service_id: str,
        request: Request,
        operation: str | None = Query(default=None, max_length=64),
    ) -> Requirements:
        policy = active_policy(request, service_id, operation)
        return Requirements(
            service_id=policy.service_id,
            operation=policy.operation,
            policy_version=policy.version,
            credential_type=policy.credential_type,
            required_claims=policy.credential_requirements.required_claims,
            accepted_issuers=policy.verification.accepted_issuers,
            holder_binding_required=policy.verification.holder_binding_required,
        )

    @app.get(
        "/api/v1/services/{service_id}/alternatives", response_model=Page[Alternative]
    )
    def alternatives(
        service_id: str,
        request: Request,
        operation: str | None = Query(default=None, max_length=64),
    ) -> Page[Alternative]:
        policy = active_policy(request, service_id, operation)
        return Page(
            items=[Alternative(method=method) for method in policy.alternatives],
            next_cursor=None,
        )

    install_audit_routes(app)
    return app


app = create_app()
