"""The only provider dependency of the agent core."""

from dataclasses import dataclass
from typing import Any, Protocol


class ProviderError(Exception):
    def __init__(self) -> None:
        super().__init__("Provider unavailable")


@dataclass(frozen=True)
class Decision:
    name: str | None = None
    arguments: Any = None
    message: str | None = None


class Provider(Protocol):
    def decide(
        self,
        system: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
    ) -> Decision: ...
