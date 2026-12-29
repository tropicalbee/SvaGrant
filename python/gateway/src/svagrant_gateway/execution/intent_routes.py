"""Private-input credentials reach the citizen only; sync carries references."""

import json
import os
import re
import urllib.error
import urllib.request
from datetime import datetime, timedelta
from typing import Annotated, Literal
from uuid import UUID

from fastapi import Depends, FastAPI, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from svagrant_gateway.auth import CitizenPrincipal, citizen_principal
from svagrant_gateway.auth.principals import ServicePrincipal, service_principal
from svagrant_gateway.consent.verifier import NoRedirect
from svagrant_gateway.registry.errors import ApiError
from svagrant_gateway.registry.models import ServiceRecord

from .records import Intent
from .routes import context
from .service import sync_intent


class SyncBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    workflow_id: UUID
    operation: str = Field(min_length=1, max_length=64)
    intent_ref: UUID
    intent_version: int = Field(strict=True, ge=1)


class InputBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    operation: str = Field(min_length=1, max_length=64)
    mode: Literal["write", "read"] = "write"


class InputResult(BaseModel):
    model_config = ConfigDict(extra="forbid")
    input_token: str = Field(pattern=r"^sgi_[A-Za-z0-9_-]{43}$")
    expires_at: datetime


class DeskResult(BaseModel):
    model_config = ConfigDict(extra="forbid")
    token: str = Field(pattern=r"^sgk_[A-Za-z0-9_-]{43}$")
    expires_at: datetime


def post_as_gateway(
    service: ServiceRecord, path: str, body: dict, expected_status: int
) -> bytes:
    """One bounded call to the service's registered origin with the gateway token."""
    credential = os.environ.get(service.gateway_auth_env, "")
    if not re.fullmatch(r"sgg_[A-Za-z0-9_-]{43}", credential):
        raise ApiError("INTERNAL_ERROR")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)
    request = urllib.request.Request(
        service.trusted_origin.rstrip("/") + path,
        data=json.dumps(body).encode(),
        headers={
            "Authorization": "Bearer " + credential,
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with opener.open(request, timeout=service.timeout_seconds) as response:
            if response.status != expected_status:
                raise ValueError
            content = response.read(2049)
        if len(content) > 2048:
            raise ValueError
    except (OSError, urllib.error.URLError, ValueError):
        raise ApiError("INTERNAL_ERROR") from None
    return content


class HttpIntentInputClient:
    def practice_desk(
        self, service: ServiceRecord, calendar_ref: UUID, now: datetime
    ) -> dict:
        content = post_as_gateway(
            service,
            "/staff/practice-sessions",
            {"calendar_ref": str(calendar_ref)},
            201,
        )
        try:
            result = DeskResult.model_validate_json(content)
            # The hospital ends a staff session after eight hours at the latest.
            latest = now + timedelta(hours=8, seconds=service.timeout_seconds)
            if not now < result.expires_at <= latest:
                raise ValueError
        except (ValueError, TypeError):
            raise ApiError("INTERNAL_ERROR") from None
        return result.model_dump(mode="json")

    def create(
        self,
        service: ServiceRecord,
        workflow_id: UUID,
        operation: str,
        now: datetime,
        *,
        calendar_ref: UUID | None = None,
        mode: str = "write",
    ) -> dict:
        body = {"workflow_id": str(workflow_id), "operation": operation}
        # Sent only when they differ from the hospital's defaults.
        if calendar_ref is not None:
            body["calendar_ref"] = str(calendar_ref)
        if mode != "write":
            body["mode"] = mode
        content = post_as_gateway(service, "/intents/inputs", body, 200)
        try:
            result = InputResult.model_validate_json(content)
            # The hospital issues during this bounded call, after `now` was read.
            if (
                not now
                < result.expires_at
                <= now + timedelta(minutes=15, seconds=service.timeout_seconds)
            ):
                raise ValueError
        except (ValueError, TypeError):
            raise ApiError("INTERNAL_ERROR") from None
        return result.model_dump(mode="json")


def install_intent_routes(app: FastAPI) -> None:
    @app.post("/api/v1/services/intents")
    def sync(
        body: SyncBody,
        request: Request,
        service: Annotated[ServicePrincipal, Depends(service_principal)],
    ) -> dict:
        return sync_intent(
            context(request),
            service.ref,
            body.workflow_id,
            body.operation,
            Intent(body.intent_ref, body.intent_version),
        )

    @app.post(
        "/api/v1/citizen/workflows/{workflow_id}/intent-input",
        response_model=InputResult,
    )
    def input_token(
        workflow_id: UUID,
        body: InputBody,
        request: Request,
        response: Response,
        citizen: Annotated[CitizenPrincipal, Depends(citizen_principal)],
    ) -> dict:
        state = request.app.state
        with state.execution_repository.transaction() as tx:
            workflow = tx.workflow(workflow_id)
            if workflow is None or workflow.owner_ref != citizen.ref:
                raise ApiError("NOT_FOUND")
            branch = next(
                (
                    b
                    for b in tx.operations(workflow_id)
                    if b.operation == body.operation and b.subject_ref == citizen.ref
                ),
                None,
            )
            if branch is None:
                raise ApiError("NOT_FOUND")
            # Reading what was asked for still works once the visit is over.
            if body.mode == "write" and (
                workflow.state
                in {
                    "CANCELLED",
                    "EXPIRED",
                    "FAILED",
                    "COMPLETED",
                    "PARTIALLY_COMPLETED",
                }
                or workflow.expires_at <= state.auth_clock()
                # The stored state stays ACTIVE when a visit is cancelled.
                or tx.visit_cancelled(workflow_id)
            ):
                raise ApiError("CONFLICT")
            service = state.registry.private(branch.service_id)
        extra: dict[str, object] = {}
        # A practice copy has its own calendar; a real account uses the shared one.
        user = state.auth_repository.user(citizen.ref)
        if user is not None and user.calendar_ref is not None:
            extra["calendar_ref"] = user.calendar_ref
        if body.mode != "write":
            extra["mode"] = body.mode
        result = state.intent_input_client.create(
            service, workflow_id, body.operation, state.auth_clock(), **extra
        )
        response.headers["Cache-Control"] = "no-store"
        return result
