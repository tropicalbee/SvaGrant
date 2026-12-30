"""Consent use cases. Claims come from policy; only the wallet service decides."""

from collections.abc import Iterator
from contextlib import contextmanager, nullcontext
from dataclasses import replace
from datetime import datetime, timedelta
from threading import Lock
from uuid import UUID, uuid4

from svagrant_gateway.audit import EventType, References
from svagrant_gateway.audit.transactions import denials
from svagrant_gateway.auth import AgentPrincipal, CitizenPrincipal
from svagrant_gateway.auth.authorization import (
    ConsentAccess,
    can_agent_view_consent_request,
    can_view_consent_history,
    require_visible,
)
from svagrant_gateway.auth.repository import Identity
from svagrant_gateway.delegation.context import workflow_access
from svagrant_gateway.delegation.records import WORKFLOW_DELEGATION, GrantRecord
from svagrant_gateway.delegation.rules import effective_grant_state, move
from svagrant_gateway.policy import ConsentView as PolicyConsentView
from svagrant_gateway.policy import GrantView
from svagrant_gateway.policy.models import LONG_WAIT
from svagrant_gateway.receipts import ALTERNATIVE_METHODS
from svagrant_gateway.registry.errors import ApiError

from .context import ConsentContext
from .records import ConsentEventRecord, ConsentRecord, VerificationRecord
from .repository import ConsentTransaction
from .schemas import (
    AgentConsentView,
    CitizenConsentView,
    ConsentRequestBody,
    DecisionBody,
    DecisionResult,
    MethodBody,
    ReissueBody,
    WalletConsentView,
    consent_fields,
)
from .verifier import (
    Challenge,
    ChallengeRequest,
    VerifierError,
    check_cross_device,
)

# What a first pass hands to the verifier call made between two transactions.
Ask = tuple[ConsentRecord, ChallengeRequest]

REQUESTABLE_BRANCH_STATES = frozenset({"ACTIVE", "AWAITING_CONSENT"})
LIVE_CONSENT_STATES = frozenset({"PENDING", "APPROVED"})

# shortcut: per process only. With several gateway processes the second pass
# still allows one winner and a reissue repairs a replaced nonce; move to a
# database claim when more than one process runs.
_in_flight: set[UUID] = set()
_in_flight_lock = Lock()


@contextmanager
def _one_verifier_call(
    ctx: ConsentContext, request_id: UUID, subject_ref: UUID | None
) -> Iterator[None]:
    """One challenge request at a time per consent, so none replaces another's nonce.

    Only the subject takes the guard. Anyone else gets the usual refusal from the
    checks, never a 409 that would show a call is in flight.
    """
    with ctx.repository.transaction() as tx:
        consent = tx.consent(request_id)
    if consent is None or consent.subject_ref != subject_ref:
        yield
        return
    with _in_flight_lock:
        if request_id in _in_flight:
            raise ApiError("CONFLICT")
        _in_flight.add(request_id)
    try:
        yield
    finally:
        with _in_flight_lock:
            _in_flight.discard(request_id)


def _wallet_identity(ctx: ConsentContext, account_ref: UUID) -> Identity | None:
    """The account's user, unless switched off or a practice copy that has ended."""
    identity = ctx.auth.user_by_wallet(account_ref)
    if identity is None or not identity.is_active or identity.ended(ctx.now):
        return None
    return identity


def _wallet_subject(ctx: ConsentContext, account_ref: UUID) -> UUID | None:
    identity = _wallet_identity(ctx, account_ref)
    return identity.ref if identity else None


def method_of(verification: VerificationRecord | None) -> str:
    return verification.verification_method if verification else "sd_jwt_demo"


def effective_consent_state(consent: ConsentRecord, now: datetime) -> str:
    """Consents past their expiry read as EXPIRED, as grants do."""
    if consent.state in {"PENDING", "APPROVED"} and consent.expires_at <= now:
        return move("consent", consent.state, "EXPIRED")
    return consent.state


