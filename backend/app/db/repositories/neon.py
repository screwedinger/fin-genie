"""PostgreSQL repositories. All operations run in an owner-scoped transaction."""

from contextlib import asynccontextmanager

import simplejson
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from app.db.errors import (
    DatabaseUnavailable,
    UnsupportedDocumentType,
    WorkspaceNotFound,
)
from app.db.models import (
    DocumentMetadata,
    Page,
    TransactionRecord,
    WorkspaceDetails,
    WorkspaceLibraryRecord,
    WorkspaceRecord,
)
from app.db.parsed_read_models import StoredParsedDocument
from app.db.postgres import owned_transaction
from app.db.repositories import (
    parsed_documents,
    settings,
    source_uploads,
    upload_attempts,
    upload_recovery,
    workspaces,
)
from app.schemas.common import DocumentType
from app.schemas.settings import UserPreferences
from app.services.source_errors import (
    ParsedDocumentRejected,
    SourceConflict,
    SourceOutcomeUnknown,
    SourceUnavailable,
)

# Only repository-owned signatures can become SQL identifiers or type names.
SIGNATURES = {
    "get_upload_generation": "",
    "reserve_source_upload_at_generation": "workspace_id:uuid document_id:uuid user_type:text document_type:text name:text original_filename:text file_extension:text generation:bigint",
    "finalize_bank_statement": "workspace_id:uuid document_id:uuid parsed_json:jsonb",
    "finalize_balance_sheet": "workspace_id:uuid document_id:uuid parsed_json:jsonb",
    "begin_upload_recovery": "workspace_id:uuid document_id:uuid file_extension:text expected_json:jsonb",
    "begin_balance_sheet_recovery": "workspace_id:uuid document_id:uuid file_extension:text expected_json:jsonb",
    "release_failed_upload": "workspace_id:uuid document_id:uuid file_extension:text",
    "create_upload_attempt": "attempt_id:uuid context:jsonb expected_json:jsonb",
    "begin_journal_recovery": "attempt_id:uuid revision:bigint",
    "list_upload_attempts": "limit:integer offset:integer",
    "settle_upload_attempt": "attempt_id:uuid revision:bigint status:text error_code:text",
    "patch_user_preferences": "patch:jsonb",
    "begin_financial_data_deletion": "operation_id:uuid",
    "get_financial_data_deletion_sources": "operation_id:uuid limit:integer",
    "confirm_financial_data_sources_removed": "operation_id:uuid paths:text[]",
    "finish_financial_data_deletion": "operation_id:uuid",
}


class OwnedRepository:
    def __init__(self, engine, owner):
        self.engine = engine
        self._user_id = self.user_id = owner

    @asynccontextmanager
    async def transaction(self, operation=None):
        try:
            async with owned_transaction(
                self.engine, self._user_id, read_only=operation is None
            ) as conn:
                yield conn
        except (SQLAlchemyError, RuntimeError) as exc:
            code = getattr(getattr(exc, "orig", None), "sqlstate", None)
            if isinstance(self, Settings):
                if code == "PT410":
                    raise settings.DeletionConflict(
                        "deletion_request_outdated"
                    ) from None
                if code == "PT409":
                    if operation == "begin_financial_data_deletion":
                        raise settings.DeletionConflict(
                            "data_deletion_in_progress"
                        ) from None
                    raise settings.DeletionConflict() from None
            elif operation == "delete_workspace":
                raise DatabaseUnavailable() from None
            elif operation:
                if code in ("23505", "PT409"):
                    raise SourceConflict() from None
                if code == "PT404":
                    if isinstance(self, Attempts):
                        raise upload_attempts.UploadAttemptNotFound() from None
                    raise WorkspaceNotFound() from None
                if code == "PT422":
                    raise ParsedDocumentRejected() from None
                if operation == "get_upload_generation":
                    raise SourceUnavailable() from None
                kind = (
                    "journal"
                    if isinstance(self, Attempts)
                    else "reservation"
                    if isinstance(self, Reservations)
                    else "finalization"
                    if isinstance(self, Parsed)
                    else "recovery"
                )
                raise SourceOutcomeUnknown(kind) from None
            raise DatabaseUnavailable() from None

    async def _rpc(self, name, body):
        params = {}
        args = []
        for spec in SIGNATURES[name].split():
            key, kind = spec.split(":")
            key = "p_" + key
            value = body[key]
            if kind == "jsonb":
                value = simplejson.dumps(
                    value,
                    use_decimal=True,
                    allow_nan=False,
                    default=parsed_documents.encode_date_or_uuid,
                )
            params[key] = value
            args.append(f"cast(:{key} as {kind})")
        query = text(f"select cast(fingenie.{name}({', '.join(args)}) as text)")
        async with self.transaction(name) as conn:
            raw = await conn.scalar(query, params)
        return simplejson.loads(raw, use_decimal=True)


