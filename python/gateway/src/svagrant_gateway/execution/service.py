"""Authorization commits before signing or dispatching any service operation."""

import hashlib
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from svagrant_gateway.audit import EventType, References
from svagrant_gateway.audit.transactions import denials
from svagrant_gateway.consent.records import ConsentRecord
from svagrant_gateway.consent.service import policy_consent_view
from svagrant_gateway.delegation.authorize import authorize_operation
from svagrant_gateway.delegation.records import GrantRecord
from svagrant_gateway.delegation.rules import move
from svagrant_gateway.policy import GrantView, PolicyEngine, ReceiptView
from svagrant_gateway.receipts import ALTERNATIVE_METHODS, METHOD_ASSURANCE, verify
from svagrant_gateway.registry import Registry
from svagrant_gateway.registry.errors import ApiError
from svagrant_gateway.workflow import release_reservation, transition

from .client import ServiceClient, ServiceResult, Success, Unknown
from .records import ExecutionRecord, Intent, ReceiptRecord
from .repository import ExecutionRepository, ExecutionTransaction
from .signer import Signer

# Twice the authorization's longest life, so a late booking cannot still commit.
NOT_RECORDED_SETTLES_AFTER = timedelta(seconds=120)


@dataclass(frozen=True)
class ExecutionContext:
    repository: ExecutionRepository
    registry: Registry
    engine: PolicyEngine
    policies: dict
    signer: Signer
    client: ServiceClient
    now: datetime


def sync_intent(
    ctx: ExecutionContext,
    service_id: str,
    workflow_id: UUID,
    operation: str,
    intent: Intent,
) -> dict:
    with ctx.repository.transaction() as tx:
        workflow = tx.workflow(workflow_id, lock=True)
        if workflow is None:
            raise ApiError("NOT_FOUND")
        branch = next(
            (
                b
                for b in tx.operations(workflow_id)
                if b.service_id == service_id and b.operation == operation
            ),
            None,
        )
        if branch is None:
            raise ApiError("NOT_FOUND")
        branch = tx.operation(branch.id, lock=True)
        if branch is None:
            raise ApiError("NOT_FOUND")
        current = tx.intent(branch.id)
        if current == intent:
            return {"status": "SYNCED"}
        grants = tx.grants(branch.id)
        if (
            branch.state
            in {"EXECUTING", "UNKNOWN", "COMPLETED", "CANCELLED", "EXPIRED", "FAILED"}
            or workflow.state
            in {"COMPLETED", "PARTIALLY_COMPLETED", "CANCELLED", "FAILED", "EXPIRED"}
            or any(
                g.grant_type == "OPERATION_AUTHORIZATION"
                and g.state in {"RESERVED", "CONSUMED"}
                for g in grants
            )
            or (current.ref is not None and current.ref != intent.ref)
            or intent.version != (current.version or 0) + 1
        ):
            raise ApiError("CONFLICT")
        revoked = None
        if branch.state == "READY_FOR_EXECUTION":
            for grant in grants:
                if (
                    grant.grant_type == "OPERATION_AUTHORIZATION"
                    and grant.state == "ACTIVE"
                ):
                    if not tx.set_grant_state(
                        grant.id,
                        grant.state,
                        move("grant", grant.state, "REVOKED"),
                        ctx.now,
                    ):
                        raise ApiError("CONFLICT")
                    revoked = grant.id
            if not tx.set_operation_state(
                branch.id,
                branch.state,
                str(
                    transition(
                        "branch",
                        branch.state,
                        "AWAITING_OPERATION_APPROVAL",
                        intent_changed=True,
                    ).value
                ),
            ):
                raise ApiError("CONFLICT")
        tx.set_intent(branch.id, intent)
        tx.audit(
            EventType.OPERATION_INTENT_CHANGED,
            References(
                subject_ref=branch.subject_ref,
                agent_ref=workflow.agent_ref,
                service_id=service_id,
                workflow_id=workflow_id,
                operation_ref=branch.id,
                grant_id=revoked,
            ),
        )
    return {"status": "SYNCED"}


