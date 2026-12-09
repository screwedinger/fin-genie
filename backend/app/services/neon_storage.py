"""Branch-private S3 source objects coordinated with the owned upload journal."""

import asyncio
import hashlib
from uuid import UUID

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from app.db.postgres import owned_transaction, runtime_engine
from app.services.source_errors import (
    SourceConflict,
    SourceOutcomeUnknown,
    SourceTooLarge,
    SourceUnavailable,
)


class NeonStorage:
    def __init__(self, config, owner):
        self.config = config
        self.owner = owner
        self.engine = runtime_engine(config.database_url)

    def _client(self):
        c = self.config
        if not all(
            (
                c.aws_access_key_id,
                c.aws_secret_access_key,
                c.aws_endpoint_url_s3,
                c.aws_region,
            )
        ):
            raise SourceUnavailable()
        return boto3.client(
            "s3",
            endpoint_url=str(c.aws_endpoint_url_s3),
            region_name=c.aws_region,
            aws_access_key_id=c.aws_access_key_id.get_secret_value(),
            aws_secret_access_key=c.aws_secret_access_key.get_secret_value(),
            config=Config(
                signature_version="s3v4",
                s3={"addressing_style": "path"},
                connect_timeout=5,
                read_timeout=20,
                retries={"total_max_attempts": 1},
            ),
        )

    def _check_key(self, path):
        parts = path.split("/")
        if (
            len(parts) != 4
            or parts[0] != str(self.owner)
            or parts[3] not in {"source.csv", "source.xlsx", "source.xls"}
        ):
            raise SourceUnavailable()
        for segment in parts[1:3]:
            if str(UUID(segment)) != segment:
                raise SourceUnavailable()

    def _write(self, attempt, content):
        client = self._client()
        digest = hashlib.sha256(content).hexdigest()
        client.put_object(
            Bucket="uploads",
            Key=attempt.path,
            Body=content,
            ContentType=attempt.kind.content_type,
            Metadata={"sha256": digest},
            IfNoneMatch="*",
        )
        if self._read(attempt.path, len(content)) != content:
            raise SourceOutcomeUnknown("upload")

    def _read(self, path, limit):
        obj = self._client().get_object(Bucket="uploads", Key=path)
        with obj["Body"] as stream:
            data = stream.read(limit + 1)
        if (
            len(data) > limit
            or len(data) != obj["ContentLength"]
            or hashlib.sha256(data).hexdigest() != obj["Metadata"].get("sha256")
        ):
            raise SourceUnavailable()
        return data

    async def retrieve(self, attempt, max_bytes):
        self._check_key(attempt.path)
        async with owned_transaction(self.engine, self.owner, read_only=True) as conn:
            if not await conn.scalar(
                text(
                    "select exists(select 1 from fingenie.source_objects where name=:path)"
                ),
                {"path": attempt.path},
            ):
                raise SourceUnavailable()
            return await asyncio.to_thread(self._read, attempt.path, max_bytes)

    async def upload(self, reservation, content, *, max_bytes):
        a = reservation.attempt
        self._check_key(a.path)
        if not content or len(content) > max_bytes:
            raise SourceTooLarge()
        try:
            async with owned_transaction(self.engine, self.owner) as conn:
                if not await conn.scalar(
                    text("select fingenie.can_insert_source_object(:path)"),
                    {"path": a.path},
                ):
                    raise SourceConflict()
                await asyncio.to_thread(self._write, a, content)
                await conn.execute(
                    text(
                        "insert into fingenie.source_objects(name,user_id) values(:path,fingenie.owner_id())"
                    ),
                    {"path": a.path},
                )
        except ClientError as exc:
            if exc.response["ResponseMetadata"]["HTTPStatusCode"] in (409, 412):
                raise SourceConflict() from None
            raise SourceOutcomeUnknown("upload") from None
        except (BotoCoreError, SQLAlchemyError):
            raise SourceOutcomeUnknown("upload") from None

    def _delete(self, path):
        client = self._client()
        client.delete_object(Bucket="uploads", Key=path)
        try:
            client.head_object(Bucket="uploads", Key=path)
        except ClientError as exc:
            if exc.response["ResponseMetadata"]["HTTPStatusCode"] == 404:
                return
            raise
        raise SourceOutcomeUnknown("removal")

    async def remove_path(self, path):
        self._check_key(path)
        try:
            async with owned_transaction(self.engine, self.owner) as conn:
                await conn.execute(text("select fingenie.lock_financial_data()"))
                await asyncio.to_thread(self._delete, path)
                await conn.execute(
                    text("delete from fingenie.source_objects where name=:path"),
                    {"path": path},
                )
        except (ClientError, BotoCoreError, SQLAlchemyError):
            raise SourceOutcomeUnknown("removal") from None

    async def remove(self, attempt):
        await self.remove_path(attempt.path)
        return True
