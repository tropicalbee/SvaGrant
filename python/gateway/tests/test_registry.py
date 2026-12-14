"""Registry loading and public routes with private configuration marker probes."""

import asyncio
import base64
import hashlib
import json
from pathlib import Path

import pytest
import yaml
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi.testclient import TestClient
from starlette.exceptions import HTTPException
from starlette.requests import Request

from svagrant_gateway.main import create_app
from svagrant_gateway.registry import PublicService, RegistryError, load_registry
from svagrant_gateway.registry.errors import ApiError, error_handler
from svagrant_gateway.registry.models import ServiceRecord
from svagrant_gateway.registry.pagination import Paginator

ROOT = Path(__file__).resolve().parents[3]
MARKER = "TEST_PRIVATE_REGISTRY_"
PUBLIC = {
    "service_id",
    "display_name",
    "type",
    "status",
    "operations",
    "policy_version",
    "accepted_issuers",
    "organisation_name",
    "domain",
}
FINGERPRINT = "deadbeef" * 8
CALLBACK = f"https://gateway.test/{MARKER}CALLBACK"


def record(service_id: str = "demo-hospital") -> dict[str, object]:
    public_key = yaml.safe_load(
        (ROOT / "registry/services/demo-hospital.yaml").read_text(encoding="utf-8")
    )["receipt_public_jwk"]
    public_key["kid"] = MARKER + "KEY"
    return {
        "service_id": service_id,
        "display_name": "Synthetic service",
        "type": "HOSPITAL",
        "status": "ACTIVE",
        "operations": ["book_appointment"],
        "policy_version": "1.0.0",
        "accepted_issuers": ["https://issuer.synthetic.test"],
        # Host names cannot carry the marker (lowercase DNS labels only).
        "organisation_name": "Synthetic Organisation (synthetic)",
        "domain": "svagrant.test",
        "certificate_fingerprint": FINGERPRINT,
        "trusted_origin": "https://service.svagrant.test",
        "verification_endpoint": f"https://service.test/{MARKER}VERIFY",
        "execution_endpoint": f"https://service.test/{MARKER}EXECUTE",
        "status_endpoint": f"https://service.test/{MARKER}STATUS",
        "receipt_public_jwk": public_key,
        "credential_formats": [MARKER + "FORMAT"],
        "allowed_callbacks": [CALLBACK],
        "timeout_seconds": 17,
        "service_auth_env": MARKER + "AUTH_ENV",
        "gateway_auth_env": MARKER + "GATEWAY_ENV",
    }


def write(
    directory: Path, value: dict[str, object], filename: str = "demo-hospital.yaml"
) -> Path:
    path = directory / filename
    path.write_text(yaml.safe_dump(value), encoding="utf-8")
    return path


def fixture_policies(directory: Path, service_id: str = "demo-hospital") -> Path:
    data = yaml.safe_load(
        (ROOT / "policies/demo-hospital/book_appointment/1.0.0.yaml").read_text(
            encoding="utf-8"
        )
    )
    data["service_id"] = service_id
    destination = directory / "policies"
    path = destination / service_id / "book_appointment/1.0.0.yaml"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(yaml.safe_dump(data), encoding="utf-8")
    return destination


def refused(directory: Path, filename: str) -> str:
    with pytest.raises(RegistryError) as caught:
        load_registry(directory)
    message = str(caught.value)
    assert filename in message
    assert MARKER not in message
    return message


def test_registry_public_model_has_exactly_nine_fields() -> None:
    assert len(PUBLIC) == 9
    assert set(PublicService.model_fields) == PUBLIC
    assert not issubclass(ServiceRecord, PublicService)
    assert "timeout_seconds" not in PublicService.model_fields
    assert "certificate_fingerprint" not in PublicService.model_fields
    assert "allowed_callbacks" not in PublicService.model_fields


def test_registry_private_markers_never_reach_either_route_or_headers(
    tmp_path: Path,
) -> None:
    write(tmp_path, record())
    registry = load_registry(tmp_path)
    assert MARKER in registry.private("demo-hospital").verification_endpoint
    assert MARKER in registry.private("demo-hospital").status_endpoint
    assert registry.private("demo-hospital").gateway_auth_env == MARKER + "GATEWAY_ENV"
    with TestClient(
        create_app(
            registry_directory=tmp_path, policy_directory=fixture_policies(tmp_path)
        )
    ) as client:
        for path in ("/api/v1/services", "/api/v1/services/demo-hospital"):
            response = client.get(path)
            assert response.status_code == 200
            assert MARKER not in response.text
            assert MARKER not in str(response.headers)
            for private in (FINGERPRINT, CALLBACK):
                assert private not in response.text
                assert private not in str(response.headers)
            service = (
                response.json()["items"][0]
                if path.endswith("services")
                else response.json()
            )
            assert set(service) == PUBLIC
            assert "timeout_seconds" not in service


