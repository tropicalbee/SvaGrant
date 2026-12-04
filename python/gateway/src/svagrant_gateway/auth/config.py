"""Startup-only auth configuration; tokens never occur in reviewed files."""

import json
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from types import MappingProxyType
from typing import Any
from uuid import UUID

import jwt
from pydantic import BaseModel, ConfigDict, Field

from svagrant_gateway.registry import Registry
from svagrant_gateway.registry.models import ReceiptPublicJwk
from svagrant_gateway.registry.safe_yaml import load_yaml

HASH = re.compile(r"^[0-9a-f]{64}$")


class AuthConfigurationError(ValueError):
    def __init__(self) -> None:
        super().__init__("Invalid authentication configuration")


class AgentRecord(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    principal_ref: UUID
    credential_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")


@dataclass(frozen=True)
class AuthConfig:
    wallet_public_jwk: dict[str, Any]
    wallet_service_sha256: str
    agents: tuple[AgentRecord, ...]
    services: dict[str, str]
    wallet_key: Any = field(init=False, repr=False)

    def __post_init__(self) -> None:
        try:
            jwk = ReceiptPublicJwk.model_validate(self.wallet_public_jwk)
            key = jwt.PyJWK.from_dict(
                jwk.model_dump(exclude_none=True), algorithm="ES256"
            ).key
            hashes = [
                self.wallet_service_sha256,
                *(agent.credential_sha256 for agent in self.agents),
                *self.services.values(),
            ]
            if not all(HASH.fullmatch(value) for value in hashes):
                raise ValueError
            if len({agent.principal_ref for agent in self.agents}) != len(
                self.agents
            ) or len(set(hashes)) != len(hashes):
                raise ValueError
        except Exception:
            raise AuthConfigurationError() from None
        object.__setattr__(self, "wallet_key", key)
        object.__setattr__(
            self,
            "wallet_public_jwk",
            MappingProxyType(jwk.model_dump(exclude_none=True)),
        )
        object.__setattr__(self, "services", MappingProxyType(dict(self.services)))


def load_auth_config(root: Path, registry: Registry) -> AuthConfig:
    try:
        directory = Path(os.environ.get("SVAGRANT_AGENTS_DIR") or "registry/agents")
        if not directory.is_absolute():
            directory = root / directory
        if not directory.is_dir():
            raise ValueError
        agents = tuple(
            AgentRecord.model_validate(load_yaml(path.read_text(encoding="utf-8")))
            for path in sorted(directory.glob("*.yaml"))
        )
        services = {
            service.service_id: os.environ[
                registry.private(service.service_id).service_auth_env
            ]
            for service in registry.public_list()
        }
        return AuthConfig(
            json.loads(os.environ["SVAGRANT_WALLET_AUTH_PUBLIC_JWK"]),
            os.environ["SVAGRANT_WALLET_SERVICE_TOKEN_SHA256"],
            agents,
            services,
        )
    except Exception:
        raise AuthConfigurationError() from None
