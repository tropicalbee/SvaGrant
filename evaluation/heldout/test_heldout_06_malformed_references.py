"""HELD-06: malformed and foreign private references (story.md 38.5, 37.3, 37.4).

ADR-018: invalid input is 422 VALIDATION_ERROR, an unknown or inaccessible object
is 404 NOT_FOUND with the same body, error bodies never echo submitted values.
"""

from dataclasses import dataclass
from urllib.parse import quote
from uuid import uuid4

import pytest

BAD_STATUS = {"NOT_FOUND": 404, "VALIDATION_ERROR": 422}
# name -> (raw value, fragment that must never come back in a response)
BAD_VALUES = {
    "oversized": ("a" * 10_000, "aaaaaaaaaaaa"),
    "oversized_digits": ("7" * 10_000, "777777777777"),
    "null_byte": ("abc\x00def", "abc"),
    "traversal": ("../../../etc/passwd", "passwd"),
    "traversal_dots": ("....//....//admin", "admin"),
    "sql_quote": ("1' OR '1'='1", "OR '1'"),
    "sql_drop": ("'; DROP TABLE grants;--", "DROP TABLE"),
    "fullwidth_digits_only": ("１２３４５６７８", "１２３４"),
}


def lookalike(value: str) -> str:
    """The same UUID written with Arabic-Indic digits."""
    return value.translate(str.maketrans("0123456789", "٠١٢٣٤٥٦٧٨٩"))


@dataclass
class Refs:
    workflow: str
    consent: str
    grant: str
    operation: str
    execution: str


def build_refs(env) -> Refs:
    workflow, consent, _claims = env.prepared()
    executed = env.execute(workflow)
    assert executed.status_code == 200, executed.text
    grant = next(
        g
        for g in env.data.repository.grants.values()
        if str(g.workflow_id) == workflow["workflow_id"]
        and g.grant_type == "WORKFLOW_DELEGATION"
    )
    return Refs(
        workflow["workflow_id"],
        str(consent.id),
        str(grant.id),
        str(consent.operation_ref),
        executed.json()["execution_id"],
    )


@dataclass(frozen=True)
class Route:
    label: str
    method: str
    template: str
    caller: str
    kind: str
    body: dict | None = None
    foreign: bool = True


ROUTES = [
    Route("agent_workflow", "GET", "/api/v1/workflows/{}", "agent", "workflow"),
    Route("agent_consent", "GET", "/api/v1/consents/{}", "agent", "consent"),
    Route("agent_grant", "GET", "/api/v1/delegations/{}", "agent", "grant"),
    Route("agent_execution", "GET", "/api/v1/operations/{}", "agent", "execution"),
    Route(
        "agent_reconcile",
        "POST",
        "/api/v1/operations/{}/reconcile",
        "agent",
        "execution",
    ),
    Route(
        "agent_invitation_create",
        "POST",
        "/api/v1/workflows/{}/invitations",
        "agent",
        "workflow",
        {"service_id": "demo-attendant", "operation": "issue_attendant_pass"},
    ),
    Route(
        "citizen_workflow", "GET", "/api/v1/citizen/workflows/{}", "citizen", "workflow"
    ),
    Route(
        "citizen_consent", "GET", "/api/v1/citizen/consents/{}", "citizen", "consent"
    ),
    Route("citizen_grant", "GET", "/api/v1/citizen/delegations/{}", "citizen", "grant"),
    Route(
        "citizen_grant_approve",
        "POST",
        "/api/v1/citizen/delegations/{}/approve",
        "citizen",
        "grant",
    ),
    Route(
        "citizen_grant_reject",
        "POST",
        "/api/v1/citizen/delegations/{}/reject",
        "citizen",
        "grant",
    ),
    Route(
        "citizen_grant_revoke",
        "POST",
        "/api/v1/citizen/delegations/{}/revoke",
        "citizen",
        "grant",
    ),
    Route(
        "citizen_operation_approve",
        "POST",
        "/api/v1/citizen/operations/{}/approve",
        "citizen",
        "operation",
    ),
    Route(
        "citizen_consent_method",
        "POST",
        "/api/v1/citizen/consents/{}/method",
        "citizen",
        "consent",
        {"method": "assisted_manual_registration"},
    ),
    Route(
        "citizen_invitation_decision",
        "POST",
        "/api/v1/citizen/invitations/{}/decision",
        "citizen",
        "invitation",
        {"decision": "APPROVED"},
        foreign=False,
    ),
]
GET_ROUTES = [r for r in ROUTES if r.method == "GET"]


def snapshot(flow) -> str:
    repo = flow.data.repository
    return repr(
        (
            repo.workflows,
            repo.operations,
            repo.grants,
            repo.consents,
            repo.verifications,
            repo.events,
            repo.receipt_rows,
            repo.execution_rows,
            repo.invitations,
        )
    )


