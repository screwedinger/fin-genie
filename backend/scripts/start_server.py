"""Start one deployed API worker using managed environment variables."""

import os
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import TYPE_CHECKING

import uvicorn
from pydantic import AnyHttpUrl

if TYPE_CHECKING:
    from app.core.config import Settings

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))


def is_https_origin(value: str) -> bool:
    """Require the exact origin a deployed browser sends, without a URL path."""
    try:
        url = AnyHttpUrl(value)
    except ValueError:
        return False
    host = url.host
    if (
        not host
        or "*" in host
        or host in {"localhost", "127.0.0.1", "[::1]", "0.0.0.0"}
    ):
        return False
    if host.endswith(".localhost"):
        return False
    port = f":{url.port}" if url.port not in (None, 443) else ""
    return value == f"https://{host}{port}"


def validate_configuration(config: "Settings") -> None:
    if any(
        not value
        for value in (
            config.database_url,
            config.allowed_user_id,
            config.neon_auth_base_url,
            config.neon_auth_jwks_url,
            config.aws_endpoint_url_s3,
            config.aws_region,
            config.aws_access_key_id,
            config.aws_secret_access_key,
        )
    ):
        raise ValueError("Configure the production Neon services and owner UUID.")
    auth = config.neon_auth_base_url
    jwks = config.neon_auth_jwks_url
    storage = config.aws_endpoint_url_s3
    if any(url.scheme != "https" for url in (auth, jwks, storage)):
        raise ValueError("Use HTTPS for all managed service endpoints.")
    if (auth.host, auth.port) != (jwks.host, jwks.port):
        raise ValueError("Use the JWKS endpoint for the configured Auth service.")
    if not config.cors_origins or not all(
        is_https_origin(origin) for origin in config.cors_origins
    ):
        raise ValueError("Configure exact HTTPS frontend origins.")


def server_options(environment: Mapping[str, str]) -> dict[str, object]:
    raw_port = environment.get("PORT", "10000")
    if not raw_port.isascii() or not raw_port.isdecimal():
        raise ValueError("PORT must be a whole number.")
    port = int(raw_port)
    if not 1 <= port <= 65535:
        raise ValueError("PORT is outside the allowed range.")
    if environment.get("WEB_CONCURRENCY", "1") != "1":
        raise ValueError("The current rate limiter requires one worker.")
    return {
        "host": "0.0.0.0",
        "port": port,
        "workers": 1,
        "reload": False,
        "access_log": False,
        "proxy_headers": False,
        "timeout_keep_alive": 5,
        "timeout_graceful_shutdown": 240,
    }


def main() -> int:
    try:
        # A deployment uses its host's environment, never a copied developer .env.
        if Path(".env").exists():
            raise ValueError("Remove the local environment file from deployment.")
        options = server_options(os.environ)
        from app.core.config import Settings

        config = Settings(_env_file=None)
        validate_configuration(config)
    except ValueError:
        # Settings errors can contain private configuration; report no raw values.
        print(
            "Deployment configuration is invalid. Check PORT, WEB_CONCURRENCY=1, "
            "managed Neon settings, owner UUID, exact HTTPS CORS origins and the "
            "absence of a local .env. See docs/backend-deployment.md.",
            file=sys.stderr,
        )
        return 2
    uvicorn.run("app.main:app", **options)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