def accept_receipt(ctx: ExecutionContext, service: str, token: str) -> dict:
    receipt = verify(token, service, ctx.registry, ctx.now)
    with ctx.repository.transaction() as tx:
        verification = tx.verification(receipt.verification_request_id)
        if verification is None:
            raise ApiError("VERIFIER_MISMATCH")
        consent = tx.consent(verification.consent_request_id)
        if consent is None:
            raise ApiError("VERIFIER_MISMATCH")
        workflow = tx.workflow(verification.workflow_id, lock=True)
        if workflow is None:
            raise ApiError("VERIFIER_MISMATCH")
        branch = tx.operation(consent.operation_ref, lock=True)
        desk_refusal = (
            receipt.verification_method == "assisted_manual"
            and receipt.result == "REJECTED"
        )
        # Only a refusal writes the grant; locked before the consent, as elsewhere.
        delegation = next(
            (
                tx.grant(g.id, lock=True)
                for g in tx.grants(consent.operation_ref)
                if desk_refusal
                and g.grant_type == "WORKFLOW_DELEGATION"
                and g.state == "ACTIVE"
            ),
            None,
        )
        consent = tx.consent(consent.id, lock=True)
        verification = tx.verification(verification.id, lock=True)
        if consent is None or verification is None:
            raise ApiError("VERIFIER_MISMATCH")
        token_sha256 = hashlib.sha256(token.encode()).hexdigest()
        accepted = tx.receipt(receipt.jti)
        # The same token again is a lost answer: repeat it and write nothing.
        if accepted is not None and accepted.token_sha256 == token_sha256:
            return {"receipt_ref": str(receipt.jti), "status": receipt.result}
        if branch is None or branch.state != "AWAITING_VERIFICATION":
            raise ApiError("CONFLICT")
        if (
            receipt.workflow_id != verification.workflow_id
            or receipt.consent_request_id != verification.consent_request_id
            or receipt.iss != verification.service_id
            or receipt.iss != verification.verifier_id
            or receipt.operation != verification.operation
            or receipt.challenge_ref != verification.verifier_challenge_ref
            or receipt.challenge_ref != consent.verifier_challenge_ref
        ):
            raise ApiError("VERIFIER_MISMATCH")
        if consent.subject_ref != verification.subject_ref:
            raise ApiError("SUBJECT_MISMATCH")
        if (
            receipt.policy_version != verification.policy_version
            or receipt.policy_version != consent.policy_version
            or receipt.policy_version != ctx.registry.public(service).policy_version
        ):
            raise ApiError("POLICY_CHANGED")
        if METHOD_ASSURANCE.get(receipt.verification_method) != receipt.assurance_level:
            raise ApiError("VERIFIER_MISMATCH")
        if receipt.verification_method != verification.verification_method:
            raise ApiError("VERIFIER_MISMATCH")
        if receipt.verification_method == "assisted_manual":
            policy = ctx.policies.get(
                (service, receipt.operation, receipt.policy_version)
            )
            if policy is None or not any(
                ALTERNATIVE_METHODS.get(name) == "assisted_manual"
                for name in policy.alternatives
            ):
                raise ApiError("POLICY_DENIED")
        if (
            verification.state != "AWAITING_PRESENTATION"
            or tx.receipt(receipt.jti) is not None
            or any(
                r.receipt.verification_request_id == verification.id
                for r in tx.receipts(consent.operation_ref)
            )
        ):
            raise ApiError("CONFLICT")
        if (
            consent.state != "APPROVED"
            or consent.expires_at <= ctx.now
            or verification.expires_at <= ctx.now
        ):
            raise ApiError("CONSENT_REQUIRED")
        tx.add_receipt(
            ReceiptRecord(
                uuid4(),
                receipt,
                consent.subject_ref,
                token_sha256,
            )
        )
        received = move("verification", verification.state, "PRESENTATION_RECEIVED")
        tx.set_verification_state(
            verification.id, move("verification", received, receipt.result)
        )
        tx.audit(
            EventType.ASSISTED_VERIFICATION_COMPLETED
            if receipt.verification_method == "assisted_manual"
            and receipt.result == "VERIFIED"
            else EventType.VERIFICATION_SUCCEEDED
            if receipt.result == "VERIFIED"
            else EventType.VERIFICATION_FAILED,
            References(
                subject_ref=consent.subject_ref,
                agent_ref=workflow.agent_ref if workflow else None,
                workflow_id=consent.workflow_id,
                operation_ref=branch.id,
                service_id=consent.service_id,
                consent_request_id=consent.id,
                verification_request_id=verification.id,
            ),
        )
        if receipt.result == "VERIFIED":
            if not tx.set_operation_state(
                branch.id,
                branch.state,
                move("branch", branch.state, "AWAITING_OPERATION_APPROVAL"),
            ):
                raise ApiError("CONFLICT")
        elif desk_refusal and delegation:
            _end_desk_wait(ctx, tx, consent, delegation, verification.id)
    return {"receipt_ref": str(receipt.jti), "status": receipt.result}