def policy_consent_view(consent: ConsentRecord, now: datetime) -> PolicyConsentView:
    """The binding the policy engine checks at execution time."""
    return PolicyConsentView(
        service_id=consent.service_id,
        operation=consent.operation,
        workflow_id=str(consent.workflow_id),
        subject_ref=str(consent.subject_ref),
        policy_version=consent.policy_version,
        expires_at=consent.expires_at,
        status=effective_consent_state(consent, now),
    )


def active_grant(
    tx: ConsentTransaction,
    workflow_id: UUID,
    operation: str,
    now: datetime,
    *,
    lock: bool = False,
) -> GrantRecord | None:
    candidate = next(
        (
            item
            for item in tx.open_grants(workflow_id, operation)
            if item.grant_type == WORKFLOW_DELEGATION
            and effective_grant_state(item, now) == "ACTIVE"
        ),
        None,
    )
    if candidate is None or not lock:
        return candidate
    current = tx.grant(candidate.id, lock=True)
    return (
        current
        if current is not None and effective_grant_state(current, now) == "ACTIVE"
        else None
    )


def request_consent(
    ctx: ConsentContext, agent: AgentPrincipal, body: ConsentRequestBody
) -> UUID:
    with denials(ctx.repository) as denial, ctx.repository.transaction() as tx:
        workflow = tx.workflow(body.workflow_id, lock=True)
        if workflow is None:
            raise ApiError("NOT_FOUND")
        require_visible(
            can_agent_view_consent_request(agent, workflow_access(tx, workflow))
        )
        planned = next(
            (
                item
                for item in tx.operations(workflow.id)
                if item.operation == body.operation
            ),
            None,
        )
        if planned is None:
            raise ApiError("NOT_FOUND")
        refs = References(
            subject_ref=planned.subject_ref,
            agent_ref=agent.ref,
            workflow_id=workflow.id,
            operation_ref=planned.id,
            service_id=planned.service_id,
        )
        denial.references = refs
        if tx.user_ended(planned.subject_ref, ctx.now):
            raise ApiError("GRANT_REQUIRED")
        try:
            service = ctx.registry.public(planned.service_id)
            policy = ctx.policies[
                (planned.service_id, planned.operation, service.policy_version)
            ]
        except KeyError:
            raise ApiError("POLICY_DENIED") from None
        if planned.policy_version != policy.version:
            raise ApiError("POLICY_CHANGED")
        grant = active_grant(tx, workflow.id, planned.operation, ctx.now)
        if grant is None:
            raise ApiError("GRANT_REQUIRED")
        grant_decision = ctx.engine.check_grant(
            GrantView(
                service_id=grant.service_id,
                operation=grant.operation,
                workflow_id=str(grant.workflow_id),
                subject_ref=str(grant.subject_ref),
                policy_version=grant.policy_version,
                expires_at=grant.expires_at,
                status=grant.state,
                max_executions=grant.max_executions,
                execution_count=grant.execution_count,
            ),
            ctx.now,
        )
        if not grant_decision.allowed:
            raise ApiError(grant_decision.code or "POLICY_DENIED")
        claims = tuple(sorted(policy.credential_requirements.required_claims))
        disclosure = ctx.engine.check_disclosure(
            planned.service_id, planned.operation, claims, policy.credential_type
        )
        if not disclosure.allowed:
            raise ApiError(disclosure.code or "POLICY_DENIED")
        if workflow.state != "ACTIVE" or planned.state not in REQUESTABLE_BRANCH_STATES:
            raise ApiError("CONFLICT")
        if any(
            effective_consent_state(item, ctx.now) in LIVE_CONSENT_STATES
            for item in tx.consents_for_operation(planned.id)
        ):
            raise ApiError("CONFLICT")
        expires_at = min(
            ctx.now + timedelta(seconds=policy.consent.ttl_seconds), grant.expires_at
        )
        consent = ConsentRecord(
            id=uuid4(),
            subject_ref=planned.subject_ref,
            workflow_id=workflow.id,
            operation_ref=planned.id,
            service_id=planned.service_id,
            verifier_id=planned.service_id,
            operation=planned.operation,
            purpose=policy.purpose,
            policy_version=policy.version,
            verifier_challenge_ref=uuid4(),
            state="PENDING",
            issued_at=ctx.now,
            expires_at=expires_at,
            claims=claims,
        )
        verification = VerificationRecord(
            id=uuid4(),
            consent_request_id=consent.id,
            workflow_id=workflow.id,
            subject_ref=planned.subject_ref,
            service_id=planned.service_id,
            verifier_id=planned.service_id,
            verifier_challenge_ref=consent.verifier_challenge_ref,
            policy_version=policy.version,
            operation=planned.operation,
            state="REQUEST_CREATED",
            issued_at=ctx.now,
            expires_at=expires_at,
        )
        tx.add_consent(consent, verification)
        tx.audit(
            EventType.CONSENT_REQUESTED,
            replace(
                refs,
                consent_request_id=consent.id,
                verification_request_id=verification.id,
            ),
        )
        if planned.state == "ACTIVE":
            if not tx.set_operation_state(
                planned.id,
                planned.state,
                move("branch", planned.state, "AWAITING_CONSENT"),
            ):
                raise ApiError("CONFLICT")
        return consent.id


