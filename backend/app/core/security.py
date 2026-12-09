"""Verify bearer tokens with Supabase Auth, without trusting decoded JWT claims."""

import asyncio
from collections.abc import AsyncIterator
from functools import lru_cache
from typing import Annotated
from urllib.parse import urlsplit

import httpx
import jwt
from fastapi import Depends, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import ValidationError

from app.core.config import Settings, get_settings
from app.schemas.responses import CurrentUser

bearer = HTTPBearer(auto_error=False)


def unauthorized() -> HTTPException:
    return HTTPException(
        status_code=401,
        detail={"code": "unauthorized", "message": "A valid access token is required."},
        headers={"WWW-Authenticate": "Bearer"},
    )


def auth_unavailable() -> HTTPException:
    return HTTPException(
        status_code=503,
        detail={
            "code": "auth_unavailable",
            "message": "Authentication is unavailable.",
        },
    )


def require_bearer(
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
) -> str:
    if credentials is None or not credentials.credentials.strip():
        raise unauthorized()
    return credentials.credentials


async def get_auth_client(
    config: Annotated[Settings, Depends(get_settings)],
) -> AsyncIterator[httpx.AsyncClient]:
    if (
        not config.neon_auth_base_url
        or not config.neon_auth_jwks_url
        or not config.database_url
    ):
        raise auth_unavailable()
    async with httpx.AsyncClient() as client:
        client.neon_settings = config
        yield client


@lru_cache(maxsize=4)
def key_set(url):
    return jwt.PyJWKClient(url, timeout=6)


def verify_neon(token, config):
    base = urlsplit(str(config.neon_auth_base_url))
    origin = f"{base.scheme}://{base.netloc}"
    try:
        key = key_set(str(config.neon_auth_jwks_url)).get_signing_key_from_jwt(token)
        claims = jwt.decode(
            token,
            key.key,
            algorithms=["EdDSA"],
            issuer=origin,
            audience=origin,
            leeway=5,
            options={"require": ["sub", "iat", "exp", "iss", "aud"]},
        )
        user = CurrentUser(id=claims["sub"])
    except jwt.PyJWKClientConnectionError:
        raise auth_unavailable() from None
    except (jwt.PyJWTError, ValueError):
        raise unauthorized() from None
    if config.allowed_user_id and config.allowed_user_id != user.id:
        raise HTTPException(
            403,
            detail={
                "code": "account_restricted",
                "message": "This account has no access.",
            },
        )
    return user


async def require_user(
    token: Annotated[str, Depends(require_bearer)],
    client: Annotated[httpx.AsyncClient, Depends(get_auth_client)],
) -> CurrentUser:
    if config := getattr(client, "neon_settings", None):
        return await asyncio.to_thread(verify_neon, token, config)
    # Historical synthetic HTTP verifier, used only by tests overriding get_auth_client.
    try:
        response = await client.get(
            "/auth/v1/user", headers={"Authorization": f"Bearer {token}"}
        )
    except httpx.RequestError:
        raise auth_unavailable() from None

    if response.status_code in (400, 401, 403):
        raise unauthorized()
    if response.status_code != 200:
        raise auth_unavailable()
    try:
        return CurrentUser.model_validate(response.json())
    except (ValueError, ValidationError):
        # Never return Auth's response body, tokens, email or upstream error text.
        raise auth_unavailable() from None
