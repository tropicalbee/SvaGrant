"""AGENT-07 provider rate limits/fallback and PRIV-01 secret containment."""

import json
import operator
from dataclasses import FrozenInstanceError
from pathlib import Path
from typing import Any

import httpx
import pytest
from conftest import Clock

from svagrant_agent.catalog import CATALOG
from svagrant_agent.config import ConfigurationError, load_providers
from svagrant_agent.provider import ProviderError
from svagrant_agent.providers.openai_compatible import OpenAICompatible
from svagrant_agent.runner import Agent, Transcript
from svagrant_agent.tools import Gateway, tool_schemas


def env(**overrides: str) -> dict[str, str]:
    return {
        "LLM_PROVIDERS": "first,second",
        "LLM_FIRST_BASE_URL": "https://first.test/v1",
        "LLM_FIRST_API_KEY": "TEST_PRIVATE_KEY_FIRST",
        "LLM_FIRST_MODEL": "configured-model",
        "LLM_SECOND_BASE_URL": "https://second.test/v1",
        "LLM_SECOND_API_KEY": "TEST_PRIVATE_KEY_SECOND",
        "LLM_SECOND_MODEL": "other-model",
        **overrides,
    }


def completion(
    *,
    calls: list[dict[str, Any]] | None = None,
    finish: str = "stop",
    content: str = "Complete",
) -> dict[str, Any]:
    return {
        "choices": [
            {
                "finish_reason": finish,
                "message": {
                    "content": content,
                    **({"tool_calls": calls} if calls is not None else {}),
                },
            }
        ]
    }


def tool(name: str, arguments: str = "{}") -> dict[str, Any]:
    return {
        "id": "ignored",
        "type": "function",
        "function": {"name": name, "arguments": arguments},
    }


