"""Only the authenticated citizen can read their own activity."""

from collections.abc import Callable, Sequence
from datetime import datetime
from typing import Annotated, TypeVar
from uuid import UUID

from fastapi import Depends, FastAPI, Query, Request, Response

from svagrant_gateway.auth import CitizenPrincipal, citizen_principal
from svagrant_gateway.registry.errors import ApiError
from svagrant_gateway.registry.pagination import Page, Paginator

from .activity import (
    HISTORY_WINDOW,
    MAX_PAGE,
    ActivityItem,
    cursor_payload,
    parse_cursor,
)

Row = TypeVar("Row")
Item = TypeVar("Item")

Limit = Annotated[int, Query(ge=1, le=MAX_PAGE)]
Cursor = Annotated[str | None, Query(max_length=2048)]


def keyset_page(
    response: Response,
    sealer: Paginator,
    namespace: str,
    limit: int,
    cursor: str | None,
    *,
    fetch: Callable[[tuple[datetime, UUID] | None], Sequence[Row]],
    position: Callable[[Row], tuple[datetime, UUID]],
    public: Callable[[Row], Item],
) -> Page[Item]:
    """One newest-first page of a citizen's own list. The namespace names the list
    and the citizen; fetch returns up to limit + 1 rows after the cursor position."""
    after = None
    if cursor is not None:
        try:
            after = parse_cursor(sealer.open(namespace, cursor))
        except ValueError:
            raise ApiError("VALIDATION_ERROR") from None
    rows = fetch(after)
    items = rows[:limit]
    next_cursor = None
    if len(rows) > limit:
        next_cursor = sealer.seal(namespace, cursor_payload(*position(items[-1])))
    response.headers["Cache-Control"] = "no-store"
    return Page(items=[public(row) for row in items], next_cursor=next_cursor)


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
