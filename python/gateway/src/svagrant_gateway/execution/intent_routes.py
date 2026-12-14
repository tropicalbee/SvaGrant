"""Private-input credentials reach the citizen only; sync carries references."""

import json
import os
import re
import urllib.error
import urllib.request
from datetime import datetime, timedelta
from typing import Annotated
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


class InputResult(BaseModel):
    model_config = ConfigDict(extra="forbid")
    input_token: str = Field(pattern=r"^sgi_[A-Za-z0-9_-]{43}$")
    expires_at: datetime


class HttpIntentInputClient:
    def create(
        self, service: ServiceRecord, workflow_id: UUID, operation: str, now: datetime
    ) -> dict:
        credential = os.environ.get(service.gateway_auth_env, "")
        if not re.fullmatch(r"sgg_[A-Za-z0-9_-]{43}", credential):
            raise ApiError("INTERNAL_ERROR")
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), NoRedirect
        )
        request = urllib.request.Request(
            service.trusted_origin.rstrip("/") + "/intents/inputs",
            data=json.dumps(
                {"workflow_id": str(workflow_id), "operation": operation}
            ).encode(),
            headers={
                "Authorization": "Bearer " + credential,
                "Content-Type": "application/json",
            },
            method="POST",
        )
        try:
            with opener.open(request, timeout=service.timeout_seconds) as response:
                if response.status != 200:
                    raise ValueError
                content = response.read(2049)
            if len(content) > 2048:
                raise ValueError
            result = InputResult.model_validate_json(content)
            # The hospital issues during this bounded call, after `now` was read.
            if (
                not now
                < result.expires_at
                <= now + timedelta(minutes=15, seconds=service.timeout_seconds)
            ):
                raise ValueError
            return result.model_dump(mode="json")
        except (OSError, urllib.error.URLError, ValueError, TypeError):
            raise ApiError("INTERNAL_ERROR") from None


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
            if (
                workflow.state
                in {
                    "CANCELLED",
                    "EXPIRED",
                    "FAILED",
                    "COMPLETED",
                    "PARTIALLY_COMPLETED",
                }
                or workflow.expires_at <= state.auth_clock()
            ):
                raise ApiError("CONFLICT")
            service = state.registry.private(branch.service_id)
        result = state.intent_input_client.create(
            service, workflow_id, body.operation, state.auth_clock()
        )
        response.headers["Cache-Control"] = "no-store"
        return result