def read_agent_consent(
    ctx: ConsentContext, agent: AgentPrincipal, request_id: UUID
) -> AgentConsentView:
    with ctx.repository.transaction() as tx:
        consent = tx.consent(request_id)
        if consent is None:
            raise ApiError("NOT_FOUND")
        workflow = tx.workflow(consent.workflow_id)
        if workflow is None:
            raise ApiError("NOT_FOUND")
        require_visible(
            can_agent_view_consent_request(agent, workflow_access(tx, workflow))
        )
        method = method_of(tx.verification_for(consent.id))
    return AgentConsentView(
        **consent_fields(consent, effective_consent_state(consent, ctx.now), method)
    )


def read_citizen_consent(
    ctx: ConsentContext, citizen: CitizenPrincipal, request_id: UUID
) -> CitizenConsentView:
    with ctx.repository.transaction() as tx:
        consent = tx.consent(request_id)
        method = method_of(tx.verification_for(consent.id)) if consent else ""
    if consent is None:
        raise ApiError("NOT_FOUND")
    require_visible(
        can_view_consent_history(citizen, ConsentAccess(consent.subject_ref))
    )
    return CitizenConsentView(
        **consent_fields(consent, effective_consent_state(consent, ctx.now), method),
        desk_ticket=consent.desk_ticket,
    )


def locked_consent(
    tx: ConsentTransaction, request_id: UUID, now: datetime
) -> ConsentRecord | None:
    consent = tx.consent(request_id)
    if consent is None:
        return None
    # Lock workflow first, then branch, grant, and consent.
    if tx.workflow(consent.workflow_id, lock=True) is None:
        raise ApiError("NOT_FOUND")
    if tx.operation(consent.operation_ref, lock=True) is None:
        raise ApiError("CONFLICT")
    active_grant(tx, consent.workflow_id, consent.operation, now, lock=True)
    return tx.consent(request_id, lock=True)


def _challenge_request(
    consent: ConsentRecord,
    verification: VerificationRecord,
    *,
    verification_method: str = "sd_jwt_demo",
    cross_device: bool = False,
) -> ChallengeRequest:
    return ChallengeRequest(
        challenge_ref=consent.verifier_challenge_ref,
        consent_request_id=consent.id,
        verification_request_id=verification.id,
        workflow_id=consent.workflow_id,
        operation=consent.operation,
        policy_version=consent.policy_version,
        required_claims=consent.claims,
        expires_at=consent.expires_at,
        verification_method=verification_method,
        cross_device=cross_device,
    )


