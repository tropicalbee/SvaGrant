"""Strict ADR-021 service receipt verification."""

from datetime import datetime
from typing import Literal
from uuid import UUID

import jwt
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from svagrant_gateway.registry import Registry
from svagrant_gateway.registry.errors import ApiError


class VerifiedReceipt(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    iss: str = Field(min_length=1, max_length=64)
    aud: str = Field(min_length=1, max_length=255)
    jti: UUID
    iat: int = Field(strict=True)
    exp: int = Field(strict=True)
    workflow_id: UUID
    consent_request_id: UUID
    verification_request_id: UUID
    challenge_ref: UUID
    operation: str = Field(min_length=1, max_length=64)
    service_subject_ref: UUID
    policy_version: str = Field(min_length=1, max_length=32)
    verification_method: Literal["sd_jwt_demo", "assisted_manual"]
    assurance_level: Literal["credential_demo", "assisted_unverified"]
    result: Literal["VERIFIED", "REJECTED"]


# One fixed pair per method; the two methods never share an assurance level.
METHOD_ASSURANCE = {
    "sd_jwt_demo": "credential_demo",
    "assisted_manual": "assisted_unverified",
}
# Policy alternative names map to receipt methods in this one table.
ALTERNATIVE_METHODS = {"assisted_manual_registration": "assisted_manual"}


def verify(
    token: str, authenticated_service: str, registry: Registry, now: datetime
) -> VerifiedReceipt:
    try:
        service = registry.private(authenticated_service)
        header = jwt.get_unverified_header(token)
        if header.get("typ") != "svagrant-receipt+jwt":
            raise ValueError
        key = jwt.PyJWK.from_dict(dict(service.receipt_public_jwk)).key
        claims = jwt.decode(
            token,
            key,
            algorithms=["ES256"],
            leeway=5,
            options={
                "require": list(VerifiedReceipt.model_fields),
                "verify_aud": False,
                "verify_iss": False,
                "verify_exp": False,
                "verify_iat": False,
            },
        )
        receipt = VerifiedReceipt.model_validate(claims)
        timestamp = now.timestamp()
        if not (
            0 < receipt.exp - receipt.iat <= 300
            and receipt.iat <= timestamp + 5
            and receipt.exp > timestamp - 5
        ):
            raise ValueError
    except (jwt.PyJWTError, ValueError, TypeError, KeyError, ValidationError):
        raise ApiError("INVALID_SIGNATURE") from None
    if receipt.iss != authenticated_service or receipt.aud != "svagrant-gateway":
        raise ApiError("VERIFIER_MISMATCH")
    return receipt
