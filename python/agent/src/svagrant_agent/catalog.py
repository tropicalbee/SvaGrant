"""Reviewed provider defaults; credentials always come from the host environment."""

from dataclasses import dataclass
from types import MappingProxyType


@dataclass(frozen=True)
class ProviderDefaults:
    base_url: str
    model: str | None


CATALOG = MappingProxyType(
    {
        "nvidia": ProviderDefaults(
            "https://integrate.api.nvidia.com/v1", "nvidia/nemotron-3-ultra-550b-a55b"
        ),
        "groq": ProviderDefaults(
            "https://api.groq.com/openai/v1", "openai/gpt-oss-120b"
        ),
        "gemini": ProviderDefaults(
            "https://generativelanguage.googleapis.com/v1beta/openai",
            "gemini-3.8-flash",
        ),
        "openrouter": ProviderDefaults(
            "https://openrouter.ai/api/v1", "google/gemma-4-31b-it:free"
        ),
        "local": ProviderDefaults("http://127.0.0.1:11434/v1", None),
    }
)
