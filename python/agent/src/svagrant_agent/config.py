"""Reviewed catalog defaults with environment overrides and strict validation."""

import math
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from urllib.parse import urlsplit

from .catalog import CATALOG


class ConfigurationError(ValueError):
    def __init__(self) -> None:
        super().__init__("Invalid agent configuration")


def number(value: str, *, positive: bool = False) -> float:
    try:
        parsed = float(value)
        if not math.isfinite(parsed) or parsed < 0 or (positive and parsed == 0):
            raise ValueError
        return parsed
    except (ValueError, TypeError):
        raise ConfigurationError() from None


def provider_url(value: str) -> tuple[str, bool]:
    try:
        url = urlsplit(value)
        local = url.hostname in {"localhost", "127.0.0.1", "::1"}
        if (
            not url.hostname
            or url.username
            or url.password
            or url.query
            or url.fragment
            or not (url.scheme == "https" or (url.scheme == "http" and local))
        ):
            raise ValueError
        _ = url.port
        return value.rstrip("/"), local
    except ValueError:
        raise ConfigurationError() from None


@dataclass(frozen=True)
class ModelConfig:
    base_url: str
    model: str
    key: str = field(repr=False)
    minimum_interval: float = 0
    timeout: float = 60


@dataclass(frozen=True)
class ProviderConfig:
    models: tuple[ModelConfig, ...]
    max_wait: float


def load_providers(env: Mapping[str, str]) -> ProviderConfig:
    models = []
    preferred = env.get("LLM_PREFERRED", "").strip()
    legacy = env.get("LLM_PROVIDERS", "").strip()
    legacy_names = [item.strip() for item in legacy.split(",")] if legacy else []
    if len(set(legacy_names)) != len(legacy_names):
        raise ConfigurationError()
    # Explicit legacy order remains usable; preference selects catalog fallback order.
    names = list(
        dict.fromkeys(
            [preferred, *CATALOG, *legacy_names]
            if preferred
            else [*legacy_names, *CATALOG]
        )
    )
    for name in names:
        if not re.fullmatch(r"[a-z][a-z0-9_-]{0,31}", name):
            raise ConfigurationError()
        prefix = "LLM_" + name.upper().replace("-", "_")
        base = env.get(prefix + "_BASE_URL", "").strip()
        model = env.get(prefix + "_MODEL", "").strip()
        key = env.get(prefix + "_API_KEY", "").strip()
        defaults = CATALOG.get(name)
        if defaults is not None:
            base = base or defaults.base_url
            model = model or defaults.model or ""
        elif not base or not model:
            raise ConfigurationError()
        base, local = provider_url(base)
        if not model or (not key and not local):
            if name == preferred:
                raise ConfigurationError()
            continue
        if len(model) > 255 or any(ord(char) < 32 for char in model + key):
            raise ConfigurationError()
        models.append(
            ModelConfig(
                base,
                model,
                key,
                number(env.get(prefix + "_MIN_INTERVAL_SECONDS", "0")),
                number(env.get(prefix + "_TIMEOUT_SECONDS", "60"), positive=True),
            )
        )
    if not models:
        raise ConfigurationError()
    return ProviderConfig(tuple(models), number(env.get("LLM_MAX_WAIT_SECONDS", "20")))