def _end_desk_wait(
    ctx: ExecutionContext,
    tx: ExecutionTransaction,
    consent: ConsentRecord,
    grant: GrantRecord,
    verification_id: UUID,
) -> None:
    """Staff refused the ID, so nothing is left to wait for: the ends the desk
    choice moved go back to the policy's times from issue, or to now if past."""
    policy = ctx.policies[
        (consent.service_id, consent.operation, consent.policy_version)
    ]
    grant_end = max(
        ctx.now,
        min(
            grant.expires_at,
            grant.issued_at + timedelta(seconds=policy.delegation.ttl_seconds),
        ),
    )
    consent_end = max(
        ctx.now,
        min(
            grant_end,
            consent.expires_at,
            consent.issued_at + timedelta(seconds=policy.consent.ttl_seconds),
        ),
    )
    if grant_end == grant.expires_at and consent_end == consent.expires_at:
        return
    tx.set_ends(consent.id, consent_end, grant.id, grant_end)
    tx.audit(
        EventType.DESK_WAIT_ENDED,
        References(
            subject_ref=consent.subject_ref,
            agent_ref=grant.agent_ref,
            workflow_id=consent.workflow_id,
            operation_ref=consent.operation_ref,
            service_id=consent.service_id,
            grant_id=grant.id,
            consent_request_id=consent.id,
            verification_request_id=verification_id,
        ),
    )


def grant_view(grant: GrantRecord) -> GrantView:
    return GrantView(
        service_id=grant.service_id,
        operation=grant.operation,
        workflow_id=str(grant.workflow_id),
        subject_ref=str(grant.subject_ref),
        policy_version=grant.policy_version,
        expires_at=grant.expires_at,
        status=grant.state,
        max_executions=grant.max_executions,
        execution_count=grant.execution_count,
    )


def approve(ctx: ExecutionContext, subject_ref: UUID, operation_ref: UUID) -> dict:
    with ctx.repository.transaction() as tx:
        branch = tx.operation(operation_ref)
        if branch is None or branch.subject_ref != subject_ref:
            raise ApiError("NOT_FOUND")
        workflow = tx.workflow(branch.workflow_id, lock=True)
        if workflow is None:
            raise ApiError("NOT_FOUND")
        if workflow.demonstration:
            raise ApiError("POLICY_DENIED")
        branch = tx.operation(operation_ref)
        if branch is None:
            raise ApiError("NOT_FOUND")
        if branch.state != "AWAITING_OPERATION_APPROVAL":
            raise ApiError("CONFLICT")
        version = ctx.registry.public(branch.service_id).policy_version
        if branch.policy_version != version:
            raise ApiError("POLICY_CHANGED")
        policy = ctx.policies.get((branch.service_id, branch.operation, version))
        if policy is None:
            raise ApiError("CONFLICT")
        grant = GrantRecord(
            uuid4(),
            subject_ref,
            workflow.agent_ref,
            workflow.id,
            branch.id,
            branch.participant_id,
            branch.service_id,
            branch.operation,
            policy.purpose,
            "OPERATION_AUTHORIZATION",
            version,
            1,
            0,
            move("grant", "PROPOSED", "ACTIVE"),
            ctx.now,
            min(
                branch.expires_at,
                ctx.now + timedelta(seconds=policy.delegation.ttl_seconds),
            ),
        )
        tx.add_grant(grant)
        tx.bind_intent(grant.id, tx.intent(branch.id))
        tx.audit(
            EventType.OPERATION_AUTHORIZED,
            References(
                subject_ref=subject_ref,
                agent_ref=workflow.agent_ref,
                workflow_id=workflow.id,
                operation_ref=branch.id,
                service_id=branch.service_id,
                grant_id=grant.id,
            ),
        )
        if not tx.set_operation_state(
            branch.id, branch.state, move("branch", branch.state, "READY_FOR_EXECUTION")
        ):
            raise ApiError("CONFLICT")
    return {"operation_ref": str(operation_ref), "status": "READY_FOR_EXECUTION"}


