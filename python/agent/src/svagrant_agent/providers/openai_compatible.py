"""Bounded OpenAI-compatible completions with ordered provider fallback."""

import json
import time
from collections.abc import Callable
from typing import Any

import httpx

from svagrant_agent.config import ProviderConfig, number
from svagrant_agent.provider import Decision, ProviderError


class OpenAICompatible:
    def __init__(
        self,
        config: ProviderConfig,
        *,
        transport: httpx.BaseTransport | None = None,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.config = config
        self.clock, self.sleep = clock, sleep
        self.last_request: dict[int, float] = {}
        self.client = httpx.Client(
            transport=transport, follow_redirects=False, trust_env=False
        )

    def close(self) -> None:
        self.client.close()

    def _clean(self, value: Any) -> Any:
        if isinstance(value, str):
            for config in self.config.models:
                if config.key:
                    value = value.replace(config.key, "[redacted]")
            return value
        if isinstance(value, list):
            return [self._clean(item) for item in value]
        if isinstance(value, dict):
            return {key: self._clean(item) for key, item in value.items()}
        return value

    def _decision(self, body: Any) -> Decision:
        try:
            choice = body["choices"][0]
            if choice["finish_reason"] not in {"stop", "tool_calls"}:
                raise ValueError
            message = choice["message"]
            if not isinstance(message, dict):
                raise ValueError
            if message.get("refusal"):
                raise ValueError
            calls = message.get("tool_calls")
            if calls:
                first = calls[0]["function"]
                name, arguments = first["name"], first["arguments"]
                if not isinstance(name, str) or not isinstance(arguments, str):
                    raise ValueError
                try:
                    parsed = json.loads(arguments)
                except ValueError:
                    parsed = None
                return Decision(name=self._clean(name), arguments=self._clean(parsed))
            content = message.get("content")
            if not isinstance(content, str):
                raise ValueError
            return Decision(message=self._clean(content))
        except (KeyError, IndexError, TypeError, ValueError):
            raise ProviderError() from None

    def decide(
        self,
        system: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
    ) -> Decision:
        body = {
            "model": "",
            "messages": [{"role": "system", "content": system}, *messages],
            "tools": tools,
            "tool_choice": "auto",
            "max_tokens": 16000,
        }
        for index, config in enumerate(self.config.models):
            body["model"] = config.model
            for attempt in range(2):
                gap = self.last_request.get(index, -float("inf"))
                remaining = gap + config.minimum_interval - self.clock()
                if remaining > 0:
                    self.sleep(remaining)
                self.last_request[index] = self.clock()
                try:
                    response = self.client.post(
                        config.base_url + "/chat/completions",
                        headers={"Authorization": "Bearer " + config.key}
                        if config.key
                        else {},
                        json=body,
                        timeout=config.timeout,
                    )
                except httpx.TransportError:
                    break
                if response.status_code == 429:
                    try:
                        wait = number(response.headers.get("Retry-After", ""))
                    except ValueError:
                        break
                    if attempt == 0 and wait <= self.config.max_wait:
                        self.sleep(wait)
                        continue
                    break
                if response.status_code in {404, 410} or response.status_code >= 500:
                    break
                if response.status_code != 200:
                    raise ProviderError()
                try:
                    return self._decision(response.json())
                except ValueError:
                    raise ProviderError() from None
        raise ProviderError()
