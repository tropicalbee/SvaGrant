"""Reviewed configuration and an explicit, separate public service representation."""

from typing import Annotated, Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

Bounded = Annotated[str, StringConstraints(strict=True, min_length=1, max_length=255)]
ServiceId = Annotated[
    str, StringConstraints(strict=True, pattern=r"^[a-z][a-z0-9-]{0,63}$")
]
Operation = Annotated[
    str, StringConstraints(strict=True, pattern=r"^[a-z][a-z0-9_]{0,63}$")
]
Code = Annotated[str, StringConstraints(strict=True, pattern=r"^[A-Z][A-Z0-9_]{0,31}$")]
Coordinate = Annotated[
    str, StringConstraints(strict=True, pattern=r"^[A-Za-z0-9_-]{43}$")
]


def validate_endpoint(value: str) -> str:
    parsed = urlsplit(value)
    host = parsed.hostname
    if (
        not host
        or parsed.username
        or parsed.password
        or parsed.fragment
        or parsed.scheme not in {"http", "https"}
        or (parsed.scheme == "http" and not host.endswith((".localhost", ".test")))
    ):
        raise ValueError("Invalid registry endpoint")
    # Access also checks malformed/out-of-range ports, without echoing their values.
    _ = parsed.port
    return value


class PublicService(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    service_id: ServiceId
    display_name: Bounded
    type: Code
    status: Code
    operations: tuple[Operation, ...] = Field(min_length=1)
    policy_version: Annotated[
        str, StringConstraints(strict=True, min_length=1, max_length=32)
    ]
    accepted_issuers: tuple[Bounded, ...] = Field(min_length=1)


class ReceiptPublicJwk(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    kty: Literal["EC"]
    crv: Literal["P-256"]
    x: Coordinate
    y: Coordinate
    kid: Bounded | None = None
    alg: Literal["ES256"] = "ES256"
    use: Literal["sig"] = "sig"


class ServiceRecord(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    service_id: ServiceId
    display_name: Bounded
    type: Code
    status: Code
    operations: tuple[Operation, ...] = Field(min_length=1)
    policy_version: Annotated[
        str, StringConstraints(strict=True, min_length=1, max_length=32)
    ]
    accepted_issuers: tuple[Bounded, ...] = Field(min_length=1)

    trusted_origin: Bounded
    verification_endpoint: Bounded
    execution_endpoint: Bounded
    status_endpoint: Bounded
    receipt_public_jwk: ReceiptPublicJwk
    credential_formats: tuple[Bounded, ...] = Field(min_length=1)
    allowed_callbacks: tuple[Bounded, ...]
    timeout_seconds: int = Field(strict=True, gt=0)
    service_auth_env: Annotated[
        str, StringConstraints(strict=True, pattern=r"^[A-Z][A-Z0-9_]{0,127}$")
    ]
    gateway_auth_env: Annotated[
        str, StringConstraints(strict=True, pattern=r"^[A-Z][A-Z0-9_]{0,127}$")
    ]

    @field_validator(
        "trusted_origin",
        "verification_endpoint",
        "execution_endpoint",
        "status_endpoint",
    )
    @classmethod
    def endpoints(cls, value: str) -> str:
        return validate_endpoint(value)

    @field_validator("trusted_origin")
    @classmethod
    def origin_only(cls, value: str) -> str:
        parsed = urlsplit(value)
        if parsed.path not in {"", "/"} or parsed.query:
            raise ValueError("Invalid registry origin")
        return value

    @field_validator("allowed_callbacks")
    @classmethod
    def callbacks(cls, values: tuple[str, ...]) -> tuple[str, ...]:
        return tuple(validate_endpoint(value) for value in values)