class LockedRepository:
    """Keep authorize_operation on the already locked transaction."""

    def __init__(self, tx: ExecutionTransaction) -> None:
        self.tx = tx

    @contextmanager
    def transaction(self) -> Iterator[ExecutionTransaction]:
        yield self.tx


def reserve(
    ctx: ExecutionContext, agent_ref: UUID, workflow_id: UUID, operation: str, key: UUID
) -> tuple[ExecutionRecord, ReceiptRecord, Intent] | ExecutionRecord:
    with denials(ctx.repository) as denial, ctx.repository.transaction() as tx:
        workflow = tx.workflow(workflow_id, lock=True)
        if workflow is None or workflow.agent_ref != agent_ref:
            raise ApiError("NOT_FOUND")
        branch = next(
            (op for op in tx.operations(workflow_id) if op.operation == operation), None
        )
        if branch is None:
            raise ApiError("NOT_FOUND")
        denial.references = References(
            subject_ref=branch.subject_ref,
            agent_ref=agent_ref,
            workflow_id=workflow_id,
            operation_ref=branch.id,
            service_id=branch.service_id,
        )
        if workflow.demonstration:
            raise ApiError("POLICY_DENIED")
        grants = tx.grants(branch.id)
        # Recover a reclaimed reservation without dispatching twice.
        existing = next(
            (
                e
                for g in grants
                for e in tx.executions(g.id)
                if e.idempotency_key == key
            ),
            None,
        )
        if existing is not None:
            return existing
        if tx.user_ended(branch.subject_ref, ctx.now):
            raise ApiError("GRANT_REQUIRED")
        operation_grant = next(
            (
                g
                for g in grants
                if g.grant_type == "OPERATION_AUTHORIZATION" and g.state != "REVOKED"
            ),
            None,
        )
        if operation_grant is None or operation_grant.state == "REVOKED":
            raise ApiError("GRANT_REQUIRED")
        operation_grant = tx.grant(operation_grant.id, lock=True)
        assert operation_grant is not None
        if (
            operation_grant.agent_ref != agent_ref
            or operation_grant.workflow_id != workflow_id
            or operation_grant.subject_ref != branch.subject_ref
            or operation_grant.service_id != branch.service_id
            or operation_grant.operation != operation
        ):
            raise ApiError("GRANT_REQUIRED")
        if operation_grant.state == "RESERVED":
            code = (
                "EXECUTION_UNKNOWN"
                if any(e.state == "UNKNOWN" for e in tx.executions(operation_grant.id))
                else "CONFLICT"
            )
            raise ApiError(code)
        if operation_grant.state == "CONSUMED":
            raise ApiError("GRANT_CONSUMED")
        delegation = next(
            (g for g in grants if g.grant_type == "WORKFLOW_DELEGATION"), None
        )
        if delegation is None:
            raise ApiError("GRANT_REQUIRED")
        delegation = tx.grant(delegation.id, lock=True)
        assert delegation is not None
        decision = authorize_operation(
            LockedRepository(tx),
            ctx.engine,
            delegation.id,
            agent_ref,
            branch.service_id,
            operation,
            branch.subject_ref,
            ctx.now,
        )
        if not decision.allowed:
            raise ApiError(decision.code or "POLICY_DENIED")
        record = next(
            (
                r
                for r in tx.receipts(branch.id)
                if r.receipt.result == "VERIFIED"
                and r.receipt.exp > ctx.now.timestamp()
                and r.receipt.iss == branch.service_id
                and r.receipt.operation == operation
                and r.receipt.workflow_id == workflow_id
                and r.subject_ref == branch.subject_ref
                and r.receipt.policy_version == branch.policy_version
            ),
            None,
        )
        if record is None:
            raise ApiError("CONSENT_REQUIRED")
        consent = tx.consent(record.receipt.consent_request_id)
        r = record.receipt
        if METHOD_ASSURANCE.get(r.verification_method) != r.assurance_level:
            raise ApiError("VERIFIER_MISMATCH")
        if r.verification_method == "assisted_manual":
            policy = ctx.policies.get(
                (
                    branch.service_id,
                    operation,
                    ctx.registry.public(branch.service_id).policy_version,
                )
            )
            if policy is None or not any(
                ALTERNATIVE_METHODS.get(name) == "assisted_manual"
                for name in policy.alternatives
            ):
                raise ApiError("POLICY_DENIED")
        decision = ctx.engine.check_execution(
            grant_view(operation_grant),
            policy_consent_view(consent, ctx.now) if consent else None,
            ReceiptView(
                service_id=r.iss,
                operation=r.operation,
                workflow_id=str(r.workflow_id),
                subject_ref=str(record.subject_ref),
                policy_version=r.policy_version,
                expires_at=datetime.fromtimestamp(r.exp, UTC),
                result=r.result,
                verification_method=r.verification_method,
                assurance_level=r.assurance_level,
            ),
            ctx.now,
        )
        if not decision.allowed:
            raise ApiError(decision.code or "POLICY_DENIED")
        if (
            branch.state != "READY_FOR_EXECUTION"
            or workflow.expires_at <= ctx.now
            # An approval freed by a refused booking must not outlive the visit.
            or tx.visit_cancelled(workflow_id)
        ):
            raise ApiError("CONFLICT")
        intent = tx.grant_intent(operation_grant.id)
        if intent != tx.intent(branch.id):
            raise ApiError("PRIVATE_REFERENCE_INVALID")
        execution = ExecutionRecord(
            uuid4(),
            branch.id,
            operation_grant.id,
            record.id,
            key,
            move("execution", "NOT_STARTED", "AUTHORIZED"),
            ctx.now,
        )
        if not tx.update_grant(
            operation_grant.id,
            operation_grant.state,
            move("grant", operation_grant.state, "RESERVED"),
            ctx.now,
            operation_grant.execution_count,
        ):
            raise ApiError("CONFLICT")
        tx.add_execution(execution)
        if not tx.set_operation_state(
            branch.id, branch.state, move("branch", branch.state, "EXECUTING")
        ):
            raise ApiError("CONFLICT")
    return execution, record, intent


