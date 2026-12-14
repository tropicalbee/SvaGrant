"""Environment for the baseline comparison tests.

Uses the gateway's own test support through `arms.py`; nothing under
python/gateway or python/agent is changed.
"""

from collections.abc import Iterator
from pathlib import Path

import pytest
from arms import World, gateway_environment


def pytest_sessionstart(session: pytest.Session) -> None:
    basetemp = session.config.getoption("basetemp")
    if basetemp:
        Path(basetemp).parent.mkdir(parents=True, exist_ok=True)


@pytest.fixture(scope="session", autouse=True)
def gateway_config(tmp_path_factory: pytest.TempPathFactory) -> Iterator[None]:
    with gateway_environment(tmp_path_factory.mktemp("baseline-keys")):
        yield


@pytest.fixture
def world() -> Iterator[World]:
    built = World()
    yield built
    built.close()