class Reservations(OwnedRepository, source_uploads.SourceReservationRepository):
    async def get_generation(self):
        return (await self._rpc("get_upload_generation", {}))["generation"]

    async def _reserve(self, payload):
        return await self._rpc("reserve_source_upload_at_generation", payload)


class Parsed(OwnedRepository, parsed_documents.ParsedDocumentRepository):
    async def _save(self, function, body):
        return await self._rpc(function, simplejson.loads(body, use_decimal=True))


class Recovery(OwnedRepository, upload_recovery.UploadRecoveryRepository):
    async def _call(self, function_name, body):
        return await self._rpc(function_name, simplejson.loads(body, use_decimal=True))


class Attempts(OwnedRepository, upload_attempts.UploadAttemptRepository):
    async def _rows(self, columns, *, id, limit):
        # Serialize in Postgres so UUIDs and exact JSON match the journal model.
        selection = (
            upload_attempts.SUMMARY_COLUMNS.replace("attempt_id:id", "id as attempt_id")
            if columns == upload_attempts.SUMMARY_COLUMNS
            else upload_attempts.CONTEXT_COLUMNS
        )
        async with self.transaction("journal") as conn:
            raw = await conn.scalar(
                text(f"""
                select row_to_json(r)::text from (
                    select {selection} from fingenie.upload_attempts
                    where id=:id and user_id=fingenie.owner_id()
                ) r"""),
                {"id": id.removeprefix("eq.")},
            )
        return [] if raw is None else [simplejson.loads(raw, use_decimal=True)]


class Settings(OwnedRepository, settings.SettingsRepository):
    async def get_preferences(self):
        async with self.transaction() as conn:
            row = (
                (
                    await conn.execute(
                        text("""
                select default_currency,theme from fingenie.user_preferences
                where user_id=fingenie.owner_id()""")
                    )
                )
                .mappings()
                .one_or_none()
            )
        return UserPreferences(**row) if row else UserPreferences()

    async def remove_sources(self, paths):
        if not getattr(self, "storage", None):
            raise DatabaseUnavailable()
        try:
            for path in paths:
                await self.storage.remove_path(path)
        except SourceUnavailable:
            raise DatabaseUnavailable() from None