def _issue(ctx: ConsentContext, ask: Ask) -> Challenge:
    """Call the verifier with no transaction open and validate its answer."""
    consent, request = ask
    try:
        service = ctx.registry.private(consent.service_id)
        challenge = ctx.verifier.create_challenge(service, request)
        if (
            challenge.audience != consent.verifier_id
            or challenge.expires_at.utcoffset() is None
            or not ctx.now < challenge.expires_at <= consent.expires_at
        ):
            raise VerifierError
        check_cross_device(service, request, challenge)
    except (VerifierError, KeyError):
        raise ApiError("INTERNAL_ERROR") from None
    return challenge


def _approved(consent: ConsentRecord, challenge: Challenge) -> DecisionResult:
    return DecisionResult(
        request_id=consent.id,
        status="APPROVED",
        challenge_ref=consent.verifier_challenge_ref,
        nonce=challenge.nonce,
        audience=challenge.audience,
        expires_at=challenge.expires_at,
        request_uri=challenge.request_uri,
        openid4vp_uri=challenge.openid4vp_uri,
        state=challenge.state,
    )


def choose_method(
    ctx: ConsentContext, citizen: CitizenPrincipal, request_id: UUID, body: MethodBody
) -> None:
    """The subject picks a policy-listed alternative to the credential method.

    The choice is single use: it moves the request out of PENDING, so a replay or
    a later wallet decision finds no pending request.
    """
    with _one_verifier_call(ctx, request_id, citizen.ref):
        ask = _choose(ctx, citizen, request_id, body, None)
        assert ask is not None
        challenge = _issue(ctx, ask)
        _choose(replace(ctx, now=ctx.clock()), citizen, request_id, body, challenge)


def _choose(
    ctx: ConsentContext,
    citizen: CitizenPrincipal,
    request_id: UUID,
    body: MethodBody,
    challenge: Challenge | None,
) -> Ask | None:
    """Check under locks; without a challenge write nothing, with one commit."""
    with denials(ctx.repository) as denial, ctx.repository.transaction() as tx:
        consent = locked_consent(tx, request_id, ctx.now)
        if consent is None or consent.subject_ref != citizen.ref:
            raise ApiError("NOT_FOUND")
        workflow = tx.workflow(consent.workflow_id)
        refs = References(
            subject_ref=consent.subject_ref,
            agent_ref=workflow.agent_ref if workflow else None,
            workflow_id=consent.workflow_id,
            operation_ref=consent.operation_ref,
            service_id=consent.service_id,
            consent_request_id=consent.id,
        )
        denial.references = refs
        try:
            current = ctx.registry.public(consent.service_id).policy_version
            policy = ctx.policies[(consent.service_id, consent.operation, current)]
        except KeyError:
            raise ApiError("POLICY_DENIED") from None
        method = ALTERNATIVE_METHODS.get(body.method)
        if method is None or body.method not in policy.alternatives:
            raise ApiError("POLICY_DENIED")
        if current != consent.policy_version:
            raise ApiError("POLICY_CHANGED")
        verification = tx.verification_for(consent.id)
        branch = next(
            (
                item
                for item in tx.operations(consent.workflow_id)
                if item.id == consent.operation_ref
            ),
            None,
        )
        if consent.state == "PENDING" and consent.expires_at <= ctx.now:
            raise ApiError("CONSENT_EXPIRED")
        if (
            consent.state != "PENDING"
            or verification is None
            or verification.state != "REQUEST_CREATED"
            or verification.verification_method != "sd_jwt_demo"
            or branch is None
            or branch.state != "AWAITING_CONSENT"
        ):
            raise ApiError("CONFLICT")
        grant = active_grant(
            tx, consent.workflow_id, consent.operation, ctx.now, lock=True
        )
        if grant is None:
            raise ApiError("GRANT_REQUIRED")
        # A person at the desk takes longer than a phone: the choice moves the ends.
        end = consent.expires_at
        if method == "assisted_manual" and workflow is not None:
            end = max(end, min(ctx.now + LONG_WAIT, workflow.expires_at))
        if challenge is None:
            waiting = replace(consent, expires_at=end)
            return waiting, _challenge_request(
                waiting, verification, verification_method=method
            )
        # The citizen's own choice authorizes this one request; no claim is
        # disclosed by SvaGrant, so no wallet event exists.
        if not tx.set_consent_state(
            consent.id, consent.state, move("consent", "PENDING", "APPROVED")
        ):
            raise ApiError("CONFLICT")
        tx.set_verification_method(verification.id, method)
        if challenge.ticket:
            tx.set_desk_ticket(consent.id, challenge.ticket)
        tx.set_verification_state(
            verification.id,
            move("verification", verification.state, "AWAITING_PRESENTATION"),
            challenge.expires_at,
        )
        if not tx.set_operation_state(
            branch.id,
            branch.state,
            move("branch", branch.state, "AWAITING_VERIFICATION"),
        ):
            raise ApiError("CONFLICT")
        tx.audit(
            EventType.VERIFICATION_METHOD_CHOSEN,
            replace(refs, verification_request_id=verification.id),
        )
        if end > consent.expires_at:
            ends = max(end, grant.expires_at)
            tx.set_ends(consent.id, ends, grant.id, ends)
            tx.audit(
                EventType.DESK_WAIT_EXTENDED,
                replace(
                    refs, verification_request_id=verification.id, grant_id=grant.id
                ),
            )
    return None


