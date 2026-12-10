"""OVSE-style registration fields: organisation name, domain, key pin, callbacks."""

import logging
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError
from test_registry import FINGERPRINT, MARKER, ROOT, record, refused, write

from svagrant_gateway.registry import PublicService, load_registry
from svagrant_gateway.registry.models import ServiceRecord

NEW_FIELDS = ("organisation_name", "domain", "certificate_fingerprint")
ALLOWED = "https://gateway.test/callbacks/receipt"
DEV_ALLOWED = "http://gateway.svagrant.localhost/api/v1/verifications/receipt"


def changed(**changes: object) -> dict[str, object]:
    value = record()
    value.update(changes)
    return value


def error_locations(value: dict[str, object]) -> set[tuple[object, ...]]:
    with pytest.raises(ValidationError) as caught:
        ServiceRecord.model_validate(value)
    # Only the field name: list items report ("allowed_callbacks", index).
    return {tuple(item["loc"][:1]) for item in caught.value.errors()}


def assert_refused_everywhere(
    tmp_path: Path, value: dict[str, object], location: tuple[object, ...]
) -> None:
    # The model names the field at fault, and the loader refuses the same file.
    assert error_locations(value) == {location}
    write(tmp_path, value)
    refused(tmp_path, "demo-hospital.yaml")


def test_registry_ovse_valid_entry_loads_with_private_and_public_views(
    tmp_path: Path,
) -> None:
    write(tmp_path, changed(organisation_name="Demo Hospital (synthetic)"))
    registry = load_registry(tmp_path)
    private = registry.private("demo-hospital")
    assert private.organisation_name == "Demo Hospital (synthetic)"
    assert private.domain == "svagrant.test"
    assert private.certificate_fingerprint == FINGERPRINT
    public = registry.public("demo-hospital")
    assert public.organisation_name == "Demo Hospital (synthetic)"
    assert public.domain == "svagrant.test"
    assert len(PublicService.model_fields) == 9
    assert "certificate_fingerprint" not in public.model_dump()
    assert "allowed_callbacks" not in public.model_dump()


@pytest.mark.parametrize("field", NEW_FIELDS)
def test_registry_ovse_missing_field_is_refused(tmp_path: Path, field: str) -> None:
    value = record()
    value.pop(field)
    assert_refused_everywhere(tmp_path, value, (field,))


@pytest.mark.parametrize(
    "name",
    (
        "",
        "x" * 256,
        "Hospital\nName",
        "Hospital\x7fName",
        "Hospital\x00",
        " Hospital",
        "Hospital‮Name",
        "Hospital​Name",
        "Hospital\u0085Name",
        "Hospital Name",
        "Hospital Name",
    ),
)
def test_registry_ovse_organisation_name_bad_values_are_refused(
    tmp_path: Path, name: str
) -> None:
    assert_refused_everywhere(
        tmp_path, changed(organisation_name=name), ("organisation_name",)
    )


def test_registry_ovse_organisation_name_limits_are_accepted() -> None:
    for name in ("x", "x" * 255, "Demo Hospital (synthetic)"):
        ServiceRecord.model_validate(changed(organisation_name=name))


@pytest.mark.parametrize(
    "domain",
    (
        "SVAGRANT.test",
        "https://svagrant.test",
        "svagrant.test:8080",
        "svagrant.test/path",
        "user@svagrant.test",
        "*.svagrant.test",
        "svagrant",
        "a" * 64 + ".test",
        "svagrant.tést",
        "svagrant.test.",
        ".svagrant.test",
        "-svagrant.test",
        "svagrant-.test",
        "svagrant..test",
        "svagrant.test\n",
        "127.0.0.1",
        "svagrant.123",
        "",
        ".".join(["abcdefghi"] * 26) + ".test",
    ),
)
def test_registry_ovse_domain_bad_values_are_refused(
    tmp_path: Path, domain: str
) -> None:
    value = changed(domain=domain)
    assert ("domain",) in error_locations(value)
    write(tmp_path, value)
    refused(tmp_path, "demo-hospital.yaml")