class Workspaces(OwnedRepository, workspaces.WorkspaceRepository):
    async def delete_workspace(self, workspace_id):
        params = {"id": workspace_id}
        async with self.transaction("delete_workspace") as conn:
            await conn.execute(text("select fingenie.lock_financial_data()"))
            row = (
                await conn.execute(
                    text("""
                select d.id,d.file_path from fingenie.documents d join fingenie.workspaces w
                on d.workspace_id=w.id where w.id=:id and w.user_id=fingenie.owner_id()"""),
                    params,
                )
            ).one_or_none()
            if row is None:
                if await conn.scalar(
                    text(
                        "select exists(select 1 from fingenie.upload_cancellations where user_id=fingenie.owner_id() and workspace_id=:id)"
                    ),
                    params,
                ):
                    return
                raise WorkspaceNotFound()
            await conn.execute(
                text("""insert into fingenie.upload_cancellations(user_id,workspace_id,document_id)
                values(fingenie.owner_id(),:id,:doc) on conflict do nothing"""),
                {**params, "doc": row.id},
            )
        try:
            await self.storage.remove_path(row.file_path)
        except SourceUnavailable:
            raise DatabaseUnavailable() from None
        async with self.transaction("delete_workspace") as conn:
            await conn.execute(text("select fingenie.lock_financial_data()"))
            await conn.execute(
                text("delete from fingenie.transactions where document_id=:doc"),
                {"doc": row.id},
            )
            await conn.execute(
                text("delete from fingenie.documents where workspace_id=:id"), params
            )
            await conn.execute(
                text(
                    "delete from fingenie.workspaces where id=:id and user_id=fingenie.owner_id()"
                ),
                params,
            )
            await conn.execute(
                text(
                    "delete from fingenie.upload_attempts where workspace_id=:id and user_id=fingenie.owner_id()"
                ),
                params,
            )

    async def list_workspaces(self, *, limit=50, offset=0):
        self._validate_pagination(limit, offset)
        async with self.transaction() as conn:
            rows = (
                await conn.execute(
                    text("""
                select w.id,w.name,w.user_type,w.document_type,w.created_at,
                       case when d.id is not null then json_build_object(
                         'original_filename',d.original_filename) end as documents
                from fingenie.workspaces w left join fingenie.documents d on d.workspace_id=w.id
                where w.user_id=fingenie.owner_id() order by w.created_at desc,w.id desc
                limit :limit offset :offset"""),
                    {"limit": limit, "offset": offset},
                )
            ).mappings()
            total = await conn.scalar(
                text(
                    "select count(*) from fingenie.workspaces where user_id=fingenie.owner_id()"
                )
            )
            return Page(
                [WorkspaceLibraryRecord(**r) for r in rows], limit, offset, total
            )

    async def _workspace(self, conn, workspace_id):
        row = (
            (
                await conn.execute(
                    text("""
            select id,name,user_type,document_type,created_at from fingenie.workspaces
            where id=:id and user_id=fingenie.owner_id()"""),
                    {"id": workspace_id},
                )
            )
            .mappings()
            .one_or_none()
        )
        if not row:
            raise WorkspaceNotFound()
        return WorkspaceRecord(**row)

    async def get_workspace(self, workspace_id):
        async with self.transaction() as conn:
            workspace = await self._workspace(conn, workspace_id)
            rows = (
                await conn.execute(
                    text("""
                select id,status,original_filename,currency,period_start,period_end
                from fingenie.documents where workspace_id=:id"""),
                    {"id": workspace_id},
                )
            ).mappings()
            return WorkspaceDetails(
                workspace=workspace, documents=[DocumentMetadata(**r) for r in rows]
            )

    async def get_parsed_document(self, workspace_id):
        async with self.transaction() as conn:
            workspace = await self._workspace(conn, workspace_id)
            rows = (
                await conn.execute(
                    text("""
                select id,workspace_id,status,parsed_json::text as payload
                from fingenie.documents where workspace_id=:id"""),
                    {"id": workspace_id},
                )
            ).mappings()
            docs = [
                StoredParsedDocument(
                    id=r.id,
                    workspace_id=r.workspace_id,
                    status=r.status,
                    parsed_json=simplejson.loads(r.payload, use_decimal=True)
                    if r.payload
                    else None,
                )
                for r in rows
            ]
            return self._parsed_context(workspace, docs)

    async def list_transactions(self, workspace_id, *, limit=50, offset=0):
        self._validate_pagination(limit, offset)
        async with self.transaction() as conn:
            workspace = await self._workspace(conn, workspace_id)
            if workspace.document_type != DocumentType.BANK_STATEMENT:
                raise UnsupportedDocumentType()
            params = {"id": workspace_id, "limit": limit, "offset": offset}
            source = """ from fingenie.transactions t join fingenie.documents d
                on d.id=t.document_id where d.workspace_id=:id"""
            total = await conn.scalar(text("select count(*)" + source), params)
            rows = (
                await conn.execute(
                    text(
                        "select t.*"
                        + source
                        + " order by source_row,t.id limit :limit offset :offset"
                    ),
                    params,
                )
            ).mappings()
            return Page([TransactionRecord(**r) for r in rows], limit, offset, total)
