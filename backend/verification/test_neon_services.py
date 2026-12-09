"""Opt-in live browser-independent acceptance using dedicated development identities."""

import hashlib
import os
from decimal import Decimal
from pathlib import Path
from urllib.parse import quote

import boto3
import httpx
import pytest
from botocore.config import Config
from botocore.exceptions import ClientError


def _token(email, password):
    base = os.environ["NEON_AUTH_BASE_URL"].rstrip("/") + "/"
    with httpx.Client(
        base_url=base, headers={"Origin": "http://localhost:5173"}, timeout=20
    ) as client:
        client.post(
            "sign-in/email", json={"email": email, "password": password}
        ).raise_for_status()
        response = client.get("token")
        response.raise_for_status()
        return response.json()["token"]


@pytest.mark.skipif(
    not os.getenv("FINGENIE_LIVE_TEST_EMAIL"),
    reason="requires two dedicated development accounts",
)
def test_real_neon_auth_private_object_and_deletion():
    assert os.environ["NEON_BRANCH_ID"] == "br-frosty-shadow-biyqgf4d"
    headers = {
        "Authorization": "Bearer "
        + _token(
            os.environ["FINGENIE_LIVE_TEST_EMAIL"],
            os.environ["FINGENIE_LIVE_TEST_PASSWORD"],
        )
    }
    other = {
        "Authorization": "Bearer "
        + _token(
            os.environ["FINGENIE_LIVE_OTHER_EMAIL"],
            os.environ["FINGENIE_LIVE_OTHER_PASSWORD"],
        )
    }
    s3 = boto3.client(
        "s3", config=Config(s3={"addressing_style": "path"}, signature_version="s3v4")
    )
    data = (
        Path(__file__).parents[1] / "tests/fixtures/icici/synthetic.xls"
    ).read_bytes()
    with httpx.Client(base_url="http://localhost:8000/api/", timeout=90) as api:
        assert api.get("me").status_code == 401
        owner = api.get("me", headers=headers).json()["id"]
        response = api.post(
            "upload",
            data={"user_type": "personal", "document_type": "bank_statement"},
            files={"file": ("synthetic.xls", data, "application/vnd.ms-excel")},
            headers=headers,
        )
        assert response.status_code == 201, response.text
        result = response.json()
        wid = result["workspace"]["id"]
        key = f"{owner}/{wid}/{result['document']['id']}/source.xls"
        obj = s3.get_object(Bucket="uploads", Key=key)
        with obj["Body"] as stream:
            assert stream.read() == data
        assert obj["ContentType"] == "application/vnd.ms-excel"
        assert obj["Metadata"]["sha256"] == hashlib.sha256(data).hexdigest()
        assert httpx.get(
            os.environ["AWS_ENDPOINT_URL_S3"].rstrip("/") + "/uploads/" + quote(key)
        ).status_code in (401, 403, 404)
        assert api.get(f"workspaces/{wid}", headers=other).status_code == 404
        assert api.delete(f"workspaces/{wid}", headers=other).status_code == 404
        page = api.get(
            f"workspaces/{wid}/transactions",
            params={"limit": 1, "offset": 1},
            headers=headers,
        ).json(parse_float=Decimal)
        assert page["total"] == 2 and page["items"][0]["balance"] == Decimal(
            "100051.25"
        )
        assert (
            api.get(f"workspaces/{wid}/dashboard", headers=headers).status_code == 200
        )
        assert api.delete(f"workspaces/{wid}", headers=headers).status_code == 204
        assert api.delete(f"workspaces/{wid}", headers=headers).status_code == 204
        assert api.get(f"workspaces/{wid}", headers=headers).status_code == 404
        with pytest.raises(ClientError) as missing:
            s3.head_object(Bucket="uploads", Key=key)
        assert missing.value.response["ResponseMetadata"]["HTTPStatusCode"] == 404


@pytest.mark.skipif(
    not os.getenv("FINGENIE_LIVE_TEST_EMAIL"),
    reason="requires a dedicated development identity",
)
def test_recover_object_written_before_database_rollback(monkeypatch):
    import asyncio
    from uuid import UUID, uuid4

    from app.core.config import Settings
    from app.db.postgres import runtime_engine
    from app.db.repositories.neon import Attempts, Recovery, Reservations
    from app.parsers.bank_statement import parse_bank_statement
    from app.services.neon_storage import NeonStorage
    from app.services.source_errors import SourceOutcomeUnknown
    from app.services.upload_attempts import UploadAttemptService
    from tests.source_fixtures import make_attempt

    assert os.environ["NEON_BRANCH_ID"] == "br-frosty-shadow-biyqgf4d"
    token = _token(
        os.environ["FINGENIE_LIVE_TEST_EMAIL"],
        os.environ["FINGENIE_LIVE_TEST_PASSWORD"],
    )
    response = httpx.get(
        "http://localhost:8000/api/me", headers={"Authorization": "Bearer " + token}
    )
    response.raise_for_status()
    owner = UUID(response.json()["id"])

    async def run():
        cfg = Settings()
        engine = runtime_engine(cfg.database_url)
        try:
            reservations = Reservations(engine, owner)
            attempt = make_attempt(
                user_id=owner,
                kind="xls",
                original_filename="synthetic.xls",
                upload_generation=await reservations.get_generation(),
            )
            journal = Attempts(engine, owner)
            storage = NeonStorage(cfg, owner)
            data = (
                Path(__file__).parents[1] / "tests/fixtures/icici/synthetic.xls"
            ).read_bytes()
            parsed = parse_bank_statement(
                data, file_kind="xls", document_id=attempt.document_id
            )
            aid = uuid4()
            await journal.create(attempt, parsed.model_dump(), attempt_id=aid)
            reserved = await reservations.reserve(attempt)
            write = storage._write

            def lost_ack(attempt, content):
                write(attempt, content)
                raise SourceOutcomeUnknown("upload")

            monkeypatch.setattr(storage, "_write", lost_ack)
            with pytest.raises(SourceOutcomeUnknown):
                await storage.upload(reserved, data, max_bytes=5 * 1024 * 1024)
            result = await UploadAttemptService(
                journal, Recovery(engine, owner), storage
            ).recover(aid)
            assert result.status == "cleaned"
            with pytest.raises(ClientError) as missing:
                storage._client().head_object(Bucket="uploads", Key=attempt.path)
            assert missing.value.response["ResponseMetadata"]["HTTPStatusCode"] == 404
        finally:
            await engine.dispose()

    asyncio.run(run())
