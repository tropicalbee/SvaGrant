"""Limits per source address on every public route (H3-LIMITS).

The classes of packages/service-kit/src/rate-limit.ts. Sign-in takes 10 a minute,
since every "type your password again" opens a new gateway session. A caller
who presents one of the gateway's own machine credentials is not limited.
"""

import hmac
import math
import os
from collections.abc import Sequence
from datetime import datetime
from ipaddress import IPv4Network, IPv6Network, ip_address, ip_network
from threading import Lock

from fastapi import Request
from starlette.datastructures import Headers
from starlette.types import ASGIApp, Receive, Scope, Send

from svagrant_gateway.auth import AuthConfig
from svagrant_gateway.auth.principals import digest
from svagrant_gateway.registry.errors import ApiError, error_handler

# Requests per window in seconds.
LIMITS = {"read": (60, 60), "write": (20, 60), "sign-in": (10, 60)}
SIGN_IN_PATH = "/api/v1/citizen-sessions"
CAPACITY = 10_000

Network = IPv4Network | IPv6Network


class Counter:
    """Fixed windows in memory."""

    def __init__(self, limit: int, window: int, capacity: int = CAPACITY) -> None:
        self.limit, self.window, self.capacity = limit, window, capacity
        self.rows: dict[str, tuple[int, float]] = {}
        self.lock = Lock()

    def take(self, key: str, now: datetime) -> int:
        """0 when allowed, else the seconds to wait."""
        at = now.timestamp()
        with self.lock:
            count, resets_at = self.rows.get(key, (0, 0.0))
            if resets_at <= at:
                self.rows.pop(key, None)
                if len(self.rows) >= self.capacity:
                    for old in [k for k, v in self.rows.items() if v[1] <= at]:
                        del self.rows[old]
                    # shortcut: a full store forgets its oldest counter; use a
                    # shared store once more than one process serves traffic.
                    if len(self.rows) >= self.capacity:
                        del self.rows[next(iter(self.rows))]
                count, resets_at = 0, at + self.window
            if count >= self.limit:
                return math.ceil(resets_at - at)
            self.rows[key] = (count + 1, resets_at)
            return 0


def trusted_proxies(value: str | None) -> tuple[Network, ...]:
    """SVAGRANT_TRUSTED_PROXY: addresses or ranges, separated by commas."""
    return tuple(
        ip_network(part.strip(), strict=False)
        for part in (value or "").split(",")
        if part.strip()
    )


def source_address(peer: str, forwarded: str | None, proxies: Sequence[Network]) -> str:
    """The peer, or behind a trusted proxy the last address it did not add itself."""

    def trusted(value: str) -> bool:
        return any(ip_address(value) in network for network in proxies)

    try:
        if not proxies or not forwarded or not trusted(peer):
            return peer
        for part in reversed(forwarded.split(",")):
            address = str(ip_address(part.strip()))
            if not trusted(address):
                return address
    except ValueError:
        pass
    return peer


def machine_caller(headers: Headers, config: AuthConfig) -> bool:
    value = headers.get("authorization", "")
    if not value.startswith("Bearer "):
        return False
    presented = digest(value[len("Bearer ") :])
    known = [
        config.wallet_service_sha256,
        *config.services.values(),
        *(agent.credential_sha256 for agent in config.agents),
    ]
    return any(hmac.compare_digest(presented, item) for item in known)


class RateLimiter:
    def __init__(self) -> None:
        self.proxies = trusted_proxies(os.environ.get("SVAGRANT_TRUSTED_PROXY"))
        self.counters = {name: Counter(*limit) for name, limit in LIMITS.items()}

    def wait(self, scope: Scope, config: AuthConfig, now: datetime) -> int:
        headers = Headers(scope=scope)
        if scope["path"] == "/healthz" or machine_caller(headers, config):
            return 0
        method = scope["method"]
        if method == "POST" and scope["path"] == SIGN_IN_PATH:
            kind = "sign-in"
        else:
            kind = "read" if method in {"GET", "HEAD"} else "write"
        peer = (scope.get("client") or ("unknown",))[0]
        # A proxy may add its own line after one the caller sent.
        forwarded = ",".join(headers.getlist("x-forwarded-for"))
        address = source_address(peer, forwarded, self.proxies)
        return self.counters[kind].take(address, now)


class RateLimit:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        state = getattr(scope.get("app"), "state", None)
        limiter: RateLimiter | None = getattr(state, "rate_limiter", None)
        if scope["type"] == "http" and limiter is not None:
            wait = limiter.wait(scope, state.auth_config, state.auth_clock())
            if wait:
                response = await error_handler(Request(scope), ApiError("RATE_LIMITED"))
                response.headers["Retry-After"] = str(wait)
                await response(scope, receive, send)
                return
        await self.app(scope, receive, send)