def test_registry_ovse_domain_edges_are_accepted() -> None:
    longest = ".".join(["a" * 63, "b" * 63, "c" * 63, "d" * 61])
    assert len(longest) == 253
    for domain in (
        "svagrant.localhost",
        "svagrant.test",
        "a-b.example.test",
        "svagrant.x1",
    ):
        ServiceRecord.model_validate(
            changed(domain=domain, trusted_origin=f"https://{domain}")
        )
    # Only the domain rule is under test; the origin cannot be this long.
    assert ("domain",) not in error_locations(changed(domain=longest))


@pytest.mark.parametrize(
    "domain,origin",
    (
        ("svagrant.localhost", "http://evilsvagrant.localhost"),
        ("svagrant.localhost", "http://example.test"),
        ("svagrant.localhost", "http://svagrant.localhost.evil.test"),
    ),
)
def test_registry_ovse_trusted_origin_outside_domain_is_refused(
    tmp_path: Path, domain: str, origin: str
) -> None:
    value = changed(domain=domain, trusted_origin=origin)
    assert error_locations(value) == {()}
    write(tmp_path, value)
    refused(tmp_path, "demo-hospital.yaml")


@pytest.mark.parametrize(
    "origin", ("http://Svagrant.localhost", "http://hospital.SVAGRANT.localhost")
)
def test_registry_ovse_trusted_origin_with_uppercase_is_refused(
    tmp_path: Path, origin: str
) -> None:
    value = changed(domain="svagrant.localhost", trusted_origin=origin)
    assert_refused_everywhere(tmp_path, value, ("trusted_origin",))


@pytest.mark.parametrize(
    "origin",
    (
        "http://svagrant.localhost",
        "http://hospital.svagrant.localhost",
        "http://hospital.svagrant.localhost:3003",
    ),
)
def test_registry_ovse_trusted_origin_equal_or_below_domain_is_accepted(
    origin: str,
) -> None:
    ServiceRecord.model_validate(
        changed(domain="svagrant.localhost", trusted_origin=origin)
    )


@pytest.mark.parametrize(
    "fingerprint",
    (
        "a" * 63,
        "a" * 65,
        "A" * 64,
        "DEADBEEF" * 8,
        ":".join(["ab"] * 32),
        "sha256:" + "a" * 64,
        "g" + "a" * 63,
        "a" * 64 + "\n",
        " " + "a" * 63,
        "",
    ),
)
def test_registry_ovse_fingerprint_bad_values_are_refused(
    tmp_path: Path, fingerprint: str
) -> None:
    assert_refused_everywhere(
        tmp_path,
        changed(certificate_fingerprint=fingerprint),
        ("certificate_fingerprint",),
    )


def test_registry_ovse_fingerprint_lowercase_hex_is_accepted() -> None:
    ServiceRecord.model_validate(
        changed(certificate_fingerprint="0123456789abcdef" * 4)
    )


def long_callback() -> str:
    prefix = "https://example.test/"
    return prefix + "a" * (512 - len(prefix))


@pytest.mark.parametrize(
    "callbacks",
    (
        ["http://example.com/cb"],
        ["http://localhost/cb"],
        ["ftp://example.test/cb"],
        ["file:///cb"],
        ["https://user@example.test/cb"],
        ["https://user:secret@example.test/cb"],
        ["https://example.test/cb?x=1"],
        ["https://example.test/cb?"],
        ["https://example.test/cb#part"],
        ["https://example.test/cb#"],
        ["https://example.test/*"],
        ["https://*.example.test/cb"],
        ["https://example.test/c b"],
        ["https://example.test/cb\n"],
        ["https:///cb"],
        ["https://example.test:99999/cb"],
        [ALLOWED, ALLOWED],
        [long_callback() + "a"],
    ),
)
def test_registry_ovse_callback_bad_values_are_refused(
    tmp_path: Path, callbacks: list[str]
) -> None:
    assert_refused_everywhere(
        tmp_path, changed(allowed_callbacks=callbacks), ("allowed_callbacks",)
    )


@pytest.mark.parametrize(
    "callbacks",
    (
        [],
        [ALLOWED],
        [DEV_ALLOWED],
        ["http://example.test/cb"],
        [long_callback()],
        [ALLOWED, DEV_ALLOWED],
    ),
)
def test_registry_ovse_callback_good_values_are_accepted(
    callbacks: list[str],
) -> None:
    value = ServiceRecord.model_validate(changed(allowed_callbacks=callbacks))
    assert list(value.allowed_callbacks) == callbacks


