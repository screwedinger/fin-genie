"""Opt-in synthetic integration against a migrated disposable development DB."""

import asyncio
import os
from decimal import Decimal
from uuid import uuid4

import pytest
from pydantic import SecretStr
from sqlalchemy import text

from app.db.errors import WorkspaceNotFound
from app.db.postgres import owned_transaction, runtime_engine
from app.db.repositories.neon import (
    Attempts,
    Parsed,
    Reservations,
    Settings,
    Workspaces,
)
from app.db.repositories.upload_attempts import UploadAttemptNotFound
from app.services.source_errors import SourceConflict
from tests.db.test_parsed_documents import parsed_statement
from tests.source_fixtures import make_attempt


@pytest.mark.skipif(
    not os.getenv("FINGENIE_TEST_DATABASE_URL"),
    reason="explicit disposable database required",
)
def test_neon_financial_lifecycle():
    async def run():
        engine = runtime_engine(SecretStr(os.environ["FINGENIE_TEST_DATABASE_URL"]))
        owner, other, attempt_id = uuid4(), uuid4(), uuid4()
        attempt = make_attempt(user_id=owner)
        statement = parsed_statement(attempt)
        exact = Decimal("123456789012345.678900001")
        statement["transactions"][0]["credit"] = exact
        reservations = Reservations(engine, owner)
        reads = Workspaces(engine, owner)
        journal = Attempts(engine, owner)
        deletion = Settings(engine, owner)
        try:
            async with owned_transaction(engine, owner, read_only=True) as conn:
                tables = (
                    (
                        await conn.execute(
                            text("""
                    select relname from pg_class where relnamespace='fingenie'::regnamespace
                    and relkind='r' and relrowsecurity""")
                        )
                    )
                    .scalars()
                    .all()
                )
                assert set(tables) == {
                    "principals",
                    "source_objects",
                    "workspaces",
                    "documents",
                    "transactions",
                    "upload_cancellations",
                    "upload_attempts",
                    "financial_data_state",
                    "data_deletion_jobs",
                    "data_deletion_sources",
                    "user_preferences",
                }
                assert not await conn.scalar(
                    text(
                        "select has_schema_privilege(current_user, 'fingenie','create')"
                    )
                )
                assert not await conn.scalar(
                    text(
                        "select has_table_privilege(current_user, 'public.alembic_version','update')"
                    )
                )
            assert await reservations.get_generation() == 0
            await journal.create(attempt, statement, attempt_id=attempt_id)
            assert (await journal.get(attempt_id)).attempt == attempt
            with pytest.raises(UploadAttemptNotFound):
                await Attempts(engine, other).get(attempt_id)
            reserved = await reservations.reserve(attempt)
            with pytest.raises(SourceConflict):
                await reservations.reserve(attempt)
            assert (await reads.list_workspaces(offset=1)).total == 1
            with pytest.raises(WorkspaceNotFound):
                await Workspaces(engine, other).get_workspace(attempt.workspace_id)
            async with owned_transaction(engine, owner) as conn:
                await conn.execute(
                    text(
                        "insert into fingenie.source_objects(name,user_id) values (:path,fingenie.owner_id())"
                    ),
                    {"path": attempt.path},
                )
            async with owned_transaction(engine, other) as conn:
                assert (
                    await conn.scalar(
                        text(
                            "select count(*) from fingenie.source_objects where name=:path"
                        ),
                        {"path": attempt.path},
                    )
                    == 0
                )
                assert (
                    await conn.execute(
                        text("delete from fingenie.source_objects where name=:path"),
                        {"path": attempt.path},
                    )
                ).rowcount == 0
            broken = dict(
                statement,
                transactions=[statement["transactions"][0], {"description": "bad"}],
            )
            import simplejson

            from app.services.source_errors import ParsedDocumentRejected

            with pytest.raises(ParsedDocumentRejected):
                await Parsed(engine, owner)._save(
                    "finalize_bank_statement",
                    simplejson.dumps(
                        {
                            "p_workspace_id": str(attempt.workspace_id),
                            "p_document_id": str(attempt.document_id),
                            "p_parsed_json": broken,
                        },
                        use_decimal=True,
                    ),
                )
            assert (await reads.list_transactions(attempt.workspace_id)).total == 0
            assert (await reads.get_workspace(attempt.workspace_id)).documents[
                0
            ].status == "uploaded"
            receipt = await Parsed(engine, owner).finalize(reserved, statement)
            assert receipt.transaction_count == len(statement["transactions"])
            assert (await reads.list_transactions(attempt.workspace_id, limit=1)).items[
                0
            ].credit == exact
            assert (
                await reads.get_parsed_document(attempt.workspace_id)
            ).document_id == attempt.document_id
            record = await journal.get(attempt_id)
            decision = await journal.begin_recovery(record)
            assert decision.receipt.transaction_count == receipt.transaction_count
            settled = await journal.settle(
                attempt_id, revision=record.revision, status="completed"
            )
            assert settled.receipt == receipt
            with pytest.raises(SourceConflict):
                await journal.settle(
                    attempt_id, revision=record.revision, status="completed"
                )
            job = await deletion.begin_deletion(uuid4())
            assert await deletion.deletion_sources(job.id) == [attempt.path]
            with pytest.raises(SourceConflict):
                await reservations.get_generation()
            async with owned_transaction(engine, owner) as conn:
                await conn.execute(
                    text("delete from fingenie.source_objects where name=:path"),
                    {"path": attempt.path},
                )
            await deletion.confirm_sources(job.id, [attempt.path])
            await deletion.finish_deletion(job.id)
            assert (await reads.list_workspaces()).total == 0
            assert (await journal.list_attempts()).total == 0
            assert await reservations.get_generation() == 1
        finally:
            await engine.dispose()

    asyncio.run(run())


