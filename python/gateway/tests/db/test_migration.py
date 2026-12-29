"""PRIV-06 live migration parity; requires the restricted gateway database role."""

import os
from pathlib import Path
from uuid import uuid4

from alembic import command
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.migration import MigrationContext
from sqlalchemy import create_engine, inspect

from svagrant_gateway.db.models import Base

EXPECTED = {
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
    "idempotency_keys",
    "invitations",
    "audit_events",
    "call_records",
    "call_record_fields",
}


def test_priv06_migration_applies_to_fresh_schema_and_matches_models() -> None:
    url = os.environ.get("SVAGRANT_GATEWAY_TEST_DATABASE_URL")
    assert url, "SVAGRANT_GATEWAY_TEST_DATABASE_URL is required"
    schema = f"gateway_test_{uuid4().hex}"
    admin = create_engine(url, hide_parameters=True)
    try:
        with admin.begin() as connection:
            assert connection.exec_driver_sql("SELECT current_user").scalar_one() == (
                "gateway_app"
            )
            assert connection.exec_driver_sql(
                "SELECT current_database()"
            ).scalar_one() == ("svagrant_gateway")
            # The identifier contains only a constant prefix and UUID hex, no input.
            connection.exec_driver_sql(f"CREATE SCHEMA {schema}")
    finally:
        admin.dispose()
    engine = create_engine(
        url, hide_parameters=True, connect_args={"options": f"-c search_path={schema}"}
    )
    try:
        config = Config(str(Path(__file__).resolve().parents[2] / "alembic.ini"))
        with engine.begin() as connection:
            config.attributes["connection"] = connection
            command.upgrade(config, "head")
            command.upgrade(config, "head")
            inspector = inspect(connection)
            assert set(inspector.get_table_names()) == EXPECTED | {"alembic_version"}
            for name in EXPECTED:
                actual = {column["name"] for column in inspector.get_columns(name)}
                assert actual == set(Base.metadata.tables[name].c.keys()), name
            context = MigrationContext.configure(
                connection, opts={"compare_type": True}
            )
            assert compare_metadata(context, Base.metadata) == []
    finally:
        engine.dispose()