def test_registry_unknown_field_stops_loading_without_echoing_value(
    tmp_path: Path,
) -> None:
    value = record()
    value["unexpected"] = MARKER + "EXTRA"
    write(tmp_path, value)
    refused(tmp_path, "demo-hospital.yaml")


def test_registry_duplicate_yaml_mapping_key_is_refused(tmp_path: Path) -> None:
    text = yaml.safe_dump(record())
    text += f"\nverification_endpoint: https://service.test/{MARKER}OVERRIDE\n"
    (tmp_path / "demo-hospital.yaml").write_text(text, encoding="utf-8")
    refused(tmp_path, "demo-hospital.yaml")


def test_registry_duplicate_service_id_is_detected_before_filename_validation(
    tmp_path: Path,
) -> None:
    write(tmp_path, record())
    write(tmp_path, record(), "z-duplicate.yaml")
    assert "Duplicate registry service" in refused(tmp_path, "z-duplicate.yaml")


def test_registry_filename_must_match_service_id(tmp_path: Path) -> None:
    write(tmp_path, record(), "wrong.yaml")
    message = refused(tmp_path, "wrong.yaml")
    assert "demo-hospital" not in message


@pytest.mark.parametrize(
    "field",
    (
        "trusted_origin",
        "verification_endpoint",
        "execution_endpoint",
        "status_endpoint",
        "allowed_callbacks",
    ),
)
def test_registry_non_dev_http_endpoint_is_refused(tmp_path: Path, field: str) -> None:
    value = record()
    endpoint = f"http://untrusted.example/{MARKER}VERIFY"
    if field == "trusted_origin":
        endpoint = "http://untrusted.example"
    value[field] = [endpoint] if field == "allowed_callbacks" else endpoint
    write(tmp_path, value)
    refused(tmp_path, "demo-hospital.yaml")


@pytest.mark.parametrize("tag", ("object", "tuple"))
def test_registry_python_yaml_tags_are_refused(tmp_path: Path, tag: str) -> None:
    if tag == "tuple":
        value = yaml.safe_dump(record()).replace(
            "operations:\n- book_appointment",
            "operations: !!python/tuple [book_appointment]",
        )
    else:
        # UnsafeLoader would construct a valid registry dict, not an invalid root
        # object that Pydantic could reject independently of the YAML guard.
        value = "!!python/object/new:builtins.dict\n" + yaml.safe_dump(
            {"dictitems": record()}
        )
    (tmp_path / "demo-hospital.yaml").write_text(value, encoding="utf-8")
    refused(tmp_path, "demo-hospital.yaml")


def test_registry_missing_required_field_is_refused(tmp_path: Path) -> None:
    value = record()
    value.pop("execution_endpoint")
    write(tmp_path, value)
    refused(tmp_path, "demo-hospital.yaml")


def test_registry_demo_files_and_routes_load_without_private_fields() -> None:
    registry = load_registry(ROOT / "registry/services")
    assert [service.service_id for service in registry.public_list()] == [
        "demo-attendant",
        "demo-hospital",
    ]
    with TestClient(create_app()) as client:
        response = client.get("/api/v1/services")
        assert response.status_code == 200
        assert [service["service_id"] for service in response.json()["items"]] == [
            "demo-attendant",
            "demo-hospital",
        ]
        assert response.json()["next_cursor"] is None


def test_registry_unknown_service_has_fixed_not_found_error() -> None:
    with TestClient(create_app()) as client:
        response = client.get("/api/v1/services/unknown")
    assert response.status_code == 404
    assert response.json() == {"error": {"code": "NOT_FOUND", "message": "Not found"}}


@pytest.mark.parametrize("limit", ("0", "101", MARKER + "INVALID_LIMIT"))
def test_registry_invalid_limits_have_no_input_echo(limit: str) -> None:
    with TestClient(create_app()) as client:
        response = client.get("/api/v1/services", params={"limit": limit})
    assert response.status_code == 422
    assert response.json() == {
        "error": {"code": "VALIDATION_ERROR", "message": "Invalid request"}
    }
    assert MARKER not in response.text