def execute(
    ctx: ExecutionContext, agent_ref: UUID, workflow_id: UUID, operation: str, key: UUID
) -> UUID:
    reservation = reserve(ctx, agent_ref, workflow_id, operation, key)
    if isinstance(reservation, ExecutionRecord):
        return reservation.id
    execution, record, intent = reservation
    try:
        authorization = ctx.signer.sign(execution, record, intent, ctx.now)
        result = ctx.client.execute(
            ctx.registry.private(record.receipt.iss), authorization, key
        )
    except Exception:
        result = Unknown()
    apply_result(ctx, execution.id, result)
    return execution.id


def apply_result(
    ctx: ExecutionContext,
    execution_id: UUID,
    result: ServiceResult,
    *,
    not_recorded_is_final: bool = False,
) -> None:
    with ctx.repository.transaction() as tx:
        execution = tx.execution(execution_id, lock=True)
        assert execution is not None
        if execution.state in {"SUCCEEDED", "FAILED"}:
            return
        current = execution.state
        if current == "AUTHORIZED":
            current = move("execution", current, "IN_PROGRESS")
        outcome = result.status
        if outcome == "NOT_RECORDED":
            outcome = "FAILED" if not_recorded_is_final else "UNKNOWN"
        if current == "UNKNOWN" and outcome == "UNKNOWN":
            return
        state = move("execution", current, outcome)
        tx.save_execution(
            replace(
                execution,
                state=state,
                updated_at=ctx.now,
                service_result_ref=result.service_result_ref
                if isinstance(result, Success)
                else None,
                pass_code=result.pass_code if isinstance(result, Success) else None,
            )
        )
        if state == "UNKNOWN":
            return
        grant = tx.grant(execution.grant_id, lock=True)
        branch = tx.operation(execution.operation_ref)
        if grant is None or branch is None:
            raise ApiError("NOT_FOUND")
        target = (
            move("grant", grant.state, "CONSUMED")
            if state == "SUCCEEDED"
            else str(release_reservation(grant.state, state))
        )
        if not tx.update_grant(
            grant.id,
            grant.state,
            target,
            ctx.now,
            grant.execution_count + (state == "SUCCEEDED"),
        ):
            raise ApiError("CONFLICT")
        if not tx.set_operation_state(
            branch.id,
            branch.state,
            str(
                transition(
                    "branch",
                    branch.state,
                    "COMPLETED" if state == "SUCCEEDED" else "READY_FOR_EXECUTION",
                    execution_state=state,
                )
            ),
        ):
            raise ApiError("CONFLICT")

        refs = References(
            subject_ref=grant.subject_ref,
            agent_ref=grant.agent_ref,
            workflow_id=branch.workflow_id,
            operation_ref=branch.id,
            service_id=branch.service_id,
            grant_id=grant.id,
            execution_id=execution.id,
        )
        tx.audit(EventType.OPERATION_EXECUTED, refs)
        if state == "SUCCEEDED":
            tx.audit(EventType.GRANT_CONSUMED, refs)