def _awaits_presentation(
    tx: ConsentTransaction,
    consent: ConsentRecord,
    verification: VerificationRecord | None,
) -> bool:
    """An approval whose details the wallet may still have to send."""
    return (
        verification is not None
        and verification.state == "AWAITING_PRESENTATION"
        and verification.verification_method == "sd_jwt_demo"
        and any(
            item.id == consent.operation_ref and item.state == "AWAITING_VERIFICATION"
            for item in tx.operations(consent.workflow_id)
        )
    )


def _listed(ctx: ConsentContext, tx: ConsentTransaction, item: ConsentRecord) -> bool:
    """Waiting for an answer, or approved and still open to `_reissue`."""
    if item.state == "PENDING":
        return True
    try:
        current = ctx.registry.public(item.service_id).policy_version
    except KeyError:
        return False
    return (
        current == item.policy_version
        and _awaits_presentation(tx, item, tx.verification_for(item.id))
        and active_grant(tx, item.workflow_id, item.operation, ctx.now) is not None
    )


def pending_for_wallet(
    ctx: ConsentContext, account_ref: UUID
) -> list[WalletConsentView]:
    identity = _wallet_identity(ctx, account_ref)
    if identity is None:
        raise ApiError("NOT_FOUND")
    with ctx.repository.transaction() as tx:
        consents = [
            (item, method_of(tx.verification_for(item.id)))
            for item in tx.pending_for_subject(identity.ref, ctx.now)
            if _listed(ctx, tx, item)
        ]
    return [
        WalletConsentView(
            **consent_fields(item, effective_consent_state(item, ctx.now), method),
            audience=item.verifier_id,
        )
        for item, method in consents
    ]


def decide_consent(
    ctx: ConsentContext, request_id: UUID, body: DecisionBody
) -> DecisionResult:
    # A decline asks the verifier for nothing and is never held up.
    guard = (
        _one_verifier_call(
            ctx, request_id, _wallet_subject(ctx, body.wallet_account_ref)
        )
        if body.decision == "APPROVED"
        else nullcontext()
    )
    with guard:
        outcome = _decide(ctx, request_id, body, None)
        if isinstance(outcome, DecisionResult):
            return outcome
        challenge = _issue(ctx, outcome)
        result = _decide(replace(ctx, now=ctx.clock()), request_id, body, challenge)
        assert isinstance(result, DecisionResult)
        return result