def test_registry_pagination_is_stable_and_tampered_cursors_fail() -> None:
    with TestClient(create_app()) as client:
        first = client.get("/api/v1/services", params={"limit": 1})
        assert first.status_code == 200
        page = first.json()
        assert [service["service_id"] for service in page["items"]] == [
            "demo-attendant"
        ]
        cursor = page["next_cursor"]
        assert isinstance(cursor, str) and cursor
        second = client.get("/api/v1/services", params={"limit": 1, "cursor": cursor})
        assert second.status_code == 200
        assert [service["service_id"] for service in second.json()["items"]] == [
            "demo-hospital"
        ]
        assert second.json()["next_cursor"] is None
        # Another real key isolates HMAC validation from unknown-key rejection.
        payload = base64.urlsafe_b64encode(b"demo-hospital").rstrip(b"=").decode()
        changed = payload + "." + cursor.split(".")[1]
        bad = client.get("/api/v1/services", params={"limit": 1, "cursor": changed})
        assert bad.status_code == 422
        assert bad.json()["error"]["code"] == "VALIDATION_ERROR"


def test_registry_private_jwk_and_unsafe_url_components_are_refused(
    tmp_path: Path,
) -> None:
    for endpoint in [
        "file:///private",
        "ftp://service.test/verify",
        "https://user:password@service.test/verify",
        "https://service.test/verify#fragment",
    ]:
        value = record()
        value["verification_endpoint"] = endpoint
        write(tmp_path, value)
        refused(tmp_path, "demo-hospital.yaml")
    value = record()
    value["receipt_public_jwk"]["d"] = MARKER + "PRIVATE_SCALAR"
    write(tmp_path, value)
    refused(tmp_path, "demo-hospital.yaml")
    value = record()
    value["trusted_origin"] = "https://service.test/not-an-origin"
    write(tmp_path, value)
    refused(tmp_path, "demo-hospital.yaml")


def test_registry_invalid_configuration_prevents_startup_and_missing_directories_fail(
    tmp_path: Path,
) -> None:
    value = record()
    value["unexpected"] = MARKER + "STARTUP"
    write(tmp_path, value)
    with pytest.raises(RegistryError) as caught:
        with TestClient(create_app(registry_directory=tmp_path)):
            pass
    assert MARKER not in str(caught.value)
    assert "demo-hospital.yaml" in str(caught.value)
    with pytest.raises(RegistryError):
        load_registry(tmp_path / "missing")


