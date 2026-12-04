"""Startup-only policy loading; every active registry operation needs a policy."""

from collections.abc import Mapping
from pathlib import Path
from types import MappingProxyType

import yaml
from pydantic import ValidationError

from svagrant_gateway.registry import Registry
from svagrant_gateway.registry.safe_yaml import load_yaml

from .models import Policy

PolicyKey = tuple[str, str, str]


class PolicyError(ValueError):
    def __init__(self, filename: str) -> None:
        super().__init__(f"Invalid policy configuration: {filename}")


def load_policies(directory: Path, registry: Registry) -> Mapping[PolicyKey, Policy]:
    try:
        if not directory.is_dir():
            raise OSError
        files = sorted(directory.rglob("*.yaml"))
    except OSError:
        raise PolicyError(directory.name) from None
    policies: dict[PolicyKey, Policy] = {}
    for path in files:
        try:
            policy = Policy.model_validate(load_yaml(path.read_text(encoding="utf-8")))
            service = registry.public(policy.service_id)
            key = (policy.service_id, policy.operation, policy.version)
            expected = (
                Path(policy.service_id) / policy.operation / f"{policy.version}.yaml"
            )
            if (
                path.relative_to(directory) != expected
                or policy.operation not in service.operations
            ):
                raise ValueError
            if key in policies:
                raise ValueError
            policies[key] = policy
        except (
            OSError,
            UnicodeError,
            yaml.YAMLError,
            ValidationError,
            ValueError,
            TypeError,
            KeyError,
        ):
            raise PolicyError(path.name) from None
    for service in registry.public_list():
        for operation in service.operations:
            if (service.service_id, operation, service.policy_version) not in policies:
                raise PolicyError(
                    f"{service.service_id}/{operation}/{service.policy_version}.yaml"
                )
    return MappingProxyType(policies)
