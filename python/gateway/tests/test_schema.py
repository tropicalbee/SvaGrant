"""PRIV-06 schema restrictions, checked independently on models and migration SQL."""

import io
import re
from pathlib import Path
from uuid import UUID

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import (
    Boolean,
    CheckConstraint,
    DateTime,
    Integer,
    String,
    Uuid,
)

from svagrant_gateway.db.models import Base


def test_AUTH_07_FIX_MINOR_operation_unique_in_model_and_migration():
    table = Base.metadata.tables["workflow_operations"]
    (index,) = [i for i in table.indexes if i.unique]
    assert tuple(index.columns.keys()) == ("workflow_id", "operation")
    assert str(index.dialect_options["postgresql"]["where"]) == "state <> 'CANCELLED'"
    assert (
        "CREATE UNIQUE INDEX uq_workflow_operations_workflow_operation "
        "ON workflow_operations (workflow_id, operation) WHERE state <> 'CANCELLED'"
    ) in offline_sql()


TABLES = {
    "idempotency_keys",
    "citizen_sessions",
    "used_citizen_assertions",
    "users",
    "agents",
    "services",
    "service_policies",
    "workflows",
    "workflow_operations",
    "participants",
    "delegation_grants",
    "consent_requests",
    "consent_request_claims",
    "consent_events",
    "verification_requests",
    "verification_receipts",
    "operation_executions",
    "invitations",
    "audit_events",
    "call_records",
    "call_record_fields",
}
WORKFLOW = (
    "DRAFT",
    "AWAITING_DELEGATION",
    "ACTIVE",
    "AWAITING_PRIVATE_INPUT",
    "AWAITING_CONSENT",
    "AWAITING_VERIFICATION",
    "AWAITING_OPERATION_APPROVAL",
    "READY_FOR_EXECUTION",
    "EXECUTING",
    "COMPLETED",
    "PARTIALLY_COMPLETED",
    "CANCELLED",
    "FAILED",
    "EXPIRED",
)
STATES = {
    "idempotency_keys": ("IN_FLIGHT", "COMPLETED"),
    "workflows": WORKFLOW,
    "workflow_operations": tuple(
        s
        for s in WORKFLOW
        if s not in {"DRAFT", "AWAITING_DELEGATION", "PARTIALLY_COMPLETED"}
    ),
    "participants": tuple(
        s
        for s in WORKFLOW
        if s not in {"DRAFT", "AWAITING_DELEGATION", "PARTIALLY_COMPLETED"}
    ),
    "consent_requests": (
        "PENDING",
        "APPROVED",
        "REJECTED",
        "EXPIRED",
        "CANCELLED",
        "SUPERSEDED",
    ),
    "delegation_grants": (
        "PROPOSED",
        "ACTIVE",
        "REVOKED",
        "EXPIRED",
        "RESERVED",
        "CONSUMED",
        "CANCELLED",
    ),
    "verification_requests": (
        "NOT_STARTED",
        "REQUEST_CREATED",
        "AWAITING_PRESENTATION",
        "PRESENTATION_RECEIVED",
        "VERIFIED",
        "REJECTED",
        "EXPIRED",
    ),
    "operation_executions": (
        "NOT_STARTED",
        "AUTHORIZED",
        "IN_PROGRESS",
        "SUCCEEDED",
        "FAILED",
        "UNKNOWN",
    ),
}
FORBIDDEN = re.compile(
    r"presentation|sd_jwt|disclosure|private|jwk|secret|password|aadhaar|credential|"
    r"token|holder|claim_value|jwt|payload|raw|body",
    re.I,
)
ALLOWED_NAMES = {"token_sha256", "idempotency_key"}
# Columns added to an existing table by a later migration (ADR-030).
ALTERED = {
    "users": {"guest_expires_at", "calendar_ref"},
    "consent_requests": {"desk_ticket"},
    "operation_executions": {"pass_code", "cancelled_at"},
    "citizen_sessions": {"reauthenticated_at"},
    "audit_events": {"chain_seq", "prev_sha256", "row_sha256"},
    "invitations": {"service_ref", "operation", "appointment_ref"},
    "verification_requests": {"verification_method"},
    "verification_receipts": {"assurance_level"},
    "workflows": {"demonstration"},
}
NAMED_CHECKS = [
    (
        "citizen_sessions",
        "ck_citizen_sessions_token_sha256",
        "token_sha256 ~ '^[0-9a-f]{64}$'",
    ),
    (
        "citizen_sessions",
        "ck_citizen_sessions_csrf_sha256",
        "csrf_sha256 ~ '^[0-9a-f]{64}$'",
    ),
    (
        "used_citizen_assertions",
        "ck_used_citizen_assertions_jti_sha256",
        "jti_sha256 ~ '^[0-9a-f]{64}$'",
    ),
    (
        "service_policies",
        "ck_service_policies_sha256",
        "policy_sha256 ~ '^[0-9a-f]{64}$'",
    ),
    ("invitations", "ck_invitations_token_sha256", "token_sha256 ~ '^[0-9a-f]{64}$'"),
    (
        "verification_receipts",
        "ck_receipts_token_sha256",
        "token_sha256 ~ '^[0-9a-f]{64}$'",
    ),
    (
        "verification_receipts",
        "ck_receipts_result",
        "result IN ('VERIFIED', 'REJECTED')",
    ),
    (
        "verification_receipts",
        "ck_receipts_verification_method",
        "verification_method IN ('sd_jwt_demo', 'assisted_manual')",
    ),
    (
        "delegation_grants",
        "ck_grants_execution_limit",
        "execution_count <= max_executions",
    ),
]


