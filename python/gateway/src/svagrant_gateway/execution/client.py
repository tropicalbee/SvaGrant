"""Bounded service responses; untrusted response details never reach an agent."""

import json
import urllib.error
import urllib.request
from collections.abc import Mapping, Sequence
from typing import Annotated, Literal, Protocol
from urllib.parse import urlencode
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter

from svagrant_gateway.consent.verifier import (
    CREDENTIAL,
    MAX_RESPONSE_BYTES,
    SHORT_CODE,
    NoRedirect,
)
from svagrant_gateway.registry.models import ServiceRecord


class Success(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: Literal["SUCCEEDED"]
    service_result_ref: UUID
    pass_code: str | None = Field(default=None, pattern=SHORT_CODE)


class Failure(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: Literal["FAILED"]
    code: Literal[
        "SLOT_UNAVAILABLE", "APPOINTMENT_NOT_LINKED", "PRIVATE_REFERENCE_INVALID"
    ]


class Unknown(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: Literal["UNKNOWN"] = "UNKNOWN"


class NotRecorded(BaseModel):
    """A status answer only: the service holds no record of the key (ADR-047)."""

    model_config = ConfigDict(extra="forbid")
    status: Literal["NOT_RECORDED"]


ServiceResult = Success | Failure | Unknown | NotRecorded
RESULT = TypeAdapter(Annotated[ServiceResult, Field(discriminator="status")])


class ServiceClient(Protocol):
    def execute(
        self, service: ServiceRecord, authorization: str, idempotency_key: UUID
    ) -> ServiceResult: ...
    def status(
        self, service: ServiceRecord, idempotency_key: UUID
    ) -> ServiceResult: ...


class HttpServiceClient:
    def __init__(
        self,
        credentials: Mapping[str, str | None],
        handlers: Sequence[urllib.request.BaseHandler] = (),
    ) -> None:
        self._credentials = dict(credentials)
        self._opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), NoRedirect, *handlers
        )

    def _call(
        self, service: ServiceRecord, url: str, data: bytes | None
    ) -> ServiceResult:
        credential = self._credentials.get(service.service_id)
        if not credential or not CREDENTIAL.fullmatch(credential):
            return Unknown()
        request = urllib.request.Request(
            url,
            data=data,
            headers={
                "Authorization": "Bearer " + credential,
                "Content-Type": "application/json",
            },
            method="POST" if data is not None else "GET",
        )
        try:
            with self._opener.open(request, timeout=service.timeout_seconds) as reply:
                if reply.status != 200:
                    return Unknown()
                raw = reply.read(MAX_RESPONSE_BYTES + 1)
            if len(raw) > MAX_RESPONSE_BYTES:
                return Unknown()
            return RESULT.validate_json(raw, strict=True)
        except (OSError, urllib.error.URLError, ValueError):
            return Unknown()

    def execute(
        self, service: ServiceRecord, authorization: str, idempotency_key: UUID
    ) -> ServiceResult:
        result = self._call(
            service,
            service.execution_endpoint,
            json.dumps({"authorization": authorization}).encode(),
        )
        return Unknown() if isinstance(result, NotRecorded) else result

    def status(self, service: ServiceRecord, idempotency_key: UUID) -> ServiceResult:
        return self._call(
            service,
            service.status_endpoint
            + ("&" if "?" in service.status_endpoint else "?")
            + urlencode({"idempotency_key": str(idempotency_key)}),
            None,
        )
