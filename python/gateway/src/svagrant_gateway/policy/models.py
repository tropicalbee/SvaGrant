"""Immutable reviewed policy configuration, containing claim names only."""

from datetime import timedelta
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

Name = Annotated[str, StringConstraints(strict=True, min_length=1, max_length=255)]
Identifier = Annotated[
    str, StringConstraints(strict=True, pattern=r"^[a-z][a-z0-9_-]{0,63}$")
]
Version = Annotated[
    str,
    StringConstraints(strict=True, pattern=r"^[0-9]+\.[0-9]+\.[0-9]+$", max_length=32),
]


# How long a visit can wait for people: the workflow itself, an invitation link and
# the hospital desk. Permissions, consents and approvals keep the policy's ttl_seconds.
LONG_WAIT = timedelta(hours=24)


class Configuration(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class CredentialRequirements(Configuration):
    required_claims: tuple[Identifier, ...] = Field(min_length=1)
    prohibited_claims: tuple[Identifier, ...] = ()

    @model_validator(mode="after")
    def disjoint_claims(self) -> "CredentialRequirements":
        if set(self.required_claims) & set(self.prohibited_claims):
            raise ValueError("Contradictory claim requirements")
        if len(set(self.required_claims)) != len(self.required_claims):
            raise ValueError("Duplicate required claim")
        return self


class Delegation(Configuration):
    max_executions: int = Field(strict=True, gt=0)
    requires_explicit_approval: Literal[True]
    requires_linked_appointment: bool = Field(default=False, strict=True)
    subject_role: Literal["workflow_owner", "invited_participant"]
    ttl_seconds: int = Field(strict=True, gt=0)


class Consent(Configuration):
    ttl_seconds: int = Field(strict=True, gt=0)


class Verification(Configuration):
    accepted_issuers: tuple[Name, ...] = Field(min_length=1)
    holder_binding_required: Literal[True]


class Policy(Configuration):
    policy_id: Identifier
    version: Version
    service_id: Identifier
    operation: Identifier
    purpose: Identifier
    credential_type: Name
    credential_requirements: CredentialRequirements
    delegation: Delegation
    consent: Consent
    verification: Verification
    alternatives: tuple[Identifier, ...] = ()


class Requirements(Configuration):
    service_id: str
    operation: str
    policy_version: str
    credential_type: str
    required_claims: tuple[str, ...]
    accepted_issuers: tuple[str, ...]
    holder_binding_required: bool


class Alternative(Configuration):
    method: str
