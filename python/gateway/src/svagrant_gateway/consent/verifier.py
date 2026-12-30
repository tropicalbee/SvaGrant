"""Verifier challenge client; the nonce goes to the wallet service only."""

import json
import re
import urllib.error
import urllib.request
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Protocol
from urllib.parse import parse_qs, urlsplit
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from svagrant_gateway.registry.models import ServiceRecord

MAX_RESPONSE_BYTES = 16384
CREDENTIAL = re.compile(r"^sgg_[A-Za-z0-9_-]{43}$")
STATE = re.compile(r"[A-Za-z0-9_-]{32,128}")
# A desk ticket or a pass code: four characters a person can read aloud.
SHORT_CODE = r"^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$"
LOCAL_SUFFIXES = (".localhost", ".test")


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
    # The consent's end; the verifier's challenge must not outlive it.
    expires_at: datetime
    verification_method: str = "sd_jwt_demo"
    cross_device: bool = False


@dataclass(frozen=True)
class Challenge:
    nonce: str
    audience: str
    expires_at: datetime
    # Set only for a cross-device request; for the wallet service, nobody else.
    request_uri: str | None = None
    openid4vp_uri: str | None = None
    state: str | None = None
    # Set only for a desk registration; for the citizen, never the agent.
    ticket: str | None = None


class VerifierClient(Protocol):
    def create_challenge(
        self, service: ServiceRecord, request: ChallengeRequest
    ) -> Challenge: ...


class ChallengeResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    nonce: str = Field(min_length=16, max_length=256, pattern=r"^[A-Za-z0-9_-]+$")
    audience: str = Field(min_length=1, max_length=255)
    expires_at: datetime
    request_uri: str | None = Field(default=None, min_length=1, max_length=512)
    openid4vp_uri: str | None = Field(default=None, min_length=1, max_length=2048)
    state: str | None = Field(default=None, min_length=1, max_length=128)
    ticket: str | None = Field(default=None, pattern=SHORT_CODE)


def check_cross_device(
    service: ServiceRecord, request: ChallengeRequest, challenge: Challenge
) -> None:
    """Trust the hospital's request reference only when it was asked for and is local.

    Raises VerifierError, so the caller reports the same fault as any bad challenge.
    """
    fields = (challenge.request_uri, challenge.openid4vp_uri, challenge.state)
    if not request.cross_device:
        if any(item is not None for item in fields):
            raise VerifierError
        return
    request_uri, openid4vp_uri, state = fields
    if request_uri is None or openid4vp_uri is None or state is None:
        raise VerifierError
    if len(request_uri) > 512 or not STATE.fullmatch(state):
        raise VerifierError
    try:
        target = urlsplit(request_uri)
        expected = urlsplit(service.verification_endpoint)
        host = target.hostname
        link = urlsplit(openid4vp_uri)
        query = parse_qs(link.query, keep_blank_values=True, strict_parsing=True)
    except ValueError:
        raise VerifierError from None
    local = host is not None and host.endswith(LOCAL_SUFFIXES)
    if not (target.scheme == "https" or (target.scheme == "http" and local)):
        raise VerifierError
    if (
        host is None
        or "@" in target.netloc
        or target.fragment
        or "#" in request_uri
        or (target.scheme, target.netloc.lower())
        != (expected.scheme, expected.netloc.lower())
    ):
        raise VerifierError
    if (
        link.scheme != "openid4vp"
        or link.netloc
        or not openid4vp_uri.startswith("openid4vp://?")
        or query.get("request_uri") != [request_uri]
    ):
        raise VerifierError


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
            "expires_at": request.expires_at.astimezone(UTC).isoformat(),
        }
        if request.verification_method != "sd_jwt_demo":
            # Absent means the credential method, so older verifiers keep working.
            body["verification_method"] = request.verification_method
        if request.cross_device:
            body["cross_device"] = True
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
        challenge = Challenge(
            parsed.nonce,
            parsed.audience,
            parsed.expires_at,
            parsed.request_uri,
            parsed.openid4vp_uri,
            parsed.state,
            parsed.ticket,
        )
        check_cross_device(service, request, challenge)
        if parsed.ticket and request.verification_method != "assisted_manual":
            raise VerifierError
        return challenge