@pytest.mark.skipif(
    not os.getenv("FINGENIE_TEST_DATABASE_URL"),
    reason="explicit disposable database required",
)
def test_balance_snapshot_and_authenticated_api():
    import json
    from pathlib import Path

    import httpx

    from app.core.config import Settings as AppSettings
    from app.core.config import get_settings
    from app.core.security import get_auth_client
    from app.main import app
    from app.schemas.settings import PreferencesPatch

    async def run():
        secret = SecretStr(os.environ["FINGENIE_TEST_DATABASE_URL"])
        engine = runtime_engine(secret)
        owner, stranger = uuid4(), uuid4()
        attempt = make_attempt(
            user_id=owner, user_type="business", document_type="balance_sheet"
        )
        balance = json.loads(
            (
                Path(__file__).resolve().parents[2]
                / "contracts/examples/balance-sheet.json"
            ).read_text(),
            parse_float=Decimal,
        )
        balance["source_metadata"]["document_id"] = str(attempt.document_id)
        config = AppSettings(DATABASE_URL=secret)
        settings = Settings(engine, owner)

        def verify(request):
            subject = {"Bearer owner": owner, "Bearer other": stranger}.get(
                request.headers.get("authorization")
            )
            return (
                httpx.Response(200, json={"id": str(subject)})
                if subject
                else httpx.Response(401)
            )

        async def auth_client():
            async with httpx.AsyncClient(
                base_url="https://auth.invalid", transport=httpx.MockTransport(verify)
            ) as client:
                yield client

        previous = app.dependency_overrides.copy()
        try:
            app.dependency_overrides[get_settings] = lambda: config
            app.dependency_overrides[get_auth_client] = auth_client
            await settings.patch_preferences(PreferencesPatch(theme="dark"))
            assert (await settings.get_preferences()).theme == "dark"
            reservation = await Reservations(engine, owner).reserve(attempt)
            async with owned_transaction(engine, owner) as conn:
                await conn.execute(
                    text(
                        "insert into fingenie.source_objects(name,user_id) values (:path,fingenie.owner_id())"
                    ),
                    {"path": attempt.path},
                )
            receipt = await Parsed(engine, owner).finalize(reservation, balance)
            assert receipt.transaction_count == 0
            result = await Workspaces(engine, owner).get_parsed_document(
                attempt.workspace_id
            )
            assert str(result.parsed_json.reporting_date) == balance["reporting_date"]
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://test"
            ) as client:
                path = f"/api/workspaces/{attempt.workspace_id}"
                assert (await client.get(path)).status_code == 401
                assert (
                    await client.get(path, headers={"Authorization": "Bearer expired"})
                ).status_code == 401
                assert (
                    await client.get(path, headers={"Authorization": "Bearer other"})
                ).status_code == 404
                response = await client.get(
                    path, headers={"Authorization": "Bearer owner"}
                )
                assert response.status_code == 200
                assert response.json()["workspace"]["id"] == str(attempt.workspace_id)
            job = await settings.begin_deletion(uuid4())
            async with owned_transaction(engine, owner) as conn:
                await conn.execute(
                    text("delete from fingenie.source_objects where name=:path"),
                    {"path": attempt.path},
                )
            await settings.confirm_sources(job.id, [attempt.path])
            await settings.finish_deletion(job.id)
            assert (await settings.get_preferences()).theme == "dark"
        finally:
            app.dependency_overrides.clear()
            app.dependency_overrides.update(previous)
            await engine.dispose()

    asyncio.run(run())
