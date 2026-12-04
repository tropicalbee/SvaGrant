"""AUTH-11 / AGENT-12: real policy gates, reviewed files and public requirements."""

import ast
import inspect
from dataclasses import FrozenInstanceError, replace
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
import yaml
from fastapi.testclient import TestClient

from svagrant_gateway.main import create_app
from svagrant_gateway.policy import (
    ConsentView,
    Decision,
    GrantView,
    PolicyEngine,
    PolicyError,
    ReceiptView,
    load_policies,
)
from svagrant_gateway.policy import engine as engine_module
from svagrant_gateway.registry import load_registry

ROOT = Path(__file__).resolve().parents[3]
NOW = datetime(2026, 12, 4, 12, tzinfo=UTC)
CLAIMS = ("full_name", "date_of_birth")


def engine() -> PolicyEngine:
    registry = load_registry(ROOT / "registry/services")
    return PolicyEngine(
        registry.public_list(), load_policies(ROOT / "policies", registry)
    )


def views() -> tuple[GrantView, ConsentView, ReceiptView]:
    binding = dict(
        service_id="demo-hospital",
        operation="book_appointment",
        workflow_id="workflow-a",
        subject_ref="subject-a",
        policy_version="1.0.0",
        expires_at=NOW + timedelta(minutes=1),
    )
    return (
        GrantView(**binding, status="ACTIVE", max_executions=1, execution_count=0),
        ConsentView(**binding, status="APPROVED"),
        ReceiptView(**binding, result="VERIFIED"),
    )


def assert_decision(value: Decision, code: str | None, *, known: bool = True) -> None:
    assert isinstance(value, Decision)
    assert value.allowed is (code is None)
    assert value.code == code
    assert value.policy_id == ("hospital-patient-registration" if known else None)
    assert value.policy_version == ("1.0.0" if known else None)


@pytest.mark.parametrize(
    "service,operation,code,known",
    [
        ("demo-hospital", "book_appointment", None, True),
        ("unknown", "book_appointment", "POLICY_DENIED", False),
        ("demo-hospital", "unknown", "POLICY_DENIED", False),
    ],
)
def test_AGENT_12_service_trust_and_operation(
    service: str, operation: str, code: str | None, known: bool
) -> None:
    assert_decision(
        engine().check_disclosure(service, operation, CLAIMS, "demo.identity.v1"),
        code,
        known=known,
    )


def test_AGENT_12_inactive_service_fails_each_gate_with_current_stamp() -> None:
    registry = load_registry(ROOT / "registry/services")
    services = tuple(
        service.model_copy(update={"status": "DISABLED"})
        for service in registry.public_list()
    )
    value = PolicyEngine(services, load_policies(ROOT / "policies", registry))
    assert_decision(
        value.check_disclosure(
            "demo-hospital", "book_appointment", CLAIMS, "demo.identity.v1"
        ),
        "POLICY_DENIED",
    )
    assert_decision(
        value.check_delegation_request(
            "demo-hospital", "book_appointment", "workflow_owner"
        ),
        "POLICY_DENIED",
    )
    assert_decision(value.check_execution(*views(), NOW), "POLICY_DENIED")


@pytest.mark.parametrize(
    "claims,code",
    [
        (CLAIMS, None),
        (tuple(reversed(CLAIMS)), None),
        (("residential_address",), "CLAIM_NOT_ALLOWED"),
        (CLAIMS + ("gender",), "CLAIM_NOT_ALLOWED"),
        (CLAIMS + ("extra_claim",), "CLAIM_NOT_ALLOWED"),
        (("full_name",), "CLAIM_NOT_ALLOWED"),
        ((), "CLAIM_NOT_ALLOWED"),
    ],
)
def test_AGENT_12_requested_attributes_exactly_equal_required(
    claims: tuple[str, ...], code: str | None
) -> None:
    assert_decision(
        engine().check_disclosure(
            "demo-hospital", "book_appointment", claims, "demo.identity.v1"
        ),
        code,
    )


@pytest.mark.parametrize(
    "credential_type,code",
    [("demo.identity.v1", None), ("wrong.type", "POLICY_DENIED")],
)
def test_AGENT_12_correct_credential_type(
    credential_type: str, code: str | None
) -> None:
    assert_decision(
        engine().check_disclosure(
            "demo-hospital", "book_appointment", CLAIMS, credential_type
        ),
        code,
    )


