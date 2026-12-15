"""Startup-only reviewed service configuration; private access stays in the gateway."""

from collections.abc import Mapping
from pathlib import Path
from types import MappingProxyType

import yaml
from pydantic import ValidationError

from .models import PublicService, ServiceRecord
from .safe_yaml import load_yaml


class RegistryError(ValueError):
    def __init__(self, filename: str, *, duplicate: bool = False) -> None:
        reason = "Duplicate registry service" if duplicate else "Invalid registry file"
        super().__init__(f"{reason}: {filename}")


class Registry:
    def __init__(self, records: Mapping[str, ServiceRecord]) -> None:
        self._records = MappingProxyType(dict(records))

    def private(self, service_id: str) -> ServiceRecord:
        try:
            return self._records[service_id]
        except KeyError:
            raise KeyError("Service not registered") from None

    def public(self, service_id: str) -> PublicService:
        value = self.private(service_id)
        return PublicService(
            service_id=value.service_id,
            display_name=value.display_name,
            organisation_name=value.organisation_name,
            domain=value.domain,
            type=value.type,
            status=value.status,
            operations=value.operations,
            policy_version=value.policy_version,
            accepted_issuers=value.accepted_issuers,
        )

    def callback_allowed(self, service_id: str, url: str) -> bool:
        """Exact string match against the reviewed list; no normalisation at all."""
        # Reserved for a future callback route; currently unused.
        allowed = self.private(service_id).allowed_callbacks
        return isinstance(url, str) and any(url == entry for entry in allowed)

    def public_list(self) -> tuple[PublicService, ...]:
        return tuple(self.public(key) for key in sorted(self._records))


def load_registry(directory: Path) -> Registry:
    try:
        if not directory.is_dir():
            raise OSError
        files = sorted(directory.glob("*.yaml"))
    except OSError:
        raise RegistryError(directory.name) from None
    parsed = []
    for path in files:
        try:
            value = ServiceRecord.model_validate(
                load_yaml(path.read_text(encoding="utf-8"))
            )
        except (
            OSError,
            UnicodeError,
            yaml.YAMLError,
            ValidationError,
            ValueError,
            TypeError,
        ):
            raise RegistryError(path.name) from None
        parsed.append((path, value))
    records: dict[str, ServiceRecord] = {}
    for path, value in parsed:
        if value.service_id in records:
            raise RegistryError(path.name, duplicate=True)
        records[value.service_id] = value
    for path, value in parsed:
        if path.stem != value.service_id:
            raise RegistryError(path.name)
    return Registry(records)