def callback_registry(tmp_path: Path):
    write(tmp_path, changed(allowed_callbacks=[ALLOWED, DEV_ALLOWED]))
    return load_registry(tmp_path)


@pytest.mark.parametrize("url", (ALLOWED, DEV_ALLOWED))
def test_registry_ovse_callback_allowed_accepts_exact_entries(
    tmp_path: Path, url: str
) -> None:
    assert callback_registry(tmp_path).callback_allowed("demo-hospital", url) is True


@pytest.mark.parametrize(
    "url",
    (
        "https://GATEWAY.test/callbacks/receipt",
        "HTTPS://gateway.test/callbacks/receipt",
        ALLOWED + "/",
        ALLOWED + "?x=1",
        ALLOWED + "#f",
        "https://gateway.test:444/callbacks/receipt",
        "https://gateway.test:443/callbacks/receipt",
        "https://gateway.test/callbacks/RECEIPT",
        "https://gateway.test/callbacks/other",
        ALLOWED[:-1],
        "https://gateway.test",
        ALLOWED + "/more",
        ALLOWED + "x",
        " " + ALLOWED,
        ALLOWED + " ",
        "",
    ),
)
def test_registry_ovse_callback_allowed_is_exact_match_only(
    tmp_path: Path, url: str
) -> None:
    assert callback_registry(tmp_path).callback_allowed("demo-hospital", url) is False


@pytest.mark.parametrize("url", (None, 5, b"https://gateway.test/callbacks/receipt"))
def test_registry_ovse_callback_allowed_wrong_types_are_false(
    tmp_path: Path, url: object
) -> None:
    registry = callback_registry(tmp_path)
    untyped_url: Any = url
    listed: Any = [ALLOWED]
    assert registry.callback_allowed("demo-hospital", untyped_url) is False
    assert registry.callback_allowed("demo-hospital", listed) is False


def test_registry_ovse_callback_allowed_empty_list_allows_nothing(
    tmp_path: Path,
) -> None:
    write(tmp_path, changed(allowed_callbacks=[]))
    assert load_registry(tmp_path).callback_allowed("demo-hospital", ALLOWED) is False


def test_registry_ovse_callback_allowed_unknown_service_raises_key_error(
    tmp_path: Path,
) -> None:
    with pytest.raises(KeyError):
        callback_registry(tmp_path).callback_allowed("unknown", ALLOWED)


def test_registry_ovse_malformed_entry_is_not_skipped_beside_a_valid_one(
    tmp_path: Path,
) -> None:
    write(tmp_path, record("demo-hospital"))
    bad = changed(service_id="demo-attendant", certificate_fingerprint="xyz")
    write(tmp_path, bad, "demo-attendant.yaml")
    assert "demo-attendant.yaml" in refused(tmp_path, "demo-attendant.yaml")


@pytest.mark.parametrize(
    "field,bad",
    (
        ("domain", MARKER + "DOMAIN.test"),
        ("certificate_fingerprint", MARKER + "f" * 64),
        ("organisation_name", MARKER + "\nNAME"),
        ("allowed_callbacks", [f"ftp://example.test/{MARKER}CALLBACK"]),
    ),
)
def test_registry_ovse_errors_never_echo_values(
    tmp_path: Path, caplog: pytest.LogCaptureFixture, field: str, bad: object
) -> None:
    write(tmp_path, changed(**{field: bad}))
    with caplog.at_level(logging.DEBUG):
        message = refused(tmp_path, "demo-hospital.yaml")
    assert MARKER not in message
    assert MARKER not in caplog.text
    assert "f" * 64 not in message


def test_registry_ovse_demo_files_carry_the_new_fields() -> None:
    registry = load_registry(ROOT / "registry/services")
    fingerprints = set()
    for service_id in ("demo-attendant", "demo-hospital"):
        private = registry.private(service_id)
        assert private.domain == "svagrant.localhost"
        assert "synthetic" in private.organisation_name.lower()
        fingerprints.add(private.certificate_fingerprint)
        for callback in private.allowed_callbacks:
            assert registry.callback_allowed(service_id, callback)
    assert len(fingerprints) == 2