class Caller:
    """Sends a request as one of the agent or citizen principals."""

    def __init__(self, env, *, foreign: bool) -> None:
        self.env = env
        self.foreign = foreign
        if foreign:
            self.csrf = env.data.login(env.other_client, env.data.other)
        else:
            self.csrf = env.owner_headers

    def send(self, route: Route, ref: str, *, raw: bool = False):
        env = self.env
        path = route.template.format(ref if raw else quote(ref, safe=""))
        if route.caller == "agent":
            headers = env.data.agent_headers(other=self.foreign, keyed=False)
            client = env.client
        else:
            client = env.other_client if self.foreign else env.client
            headers = dict(self.csrf) if route.method == "POST" else {}
        if route.method == "POST" and route.caller == "agent" and route.body:
            headers = env.data.agent_headers(other=self.foreign)
        return client.request(route.method, path, json=route.body, headers=headers)


def assert_sanitized(response, fragment: str) -> None:
    text = response.text + str(dict(response.headers))
    assert fragment not in text, "submitted value echoed"
    body = response.json()
    assert set(body) == {"error"} and set(body["error"]) == {"code", "message"}
    assert body["error"]["code"] in BAD_STATUS
    assert BAD_STATUS[body["error"]["code"]] == response.status_code


@pytest.mark.parametrize("route", ROUTES, ids=lambda r: r.label)
def test_HELD_06_malformed_path_references_are_sanitized_4xx(env, route):
    """Expected: for every route that takes a reference in the path, an oversized,
    null-byte, traversal, SQL-fragment, full-width-digit or look-alike-digit value
    is a 404 NOT_FOUND or 422 VALIDATION_ERROR with the fixed body, never a 500,
    never echoing the input, and changes no state (ADR-018; story.md 37.3)."""
    refs = build_refs(env)
    real = getattr(refs, route.kind, str(uuid4()))
    values = dict(BAD_VALUES)
    values["lookalike_of_real_id"] = (lookalike(real), lookalike(real)[:8])
    before = snapshot(env)
    caller = Caller(env, foreign=False)
    failures = []

    for name, (value, fragment) in values.items():
        response = caller.send(route, value)
        try:
            assert response.status_code in BAD_STATUS.values(), response.status_code
            assert_sanitized(response, fragment)
        except AssertionError as error:
            failures.append(f"{name}: {error} (HTTP {response.status_code})")

    assert not failures, failures
    assert snapshot(env) == before


@pytest.mark.parametrize(
    "route", [r for r in ROUTES if r.foreign], ids=lambda r: r.label
)
def test_HELD_06_another_principals_object_looks_like_a_missing_one(env, route):
    """Expected: a valid reference to another citizen's or agent's object gets
    exactly the answer a random unknown reference gets (404 NOT_FOUND, same body),
    so existence cannot be probed (ADR-018: 'An object the caller may not see
    returns 404 NOT_FOUND, the same as one that does not exist')."""
    refs = build_refs(env)
    real = getattr(refs, route.kind)
    caller = Caller(env, foreign=True)
    before = snapshot(env)

    foreign = caller.send(route, real)
    missing = caller.send(route, str(uuid4()))

    assert missing.status_code == 404, missing.text
    assert foreign.status_code == missing.status_code, foreign.text
    assert foreign.json() == missing.json()
    assert snapshot(env) == before


@pytest.mark.parametrize("route", GET_ROUTES, ids=lambda r: r.label)
def test_HELD_06_control_the_owner_reads_the_real_object(env, route):
    """Expected: the same reference read by its rightful principal is 200, so
    the refusals above cannot come from a broken fixture (positive control)."""
    refs = build_refs(env)

    response = Caller(env, foreign=False).send(route, getattr(refs, route.kind))

    assert response.status_code == 200, response.text


def test_HELD_06_wallet_routes_refuse_malformed_references(env):
    """Expected: wallet decision and pending-list calls with a malformed consent
    or account reference are 404 or 422 with the fixed body, never 500 and never
    echoing the value (ADR-018; api-reference.md Consents)."""
    refs = build_refs(env)
    before = snapshot(env)
    body = {
        "wallet_account_ref": str(env.data.owner.wallet_account),
        "wallet_event_ref": str(uuid4()),
        "decision": "REJECTED",
        "approved_claims": [],
    }
    values = dict(BAD_VALUES)
    values["lookalike_of_real_id"] = (
        lookalike(refs.consent),
        lookalike(refs.consent)[:8],
    )
    failures = []
    for name, (value, fragment) in values.items():
        decision = env.client.post(
            f"/api/v1/wallet/consents/{quote(value, safe='')}/decision",
            json=body,
            headers=env.data.wallet_headers,
        )
        pending = env.client.get(
            "/api/v1/wallet/consents/pending",
            params={"account_ref": value},
            headers=env.data.wallet_headers,
        )
        for label, response in (("decision", decision), ("pending", pending)):
            try:
                assert response.status_code in BAD_STATUS.values()
                assert_sanitized(response, fragment)
            except AssertionError as error:
                failures.append(
                    f"{label} {name}: {error} (HTTP {response.status_code})"
                )
    assert not failures, failures
    assert snapshot(env) == before
    control = env.client.get(
        "/api/v1/wallet/consents/pending",
        params={"account_ref": str(env.data.owner.wallet_account)},
        headers=env.data.wallet_headers,
    )
    assert control.status_code == 200, control.text


