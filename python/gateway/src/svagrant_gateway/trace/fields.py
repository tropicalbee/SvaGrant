"""The one allow-list for what a recorded call may hold (PRIV-01, PRIV-06).

A value is kept only when its field name is listed and the value is a reference, a
time, a small number or a word the registry and policies already publish. Anything
else loses its value, and an unlisted field loses its name too.
"""

from collections.abc import Mapping
from datetime import datetime
from uuid import UUID

OTHER_FIELD = "other_field"
OTHER_VALUE = "other_value"

REFERENCES = frozenset(
    "workflow_id subject_ref agent_ref operation_ref request_id grant_id "
    "execution_id invitation_id consent_request_id verification_request_id "
    "receipt_ref intent_ref challenge_ref verifier_challenge_ref "
    "service_result_ref wallet_event_ref".split()
)
WORDS = frozenset(
    "service_id operation purpose policy_version method verification_method "
    "assurance_level status state decision grant_type code".split()
)
CLAIM_LISTS = frozenset({"requested_claims", "approved_claims", "required_claims"})
TIMES = frozenset({"expires_at", "created_at", "updated_at", "issued_at"})
NUMBERS = frozenset({"intent_version"})
NESTED = frozenset({"operations", "items", "error"})

MAX_ITEMS = 10
MAX_DEPTH = 3


def _word(value: object, words: frozenset[str]) -> str:
    return value if isinstance(value, str) and value in words else OTHER_VALUE


def _value(name: str, value: object, words: frozenset, claims: frozenset) -> object:
    if value is None:
        return None
    if name in CLAIM_LISTS:
        if not isinstance(value, list):
            return OTHER_VALUE
        return [_word(item, claims) for item in value[:MAX_ITEMS]]
    if name in WORDS:
        return _word(value, words)
    if name in NUMBERS:
        return value if type(value) is int and 0 <= value < 1_000_000 else OTHER_VALUE
    if not isinstance(value, str):
        return OTHER_VALUE
    try:
        if name in REFERENCES:
            return str(UUID(value))
        moment = datetime.fromisoformat(value)
    except ValueError:
        return OTHER_VALUE
    # A full instant of our own time, so a date of birth never passes as one.
    if moment.tzinfo is None or moment.year < 2025:
        return OTHER_VALUE
    return moment.isoformat()


def summarize(
    body: object, words: frozenset[str], claims: frozenset[str], depth: int = 0
) -> object:
    if isinstance(body, list):
        return [summarize(item, words, claims, depth) for item in body[:MAX_ITEMS]]
    if not isinstance(body, Mapping) or depth > MAX_DEPTH:
        return {}
    kept: dict[str, object] = {}
    for name, value in body.items():
        if name in NESTED:
            kept[name] = summarize(value, words, claims, depth + 1)
        elif name in REFERENCES | WORDS | CLAIM_LISTS | TIMES | NUMBERS:
            kept[name] = _value(name, value, words, claims)
        else:
            kept[OTHER_FIELD] = None
    return kept


def flatten(value: object, path: str = "") -> list[tuple[str, str | None]]:
    """Rows of one short value each; an empty list or object keeps a marker."""
    if isinstance(value, (dict, list)):
        if not value:
            return [(path, "{}" if isinstance(value, dict) else "[]")]
        pairs = value.items() if isinstance(value, dict) else enumerate(value)
        return [
            row
            for key, item in pairs
            for row in flatten(item, f"{path}.{key}" if path else str(key))
        ]
    return [(path, None if value is None else str(value))]


def unflatten(rows: list[tuple[str, str | None]]) -> dict:
    root: dict = {}
    for path, value in rows:
        if not path:
            continue
        *parents, last = path.split(".")
        node = root
        for part in parents:
            node = node.setdefault(part, {})
        if value == "{}" or value == "[]":
            node[last] = {} if value == "{}" else []
        elif value is not None and last in NUMBERS and value.isdigit():
            node[last] = int(value)
        else:
            node[last] = value

    def lists(node: object) -> object:
        if not isinstance(node, dict):
            return node
        if node and all(key.isdigit() for key in node):
            return [lists(node[key]) for key in sorted(node, key=int)]
        return {key: lists(item) for key, item in node.items()}

    return {key: lists(item) for key, item in root.items()}
