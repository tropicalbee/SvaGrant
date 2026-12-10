"""Verifier challenge client; the nonce goes to the wallet service only."""

import json
import re
import urllib.error
import urllib.request
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Protocol
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from svagrant_gateway.registry.models import ServiceRecord

MAX_RESPONSE_BYTES = 16384
CREDENTIAL = re.compile(r"^sgg_[A-Za-z0-9_-]{43}$")


class VerifierError(Exception):
    """Fixed text only; no endpoint, credential or response content."""

    def __init__(self) -> None:
        super().__init__("Verifier challenge failed")


@dataclass(frozen=True)
class ChallengeRequest:
    challenge_ref: UUID
    consent_request_id: UUID
    verification_request_id: UUID
    workflow_id: UUID
    operation: str
    policy_version: str
    required_claims: tuple[str, ...]
    verification_method: str = "sd_jwt_demo"


@dataclass(frozen=True)
class Challenge:
    nonce: str
    audience: str
    expires_at: datetime


class VerifierClient(Protocol):
    def create_challenge(
        self, service: ServiceRecord, request: ChallengeRequest
    ) -> Challenge: ...


class ChallengeResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    nonce: str = Field(min_length=16, max_length=256, pattern=r"^[A-Za-z0-9_-]+$")
    audience: str = Field(min_length=1, max_length=255)
    expires_at: datetime


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args: object, **_kwargs: object) -> None:
        return None


class HttpVerifierClient:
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

    def create_challenge(
        self, service: ServiceRecord, request: ChallengeRequest
    ) -> Challenge:
        credential = self._credentials.get(service.service_id)
        if not credential or not CREDENTIAL.fullmatch(credential):
            raise VerifierError
        body: dict[str, object] = {
            "challenge_ref": str(request.challenge_ref),
            "consent_request_id": str(request.consent_request_id),
            "verification_request_id": str(request.verification_request_id),
            "workflow_id": str(request.workflow_id),
            "operation": request.operation,
            "policy_version": request.policy_version,
            "required_claims": list(request.required_claims),
        }
        if request.verification_method != "sd_jwt_demo":
            # Absent means the credential method, so older verifiers keep working.
            body["verification_method"] = request.verification_method
        outgoing = urllib.request.Request(
            service.verification_endpoint,
            data=json.dumps(body).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "Authorization": "Bearer " + credential,
            },
            method="POST",
        )
        try:
            with self._opener.open(outgoing, timeout=service.timeout_seconds) as reply:
                raw = reply.read(MAX_RESPONSE_BYTES + 1)
            if len(raw) > MAX_RESPONSE_BYTES:
                raise VerifierError
            parsed = ChallengeResponse.model_validate_json(raw, strict=True)
        except (OSError, urllib.error.URLError, ValidationError, ValueError):
            raise VerifierError from None
        if parsed.expires_at.utcoffset() is None:
            raise VerifierError
        return Challenge(parsed.nonce, parsed.audience, parsed.expires_at)