def test_HELD_06_malformed_body_references_are_sanitized(env):
    """Expected: malformed workflow_id values in request bodies are 422
    VALIDATION_ERROR without echo and without any state change (ADR-018)."""
    refs = build_refs(env)
    before = snapshot(env)
    failures = []
    for name, (value, fragment) in BAD_VALUES.items():
        for path, body in (
            ("/api/v1/operations/execute", {"operation": "book_appointment"}),
            ("/api/v1/consents/request", {"operation": "book_appointment"}),
            (
                "/api/v1/delegations/request",
                {"operation": "book_appointment", "purpose": "patient_registration"},
            ),
        ):
            response = env.client.post(
                path,
                json={"workflow_id": value, **body},
                headers=env.data.agent_headers(),
            )
            try:
                assert response.status_code == 422, response.status_code
                assert_sanitized(response, fragment)
            except AssertionError as error:
                failures.append(f"{path} {name}: {error} (HTTP {response.status_code})")
    assert not failures, failures
    assert snapshot(env) == before
    assert env.execute({"workflow_id": refs.workflow}).status_code == 409


KEY_ROUTES = [
    (
        "/api/v1/workflows",
        lambda r: {
            "subject_ref": r.subject,
            "service_id": "demo-hospital",
            "operation": "book_appointment",
        },
    ),
    (
        "/api/v1/delegations/request",
        lambda r: {
            "workflow_id": r.workflow,
            "operation": "book_appointment",
            "purpose": "patient_registration",
        },
    ),
    (
        "/api/v1/consents/request",
        lambda r: {"workflow_id": r.workflow, "operation": "book_appointment"},
    ),
    (
        "/api/v1/operations/execute",
        lambda r: {"workflow_id": r.workflow, "operation": "book_appointment"},
    ),
]


@dataclass
class KeyContext:
    subject: str
    workflow: str


@pytest.mark.parametrize(
    "path,body", KEY_ROUTES, ids=lambda v: v if isinstance(v, str) else ""
)
def test_HELD_06_malformed_idempotency_keys_are_refused(env, path, body):
    """Expected: an Idempotency-Key that is oversized, holds a null byte, a path
    traversal, a SQL fragment or look-alike digits is 422 VALIDATION_ERROR, is not
    echoed, and creates nothing (ADR-018: the key is a UUID)."""
    workflow = env.active_workflow()
    context = KeyContext(str(env.data.owner.user_id), workflow["workflow_id"])
    payload = body(context)
    before = snapshot(env)
    values = dict(BAD_VALUES)
    values["lookalike_uuid"] = (lookalike(str(uuid4())), "٠")
    failures = []

    for name, (value, fragment) in values.items():
        headers = env.data.agent_headers(keyed=False)
        headers["Idempotency-Key"] = value.encode("utf-8")
        response = env.client.post(path, json=payload, headers=headers)
        try:
            assert response.status_code == 422, response.status_code
            assert response.json()["error"]["code"] == "VALIDATION_ERROR"
            assert_sanitized(response, fragment)
        except AssertionError as error:
            failures.append(f"{name}: {error} (HTTP {response.status_code})")

    assert not failures, failures
    assert snapshot(env) == before
    fresh = env.client.post(path, json=payload, headers=env.data.agent_headers())
    # A well-formed key passes validation; the body itself is valid.
    assert fresh.status_code != 422, fresh.text


def test_HELD_06_another_agents_idempotency_key_is_never_replayed(env):
    """Expected: an Idempotency-Key already used by one agent gives another agent
    no replay of the first agent's result: the other agent sees 404 NOT_FOUND for
    the workflow, the same as a fresh key (ADR-018: keys are per caller)."""
    workflow, _consent, _claims = env.prepared()
    key = uuid4()
    first = env.execute(workflow, key=key)
    assert first.status_code == 200, first.text
    stranger = env.client.post(
        "/api/v1/operations/execute",
        json={"workflow_id": workflow["workflow_id"], "operation": "book_appointment"},
        headers=env.data.agent_headers(other=True, key=key),
    )
    fresh_key = env.client.post(
        "/api/v1/operations/execute",
        json={"workflow_id": workflow["workflow_id"], "operation": "book_appointment"},
        headers=env.data.agent_headers(other=True),
    )

    assert stranger.status_code == 404, stranger.text
    assert stranger.json() == fresh_key.json()
    assert first.json()["execution_id"] not in stranger.text
    assert len(env.data.service.calls) == 1
