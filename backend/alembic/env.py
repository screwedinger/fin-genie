"""Run hand-reviewed migrations over the direct administrative connection."""

from sqlalchemy import create_engine
from sqlalchemy.pool import NullPool

from alembic import context
from app.core.config import Settings
from app.db.postgres import psycopg_url

url = Settings().database_url_unpooled
if url is None:
    raise RuntimeError("Set DATABASE_URL_UNPOOLED in the backend environment")
direct = psycopg_url(url)
if "-pooler." in (direct.host or ""):
    raise RuntimeError("Alembic requires a direct database connection")
engine = create_engine(direct, poolclass=NullPool, hide_parameters=True)
with engine.connect() as connection:
    context.configure(
        connection=connection,
        include_schemas=True,
        include_name=lambda name, kind, parents: kind != "schema" or name == "fingenie",
    )
    with context.begin_transaction():
        context.run_migrations()
engine.dispose()