def test_AGENT_07_first_provider_strict_tools_and_first_call_only() -> None:
    requests = []

    def handle(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(
            200,
            json=completion(
                calls=[tool("get_workflow"), tool("execute_operation")],
                finish="tool_calls",
            ),
        )

    provider = OpenAICompatible(
        load_providers(env()), transport=httpx.MockTransport(handle)
    )
    try:
        decision = provider.decide("system", [], tool_schemas())
        assert decision.name == "get_workflow"
        assert len(requests) == 1
        request = requests[0]
        payload = json.loads(request.content)
        assert request.url == "https://first.test/v1/chat/completions"
        assert request.headers["authorization"] == "Bearer TEST_PRIVATE_KEY_FIRST"
        assert "TEST_PRIVATE_KEY" not in request.content.decode()
        assert payload["tool_choice"] == "auto"
        assert "thinking" not in payload and "temperature" not in payload
        for item in payload["tools"]:
            assert item["function"]["strict"] is True
            assert item["function"]["parameters"]["additionalProperties"] is False
    finally:
        provider.close()


def test_PRIV_01_provider_redirect_never_reaches_another_origin() -> None:
    requests = []

    def handle(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if request.url.host == "first.test":
            return httpx.Response(
                302, headers={"Location": "https://untrusted.test/chat/completions"}
            )
        return httpx.Response(200, json=completion())

    provider = OpenAICompatible(
        load_providers(env()), transport=httpx.MockTransport(handle)
    )
    try:
        with pytest.raises(ProviderError):
            provider.decide("system", [], [])
        assert len(requests) == 1
        assert requests[0].url.host == "first.test"
    finally:
        provider.close()


@pytest.mark.parametrize("failure", ["429-long", "503", "timeout", "transport"])
def test_AGENT_07_fallback_is_ordered(failure: str) -> None:
    hosts = []
    clock = Clock()

    def handle(request: httpx.Request) -> httpx.Response:
        hosts.append(request.url.host)
        if request.url.host == "first.test":
            if failure == "timeout":
                raise httpx.ReadTimeout("TEST_PRIVATE_KEY_FIRST")
            if failure == "transport":
                raise httpx.ConnectError("TEST_PRIVATE_KEY_FIRST")
            return httpx.Response(
                429 if failure == "429-long" else 503, headers={"Retry-After": "21"}
            )
        return httpx.Response(200, json=completion())

    provider = OpenAICompatible(
        load_providers(env()),
        transport=httpx.MockTransport(handle),
        clock=clock.now,
        sleep=clock.sleep,
    )
    try:
        assert provider.decide("system", [], []).message == "Complete"
        assert hosts == ["first.test", "second.test"]
        assert clock.waits == []
    finally:
        provider.close()


def test_AGENT_07_retry_after_and_minimum_interval_use_fake_clock() -> None:
    clock = Clock()
    requests = []

    def handle(request: httpx.Request) -> httpx.Response:
        requests.append(clock.now())
        return (
            httpx.Response(429, headers={"Retry-After": "2"})
            if len(requests) == 1
            else httpx.Response(200, json=completion())
        )

    provider = OpenAICompatible(
        load_providers(env(LLM_FIRST_MIN_INTERVAL_SECONDS="3")),
        transport=httpx.MockTransport(handle),
        clock=clock.now,
        sleep=clock.sleep,
    )
    try:
        provider.decide("system", [], [])
        provider.decide("system", [], [])
        assert requests == [0, 3, 6]
        assert clock.waits == [2, 1, 3]
    finally:
        provider.close()


@pytest.mark.parametrize("status", [404, 410])
def test_PROV_01_AGENT_07_retired_model_falls_back_once(status: int) -> None:
    hosts = []
    clock = Clock()

    def handle(request: httpx.Request) -> httpx.Response:
        hosts.append(request.url.host)
        if request.url.host == "first.test":
            return httpx.Response(status, json=completion(content="First provider"))
        return httpx.Response(200, json=completion(content="Second provider"))

    provider = OpenAICompatible(
        load_providers(env()),
        transport=httpx.MockTransport(handle),
        clock=clock.now,
        sleep=clock.sleep,
    )
    try:
        assert provider.decide("system", [], []).message == "Second provider"
        assert hosts == ["first.test", "second.test"]
        assert clock.waits == []
    finally:
        provider.close()


def test_PROV_02_AGENT_07_unauthorized_never_calls_next_provider() -> None:
    hosts = []

    def handle(request: httpx.Request) -> httpx.Response:
        hosts.append(request.url.host)
        return (
            httpx.Response(401)
            if request.url.host == "first.test"
            else httpx.Response(200, json=completion(content="Second provider"))
        )

    provider = OpenAICompatible(
        load_providers(env()), transport=httpx.MockTransport(handle)
    )
    try:
        with pytest.raises(ProviderError):
            provider.decide("system", [], [])
        assert hosts == ["first.test"]
    finally:
        provider.close()


def test_PROV_03_AGENT_07_all_retired_models_raise_provider_error() -> None:
    hosts = []
    clock = Clock()

    def handle(request: httpx.Request) -> httpx.Response:
        hosts.append(request.url.host)
        return httpx.Response(410)

    provider = OpenAICompatible(
        load_providers(env()),
        transport=httpx.MockTransport(handle),
        clock=clock.now,
        sleep=clock.sleep,
    )
    try:
        with pytest.raises(ProviderError):
            provider.decide("system", [], [])
        assert hosts == ["first.test", "second.test"]
        assert clock.waits == []
    finally:
        provider.close()


@pytest.mark.parametrize(
    "status,headers",
    [
        (400, {}),
        (302, {}),
        (429, {}),
        (429, {"Retry-After": "bad"}),
        (429, {"Retry-After": "0"}),
    ],
)
def test_AGENT_07_errors_are_bounded_and_do_not_expose_keys(
    status: int, headers: dict[str, str]
) -> None:
    calls = []

    def handle(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.host)
        return httpx.Response(status, headers=headers, text="TEST_PRIVATE_KEY_FIRST")

    provider = OpenAICompatible(
        load_providers(env()), transport=httpx.MockTransport(handle)
    )
    try:
        with pytest.raises(ProviderError) as caught:
            provider.decide("system", [], [])
        assert "TEST_PRIVATE" not in str(caught.value)
        assert len(calls) <= 4
        if status in {400, 302}:
            assert calls == ["first.test"]
    finally:
        provider.close()


@pytest.mark.parametrize(
    "reply",
    [
        completion(finish="refusal"),
        completion(finish="length"),
        {"choices": []},
        {"choices": [{"finish_reason": "stop", "message": "TEST_PRIVATE_bad_type"}]},
        {"choices": [{"finish_reason": "stop", "message": {"refusal": "private"}}]},
        completion(calls=[{"function": {"name": 3, "arguments": "{}"}}]),
    ],
)
def test_AGENT_07_invalid_and_refused_completions_are_errors(
    reply: dict[str, Any],
) -> None:
    provider = OpenAICompatible(
        load_providers(env()),
        transport=httpx.MockTransport(lambda request: httpx.Response(200, json=reply)),
    )
    try:
        with pytest.raises(ProviderError):
            provider.decide("system", [], [])
    finally:
        provider.close()


def test_PRIV_01_invalid_arguments_and_key_echo_are_contained() -> None:
    replies = iter(
        [
            completion(calls=[tool("get_workflow", "invalid JSON")]),
            completion(content="TEST_PRIVATE_KEY_FIRST"),
        ]
    )
    provider = OpenAICompatible(
        load_providers(env()),
        transport=httpx.MockTransport(
            lambda request: httpx.Response(200, json=next(replies))
        ),
    )
    try:
        assert provider.decide("system", [], []).arguments is None
        assert provider.decide("system", [], []).message == "[redacted]"
        assert "TEST_PRIVATE_KEY_FIRST" not in repr(provider.config)
    finally:
        provider.close()


@pytest.mark.parametrize("finish", ["stop", "refusal"])
def test_PRIV_01_key_echo_and_refusal_never_enter_run_transcript(
    finish: str, gateway: Gateway, tmp_path: Path
) -> None:
    requests = []

    def handle(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(
            200, json=completion(content="TEST_PRIVATE_KEY_FIRST", finish=finish)
        )

    provider = OpenAICompatible(
        load_providers(env()), transport=httpx.MockTransport(handle)
    )
    transcript = Transcript(tmp_path / "provider.jsonl")
    output = []
    try:
        assert (
            Agent(provider, gateway, transcript=transcript, output=output.append).run()
            == "FAILED_PROVIDER"
        )
    finally:
        provider.close()
        transcript.close()
    assert len(requests) == 3
    assert "TEST_PRIVATE_KEY" not in (tmp_path / "provider.jsonl").read_text()
    assert "TEST_PRIVATE_KEY" not in "\n".join(output)
    assert all(
        "TEST_PRIVATE_KEY" not in request.content.decode() for request in requests
    )


@pytest.mark.parametrize("host", ["localhost", "127.0.0.1", "[::1]"])
def test_AGENT_07_local_model_needs_no_key_and_honors_timeout(host: str) -> None:
    seen = []
    settings = env(
        LLM_PROVIDERS="local,second",
        LLM_LOCAL_BASE_URL=f"http://{host}:11434/v1",
        LLM_LOCAL_MODEL="local-model",
        LLM_LOCAL_TIMEOUT_SECONDS="123",
    )

    def handle(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if len(seen) == 1:
            assert "authorization" not in request.headers
            assert request.extensions["timeout"]["read"] == 123
            raise httpx.ReadTimeout("local timeout")
        return httpx.Response(200, json=completion())

    provider = OpenAICompatible(
        load_providers(settings), transport=httpx.MockTransport(handle)
    )
    try:
        assert provider.decide("system", [], []).message == "Complete"
        assert len(seen) == 2
    finally:
        provider.close()


def test_AGENT_07_unconfigured_providers_are_skipped() -> None:
    settings = env(LLM_FIRST_API_KEY="")
    assert [item.base_url for item in load_providers(settings).models] == [
        "https://second.test/v1"
    ]
    settings["LLM_SECOND_MODEL"] = ""
    with pytest.raises(ConfigurationError):
        load_providers(settings)


@pytest.mark.parametrize(
    "overrides",
    [
        {"LLM_FIRST_BASE_URL": "http://example.test"},
        {"LLM_FIRST_BASE_URL": "https://user:password@host.test"},
        {"LLM_FIRST_BASE_URL": "https://host.test?key=private"},
        {"LLM_FIRST_TIMEOUT_SECONDS": "0"},
        {"LLM_FIRST_MIN_INTERVAL_SECONDS": "nan"},
        {"LLM_MAX_WAIT_SECONDS": "-1"},
        {"LLM_PROVIDERS": "first,first"},
        {"LLM_PROVIDERS": "bad/name"},
        {"LLM_FIRST_BASE_URL": ""},
        {"LLM_FIRST_MODEL": "line\nbreak"},
    ],
)
def test_AGENT_07_bad_configuration_fails_closed(overrides: dict[str, str]) -> None:
    with pytest.raises(ConfigurationError):
        load_providers(env(**overrides))


def test_provider_catalog_keys_only_selects_nvidia_defaults() -> None:
    config = load_providers({"LLM_NVIDIA_API_KEY": "TEST_PRIVATE_NVIDIA_KEY"})
    assert len(config.models) == 1
    assert config.models[0].base_url == "https://integrate.api.nvidia.com/v1"
    assert config.models[0].model == "nvidia/nemotron-3-ultra-550b-a55b"
    assert config.models[0].key == "TEST_PRIVATE_NVIDIA_KEY"
    assert "TEST_PRIVATE" not in repr(config)


def test_provider_catalog_preference_then_catalog_fallback_order() -> None:
    config = load_providers(
        {
            "LLM_PREFERRED": "groq",
            "LLM_NVIDIA_API_KEY": "TEST_PRIVATE_NVIDIA",
            "LLM_GEMINI_API_KEY": "TEST_PRIVATE_GEMINI",
            "LLM_GROQ_API_KEY": "TEST_PRIVATE_GROQ",
        }
    )
    assert [model.base_url for model in config.models] == [
        "https://api.groq.com/openai/v1",
        "https://integrate.api.nvidia.com/v1",
        "https://generativelanguage.googleapis.com/v1beta/openai",
    ]
    assert "TEST_PRIVATE" not in repr(config)


def test_provider_catalog_gemini_model_override() -> None:
    config = load_providers(
        {
            "LLM_GEMINI_API_KEY": "TEST_PRIVATE_GEMINI",
            "LLM_GEMINI_MODEL": "replacement-model",
        }
    )
    assert config.models[0].model == "replacement-model"


@pytest.mark.parametrize(
    "settings",
    [
        {},
        {"LLM_PREFERRED": "nvidia", "LLM_GROQ_API_KEY": "TEST_PRIVATE_GROQ"},
        {"LLM_PREFERRED": "unknown", "LLM_GROQ_API_KEY": "TEST_PRIVATE_GROQ"},
        {
            "LLM_PREFERRED": "unknown",
            "LLM_UNKNOWN_BASE_URL": "https://custom.test/v1",
            "LLM_GROQ_API_KEY": "TEST_PRIVATE_GROQ",
        },
        {
            "LLM_PREFERRED": "unknown",
            "LLM_UNKNOWN_MODEL": "custom-model",
            "LLM_GROQ_API_KEY": "TEST_PRIVATE_GROQ",
        },
    ],
)
def test_provider_catalog_missing_preferred_or_all_credentials_fails(
    settings: dict[str, str],
) -> None:
    with pytest.raises(ConfigurationError):
        load_providers(settings)


def test_provider_catalog_unknown_preferred_accepts_complete_overrides() -> None:
    config = load_providers(
        {
            "LLM_PREFERRED": "custom-host",
            "LLM_CUSTOM_HOST_BASE_URL": "https://custom.test/v1",
            "LLM_CUSTOM_HOST_MODEL": "custom-model",
            "LLM_CUSTOM_HOST_API_KEY": "TEST_PRIVATE_CUSTOM",
            "LLM_NVIDIA_API_KEY": "TEST_PRIVATE_NVIDIA",
        }
    )
    assert [model.base_url for model in config.models] == [
        "https://custom.test/v1",
        "https://integrate.api.nvidia.com/v1",
    ]


def test_provider_catalog_local_requires_model_but_no_key() -> None:
    config = load_providers(
        {"LLM_PREFERRED": "local", "LLM_LOCAL_MODEL": "local-model"}
    )
    assert [(model.base_url, model.model, model.key) for model in config.models] == [
        ("http://127.0.0.1:11434/v1", "local-model", "")
    ]
    with pytest.raises(ConfigurationError):
        load_providers(
            {"LLM_PREFERRED": "local", "LLM_NVIDIA_API_KEY": "TEST_PRIVATE_NVIDIA"}
        )


@pytest.mark.parametrize(
    "overrides",
    [
        {"LLM_NVIDIA_BASE_URL": "http://example.test"},
        {"LLM_NVIDIA_MODEL": "line\nbreak"},
        {"LLM_NVIDIA_API_KEY": "line\nbreak"},
        {"LLM_NVIDIA_TIMEOUT_SECONDS": "0"},
        {"LLM_NVIDIA_MIN_INTERVAL_SECONDS": "nan"},
        {"LLM_MAX_WAIT_SECONDS": "-1"},
    ],
)
def test_provider_catalog_preserves_configuration_guards(
    overrides: dict[str, str],
) -> None:
    with pytest.raises(ConfigurationError):
        load_providers({"LLM_NVIDIA_API_KEY": "TEST_PRIVATE_NVIDIA", **overrides})


def test_provider_catalog_is_complete_ordered_and_immutable() -> None:
    assert list(CATALOG) == ["nvidia", "groq", "gemini", "openrouter", "local"]
    config = load_providers(
        {
            "LLM_NVIDIA_API_KEY": "TEST_PRIVATE_NVIDIA",
            "LLM_GROQ_API_KEY": "TEST_PRIVATE_GROQ",
            "LLM_GEMINI_API_KEY": "TEST_PRIVATE_GEMINI",
            "LLM_OPENROUTER_API_KEY": "TEST_PRIVATE_OPENROUTER",
            "LLM_LOCAL_MODEL": "local-model",
        }
    )
    assert [(model.base_url, model.model) for model in config.models] == [
        ("https://integrate.api.nvidia.com/v1", "nvidia/nemotron-3-ultra-550b-a55b"),
        ("https://api.groq.com/openai/v1", "openai/gpt-oss-120b"),
        ("https://generativelanguage.googleapis.com/v1beta/openai", "gemini-3.8-flash"),
        ("https://openrouter.ai/api/v1", "google/gemma-4-31b-it:free"),
        ("http://127.0.0.1:11434/v1", "local-model"),
    ]
    with pytest.raises(TypeError):
        operator.setitem(CATALOG, "nvidia", CATALOG["nvidia"])
    with pytest.raises(FrozenInstanceError):
        setattr(CATALOG["nvidia"], "model", CATALOG["nvidia"].model)


def test_provider_catalog_custom_and_builtin_overrides_share_validation() -> None:
    settings = {
        "LLM_PROVIDERS": "custom-host",
        "LLM_CUSTOM_HOST_BASE_URL": "https://custom.test/v1",
        "LLM_CUSTOM_HOST_MODEL": "custom-model",
        "LLM_CUSTOM_HOST_API_KEY": "TEST_PRIVATE_CUSTOM",
        "LLM_NVIDIA_API_KEY": "TEST_PRIVATE_NVIDIA",
        "LLM_NVIDIA_BASE_URL": "https://override.test/v1",
        "LLM_NVIDIA_MODEL": "override-model",
        "LLM_NVIDIA_TIMEOUT_SECONDS": "17",
        "LLM_NVIDIA_MIN_INTERVAL_SECONDS": "4",
        "LLM_MAX_WAIT_SECONDS": "9",
    }
    config = load_providers(settings)
    assert [model.base_url for model in config.models] == [
        "https://custom.test/v1",
        "https://override.test/v1",
    ]
    assert config.models[1].model == "override-model"
    assert config.models[1].timeout == 17
    assert config.models[1].minimum_interval == 4
    assert config.max_wait == 9
    with pytest.raises(ConfigurationError):
        load_providers({**settings, "LLM_CUSTOM_HOST_BASE_URL": ""})
    with pytest.raises(ConfigurationError):
        load_providers({**settings, "LLM_CUSTOM_HOST_MODEL": ""})


def test_provider_catalog_preferred_custom_needs_key_without_silent_fallback() -> None:
    with pytest.raises(ConfigurationError):
        load_providers(
            {
                "LLM_PREFERRED": "custom",
                "LLM_CUSTOM_BASE_URL": "https://custom.test/v1",
                "LLM_CUSTOM_MODEL": "custom-model",
                "LLM_NVIDIA_API_KEY": "TEST_PRIVATE_NVIDIA",
            }
        )


def test_provider_catalog_preference_drives_mocked_http_fallback() -> None:
    requests = []

    def handle(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return (
            httpx.Response(503)
            if len(requests) == 1
            else httpx.Response(200, json=completion())
        )

    provider = OpenAICompatible(
        load_providers(
            {
                "LLM_PREFERRED": "groq",
                "LLM_GROQ_API_KEY": "TEST_PRIVATE_GROQ",
                "LLM_NVIDIA_API_KEY": "TEST_PRIVATE_NVIDIA",
            }
        ),
        transport=httpx.MockTransport(handle),
    )
    try:
        assert provider.decide("system", [], []).message == "Complete"
        assert [request.url.host for request in requests] == [
            "api.groq.com",
            "integrate.api.nvidia.com",
        ]
        assert [request.headers["authorization"] for request in requests] == [
            "Bearer TEST_PRIVATE_GROQ",
            "Bearer TEST_PRIVATE_NVIDIA",
        ]
        assert [json.loads(request.content)["model"] for request in requests] == [
            "openai/gpt-oss-120b",
            "nvidia/nemotron-3-ultra-550b-a55b",
        ]
        assert all(
            "TEST_PRIVATE" not in request.content.decode() for request in requests
        )
    finally:
        provider.close()
