"""Offline PostgreSQL DDL, or online migration on the supplied gateway connection."""

import os

from alembic import context
from sqlalchemy import Connection, create_engine

from svagrant_gateway.db.models import Base


def offline() -> None:
    context.configure(
        url="postgresql+psycopg://",
        target_metadata=Base.metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
    )
    with context.begin_transaction():
        context.run_migrations()


def migrate(connection: Connection) -> None:
    context.configure(
        connection=connection, target_metadata=Base.metadata, compare_type=True
    )
    with context.begin_transaction():
        context.run_migrations()


def online() -> None:
    supplied = context.config.attributes.get("connection")
    if supplied is not None:
        migrate(supplied)
        return
    url = os.environ.get("DATABASE_URL_GATEWAY")
    if not url:
        raise RuntimeError("DATABASE_URL_GATEWAY is required")
    engine = create_engine(url, hide_parameters=True)
    try:
        with engine.connect() as connection:
            migrate(connection)
    finally:
        engine.dispose()


if context.is_offline_mode():
    offline()
else:
    online()
