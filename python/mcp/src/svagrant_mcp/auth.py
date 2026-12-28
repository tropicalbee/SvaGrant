"""Agent-only authentication for the local adapter; no citizen credential."""

import json
import re
from collections.abc import Mapping
from uuid import UUID

import httpx
from svagrant_agent.tools import Gateway

AGENT_TOKEN = re.compile(r"sga_[A-Za-z0-9_-]{43}")
WHOAMI = "/api/v1/agent/whoami"
HOST_VARIABLES = frozenset(
    {
        "SVAGRANT_GATEWAY_URL",
        "SVAGRANT_AGENT_TOKEN",
        "SVAGRANT_MCP_SUBJECT_REF",
        "SVAGRANT_MCP_AGENT_REF",
    }
)
CITIZEN_MARKERS = ("COOKIE", "SESSION", "CSRF", "CITIZEN", "WALLET", "ASSERTION")


class AuthenticationError(ValueError):
    def __init__(self) -> None:
        super().__init__("Agent authentication failed")


class StartupRefused(AuthenticationError):
    """A cause safe to print: pass only the fixed strings below."""

    def __init__(self, reason: str) -> None:
        ValueError.__init__(self, reason)


AGENT_MISMATCH = "SVAGRANT_MCP_AGENT_REF does not match this agent token"
TOKEN_REFUSED = "the gateway refused the agent token"
UNREACHABLE = "the gateway cannot be reached"


def agent_token(env: Mapping[str, str]) -> str:
    """Return the host-supplied agent token, or refuse before any network call."""
    for name in env:
        upper = name.upper()
        if (
            upper.startswith("SVAGRANT_")
            and upper not in HOST_VARIABLES
            and any(marker in upper for marker in CITIZEN_MARKERS)
        ):
            raise AuthenticationError()
    token = env.get("SVAGRANT_AGENT_TOKEN", "")
    if not AGENT_TOKEN.fullmatch(token):
        raise AuthenticationError()
    return token


def expected_agent(env: Mapping[str, str]) -> UUID:
    try:
        return UUID(env.get("SVAGRANT_MCP_AGENT_REF", ""))
    except ValueError:
        raise AuthenticationError() from None


def verify_agent(gateway: Gateway, expected: UUID) -> None:
    """Prove the token is this agent's, using the agent-context whoami route."""
    try:
        response = gateway.client.get(WHOAMI)
        if response.status_code in {401, 403}:
            raise StartupRefused(TOKEN_REFUSED)
        body = json.loads(response.content)
        if (
            response.status_code != 200
            or not isinstance(body, dict)
            or set(body) != {"principal_ref", "kind"}
            or body["kind"] != "agent"
            or not isinstance(body["principal_ref"], str)
        ):
            raise AuthenticationError()
        if UUID(body["principal_ref"]) != expected:
            raise StartupRefused(AGENT_MISMATCH)
    except StartupRefused:
        raise
    except httpx.TransportError:
        raise StartupRefused(UNREACHABLE) from None
    except (httpx.HTTPError, ValueError, TypeError):
        raise AuthenticationError() from None
