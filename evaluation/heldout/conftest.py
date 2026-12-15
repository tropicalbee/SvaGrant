"""Environment for the held-out scenarios.

Builds on the gateway's own test support (in-memory repositories, real routes,
real policy engine and registry). Nothing under python/gateway is changed.
"""

import json
import logging
import shutil
import sys
from pathlib import Path

import jwt
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python/gateway/tests"))

from auth_support import keypair
from execution_support import ExecutionFixture, TimedMemoryIdempotency
from fastapi.testclient import TestClient
from results import HeldoutResults
from svagrant_gateway.auth.principals import digest
from svagrant_gateway.main import create_app
from svagrant_gateway.policy import PolicyEngine, load_policies
from svagrant_gateway.registry import Registry, load_registry
from svagrant_gateway.registry.models import ReceiptPublicJwk
from test_execution import ExecutionFlow


def pytest_sessionstart(session: pytest.Session) -> None:
    basetemp = session.config.getoption("basetemp")
    if basetemp:
        Path(basetemp).parent.mkdir(parents=True, exist_ok=True)


def pytest_configure(config: pytest.Config) -> None:
    config.pluginmanager.register(HeldoutResults(), "heldout-results")


@pytest.fixture(scope="session")
def auth_public_jwk() -> dict:
    return keypair()[1]


@pytest.fixture(scope="session")
def gateway_signing_file(tmp_path_factory: pytest.TempPathFactory) -> Path:
    path = tmp_path_factory.mktemp("gateway-key") / "key.jwk"
    path.write_text(
        jwt.algorithms.ECAlgorithm.to_jwk(keypair()[0], as_dict=False), encoding="utf-8"
    )
    return path


@pytest.fixture(autouse=True)
def auth_environment(
    monkeypatch: pytest.MonkeyPatch, auth_public_jwk: dict, gateway_signing_file: Path
) -> None:
    monkeypatch.setenv("SVAGRANT_WALLET_AUTH_PUBLIC_JWK", json.dumps(auth_public_jwk))
    monkeypatch.setenv("SVAGRANT_GATEWAY_SIGNING_JWK_FILE", str(gateway_signing_file))
    monkeypatch.setenv(
        "SVAGRANT_WALLET_SERVICE_TOKEN_SHA256", digest("test-wallet-config")
    )
    monkeypatch.setenv(
        "SVAGRANT_HOSPITAL_SERVICE_TOKEN_SHA256", digest("test-hospital-config")
    )
    monkeypatch.setenv(
        "SVAGRANT_ATTENDANT_SERVICE_TOKEN_SHA256", digest("test-attendant-config")
    )
    monkeypatch.setenv("TEST_PRIVATE_REGISTRY_AUTH_ENV", digest("test-custom-config"))
    monkeypatch.setenv(
        "DATABASE_URL_GATEWAY",
        "postgresql+psycopg://gateway_app@127.0.0.1/svagrant_gateway",
    )


class Ledger:
    """Everything the gateway said during the session, for the privacy scan."""

    def __init__(self) -> None:
        self.responses: list[tuple[str, str]] = []
        self.audit: list[str] = []
        self.logs: list[str] = []
        self.secrets: set[str] = set()
        self.nonces: set[str] = set()
        self.private_refs: set[str] = set()

    def record(self, method: str, url: str, kwargs: dict, response) -> None:
        headers = kwargs.get("headers") or {}
        for value in headers.values():
            if str(value).startswith("Bearer sg"):
                self.secrets.add(str(value).removeprefix("Bearer "))
        body = kwargs.get("json")
        if isinstance(body, dict) and isinstance(body.get("receipt"), str):
            self.secrets.add(body["receipt"])
            try:
                claims = jwt.decode(
                    body["receipt"], options={"verify_signature": False}
                )
                self.private_refs.add(str(claims["service_subject_ref"]))
            except (jwt.PyJWTError, KeyError):
                pass
        text = response.text + " " + str(dict(response.headers))
        self.responses.append((f"{method} {url}", text))

    def record_service_calls(self, calls: list) -> None:
        for _service, authorization, _key in calls:
            self.secrets.add(authorization)


class _LogCapture(logging.Handler):
    def __init__(self, ledger: Ledger) -> None:
        super().__init__(level=logging.DEBUG)
        self.ledger = ledger

    def emit(self, record: logging.LogRecord) -> None:
        self.ledger.logs.append(self.format(record) + " " + str(record.__dict__))


@pytest.fixture(scope="session")
def ledger():
    shared = Ledger()
    root = logging.getLogger()
    handler = _LogCapture(shared)
    root.addHandler(handler)
    root.setLevel(logging.DEBUG)
    yield shared
    root.removeHandler(handler)


@pytest.fixture(autouse=True)
def spy_responses(monkeypatch: pytest.MonkeyPatch, ledger: Ledger) -> None:
    original = TestClient.request

    def spy(self, method, url, **kwargs):
        response = original(self, method, url, **kwargs)
        ledger.record(method, str(url), kwargs, response)
        return response

    monkeypatch.setattr(TestClient, "request", spy)


