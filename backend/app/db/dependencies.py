"""Build database helpers only after checking the caller."""

from typing import Annotated

import httpx
from fastapi import Depends

from app.core.config import Settings, get_settings
from app.core.security import get_auth_client, require_bearer, require_user
from app.db.postgres import runtime_engine
from app.db.repositories import neon
from app.db.repositories.parsed_documents import ParsedDocumentRepository
from app.db.repositories.settings import SettingsRepository
from app.db.repositories.workspaces import WorkspaceRepository
from app.schemas.responses import CurrentUser
from app.services.neon_storage import NeonStorage


def get_workspace_repository(
    user: Annotated[CurrentUser, Depends(require_user)],
    config: Annotated[Settings, Depends(get_settings)],
    token: Annotated[str, Depends(require_bearer)],
    client: Annotated[httpx.AsyncClient, Depends(get_auth_client)],
) -> WorkspaceRepository:
    # FastAPI caches these dependencies within this request. The client already
    # carries the project's publishable key; each query sends this caller's JWT.
    if config.database_url:
        repo = neon.Workspaces(runtime_engine(config.database_url), user.id)
        repo.storage = NeonStorage(config, user.id)
        return repo
    return WorkspaceRepository(client, user.id, token)


def get_parsed_document_repository(
    user: Annotated[CurrentUser, Depends(require_user)],
    config: Annotated[Settings, Depends(get_settings)],
    token: Annotated[str, Depends(require_bearer)],
    client: Annotated[httpx.AsyncClient, Depends(get_auth_client)],
) -> ParsedDocumentRepository:
    if config.database_url:
        return neon.Parsed(runtime_engine(config.database_url), user.id)
    return ParsedDocumentRepository(client, user.id, token)


def get_settings_repository(
    user: Annotated[CurrentUser, Depends(require_user)],
    config: Annotated[Settings, Depends(get_settings)],
    token: Annotated[str, Depends(require_bearer)],
    client: Annotated[httpx.AsyncClient, Depends(get_auth_client)],
) -> SettingsRepository:
    if config.database_url:
        repo = neon.Settings(runtime_engine(config.database_url), user.id)
        repo.storage = NeonStorage(config, user.id)
        return repo
    return SettingsRepository(client, user.id, token)
