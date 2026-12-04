"""PRIV-08 DB integration; restricted role, fresh schema, hash-only atomic claims."""

import os
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from svagrant_gateway.auth.principals import digest
from svagrant_gateway.auth.repository import SessionRecord, SqlAuthRepository
from svagrant_gateway.db.models import Agent, CitizenSession, UsedCitizenAssertion, User


def test_PRIV_08_sql_repository_hash_only_atomic_replay_and_revocation() -> None:
    url = os.environ.get("SVAGRANT_GATEWAY_TEST_DATABASE_URL")
    assert url, "SVAGRANT_GATEWAY_TEST_DATABASE_URL is required"
    schema = "auth_test_" + uuid4().hex
    initial = create_engine(url, hide_parameters=True)
    try:
        with initial.begin() as connection:
            assert (
                connection.exec_driver_sql("SELECT current_user").scalar_one()
                == "gateway_app"
            )
            assert (
                connection.exec_driver_sql("SELECT current_database()").scalar_one()
                == "svagrant_gateway"
            )
            connection.exec_driver_sql(f"CREATE SCHEMA {schema}")
    finally:
        initial.dispose()
    engine = create_engine(
        url, hide_parameters=True, connect_args={"options": f"-c search_path={schema}"}
    )
    repository = SqlAuthRepository(engine)
    try:
        config = Config(str(Path(__file__).resolve().parents[2] / "alembic.ini"))
        with engine.begin() as connection:
            config.attributes["connection"] = connection
            command.upgrade(config, "head")
        user_id, account, agent_id, principal_ref = uuid4(), uuid4(), uuid4(), uuid4()
        with Session(engine) as db, db.begin():
            db.add(User(id=user_id, wallet_account_ref=account, is_active=True))
            db.add(Agent(id=agent_id, principal_ref=principal_ref, is_active=True))
        assert repository.user_by_wallet(account).ref == user_id
        assert repository.agent_by_principal(principal_ref).ref == agent_id
        assert repository.user_by_wallet(uuid4()) is None
        assert repository.agent_by_principal(uuid4()) is None
        now = datetime.now(UTC)
        first = SessionRecord(
            uuid4(),
            user_id,
            digest("DB_TOKEN_A"),
            digest("DB_CSRF_A"),
            now,
            now + timedelta(minutes=30),
            None,
            True,
        )
        second = replace(first, id=uuid4(), token_sha256=digest("DB_TOKEN_B"))
        jti_hash = digest("DB_ASSERTION_JTI")
        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(
                executor.map(
                    lambda value: repository.issue_session(
                        value, jti_hash, now + timedelta(seconds=60)
                    ),
                    [first, second],
                )
            )
        assert sorted(results) == [False, True]
        winner = first if results[0] else second
        stored = repository.find_session(winner.token_sha256)
        assert stored == winner
        assert repository.find_session(digest("DB_UNKNOWN")) is None
        repository.revoke_session(winner.token_sha256, now)
        assert repository.find_session(winner.token_sha256).revoked_at == now
        assert not repository.issue_session(
            replace(first, id=uuid4()), jti_hash, now + timedelta(seconds=60)
        )
        with Session(engine) as db:
            sessions = db.scalars(select(CitizenSession)).all()
            assertions = db.scalars(select(UsedCitizenAssertion)).all()
            assert len(sessions) == len(assertions) == 1
            assert sessions[0].token_sha256 == winner.token_sha256
            assert sessions[0].csrf_sha256 == first.csrf_sha256
            assert assertions[0].jti_sha256 == jti_hash
        with Session(engine) as db, db.begin():
            db.get(User, user_id).is_active = False
        assert not repository.find_session(winner.token_sha256).user_active
        assert not repository.issue_session(
            replace(first, id=uuid4()), digest("fresh-jti"), now + timedelta(seconds=60)
        )
    finally:
        repository.close()
