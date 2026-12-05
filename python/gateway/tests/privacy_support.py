"""Shared synthetic marker assertion for gateway rows, logs and responses."""

import json
from pathlib import Path


def marker_values() -> list[str]:
    fixture = Path(__file__).resolve().parents[3] / "fixtures/identities.test.json"

    def markers(value: object) -> list[str]:
        if isinstance(value, str):
            return [value] if "TEST_PRIVATE_" in value else []
        if isinstance(value, dict):
            return [item for child in value.values() for item in markers(child)]
        if isinstance(value, list):
            return [item for child in value for item in markers(child)]
        return []

    return markers(json.loads(fixture.read_text()))


def assert_no_markers(text: str) -> None:
    assert "TEST_PRIVATE_" not in text
    assert all(value not in text for value in marker_values())