def test_registry_directory_comes_from_configuration_not_query(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write(tmp_path, record("configured-service"), "configured-service.yaml")
    monkeypatch.setenv("SVAGRANT_REGISTRY_DIR", str(tmp_path))
    with TestClient(
        create_app(policy_directory=fixture_policies(tmp_path, "configured-service"))
    ) as client:
        response = client.get(
            "/api/v1/services", params={"directory": "untrusted-input"}
        )
    assert response.status_code == 200
    assert [item["service_id"] for item in response.json()["items"]] == [
        "configured-service"
    ]


def test_registry_empty_directory_setting_uses_default(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("SVAGRANT_REGISTRY_DIR", "")
    with TestClient(create_app()) as client:
        response = client.get("/api/v1/services")
    assert response.status_code == 200
    assert [item["service_id"] for item in response.json()["items"]] == [
        "demo-attendant",
        "demo-hospital",
    ]


def test_registry_pagination_context_bounds_and_canonical_tokens() -> None:
    paginator = Paginator()
    page = paginator.page(["a", "b"], 1, None, str, namespace="services")
    assert page.next_cursor is not None
    for cursor in ["", "invalid", page.next_cursor + "="]:
        with pytest.raises(ApiError) as caught:
            paginator.page(["a", "b"], 1, cursor, str, namespace="services")
        assert caught.value.code == "VALIDATION_ERROR"
    with pytest.raises(ApiError):
        paginator.page(["a", "b"], 1, page.next_cursor, str, namespace="another-list")
    with pytest.raises(ApiError):
        Paginator().page(["a", "b"], 1, page.next_cursor, str, namespace="services")
    for limit in [0, 101, True]:
        with pytest.raises(ApiError):
            paginator.page(["a", "b"], limit, None, str, namespace="services")


@pytest.mark.parametrize(
    "error,status,code,message",
    [
        (
            HTTPException(401, detail=MARKER + "AUTH_DETAIL"),
            401,
            "UNAUTHENTICATED",
            "Authentication required",
        ),
        (
            HTTPException(403, detail=MARKER + "FORBIDDEN_DETAIL"),
            403,
            "FORBIDDEN",
            "Access denied",
        ),
        (
            HTTPException(404, detail=MARKER + "NOT_FOUND_DETAIL"),
            404,
            "NOT_FOUND",
            "Not found",
        ),
        (RuntimeError(MARKER + "EXCEPTION"), 500, "INTERNAL_ERROR", "Internal error"),
        (ApiError(MARKER + "UNKNOWN_CODE"), 500, "INTERNAL_ERROR", "Internal error"),
    ],
)
def test_registry_shared_error_handler_never_echoes_exception_details(
    error: Exception, status: int, code: str, message: str
) -> None:
    response = asyncio.run(error_handler(Request({"type": "http"}), error))
    assert response.status_code == status
    assert json.loads(response.body) == {"error": {"code": code, "message": message}}
    assert MARKER.encode() not in response.body


@pytest.mark.parametrize(
    "case,status,code,message",
    [
        ("missing", 404, "NOT_FOUND", "Not found"),
        ("method", 405, "METHOD_NOT_ALLOWED", "Method not allowed"),
        ("cursor", 422, "VALIDATION_ERROR", "Invalid request"),
        ("internal", 500, "INTERNAL_ERROR", "Internal error"),
    ],
)
def test_registry_real_request_errors_are_sanitized(
    case: str, status: int, code: str, message: str
) -> None:
    app = create_app()
    internal_path = f"/{MARKER}INTERNAL"

    @app.get(internal_path)
    def explode() -> None:
        raise RuntimeError(MARKER + "EXCEPTION_DETAIL")

    with TestClient(app, raise_server_exceptions=False) as client:
        if case == "missing":
            response = client.get(f"/{MARKER}MISSING")
        elif case == "method":
            response = client.post("/api/v1/services", json={"input": MARKER + "BODY"})
        elif case == "cursor":
            response = client.get(
                "/api/v1/services", params={"cursor": MARKER + "x" * 300}
            )
        else:
            response = client.get(internal_path)
    assert response.status_code == status
    assert response.headers["content-type"].startswith("application/json")
    assert response.json() == {"error": {"code": code, "message": message}}
    assert MARKER not in response.text
    assert MARKER not in str(response.headers)
    if case == "method":
        assert "GET" in {
            value.strip() for value in response.headers["allow"].split(",")
        }


def test_registry_unmapped_http_error_uses_fixed_code_status_and_no_headers() -> None:
    app = create_app()
    path = f"/{MARKER}UNMAPPED"

    @app.get(path)
    def unmapped() -> None:
        raise HTTPException(
            418, detail=MARKER, headers={"Allow": "GET", "X-Private": MARKER}
        )

    with TestClient(app, raise_server_exceptions=False) as client:
        response = client.get(path)
    assert response.status_code == 500
    assert response.json() == {
        "error": {"code": "INTERNAL_ERROR", "message": "Internal error"}
    }
    assert "allow" not in response.headers
    assert MARKER not in str(response.headers)
    assert MARKER not in response.text


@pytest.mark.parametrize("allow", ("GET, POST", MARKER + "UNSAFE_METHOD"))
def test_registry_method_error_forwards_only_valid_allow_header(allow: str) -> None:
    app = create_app()
    path = f"/{MARKER}ALLOW"

    @app.get(path)
    def method_error() -> None:
        raise HTTPException(
            405,
            detail=MARKER,
            headers={
                "Allow": allow,
                "X-Private": MARKER,
                "Set-Cookie": MARKER,
                "Authorization": MARKER,
            },
        )

    with TestClient(app, raise_server_exceptions=False) as client:
        response = client.get(path)
    assert response.status_code == 405
    assert response.json()["error"]["code"] == "METHOD_NOT_ALLOWED"
    assert MARKER not in response.text
    assert MARKER not in str(response.headers)
    for name in ("x-private", "set-cookie", "authorization"):
        assert name not in response.headers
    if allow == "GET, POST":
        assert response.headers["allow"] == "GET, POST"
    else:
        assert "allow" not in response.headers


def test_U7_fingerprint_matches_receipt_key() -> None:
    """Each pinned fingerprint is the SPKI SHA-256 of the key the service signs with."""
    files = sorted((ROOT / "registry/services").glob("*.yaml"))
    assert files
    for path in files:
        config = yaml.safe_load(path.read_text(encoding="utf-8"))
        jwk = config["receipt_public_jwk"]
        assert jwk["kty"] == "EC" and jwk["crv"] == "P-256"
        x = base64.urlsafe_b64decode(jwk["x"] + "=" * (-len(jwk["x"]) % 4))
        y = base64.urlsafe_b64decode(jwk["y"] + "=" * (-len(jwk["y"]) % 4))
        key = ec.EllipticCurvePublicKey.from_encoded_point(
            ec.SECP256R1(), b"\x04" + x + y
        )
        der = key.public_bytes(
            serialization.Encoding.DER,
            serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        assert config["certificate_fingerprint"] == hashlib.sha256(der).hexdigest(), (
            path.name
        )
