"""HELD-07: privacy marker scan over the whole held-out run (story.md 38.5, 10.1).

This file sorts last so that every earlier scenario has already filled the
session ledger (responses, headers, audit rows, captured log records).
"""

from conftest import Ledger
from privacy_support import assert_no_markers
from svagrant_gateway.execution.client import Unknown

WALLET_DECISION = "/decision"


def violations(ledger: Ledger) -> list[str]:
    """Every place a private value showed up where it must not. Values are never
    put in the returned labels."""
    found = []
    for label, text in ledger.responses:
        if "TEST_PRIVATE_" in text:
            found.append(f"marker in response {label}")
        for secret in ledger.secrets | ledger.private_refs:
            if secret in text:
                found.append(f"token or private reference in response {label}")
        for nonce in ledger.nonces:
            # Only the wallet's approval response may carry the nonce.
            if nonce in text and not (
                "/wallet/consents/" in label
                and label.rstrip().endswith(WALLET_DECISION)
            ):
                found.append(f"nonce in response {label}")
    for kind, chunks in (("audit row", ledger.audit), ("log record", ledger.logs)):
        for text in chunks:
            if "TEST_PRIVATE_" in text:
                found.append(f"marker in {kind}")
            for value in ledger.secrets | ledger.private_refs | ledger.nonces:
                if value in text:
                    found.append(f"private value in {kind}")
    return found


def test_HELD_07_no_marker_token_or_nonce_anywhere_in_the_run(env, ledger):
    """Expected: after every scenario of this run (and one more flow that makes
    the service fail with TEST_PRIVATE_ text), no TEST_PRIVATE_ marker, bearer
    token, receipt, signed service authorization, service_subject_ref or nonce
    appears in any response body, response header, audit row or captured log
    record; only the wallet decision response carries its nonce (story.md 10.1;
    api-reference.md Consents; ADR-015, ADR-021)."""
    workflow, _consent, _claims = env.prepared()
    env.data.service.result = OSError("TEST_PRIVATE_body TEST_PRIVATE_header")
    result = env.execute(workflow)
    assert result.json()["state"] == "UNKNOWN"
    env.data.service.result = Unknown()
    env.client.post(
        f"/api/v1/operations/{result.json()['execution_id']}/reconcile",
        headers=env.data.agent_headers(),
    )
    ledger.audit.append(repr(env.data.repository.audit_events))
    ledger.record_service_calls(env.data.service.calls)
    ledger.nonces.add(env.data.verifier.nonce)

    # The scan is only meaningful if it has real values to look for.
    assert len(ledger.responses) > 0
    assert ledger.secrets and ledger.private_refs and ledger.nonces
    assert ledger.audit and ledger.logs
    assert violations(ledger) == []
    for _label, text in ledger.responses:
        assert_no_markers(text)
    for text in ledger.audit + ledger.logs:
        assert_no_markers(text)


def test_HELD_07_control_the_scan_sees_the_values_it_guards(env, ledger):
    """Expected: the wallet decision response of an approval does carry the nonce
    and the gateway's authorization is a real token, so the scan is looking at
    real values and would flag them anywhere else (positive control)."""
    _, view = env.consent()
    decided = env.decide(view["request_id"])
    assert decided.json()["nonce"] == env.data.verifier.nonce
    seen = [
        label
        for label, text in ledger.responses
        if env.data.verifier.nonce in text and "/wallet/consents/" in label
    ]
    assert seen and all(label.endswith(WALLET_DECISION) for label in seen)

    planted = Ledger()
    planted.responses.append(("GET /api/v1/consents/x", "TEST_PRIVATE_planted"))
    planted.responses.append(("GET /api/v1/consents/y", env.data.verifier.nonce))
    planted.nonces.add(env.data.verifier.nonce)
    planted.audit.append("row TEST_PRIVATE_planted")
    planted.logs.append("log " + env.data.verifier.nonce)
    assert len(violations(planted)) == 4
