"""PRIV-04: a practice copy books in its own calendar; a finished visit can be read."""

import json
from uuid import uuid4

import pytest
from test_execution import env as env
from test_intent import InputClient

from svagrant_gateway.execution.intent_routes import HttpIntentInputClient


class Recording(InputClient):
    def create(self, service, workflow_id, operation, now, **extra):
        self.calls.append(extra)
        return {"input_token": self.token, "expires_at": self.expires}


def ready(env) -> tuple:
    workflow = env.active_workflow()
    fake = Recording(env.data.now)
    env.client.app.state.intent_input_client = fake
    path = f"/api/v1/citizen/workflows/{workflow['workflow_id']}/intent-input"
    return workflow, fake, path


def ask(env, path, **changes):
    body = {"operation": "book_appointment", **changes}
    return env.client.post(path, json=body, headers=env.owner_headers)


def make_guest(env):
    from dataclasses import replace
    from datetime import timedelta

    users = env.data.auth.repository.users
    account = env.data.owner.wallet_account
    users[account] = replace(
        users[account],
        calendar_ref=uuid4(),
        guest_expires_at=env.data.now + timedelta(hours=1),
    )
    return users[account]


def test_PRIV_04_a_real_account_sends_no_calendar(env) -> None:
    _, fake, path = ready(env)
    assert ask(env, path).status_code == 200
    assert ask(env, path, mode="read").status_code == 200
    assert fake.calls == [{}, {"mode": "read"}]


def test_PRIV_04_a_guest_sends_its_calendar_and_never_its_subject(env) -> None:
    guest = make_guest(env)
    _, fake, path = ready(env)
    assert ask(env, path).status_code == 200
    assert fake.calls == [{"calendar_ref": guest.calendar_ref}]
    assert guest.calendar_ref != guest.ref
    for extra in ({"calendar_ref": str(uuid4())}, {"mode": "delete"}):
        assert ask(env, path, **extra).status_code == 422


@pytest.mark.parametrize("state", ["COMPLETED", "CANCELLED", "EXPIRED"])
def test_PRIV_04_only_read_works_once_the_visit_is_over(env, state) -> None:
    from dataclasses import replace

    workflow, fake, path = ready(env)
    stored = next(iter(env.data.repository.workflows.values()))
    env.data.repository.workflows[stored.id] = replace(stored, state=state)
    assert ask(env, path).status_code == 409
    assert ask(env, path, mode="read").status_code == 200
    assert fake.calls == [{"mode": "read"}]


def test_PRIV_04_the_request_to_the_hospital_names_calendar_and_mode(
    env, monkeypatch
) -> None:
    service = env.client.app.state.registry.private("demo-hospital")
    monkeypatch.setenv(service.gateway_auth_env, "sgg_" + "a" * 43)
    sent = []

    class Network:
        def open(self, request, timeout):
            sent.append(json.loads(request.data))
            raise OSError

    monkeypatch.setattr("urllib.request.build_opener", lambda *handlers: Network())
    calendar = uuid4()
    with pytest.raises(Exception, match="INTERNAL_ERROR"):
        HttpIntentInputClient().create(
            service,
            uuid4(),
            "book_appointment",
            env.data.now,
            calendar_ref=calendar,
            mode="read",
        )
    assert sent[0]["calendar_ref"] == str(calendar) and sent[0]["mode"] == "read"