def offline_sql() -> str:
    gateway = Path(__file__).resolve().parents[1]
    buffer = io.StringIO()
    config = Config(str(gateway / "alembic.ini"), output_buffer=buffer)
    command.upgrade(config, "head", sql=True)
    return buffer.getvalue()


def test_priv06_metadata_allows_only_bounded_noncredential_columns() -> None:
    assert set(Base.metadata.tables) == TABLES
    offenders = []
    for table in Base.metadata.tables.values():
        for column in table.columns:
            kind = column.type
            allowed = type(kind) in (Uuid, Boolean, Integer, DateTime, String)
            if isinstance(kind, String):
                allowed = (
                    allowed and kind.length is not None and 1 <= kind.length <= 255
                )
            if isinstance(kind, DateTime):
                allowed = allowed and kind.timezone
            if isinstance(kind, Uuid):
                allowed = allowed and kind.native_uuid
            if not allowed or (
                column.name not in ALLOWED_NAMES and FORBIDDEN.search(column.name)
            ):
                offenders.append(f"{table.name}.{column.name}")
    assert offenders == []


def test_priv06_primary_keys_and_foreign_keys_are_uuid_references() -> None:
    for table in Base.metadata.tables.values():
        assert len(table.primary_key.columns) == 1, table.name
        key = next(iter(table.primary_key.columns))
        assert isinstance(key.type, Uuid), table.name
        assert key.default is not None and key.default.is_callable, table.name
        first = key.default.arg(None)
        second = key.default.arg(None)
        assert isinstance(first, UUID) and first.version == 4, table.name
        assert isinstance(second, UUID) and second.version == 4, table.name
        assert first != second, table.name
        for foreign in table.foreign_keys:
            assert isinstance(foreign.parent.type, Uuid)
            assert foreign.column.primary_key


def state_values(check: str) -> set[str]:
    assert re.fullmatch(r"state IN \('[A-Z_]+'(?:, '[A-Z_]+')*\)", check), check
    return set(re.findall(r"'([A-Z_]+)'", check))


def test_priv06_state_checks_match_architecture_exactly() -> None:
    found = {t.name for t in Base.metadata.tables.values() if "state" in t.c}
    assert found == set(STATES)
    for name, expected in STATES.items():
        checks = [
            c
            for c in Base.metadata.tables[name].constraints
            if isinstance(c, CheckConstraint) and c.name == f"ck_{name}_state"
        ]
        assert len(checks) == 1, name
        assert state_values(str(checks[0].sqltext)) == set(expected), name
        assert Base.metadata.tables[name].c.state.default.arg in expected, name


def test_priv06_offline_migration_enforces_the_same_column_restrictions() -> None:
    ddl = offline_sql()
    assert not re.search(r"\b(TEXT|BYTEA|JSON|JSONB)\b", ddl, re.I)
    tables = dict(re.findall(r"CREATE TABLE (\w+) \((.*?)\n\);", ddl, re.S))
    assert set(tables) == TABLES | {"alembic_version"}
    for name, body in tables.items():
        columns = {}
        for line in body.splitlines():
            line = line.strip()
            if not line or re.match(
                r"(?:CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK)\b", line
            ):
                continue
            match = re.match(
                r"(\w+)\s+(UUID|BOOLEAN|INTEGER|TIMESTAMP WITH TIME ZONE|"
                r"VARCHAR\((\d+)\))(?=\s|,|$)",
                line,
            )
            assert match is not None, f"Disallowed column definition in {name}"
            field, kind, length = match.groups()
            assert field in ALLOWED_NAMES or not FORBIDDEN.search(field), (
                f"{name}.{field}"
            )
            if length:
                assert 1 <= int(length) <= 255, f"{name}.{field}"
            columns[field] = kind
        if name != "alembic_version":
            assert columns["id"] == "UUID", name
            assert "PRIMARY KEY (id)" in body, name
            assert set(columns) == (
                set(Base.metadata.tables[name].c.keys()) - ALTERED.get(name, set())
            ), name
        if name in STATES:
            check = re.search(
                rf"CONSTRAINT ck_{name}_state CHECK \((state IN \([^\n]+?\))\)", body
            )
            assert check is not None, name
            assert state_values(check[1]) == set(STATES[name]), name