def _decide(
    ctx: ConsentContext,
    request_id: UUID,
    body: DecisionBody,
    challenge: Challenge | None,
) -> DecisionResult | Ask:
    """Check under locks; an approval without a challenge writes nothing."""
    late: ApiError | None = None
    result: DecisionResult | Ask | None = None
    with denials(ctx.repository) as denial, ctx.repository.transaction() as tx:
        consent = locked_consent(tx, request_id, ctx.now)
        if consent is None:
            raise ApiError("NOT_FOUND")
        if consent.state != "PENDING":
            raise ApiError("CONFLICT")
        verification = tx.verification_for(consent.id)
        if consent.expires_at <= ctx.now:
            if not tx.set_consent_state(
                consent.id, consent.state, move("consent", "PENDING", "EXPIRED")
            ):
                raise ApiError("CONFLICT")
            if verification is not None:
                tx.set_verification_state(
                    verification.id, move("verification", verification.state, "EXPIRED")
                )
            late = ApiError("CONSENT_EXPIRED")
        else:
            identity = _wallet_identity(ctx, body.wallet_account_ref)
            if identity is None or identity.ref != consent.subject_ref:
                raise ApiError("SUBJECT_MISMATCH")
            workflow = tx.workflow(consent.workflow_id)
            denial.references = References(
                subject_ref=consent.subject_ref,
                agent_ref=workflow.agent_ref if workflow else None,
                workflow_id=consent.workflow_id,
                service_id=consent.service_id,
                operation_ref=consent.operation_ref,
                consent_request_id=consent.id,
            )
            approved = body.decision == "APPROVED"
            if approved and (
                len(set(body.approved_claims)) != len(body.approved_claims)
                or set(body.approved_claims) != set(consent.claims)
            ):
                raise ApiError("CLAIM_NOT_ALLOWED")
            try:
                current = ctx.registry.public(consent.service_id).policy_version
            except KeyError:
                raise ApiError("POLICY_DENIED") from None
            if current != consent.policy_version:
                if not tx.set_consent_state(
                    consent.id, consent.state, move("consent", "PENDING", "SUPERSEDED")
                ):
                    raise ApiError("CONFLICT")
                if verification is not None:
                    tx.set_verification_state(
                        verification.id,
                        move("verification", verification.state, "EXPIRED"),
                    )
                late = ApiError("POLICY_CHANGED")
            else:
                result = _commit_decision(
                    ctx, tx, consent, verification, body, challenge
                )
    if late is not None:
        raise late
    assert result is not None
    return result


def _commit_decision(
    ctx: ConsentContext,
    tx: ConsentTransaction,
    consent: ConsentRecord,
    verification: VerificationRecord | None,
    body: DecisionBody,
    challenge: Challenge | None,
) -> DecisionResult | Ask:
    branch = next(
        (
            item
            for item in tx.operations(consent.workflow_id)
            if item.id == consent.operation_ref
        ),
        None,
    )
    if branch is None or branch.state != "AWAITING_CONSENT" or verification is None:
        raise ApiError("CONFLICT")
    if tx.event_exists(body.wallet_event_ref):
        raise ApiError("CONFLICT")
    if body.decision == "APPROVED":
        if (
            active_grant(tx, consent.workflow_id, consent.operation, ctx.now, lock=True)
            is None
        ):
            raise ApiError("GRANT_REQUIRED")
        if challenge is None:
            return consent, _challenge_request(
                consent, verification, cross_device=body.cross_device
            )
    target = move("consent", "PENDING", body.decision)
    if not tx.set_consent_state(consent.id, consent.state, target):
        raise ApiError("CONFLICT")
    tx.add_event(
        ConsentEventRecord(
            uuid4(),
            consent.id,
            consent.subject_ref,
            body.wallet_event_ref,
            target,
            ctx.now,
        )
    )
    workflow = tx.workflow(consent.workflow_id)
    tx.audit(
        EventType.CONSENT_APPROVED
        if body.decision == "APPROVED"
        else EventType.CONSENT_REJECTED,
        References(
            subject_ref=consent.subject_ref,
            agent_ref=workflow.agent_ref if workflow else None,
            workflow_id=consent.workflow_id,
            operation_ref=consent.operation_ref,
            service_id=consent.service_id,
            consent_request_id=consent.id,
            verification_request_id=verification.id,
        ),
    )
    if challenge is None:
        return DecisionResult(request_id=consent.id, status=target)
    if not tx.set_operation_state(
        branch.id, branch.state, move("branch", branch.state, "AWAITING_VERIFICATION")
    ):
        raise ApiError("CONFLICT")
    tx.set_verification_state(
        verification.id,
        move("verification", verification.state, "AWAITING_PRESENTATION"),
        challenge.expires_at,
    )
    return _approved(consent, challenge)