@pytest.mark.parametrize(
    "role,code",
    [
        ("workflow_owner", None),
        ("invited_participant", "SUBJECT_MISMATCH"),
        ("agent", "SUBJECT_MISMATCH"),
    ],
)
def test_AGENT_12_subject_appropriate_for_operation(
    role: str, code: str | None
) -> None:
    assert_decision(
        engine().check_delegation_request("demo-hospital", "book_appointment", role),
        code,
    )


def test_AGENT_12_attendant_subject_and_claims_are_separate() -> None:
    value = engine()
    assert value.check_delegation_request(
        "demo-attendant", "issue_attendant_pass", "invited_participant"
    ).allowed
    assert (
        value.check_delegation_request(
            "demo-attendant", "issue_attendant_pass", "workflow_owner"
        ).code
        == "SUBJECT_MISMATCH"
    )
    assert value.check_disclosure(
        "demo-attendant",
        "issue_attendant_pass",
        ("full_name", "age_over_18"),
        "demo.identity.v1",
    ).allowed
    assert (
        value.check_disclosure(
            "demo-attendant", "issue_attendant_pass", CLAIMS, "demo.identity.v1"
        ).code
        == "CLAIM_NOT_ALLOWED"
    )


@pytest.mark.parametrize(
    "status,code",
    [
        ("ACTIVE", None),
        ("REVOKED", "GRANT_REVOKED"),
        ("RESERVED", "GRANT_CONSUMED"),
        ("CONSUMED", "GRANT_CONSUMED"),
        ("PROPOSED", "GRANT_REQUIRED"),
        ("EXPIRED", "GRANT_REQUIRED"),
        ("CANCELLED", "GRANT_REQUIRED"),
    ],
)
def test_AUTH_11_valid_delegation_and_consumption(
    status: str, code: str | None
) -> None:
    grant, consent, receipt = views()
    assert_decision(
        engine().check_execution(replace(grant, status=status), consent, receipt, NOW),
        code,
    )


def test_AUTH_11_missing_grant_has_current_stamp_when_context_available() -> None:
    _, consent, receipt = views()
    assert_decision(
        engine().check_execution(None, consent, receipt, NOW), "GRANT_REQUIRED"
    )
    assert_decision(
        engine().check_execution(None, None, receipt, NOW), "GRANT_REQUIRED"
    )
    assert_decision(
        engine().check_execution(None, None, None, NOW), "GRANT_REQUIRED", known=False
    )


@pytest.mark.parametrize(
    "status,code",
    [
        ("APPROVED", None),
        ("PENDING", "CONSENT_REQUIRED"),
        ("REJECTED", "CONSENT_REQUIRED"),
        ("EXPIRED", "CONSENT_REQUIRED"),
        ("SUPERSEDED", "CONSENT_REQUIRED"),
        (None, "CONSENT_REQUIRED"),
    ],
)
def test_AUTH_11_consent_is_required(status: str | None, code: str | None) -> None:
    grant, consent, receipt = views()
    assert_decision(
        engine().check_execution(
            grant, replace(consent, status=status) if status else None, receipt, NOW
        ),
        code,
    )


@pytest.mark.parametrize(
    "index,code", [(0, "GRANT_REQUIRED"), (1, "CONSENT_EXPIRED"), (2, "POLICY_DENIED")]
)
@pytest.mark.parametrize("seconds", [-1, 0, 1])
def test_AUTH_11_authorization_expiry(index: int, code: str, seconds: int) -> None:
    values = list(views())
    values[index] = replace(values[index], expires_at=NOW + timedelta(seconds=seconds))
    assert_decision(
        engine().check_execution(*values, NOW), code if seconds <= 0 else None
    )


@pytest.mark.parametrize(
    "field,value,code",
    [
        ("execution_count", 1, "GRANT_CONSUMED"),
        ("execution_count", 2, "GRANT_CONSUMED"),
        ("execution_count", -1, "POLICY_DENIED"),
        ("execution_count", True, "POLICY_DENIED"),
        ("max_executions", 2, "POLICY_DENIED"),
        ("max_executions", 0, "POLICY_DENIED"),
    ],
)
def test_AUTH_11_execution_limits_fail_closed(
    field: str, value: int, code: str
) -> None:
    grant, consent, receipt = views()
    assert_decision(
        engine().check_execution(
            replace(grant, **{field: value}), consent, receipt, NOW
        ),
        code,
    )


