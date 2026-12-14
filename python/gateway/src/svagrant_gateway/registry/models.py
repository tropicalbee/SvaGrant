"""Reviewed configuration and an explicit, separate public service representation."""

import re
import unicodedata
from typing import Annotated, Literal, Self
from urllib.parse import urlsplit

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)

Bounded = Annotated[str, StringConstraints(strict=True, min_length=1, max_length=255)]
CALLBACK_MAX_LENGTH = 512
Callback = Annotated[
    str, StringConstraints(strict=True, min_length=1, max_length=CALLBACK_MAX_LENGTH)
]
DNS_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
TLD_LABEL = r"(?=[a-z0-9-]*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
DOMAIN = re.compile(rf"(?:{DNS_LABEL}\.)+{TLD_LABEL}")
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


def validate_organisation_name(value: str) -> str:
    # Cc (controls incl. C1), Cf (bidi overrides, zero-width), Zl and Zp could disguise
    # the name the holder reads on a consent screen.
    if value != value.strip() or any(
        unicodedata.category(ch) in {"Cc", "Cf", "Zl", "Zp"} for ch in value
    ):
        raise ValueError("Invalid organisation name")
    return value


def validate_domain(value: str) -> str:
    # fullmatch, so a trailing newline cannot slip through; ASCII labels only.
    if len(value) > 253 or not DOMAIN.fullmatch(value):
        raise ValueError("Invalid domain")
    return value


def validate_callback(value: str) -> str:
    if (
        len(value) > CALLBACK_MAX_LENGTH
        or any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)
        or "*" in value
        or "?" in value
        or "#" in value
    ):
        raise ValueError("Invalid callback")
    # Scheme, host, userinfo, port and the http dev exception are the endpoint rule.
    return validate_endpoint(value)


class PublicService(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    service_id: ServiceId
    display_name: Bounded
    organisation_name: Bounded
    domain: Bounded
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
    """One reviewed service. The OVSE-style fields only mirror the shape of UIDAI's
    verifier registration in a synthetic registry; nothing is registered with UIDAI.

    `certificate_fingerprint` is the SHA-256 of the DER-encoded SubjectPublicKeyInfo
    (a public-key pin that survives certificate renewal), as 64 lowercase hex digits.
    Nothing consumes it yet.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    service_id: ServiceId
    display_name: Bounded
    organisation_name: Bounded
    domain: Bounded
    certificate_fingerprint: Annotated[
        str, StringConstraints(strict=True, pattern=r"^[0-9a-f]{64}$")
    ]
    type: Code
    status: Code
    operations: tuple[Operation, ...] = Field(min_length=1)
    policy_version: Annotated[
        str, StringConstraints(strict=True, min_length=1, max_length=32)
    ]
    accepted_issuers: tuple[Bounded, ...] = Field(min_length=1)

    trusted_origin: Bounded
    private_input_url: Bounded | None = None
    verification_endpoint: Bounded
    execution_endpoint: Bounded
    status_endpoint: Bounded
    receipt_public_jwk: ReceiptPublicJwk
    credential_formats: tuple[Bounded, ...] = Field(min_length=1)
    allowed_callbacks: tuple[Callback, ...]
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
        if (
            parsed.path not in {"", "/"}
            or parsed.query
            or parsed.netloc != parsed.netloc.lower()
        ):
            raise ValueError("Invalid registry origin")
        return value

    @field_validator("organisation_name")
    @classmethod
    def organisation(cls, value: str) -> str:
        return validate_organisation_name(value)

    @field_validator("domain")
    @classmethod
    def dns_domain(cls, value: str) -> str:
        return validate_domain(value)

    @field_validator("allowed_callbacks")
    @classmethod
    def callbacks(cls, values: tuple[str, ...]) -> tuple[str, ...]:
        checked = tuple(validate_callback(value) for value in values)
        if len(set(checked)) != len(checked):
            raise ValueError("Duplicate callback")
        return checked

    @model_validator(mode="after")
    def origin_inside_domain(self) -> Self:
        host = urlsplit(self.trusted_origin).hostname or ""
        if host != self.domain and not host.endswith("." + self.domain):
            raise ValueError("Origin outside registered domain")
        if self.private_input_url is not None:
            value = self.private_input_url
            parsed = urlsplit(value)
            origin = urlsplit(self.trusted_origin)
            local = parsed.hostname in {"localhost", "127.0.0.1", "::1"} or bool(
                parsed.hostname and parsed.hostname.endswith(".localhost")
            )
            if (
                not parsed.hostname
                or not (parsed.scheme == "https" or (parsed.scheme == "http" and local))
                or parsed.username
                or parsed.password
                or "?" in value
                or "#" in value
                or any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in value)
                or (
                    parsed.scheme,
                    parsed.hostname,
                    parsed.port or (443 if parsed.scheme == "https" else 80),
                )
                != (
                    origin.scheme,
                    origin.hostname,
                    origin.port or (443 if origin.scheme == "https" else 80),
                )
            ):
                raise ValueError("Invalid private input URL")
        return self
