"""Bounded async connections and a transaction-local verified owner."""

from contextlib import asynccontextmanager
from functools import lru_cache
from uuid import UUID

from pydantic import SecretStr
from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import create_async_engine


def psycopg_url(secret: SecretStr):
    url = make_url(secret.get_secret_value())
    if url.get_backend_name() not in {"postgres", "postgresql"}:
        raise ValueError("A PostgreSQL connection is required")
    return url.set(drivername="postgresql+psycopg")


@lru_cache(maxsize=1)
def runtime_engine(secret: SecretStr):
    return create_async_engine(
        psycopg_url(secret),
        pool_size=3,
        max_overflow=0,
        pool_timeout=5,
        pool_pre_ping=True,
        hide_parameters=True,
        connect_args={"prepare_threshold": None, "connect_timeout": 8},
    )


@asynccontextmanager
async def owned_transaction(engine, owner: UUID, *, read_only=False):
    async with engine.begin() as conn:
        if read_only:
            await conn.execute(
                text("set transaction isolation level repeatable read, read only")
            )
        # Fail closed if a generated admin URL is accidentally used for traffic.
        allowed = await conn.scalar(
            text("""
            select current_user = 'fingenie_app' and pg_has_role(current_user,
                'fingenie_runtime','USAGE') and not (rolsuper or rolbypassrls or rolcreaterole
                or rolcreatedb) from pg_roles where rolname=current_user
        """)
        )
        if not allowed:
            raise RuntimeError("A dedicated FinGenie runtime login is required")
        await conn.execute(
            text("select set_config('fingenie.user_id', :owner, true)"),
            {"owner": str(owner)},
        )
        if not read_only:
            await conn.execute(
                text(
                    "insert into fingenie.principals(id) values (:owner) on conflict do nothing"
                ),
                {"owner": owner},
            )
        yield conn
