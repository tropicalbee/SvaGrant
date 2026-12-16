"""Idempotent gateway seed; input/output contain only opaque public references."""

import json
import os
import sys
from pathlib import Path
from uuid import UUID, uuid4

from alembic import command
from alembic.config import Config
from alembic.util.exc import CommandError
from sqlalchemy import create_engine, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session
from svagrant_gateway.db.models import Agent, User


def main() -> None:
    database_url = os.environ["DATABASE_URL_GATEWAY"]
    data = json.load(sys.stdin)
    command.upgrade(
        Config(str(Path(__file__).resolve().parents[2] / "python/gateway/alembic.ini")),
        "head",
    )
    engine = create_engine(database_url, hide_parameters=True)
    try:
        with Session(engine) as session, session.begin():
            account = UUID(data["account_ref"])
            user = session.scalar(
                select(User).where(User.wallet_account_ref == account)
            )
            if user is None:
                user = User(id=uuid4(), wallet_account_ref=account)
                session.add(user)
            principal = UUID(data["principal_ref"])
            agent = session.scalar(
                select(Agent).where(Agent.principal_ref == principal)
            )
            if agent is None:
                agent = Agent(id=uuid4(), principal_ref=principal)
                session.add(agent)
            session.flush()
            print(json.dumps({"subject_ref": str(user.id)}))
    finally:
        engine.dispose()


if __name__ == "__main__":
    try:
        main()
    except (SQLAlchemyError, OSError, ValueError, KeyError, CommandError):
        print("Gateway seed failed", file=sys.stderr)
        sys.exit(1)
