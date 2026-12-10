"""Only the authenticated citizen can read their own activity."""

from typing import Annotated

from fastapi import Depends, FastAPI, Query, Request, Response

from svagrant_gateway.auth import CitizenPrincipal, citizen_principal
from svagrant_gateway.registry.errors import ApiError
from svagrant_gateway.registry.pagination import Page, Paginator

from .activity import HISTORY_WINDOW, MAX_PAGE, ActivityItem, parse_cursor


def install_audit_routes(app: FastAPI, paginator: Paginator | None = None) -> None:
    sealer = paginator or Paginator()

    @app.get("/api/v1/citizen/activity", response_model=Page[ActivityItem])
    def activity(
        request: Request,
        response: Response,
        citizen: Annotated[CitizenPrincipal, Depends(citizen_principal)],
        limit: int = Query(default=20, ge=1, le=MAX_PAGE),
        cursor: str | None = Query(default=None, max_length=2048),
    ) -> Page[ActivityItem]:
        namespace = f"citizen.activity:{citizen.ref}"
        after = None
        if cursor is not None:
            try:
                after = parse_cursor(sealer.open(namespace, cursor))
            except ValueError:
                raise ApiError("VALIDATION_ERROR") from None
        # A read window only: nothing is deleted, so the audit chain stays intact.
        since = request.app.state.auth_clock() - HISTORY_WINDOW
        with request.app.state.delegation_repository.transaction() as tx:
            events = tx.activity(citizen.ref, since=since, after=after, limit=limit)
        items = events[:limit]
        next_cursor = None
        if len(events) > limit:
            next_cursor = sealer.seal(namespace, items[-1].cursor_payload())
        response.headers["Cache-Control"] = "no-store"
        return Page(items=[item.public() for item in items], next_cursor=next_cursor)
