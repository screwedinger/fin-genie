"""Opt-in synthetic integration against a migrated disposable development DB."""

import asyncio
from uuid import uuid4

import pytest
from pydantic import SecretStr

from app.db.errors import DatabaseUnavailable
from app.db.postgres import runtime_engine
from app.db.repositories.neon import (
    Workspaces,
)


def test_connection_failure_is_safe():
    async def run():
        engine = runtime_engine(
            SecretStr("postgresql://fingenie_app@127.0.0.1:1/neondb")
        )
        try:
            with pytest.raises(DatabaseUnavailable):
                await Workspaces(engine, uuid4()).list_workspaces()
        finally:
            await engine.dispose()

    asyncio.run(run())


@pytest.mark.parametrize("headers", [{}, {"Authorization": "Bearer expired"}])
def test_neon_route_requires_verified_session(headers):
    import httpx
    from fastapi.testclient import TestClient

    from app.core.config import Settings as AppSettings
    from app.core.config import get_settings
    from app.core.security import get_auth_client
    from app.main import app

    async def verifier():
        async with httpx.AsyncClient(
            base_url="https://auth.invalid",
            transport=httpx.MockTransport(lambda request: httpx.Response(401)),
        ) as client:
            yield client

    previous = app.dependency_overrides.copy()
    try:
        app.dependency_overrides[get_settings] = lambda: AppSettings(
            DATABASE_URL="postgresql://fingenie_app@127.0.0.1:1/neondb"
        )
        app.dependency_overrides[get_auth_client] = verifier
        with TestClient(app) as client:
            response = client.get("/api/workspaces", headers=headers)
            assert response.status_code == 401
    finally:
        app.dependency_overrides.clear()
        app.dependency_overrides.update(previous)