def test_priv06_demonstration_mark_is_a_boolean_that_defaults_to_false() -> None:
    column = Base.metadata.tables["workflows"].c.demonstration
    assert isinstance(column.type, Boolean)
    assert not column.nullable
    assert column.server_default.arg == "false"
    assert (
        "ALTER TABLE workflows ADD COLUMN demonstration BOOLEAN DEFAULT false NOT NULL;"
        in offline_sql()
    )


def test_priv06_audit_chain_columns_are_integer_and_bounded_hex_only() -> None:
    audit = Base.metadata.tables["audit_events"]
    assert isinstance(audit.c.chain_seq.type, Integer)
    assert not audit.c.chain_seq.nullable
    for name in ("prev_sha256", "row_sha256"):
        assert isinstance(audit.c[name].type, String)
        assert audit.c[name].type.length == 64
        assert not audit.c[name].nullable
        checks = [
            c
            for c in audit.constraints
            if isinstance(c, CheckConstraint) and c.name == f"ck_audit_events_{name}"
        ]
        assert [str(c.sqltext) for c in checks] == [f"{name} ~ '^[0-9a-f]{{64}}$'"]
    ddl = offline_sql()
    altered = re.findall(
        r"ALTER TABLE audit_events ADD COLUMN (\w+) (INTEGER|VARCHAR\(64\));", ddl
    )
    assert altered == [
        ("chain_seq", "INTEGER"),
        ("prev_sha256", "VARCHAR(64)"),
        ("row_sha256", "VARCHAR(64)"),
    ]


def test_P3_INVITE_priv06_invitation_columns_are_bounded_references() -> None:
    invitations = Base.metadata.tables["invitations"]
    assert isinstance(invitations.c.service_ref.type, Uuid)
    assert not invitations.c.service_ref.nullable
    assert {f.column.table.name for f in invitations.c.service_ref.foreign_keys} == {
        "services"
    }
    assert isinstance(invitations.c.operation.type, String)
    assert invitations.c.operation.type.length == 64
    assert not invitations.c.operation.nullable
    assert isinstance(invitations.c.appointment_ref.type, Uuid)
    assert invitations.c.appointment_ref.nullable
    assert invitations.c.token_sha256.nullable
    assert invitations.c.token_sha256.unique
    ddl = offline_sql()
    added = re.findall(r"ALTER TABLE invitations ADD COLUMN (\w+) ([^;]+?);", ddl)
    assert added == [
        ("service_ref", "UUID NOT NULL"),
        ("operation", "VARCHAR(64) NOT NULL"),
        ("appointment_ref", "UUID"),
    ]
    assert "ALTER TABLE invitations ALTER COLUMN token_sha256 DROP NOT NULL;" in ddl


def test_priv06_atomicity_and_receipt_storage_constraints_exist() -> None:
    from sqlalchemy import UniqueConstraint

    required = {
        "citizen_sessions": {"token_sha256"},
        "used_citizen_assertions": {"jti_sha256"},
        "operation_executions": {"idempotency_key"},
        "verification_receipts": {"verification_request_id"},
    }
    for table, columns in required.items():
        assert any(
            isinstance(c, UniqueConstraint) and set(c.columns.keys()) == columns
            for c in Base.metadata.tables[table].constraints
        ), table
    receipts = Base.metadata.tables["verification_receipts"]
    assert receipts.c.token_sha256.type.length == 64
    claims = Base.metadata.tables["consent_request_claims"]
    assert claims.c.claim_name.type.length == 64
    for table in ("consent_requests", "delegation_grants"):
        assert not Base.metadata.tables[table].c.policy_version.nullable


@pytest.mark.parametrize("table,name,expression", NAMED_CHECKS)
def test_priv06_metadata_named_checks_enforce_reviewed_values(
    table: str, name: str, expression: str
) -> None:
    checks = [
        c
        for c in Base.metadata.tables[table].constraints
        if isinstance(c, CheckConstraint) and c.name == name
    ]
    assert len(checks) == 1, name
    assert str(checks[0].sqltext) == expression, name


@pytest.mark.parametrize("table,name,expression", NAMED_CHECKS)
def test_priv06_offline_named_checks_enforce_reviewed_values(
    table: str, name: str, expression: str
) -> None:
    tables = dict(re.findall(r"CREATE TABLE (\w+) \((.*?)\n\);", offline_sql(), re.S))
    assert f"CONSTRAINT {name} CHECK ({expression})" in tables[table], name


def test_priv06_offline_indexes_are_all_named_in_the_models() -> None:
    modelled = {
        index.name: (table.name, ", ".join(index.columns.keys()))
        for table in Base.metadata.tables.values()
        for index in table.indexes
    }
    created = re.findall(
        r"CREATE (?:UNIQUE )?INDEX (\w+) ON (\w+) \(([^)]*)\)", offline_sql()
    )
    assert created
    for name, table, columns in created:
        assert modelled.get(name) == (table, columns), name