def read(ctx: ExecutionContext, agent_ref: UUID, execution_id: UUID) -> dict:
    with ctx.repository.transaction() as tx:
        execution = tx.execution(execution_id)
        branch = tx.operation(execution.operation_ref) if execution else None
        workflow = tx.workflow(branch.workflow_id) if branch else None
        if workflow is None or workflow.agent_ref != agent_ref:
            raise ApiError("NOT_FOUND")
        assert execution is not None and branch is not None
        return {
            "execution_id": execution.id,
            "workflow_id": workflow.id,
            "operation": branch.operation,
            "state": execution.state,
            "updated_at": execution.updated_at,
        }


def reconcile(ctx: ExecutionContext, agent_ref: UUID, execution_id: UUID) -> dict:
    read(ctx, agent_ref, execution_id)
    with ctx.repository.transaction() as tx:
        execution = tx.execution(execution_id, lock=True)
        assert execution is not None
        # Read before the move to UNKNOWN below rewrites updated_at.
        age = ctx.now - execution.updated_at
        if execution.state != "UNKNOWN":
            if (
                execution.state not in {"AUTHORIZED", "IN_PROGRESS"}
                or (ctx.now - execution.updated_at).total_seconds() <= 60
            ):
                raise ApiError("CONFLICT")
            current = execution.state
            if current == "AUTHORIZED":
                current = move("execution", current, "IN_PROGRESS")
            tx.save_execution(
                replace(
                    execution,
                    state=move("execution", current, "UNKNOWN"),
                    updated_at=ctx.now,
                )
            )
        branch = tx.operation(execution.operation_ref)
        if branch is None:
            raise ApiError("NOT_FOUND")
        service = ctx.registry.private(branch.service_id)
    try:
        result = ctx.client.status(service, execution.idempotency_key)
    except Exception:
        result = Unknown()
    apply_result(
        ctx,
        execution_id,
        result,
        not_recorded_is_final=age > NOT_RECORDED_SETTLES_AFTER,
    )
    return read(ctx, agent_ref, execution_id)
