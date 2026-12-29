"""Gateway calls about an appointment: the link (ADR-033) and a visit's cancel.

A link carries a workflow id and a gateway-minted reference, a cancel the workflow id
alone. Neither carries a subject, a claim, a department or the hospital's own booking
reference (PRIV-10).
"""

import json
import urllib.error
import urllib.request
from collections.abc import Mapping, Sequence
from typing import Literal, Protocol
from uuid import UUID

from pydantic import BaseModel, ConfigDict, ValidationError

from svagrant_gateway.consent.verifier import CREDENTIAL, MAX_RESPONSE_BYTES, NoRedirect
from svagrant_gateway.registry.models import ServiceRecord

LINK_PATH = "/appointments/links"
REVOKE_PATH = "/appointments/revoke"
CANCEL_PATH = "/visits/cancel"


class LinkError(Exception):
    """Fixed text only; no endpoint, credential or response content."""

    def __init__(self) -> None:
        super().__init__("Appointment link failed")


class VisitPassed(Exception):
    """The hospital will not cancel a visit whose time has passed."""


class LinkResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    status: Literal["LINKED"]


class CancelResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    status: Literal["CANCELLED"]


class RevokeResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    revoked: Literal[True]


class LinkClient(Protocol):
    def link(
        self, service: ServiceRecord, workflow_id: UUID, appointment_ref: UUID
    ) -> None:
        """Return on `LINKED`; raise LinkError on anything else. Idempotent."""
        ...

    def cancel_visit(self, service: ServiceRecord, workflow_id: UUID) -> None:
        """Return on `CANCELLED`; VisitPassed or LinkError otherwise. Idempotent."""
        ...

    def revoke(self, service: ServiceRecord, workflow_id: UUID) -> None:
        """Return once no pass of the workflow is good. Idempotent."""
        ...


class HttpLinkClient:
    """POSTs to the registered origin only, with the gateway's outbound credential."""

    def __init__(
        self,
        credentials: Mapping[str, str | None],
        handlers: Sequence[urllib.request.BaseHandler] = (),
    ) -> None:
        self._credentials = dict(credentials)
        self._opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), NoRedirect, *handlers
        )

    def link(
        self, service: ServiceRecord, workflow_id: UUID, appointment_ref: UUID
    ) -> None:
        body = {
            "workflow_id": str(workflow_id),
            "appointment_ref": str(appointment_ref),
        }
        self._post(service, LINK_PATH, body, LinkResponse)

    def cancel_visit(self, service: ServiceRecord, workflow_id: UUID) -> None:
        body = {"workflow_id": str(workflow_id)}
        self._post(service, CANCEL_PATH, body, CancelResponse, conflict=VisitPassed)

    def revoke(self, service: ServiceRecord, workflow_id: UUID) -> None:
        body = {"workflow_id": str(workflow_id)}
        self._post(service, REVOKE_PATH, body, RevokeResponse)

    def _post(
        self,
        service: ServiceRecord,
        path: str,
        body: dict,
        expected: type[BaseModel],
        *,
        conflict: type[Exception] = LinkError,
    ) -> None:
        credential = self._credentials.get(service.service_id)
        if not credential or not CREDENTIAL.fullmatch(credential):
            raise LinkError
        outgoing = urllib.request.Request(
            service.trusted_origin.rstrip("/") + path,
            data=json.dumps(body).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "Authorization": "Bearer " + credential,
            },
            method="POST",
        )
        try:
            with self._opener.open(outgoing, timeout=service.timeout_seconds) as reply:
                if reply.status != 200:
                    raise LinkError
                raw = reply.read(MAX_RESPONSE_BYTES + 1)
            if len(raw) > MAX_RESPONSE_BYTES:
                raise LinkError
            expected.model_validate_json(raw, strict=True)
        except urllib.error.HTTPError as error:
            raise (conflict if error.code == 409 else LinkError) from None
        except (OSError, urllib.error.URLError, ValidationError, ValueError):
            raise LinkError from None