@pytest.mark.parametrize("index", [1, 2])
@pytest.mark.parametrize(
    "field,value,code",
    [
        ("service_id", "demo-attendant", "POLICY_DENIED"),
        ("operation", "issue_attendant_pass", "POLICY_DENIED"),
        ("workflow_id", "workflow-b", "POLICY_DENIED"),
        ("subject_ref", "subject-b", "SUBJECT_MISMATCH"),
    ],
)
def test_AUTH_11_receipt_and_consent_match_operation(
    index: int, field: str, value: str, code: str
) -> None:
    values = list(views())
    values[index] = replace(values[index], **{field: value})
    assert_decision(engine().check_execution(*values, NOW), code)


@pytest.mark.parametrize("result", [None, "REJECTED", "NOT_STARTED"])
def test_AUTH_11_verified_receipt_required(result: str | None) -> None:
    grant, consent, receipt = views()
    assert_decision(
        engine().check_execution(
            grant, consent, replace(receipt, result=result) if result else None, NOW
        ),
        "POLICY_DENIED",
    )


@pytest.mark.parametrize("index", [0, 1, 2])
def test_AUTH_11_policy_version_changed_for_each_authorization(index: int) -> None:
    values = list(views())
    values[index] = replace(values[index], policy_version="0.9.0")
    assert_decision(engine().check_execution(*values, NOW), "POLICY_CHANGED")


def test_AUTH_11_unknown_execution_context_and_naive_times_fail_closed() -> None:
    grant, consent, receipt = views()
    assert_decision(
        engine().check_execution(
            replace(grant, service_id="unknown"), consent, receipt, NOW
        ),
        "POLICY_DENIED",
        known=False,
    )
    assert_decision(
        engine().check_execution(grant, consent, receipt, NOW.replace(tzinfo=None)),
        "GRANT_REQUIRED",
    )
    assert_decision(
        engine().check_execution(
            replace(grant, expires_at=NOW.replace(tzinfo=None)), consent, receipt, NOW
        ),
        "GRANT_REQUIRED",
    )


def test_AUTH_11_determinism_and_immutable_snapshots_without_io_or_clock() -> None:
    registry = load_registry(ROOT / "registry/services")
    mutable = dict(load_policies(ROOT / "policies", registry))
    value = PolicyEngine(registry.public_list(), mutable)
    mutable.clear()
    expected = Decision(True, None, "hospital-patient-registration", "1.0.0")
    for _ in range(3):
        assert value.check_execution(*views(), NOW) == expected
        assert (
            value.check_disclosure(
                "demo-hospital", "book_appointment", CLAIMS, "demo.identity.v1"
            )
            == expected
        )
        assert (
            value.check_delegation_request(
                "demo-hospital", "book_appointment", "workflow_owner"
            )
            == expected
        )
    with pytest.raises(FrozenInstanceError):
        expected.allowed = False
    with pytest.raises(TypeError):
        value._policies[("x", "y", "z")] = next(iter(value._policies.values()))
    source = inspect.getsource(engine_module)
    tree = ast.parse(source)
    imports = {
        node.module for node in ast.walk(tree) if isinstance(node, ast.ImportFrom)
    }
    assert imports <= {
        "collections.abc",
        "dataclasses",
        "datetime",
        "types",
        "typing",
        "models",
        "svagrant_gateway.registry.models",
    }
    assert not any(isinstance(node, ast.Import) for node in ast.walk(tree))
    assert not any(
        isinstance(node, ast.Call)
        and (
            (
                isinstance(node.func, ast.Name)
                and node.func.id in {"open", "__import__", "eval", "exec"}
            )
            or (
                isinstance(node.func, ast.Attribute)
                and node.func.attr
                in {"now", "utcnow", "today", "read_text", "urlopen", "request"}
            )
        )
        for node in ast.walk(tree)
    )


def policy_data() -> dict:
    return yaml.safe_load(
        (ROOT / "policies/demo-hospital/book_appointment/1.0.0.yaml").read_text(
            encoding="utf-8"
        )
    )