def reissue_challenge(
    ctx: ConsentContext, request_id: UUID, body: ReissueBody
) -> DecisionResult:
    """Re-send the challenge of an approved, not yet presented consent.

    No claim set, consent state or approval changes; the hospital replaces the
    nonce of the same challenge_ref, and no copy of it is kept here.
    """
    subject_ref = _wallet_subject(ctx, body.wallet_account_ref)
    with _one_verifier_call(ctx, request_id, subject_ref):
        ask = _reissue(ctx, request_id, body, None)
        assert ask is not None
        challenge = _issue(ctx, ask)
        _reissue(replace(ctx, now=ctx.clock()), request_id, body, challenge)
        return _approved(ask[0], challenge)


def _reissue(
    ctx: ConsentContext,
    request_id: UUID,
    body: ReissueBody,
    challenge: Challenge | None,
) -> Ask | None:
    with denials(ctx.repository) as denial, ctx.repository.transaction() as tx:
        consent = locked_consent(tx, request_id, ctx.now)
        if consent is None:
            raise ApiError("NOT_FOUND")
        identity = _wallet_identity(ctx, body.wallet_account_ref)
        if identity is None or identity.ref != consent.subject_ref:
            raise ApiError("SUBJECT_MISMATCH")
        workflow = tx.workflow(consent.workflow_id)
        refs = References(
            subject_ref=consent.subject_ref,
            agent_ref=workflow.agent_ref if workflow else None,
            workflow_id=consent.workflow_id,
            service_id=consent.service_id,
            operation_ref=consent.operation_ref,
            consent_request_id=consent.id,
        )
        denial.references = refs
        state = effective_consent_state(consent, ctx.now)
        if state == "EXPIRED":
            raise ApiError("CONSENT_EXPIRED")
        if state != "APPROVED":
            raise ApiError("CONFLICT")
        try:
            current = ctx.registry.public(consent.service_id).policy_version
        except KeyError:
            raise ApiError("POLICY_DENIED") from None
        if current != consent.policy_version:
            raise ApiError("POLICY_CHANGED")
        verification = tx.verification_for(consent.id)
        if not _awaits_presentation(tx, consent, verification):
            raise ApiError("CONFLICT")
        assert verification is not None
        if (
            active_grant(tx, consent.workflow_id, consent.operation, ctx.now, lock=True)
            is None
        ):
            raise ApiError("GRANT_REQUIRED")
        if challenge is None:
            return consent, _challenge_request(
                consent, verification, cross_device=body.cross_device
            )
        # Only the expiry moves; the state stays AWAITING_PRESENTATION.
        tx.set_verification_state(
            verification.id, verification.state, challenge.expires_at
        )
        tx.audit(
            EventType.VERIFICATION_CHALLENGE_REISSUED,
            replace(refs, verification_request_id=verification.id),
        )
    return None
