"""Seed migrations precede real seed writes; upgrade failures stay private."""

import importlib.util
import io
import json
import runpy
from pathlib import Path
from types import ModuleType
from unittest.mock import Mock
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from alembic.util.exc import CommandError
from sqlalchemy import Engine, create_engine, event, func, select
from sqlalchemy.orm import Session
from svagrant_gateway.db.models import Agent, User

ROOT = Path(__file__).resolve().parents[3]
SOURCE = ROOT / "scripts/dev/seed-gateway.py"
DATABASE_URL = "postgresql+psycopg://TEST_PRIVATE_SEED_URL"


def load_seed() -> ModuleType:
    spec = importlib.util.spec_from_file_location("test_gateway_seed_module", SOURCE)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_SEED_01_upgrade_precedes_seed_writes_and_repeated_seed_is_idempotent(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    seed = load_seed()
    engine = create_engine("sqlite+pysqlite:///:memory:")
    dispose = engine.dispose
    calls: list[str] = []
    User.__table__.create(engine)
    Agent.__table__.create(engine)

    def record_write(*args: object) -> None:
        statement = args[2]
        if isinstance(statement, str) and statement.startswith("INSERT"):
            calls.append("write")

    def upgrade(config: Config, revision: str) -> None:
        assert Path(config.config_file_name) == ROOT / "python/gateway/alembic.ini"
        assert revision == "head"
        calls.append("upgrade")

    def acquire(url: str, *, hide_parameters: bool) -> Engine:
        assert url == DATABASE_URL
        assert hide_parameters
        calls.append("engine")
        return engine

    patched_upgrade = Mock(side_effect=upgrade)
    monkeypatch.setattr(command, "upgrade", patched_upgrade)
    monkeypatch.setattr(seed, "create_engine", acquire)
    monkeypatch.setattr(engine, "dispose", lambda: calls.append("dispose"))
    monkeypatch.setenv("DATABASE_URL_GATEWAY", DATABASE_URL)
    event.listen(engine, "before_cursor_execute", record_write)
    payload = json.dumps({"account_ref": str(uuid4()), "principal_ref": str(uuid4())})
    try:
        monkeypatch.setattr("sys.stdin", io.StringIO(payload))
        seed.main()
        first = json.loads(capsys.readouterr().out)
        assert calls == ["upgrade", "engine", "write", "write", "dispose"]
        patched_upgrade.assert_called_once()
        monkeypatch.setattr("sys.stdin", io.StringIO(payload))
        seed.main()
        assert json.loads(capsys.readouterr().out) == first
        assert patched_upgrade.call_count == 2
        assert calls == [
            "upgrade",
            "engine",
            "write",
            "write",
            "dispose",
            "upgrade",
            "engine",
            "dispose",
        ]
        with Session(engine) as session:
            assert session.scalar(select(func.count()).select_from(User)) == 1
            assert session.scalar(select(func.count()).select_from(Agent)) == 1
    finally:
        event.remove(engine, "before_cursor_execute", record_write)
        dispose()


def test_SEED_02_upgrade_error_exits_without_writes_or_private_url(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    acquire = Mock()
    failure = Mock(side_effect=CommandError(DATABASE_URL))
    monkeypatch.setattr(command, "upgrade", failure)
    monkeypatch.setattr("sqlalchemy.create_engine", acquire)
    monkeypatch.setenv("DATABASE_URL_GATEWAY", DATABASE_URL)
    monkeypatch.setattr(
        "sys.stdin",
        io.StringIO(
            json.dumps({"account_ref": str(uuid4()), "principal_ref": str(uuid4())})
        ),
    )
    with pytest.raises(SystemExit) as error:
        runpy.run_path(str(SOURCE), run_name="__main__")
    assert error.value.code == 1
    failure.assert_called_once()
    acquire.assert_not_called()
    output = capsys.readouterr()
    assert output.out == ""
    assert output.err == "Gateway seed failed\n"
    assert DATABASE_URL not in output.out + output.err


def test_SEED_03_missing_gateway_url_fails_before_upgrade(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    upgrade = Mock()
    acquire = Mock()
    monkeypatch.delenv("DATABASE_URL_GATEWAY", raising=False)
    monkeypatch.setattr(command, "upgrade", upgrade)
    monkeypatch.setattr("sqlalchemy.create_engine", acquire)
    monkeypatch.setattr("sys.stdin", io.StringIO("{}"))
    with pytest.raises(SystemExit) as error:
        runpy.run_path(str(SOURCE), run_name="__main__")
    assert error.value.code == 1
    output = capsys.readouterr()
    assert output.out == ""
    assert output.err == "Gateway seed failed\n"
    upgrade.assert_not_called()
    acquire.assert_not_called()