class HeldFixture(ExecutionFixture):
    """The execution fixture, optionally over a different registry and policies."""

    def __init__(self, registry_dir: Path | None, policy_dir: Path | None) -> None:
        super().__init__()
        self.registry_dir = registry_dir
        self.policy_dir = policy_dir

    def app(self):
        return create_app(
            registry_directory=self.registry_dir,
            policy_directory=self.policy_dir,
            auth_repository=self.auth.repository,
            auth_config=self.auth.config,
            auth_clock=self.auth.clock,
            delegation_repository=self.repository,
            consent_repository=self.repository,
            verifier_client=self.verifier,
            execution_repository=self.repository,
            service_client=self.service,
            idempotency_store=TimedMemoryIdempotency(self.auth.clock),
        )


def with_independent_keys(registry: Registry, public: dict) -> Registry:
    """Give every service its own receipt key; the hospital one is the test key."""
    return Registry(
        {
            r.service_id: r.model_copy(
                update={
                    "receipt_public_jwk": ReceiptPublicJwk(
                        **(public if r.service_id == "demo-hospital" else keypair()[1])
                    )
                }
            )
            for r in (registry.private(s.service_id) for s in registry.public_list())
        }
    )


def swap_world(flow: ExecutionFlow, registry_dir: Path, policy_dir: Path) -> None:
    """Load another registry and policy set into the running app, as a restart
    with changed reviewed files would."""
    state = flow.client.app.state
    registry = with_independent_keys(load_registry(registry_dir), flow.data.receipt_pub)
    state.registry = registry
    state.policies = load_policies(policy_dir, registry)
    state.policy_engine = PolicyEngine(registry.public_list(), state.policies)


@pytest.fixture
def make_env(ledger: Ledger):
    started: list[tuple[ExecutionFlow, TestClient]] = []

    def build(
        registry_dir: Path | None = None, policy_dir: Path | None = None
    ) -> ExecutionFlow:
        data = HeldFixture(registry_dir, policy_dir)
        data.receipt_key, data.receipt_pub = keypair()
        client = TestClient(data.app(), base_url="https://gateway.test")
        client.__enter__()
        # The flow starts a second client on the same app, which reloads the
        # registry, so the independent receipt keys are installed afterwards.
        flow = ExecutionFlow(data, client)
        state = client.app.state
        state.registry = with_independent_keys(state.registry, data.receipt_pub)
        started.append((flow, client))
        return flow

    yield build
    for flow, client in reversed(started):
        ledger.audit.append(repr(flow.data.repository.audit_events))
        ledger.record_service_calls(flow.data.service.calls)
        ledger.nonces.add(flow.data.verifier.nonce)
        flow.close()
        client.__exit__(None, None, None)


@pytest.fixture
def env(make_env) -> ExecutionFlow:
    return make_env()


HOSPITAL_CLAIMS_BLOCK = (
    "  required_claims:\n    - full_name\n    - date_of_birth\n  prohibited_claims:"
)


@pytest.fixture
def make_world(tmp_path: Path):
    """Write a registry and policy folder under tmp_path.

    The hospital registry entry names `active`; the hospital policy file exists
    for each of `versions`, optionally with a different required claim list.
    """

    def build(
        name: str,
        *,
        claims: list[str] | None = None,
        versions: tuple[str, ...] = ("1.0.0",),
        active: str = "1.0.0",
    ) -> tuple[Path, Path]:
        registry_dir = tmp_path / name / "registry"
        policy_dir = tmp_path / name / "policies"
        shutil.copytree(ROOT / "registry/services", registry_dir)
        shutil.copytree(ROOT / "policies", policy_dir)
        entry = registry_dir / "demo-hospital.yaml"
        text = entry.read_text(encoding="utf-8")
        assert 'policy_version: "1.0.0"' in text
        entry.write_text(
            text.replace('policy_version: "1.0.0"', f'policy_version: "{active}"'),
            encoding="utf-8",
        )
        base = (policy_dir / "demo-hospital/book_appointment/1.0.0.yaml").read_text(
            encoding="utf-8"
        )
        assert HOSPITAL_CLAIMS_BLOCK in base and "\nversion: 1.0.0\n" in base
        if claims is not None:
            block = "  required_claims:\n"
            block += "".join(f"    - {claim}\n" for claim in claims)
            base = base.replace(HOSPITAL_CLAIMS_BLOCK, block + "  prohibited_claims:")
        for version in versions:
            path = policy_dir / f"demo-hospital/book_appointment/{version}.yaml"
            path.write_text(
                base.replace("\nversion: 1.0.0\n", f"\nversion: {version}\n", 1),
                encoding="utf-8",
            )
        return registry_dir, policy_dir

    return build


@pytest.fixture
def swap():
    return swap_world
