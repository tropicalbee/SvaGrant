"""Only the authenticated citizen can read their own activity."""

from typing import Annotated

from fastapi import Depends, FastAPI, Query, Request, Response

from svagrant_gateway.auth import CitizenPrincipal, citizen_principal
from svagrant_gateway.registry.pagination import Page, Paginator

from .activity import Activity, ActivityItem


def install_audit_routes(app: FastAPI) -> None:
    paginator = Paginator()

    @app.get("/api/v1/citizen/activity", response_model=Page[ActivityItem])
    def activity(
        request: Request,
        response: Response,
        citizen: Annotated[CitizenPrincipal, Depends(citizen_principal)],
        limit: int = Query(default=20, ge=1, le=100),
        cursor: str | None = Query(default=None, max_length=2048),
    ) -> Page[ActivityItem]:
        with request.app.state.delegation_repository.transaction() as tx:
            events = tx.activity(citizen.ref)
        page = paginator.page(
            events,
            limit,
            cursor,
            Activity.key,
            namespace=f"citizen.activity:{citizen.ref}",
        )
        response.headers["Cache-Control"] = "no-store"
        return Page(
            items=[item.public() for item in page.items], next_cursor=page.next_cursor
        )