def write_policy(directory: Path, data: dict, relative: str | None = None) -> Path:
    path = directory / (
        relative or f"{data['service_id']}/{data['operation']}/{data['version']}.yaml"
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(yaml.safe_dump(data), encoding="utf-8")
    return path


@pytest.mark.parametrize(
    "case",
    [
        "extra",
        "nested_extra",
        "path",
        "unknown_service",
        "unknown_operation",
        "missing_version",
        "duplicate_key",
        "unsafe_tag",
        "missing_field",
        "contradictory",
        "duplicate_claim",
        "bad_ttl",
        "approval_false",
        "binding_false",
    ],
)
def test_AUTH_11_policy_loader_refuses_invalid_configuration(
    tmp_path: Path, case: str
) -> None:
    registry = load_registry(ROOT / "registry/services")
    for source in (ROOT / "policies").rglob("*.yaml"):
        baseline = yaml.safe_load(source.read_text(encoding="utf-8"))
        if case != "missing_version" or baseline["service_id"] != "demo-hospital":
            write_policy(tmp_path, baseline)
    data = policy_data()
    if case == "extra":
        data["unexpected"] = "PRIVATE_POLICY_MARKER"
    elif case == "nested_extra":
        data["delegation"]["unexpected"] = "PRIVATE_POLICY_MARKER"
    elif case == "unknown_service":
        data["service_id"] = "unknown"
    elif case == "unknown_operation":
        data["operation"] = "unknown"
    elif case == "missing_version":
        data["version"] = "0.9.0"
    elif case == "path":
        data["version"] = "0.9.0"
    elif case == "missing_field":
        data.pop("credential_type")
    elif case == "contradictory":
        data["credential_requirements"]["prohibited_claims"] = ["full_name"]
    elif case == "duplicate_claim":
        data["credential_requirements"]["required_claims"] = ["full_name", "full_name"]
    elif case == "bad_ttl":
        data["consent"]["ttl_seconds"] = 0
    elif case == "approval_false":
        data["delegation"]["requires_explicit_approval"] = False
    elif case == "binding_false":
        data["verification"]["holder_binding_required"] = False
    path = write_policy(
        tmp_path, data, "wrong/path/1.0.0.yaml" if case == "path" else None
    )
    if case == "duplicate_key":
        with path.open("a", encoding="utf-8") as output:
            output.write("\npurpose: second_purpose\n")
    elif case == "unsafe_tag":
        path.write_text(
            "!!python/object/new:builtins.dict\n" + yaml.safe_dump({"dictitems": data}),
            encoding="utf-8",
        )
    with pytest.raises(PolicyError) as caught:
        load_policies(tmp_path, registry)
    assert "PRIVATE_POLICY_MARKER" not in str(caught.value)
    assert "Invalid policy configuration:" in str(caught.value)


def test_AUTH_11_policy_loader_retains_old_versions_and_requires_all_active_files(
    tmp_path: Path,
) -> None:
    registry = load_registry(ROOT / "registry/services")
    for source in (ROOT / "policies").rglob("*.yaml"):
        write_policy(tmp_path, yaml.safe_load(source.read_text(encoding="utf-8")))
    old = policy_data()
    old["version"] = "0.9.0"
    write_policy(tmp_path, old)
    policies = load_policies(tmp_path, registry)
    assert len(policies) == 3
    assert policies[("demo-hospital", "book_appointment", "0.9.0")].version == "0.9.0"
    with pytest.raises(TypeError):
        policies[("x", "y", "z")] = policies[
            ("demo-hospital", "book_appointment", "1.0.0")
        ]
    with pytest.raises(PolicyError):
        load_policies(tmp_path / "missing", registry)


@pytest.mark.parametrize(
    "service,operation,claims,methods",
    [
        (
            "demo-hospital",
            "book_appointment",
            ["full_name", "date_of_birth"],
            ["assisted_manual_registration"],
        ),
        ("demo-attendant", "issue_attendant_pass", ["full_name", "age_over_18"], []),
    ],
)
def test_AGENT_12_public_requirements_and_alternatives(
    service: str, operation: str, claims: list[str], methods: list[str]
) -> None:
    with TestClient(create_app()) as client:
        response = client.get(f"/api/v1/services/{service}/requirements")
        assert response.status_code == 200
        assert response.json() == {
            "service_id": service,
            "operation": operation,
            "policy_version": "1.0.0",
            "credential_type": "demo.identity.v1",
            "required_claims": claims,
            "accepted_issuers": ["https://issuer.synthetic.test"],
            "holder_binding_required": True,
        }
        response = client.get(f"/api/v1/services/{service}/alternatives")
        assert response.status_code == 200
        assert response.json() == {
            "items": [{"method": method} for method in methods],
            "next_cursor": None,
        }
        for endpoint in ("requirements", "alternatives"):
            assert client.get(f"/api/v1/services/unknown/{endpoint}").status_code == 404
            assert (
                client.get(
                    f"/api/v1/services/{service}/{endpoint}",
                    params={"operation": "unknown"},
                ).status_code
                == 404
            )


def test_AGENT_12_multiple_operations_require_explicit_selection(
    tmp_path: Path,
) -> None:
    registry_dir = tmp_path / "registry"
    registry_dir.mkdir()
    data = yaml.safe_load(
        (ROOT / "registry/services/demo-hospital.yaml").read_text(encoding="utf-8")
    )
    data["operations"].append("second_operation")
    (registry_dir / "demo-hospital.yaml").write_text(
        yaml.safe_dump(data), encoding="utf-8"
    )
    policies_dir = tmp_path / "policies"
    write_policy(policies_dir, policy_data())
    second = policy_data()
    second["operation"] = "second_operation"
    second["alternatives"] = []
    write_policy(policies_dir, second)
    with TestClient(
        create_app(registry_directory=registry_dir, policy_directory=policies_dir)
    ) as client:
        for endpoint in ("requirements", "alternatives"):
            response = client.get(f"/api/v1/services/demo-hospital/{endpoint}")
            assert response.status_code == 422
            assert response.json()["error"]["code"] == "VALIDATION_ERROR"
            assert (
                client.get(
                    f"/api/v1/services/demo-hospital/{endpoint}",
                    params={"operation": "second_operation"},
                ).status_code
                == 200
            )
        assert (
            client.get(
                "/api/v1/services/demo-hospital/requirements",
                params={"operation": "second_operation"},
            ).json()["operation"]
            == "second_operation"
        )


def test_AUTH_11_gateway_startup_requires_matching_policies(tmp_path: Path) -> None:
    with pytest.raises(PolicyError):
        with TestClient(create_app(policy_directory=tmp_path)):
            pass


@pytest.mark.parametrize(
    "status,code",
    [
        ("ACTIVE", None),
        ("REVOKED", "GRANT_REVOKED"),
        ("RESERVED", "GRANT_CONSUMED"),
        ("CONSUMED", "GRANT_CONSUMED"),
        ("PROPOSED", "GRANT_REQUIRED"),
        ("EXPIRED", "GRANT_REQUIRED"),
        ("CANCELLED", "GRANT_REQUIRED"),
    ],
)
def test_AUTH_11_check_grant_decides_grant_state_without_consent_or_receipt(
    status: str, code: str | None
) -> None:
    grant, _, _ = views()
    assert_decision(engine().check_grant(replace(grant, status=status), NOW), code)


@pytest.mark.parametrize(
    "changes,code",
    [
        ({"expires_at": NOW}, "GRANT_REQUIRED"),
        ({"expires_at": NOW.replace(tzinfo=None)}, "GRANT_REQUIRED"),
        ({"execution_count": 1}, "GRANT_CONSUMED"),
        ({"max_executions": 2}, "POLICY_DENIED"),
        ({"max_executions": 0}, "POLICY_DENIED"),
        ({"execution_count": -1}, "POLICY_DENIED"),
        ({"policy_version": "0.9.0"}, "POLICY_CHANGED"),
        ({"service_id": "unknown"}, "POLICY_DENIED"),
    ],
)
def test_AUTH_11_check_grant_fails_closed_on_expiry_limits_and_version(
    changes: dict, code: str
) -> None:
    grant, _, _ = views()
    result = engine().check_grant(replace(grant, **changes), NOW)
    assert_decision(result, code, known=changes.get("service_id") != "unknown")


def test_AUTH_11_check_execution_still_requires_consent_after_a_valid_grant() -> None:
    grant, _, receipt = views()
    assert engine().check_grant(grant, NOW).allowed
    assert_decision(
        engine().check_execution(grant, None, receipt, NOW), "CONSENT_REQUIRED"
    )
