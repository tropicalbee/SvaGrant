"""Consent request and response shapes. Claims are never accepted from a caller."""

from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    SerializerFunctionWrapHandler,
    StrictBool,
    StringConstraints,
    model_serializer,
)

from svagrant_gateway.delegation.schemas import Name
from svagrant_gateway.receipts import METHOD_ASSURANCE

from .records import ConsentRecord

ClaimName = Annotated[
    str, StringConstraints(strict=True, pattern=r"^[a-z][a-z0-9_-]{0,63}$")
]


class ConsentRequestBody(BaseModel):
    """Workflow and operation only; claims, purpose and verifier come from policy."""

    model_config = ConfigDict(extra="forbid")
    workflow_id: UUID
    operation: Name


class DecisionBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    wallet_account_ref: UUID
    wallet_event_ref: UUID
    decision: Literal["APPROVED", "REJECTED"]
    approved_claims: list[ClaimName] = Field(default_factory=list, max_length=32)
    # Only the wallet service's decision route reads this body.
    cross_device: StrictBool = False


class ReissueBody(BaseModel):
    """Re-sends the challenge of an approval whose response was lost."""

    model_config = ConfigDict(extra="forbid")
    wallet_account_ref: UUID
    cross_device: StrictBool = False


class MethodBody(BaseModel):
    """The citizen's choice among the policy's listed alternatives."""

    model_config = ConfigDict(extra="forbid")
    method: Annotated[
        str, StringConstraints(strict=True, pattern=r"^[a-z][a-z0-9_]{0,63}$")
    ]


class AgentConsentView(BaseModel):
    """Agent view: no challenge capability, nonce or claim values."""

    request_id: UUID
    workflow_id: UUID
    service_id: str
    purpose: str
    requested_claims: list[str]
    policy_version: str
    status: str
    expires_at: datetime
    verification_method: str
    assurance_level: str


class ConsentView(AgentConsentView):
    """Citizen view retains the wallet's challenge reference."""

    verifier_challenge_ref: UUID


class CitizenConsentView(ConsentView):
    """The citizen's own read: the number to say at the hospital desk."""

    desk_ticket: str | None = None


class WalletConsentView(ConsentView):
    """Wallet service view; the nonce is only in the approval response."""

    audience: str


class DecisionResult(BaseModel):
    request_id: UUID
    status: str
    challenge_ref: UUID | None = None
    nonce: str | None = None
    audience: str | None = None
    expires_at: datetime | None = None
    # Present only for an approved cross-device decision; wallet service only.
    request_uri: str | None = None
    openid4vp_uri: str | None = None
    state: str | None = None

    @model_serializer(mode="wrap")
    def _omit_unset_request(self, handler: SerializerFunctionWrapHandler) -> dict:
        data = handler(self)
        for name in ("request_uri", "openid4vp_uri", "state"):
            if data.get(name) is None:
                data.pop(name, None)
        return data


def consent_fields(
    consent: ConsentRecord, status: str, method: str = "sd_jwt_demo"
) -> dict[str, object]:
    return {
        "verification_method": method,
        "assurance_level": METHOD_ASSURANCE[method],
        "request_id": consent.id,
        "workflow_id": consent.workflow_id,
        "service_id": consent.service_id,
        "purpose": consent.purpose,
        "requested_claims": list(consent.claims),
        "policy_version": consent.policy_version,
        "verifier_challenge_ref": consent.verifier_challenge_ref,
        "status": status,
        "expires_at": consent.expires_at,
    }
