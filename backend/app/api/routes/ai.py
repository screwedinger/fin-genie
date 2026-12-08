"""FastAPI routes for AI Summary and Conversational Assistant."""

import asyncio
import logging
from typing import Any
from uuid import UUID

import anyio
from fastapi import APIRouter, HTTPException, Response
from fastapi.responses import StreamingResponse

from app.ai.chat_intent_v2 import bounded_chat_history, resolve_chat_intent
from app.ai.chatbot import AIValidationError, chat_with_workspace
from app.ai.chatbot_v2 import (
    chat_v2_with_workspace,
    format_sse_event,
)
from app.ai.providers.gemini_provider import (
    GeminiAPIError,
    GeminiConfigurationError,
    GeminiError,
)
from app.ai.providers.groq_provider import (
    GroqAPIError,
    GroqConfigurationError,
    GroqError,
)
from app.ai.summary import generate_summary
from app.ai.summary_v2 import generate_summary_v2
from app.api.rate_limits import RATE_LIMIT_RESPONSES
from app.api.workspace_dependencies import Repository, read_owned_document
from app.db.parsed_read_models import ParsedBalanceSheet
from app.schemas.ai_v2 import (
    ChatV2Request,
    ChatV2Response,
    SummaryV2Request,
    SummaryV2Response,
)
from app.schemas.common import DocumentType
from app.schemas.error_responses import ErrorResponse
from app.schemas.requests import ChatRequest
from app.schemas.responses import ChatResponse, SummaryResponse
from app.services.workspace_analysis import build_workspace_analysis

router = APIRouter(prefix="/workspaces", tags=["ai"])
logger = logging.getLogger(__name__)

SUMMARY_METRICS = {
    DocumentType.BANK_STATEMENT: {
        "total_credit",
        "total_debit",
        "net_cash_flow",
        "closing_balance",
    },
    DocumentType.BALANCE_SHEET: {
        "balance_difference",
        "working_capital",
        "current_ratio",
    },
}


async def get_ready_workspace_bundle(
    workspace_id: UUID, repository: Repository
) -> tuple[UUID, UUID, dict[str, Any]]:
    context = await read_owned_document(workspace_id, repository)
    analysis = build_workspace_analysis(context, include_bank_balances=True)
    available = {
        metric.key for metric in analysis.metrics if metric.status == "available"
    }
    if (
        analysis.reliability != "valid"
        or not analysis.currency
        or not SUMMARY_METRICS[analysis.document_type] <= available
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "code": "analysis_not_ready",
                "message": "The workspace needs complete, reliable results before using AI.",
            },
        )
    document = context.parsed_json
    dumped = document.model_dump(
        mode="python", include=set(type(document).model_fields)
    )
    return context.workspace.id, context.document_id, dumped


async def get_ready_workspace_data(
    workspace_id: UUID, repository: Repository
) -> dict[str, Any]:
    _, _, dumped = await get_ready_workspace_bundle(workspace_id, repository)
    return dumped


async def _v2_data(workspace_id, repository, *, diagnostic=False, chat=None):
    context = await read_owned_document(workspace_id, repository)
    data = context.parsed_json.model_dump(mode="python")
    data["source_metadata"] = {
        **(data.get("source_metadata") or {}),
        "document_id": str(context.document_id),
    }
    if chat is not None:
        history = bounded_chat_history([turn.model_dump() for turn in chat.history])
        intent = resolve_chat_intent(chat.message, data, history)
        if not intent.calls:
            return context.workspace.id, context.document_id, data

    analysis = await asyncio.to_thread(
        build_workspace_analysis, context, include_bank_balances=True
    )
    available = {
        metric.key for metric in analysis.metrics if metric.status == "available"
    }
    is_balance = isinstance(context.parsed_json, ParsedBalanceSheet)
    has_period = (
        bool(data.get("reporting_date"))
        if is_balance
        else bool(data.get("period_start") and data.get("period_end"))
    )
    reconciliation = {"balance_sheet_verify_reconciliation"}
    can_diagnose = (
        is_balance
        and "balance_difference" in available
        and (
            diagnostic
            or (
                chat is not None
                and {call.name for call in intent.calls} == reconciliation
            )
        )
    )
    if (
        (chat is not None and not has_period)
        or not analysis.currency
        or (
            not can_diagnose
            and (
                analysis.reliability != "valid"
                or not SUMMARY_METRICS[analysis.document_type] <= available
            )
        )
    ):
        if chat is not None:
            data["_v2_chat_limit"] = (
                "This document lacks the complete, reliable figures needed for "
                "that calculation. Check its Dashboard for details."
            )
            return context.workspace.id, context.document_id, data
        raise HTTPException(
            409,
            detail={
                "code": "analysis_not_ready",
                "message": "The workspace needs complete, reliable results before using AI.",
            },
        )
    data["_v2_metrics"] = analysis.metrics
    data["_v2_reliability"] = analysis.reliability
    return context.workspace.id, context.document_id, data


class _ChatEventStream(StreamingResponse):
    """Listen for ASGI disconnects even while a provider is awaiting a reply."""

    async def __call__(self, scope, receive, send):
        try:
            async with anyio.create_task_group() as group:

                async def stream():
                    try:
                        await self.stream_response(send)
                    except OSError:
                        # ASGI servers may report disconnect as a failed send.
                        pass
                    finally:
                        group.cancel_scope.cancel()

                group.start_soon(stream)
                await self.listen_for_disconnect(receive)
                group.cancel_scope.cancel()
        finally:
            with anyio.CancelScope(shield=True):
                await self.body_iterator.aclose()


def _ai_validation_failed() -> HTTPException:
    return HTTPException(
        status_code=502,
        detail={
            "code": "ai_validation_failed",
            "message": "Numeric verification failed.",
        },
    )


def _chat_payload(answer: ChatV2Response, document_id: UUID) -> str:
    try:
        return answer.to_wire_json(document_id=document_id)
    except ValueError:
        raise AIValidationError(
            "The answer contains invalid document evidence."
        ) from None


def _handle_provider_error(exc: GroqError | GeminiError) -> HTTPException:
    """Translates provider exceptions into contract-compliant FastAPI HTTPExceptions.

    Ensures no raw API keys, upstream response bodies, or private financial content
    leak into client errors.
    """
    # Log only the exception kind and status, never provider bodies, credentials
    # or financial prompts. These fields identify configuration/quota failures.
    logger.warning(
        "AI provider request failed: kind=%s status=%s",
        type(exc).__name__,
        getattr(exc, "status_code", None),
    )
    if isinstance(exc, (GroqConfigurationError, GeminiConfigurationError)):
        return HTTPException(
            status_code=503,
            detail={
                "code": "provider_unavailable",
                "message": "AI service is not configured. Please contact support.",
            },
        )
    if isinstance(exc, (GroqAPIError, GeminiAPIError)):
        if exc.status_code == 429:
            return HTTPException(
                status_code=429,
                detail={
                    "code": "rate_limit_exceeded",
                    "message": "AI rate limit reached. Please retry in a few moments.",
                },
            )
        if exc.status_code in (503, 504):
            return HTTPException(
                status_code=503,
                detail={
                    "code": "provider_unavailable",
                    "message": "AI service is temporarily unavailable. Please retry later.",
                },
            )
        return HTTPException(
            status_code=502,
            detail={
                "code": "ai_provider_error",
                "message": "Upstream AI service encountered an error.",
            },
        )
    return HTTPException(
        status_code=502,
        detail={
            "code": "ai_provider_error",
            "message": "AI service failed unexpectedly.",
        },
    )


@router.post(
    "/{workspace_id}/summary",
    response_model=SummaryResponse,
    responses={
        401: {"model": ErrorResponse, "description": "Authentication required."},
        404: {"model": ErrorResponse, "description": "Workspace not found."},
        409: {
            "model": ErrorResponse,
            "description": "Document or required metrics are not ready.",
        },
        429: {"model": ErrorResponse, "description": "AI rate limit reached."},
        502: {
            "model": ErrorResponse,
            "description": "Provider or numeric verification failed.",
        },
        503: {
            "model": ErrorResponse,
            "description": "Workspace data or provider unavailable.",
        },
    },
)
async def get_summary_endpoint(
    workspace_id: UUID,
    repository: Repository,
) -> SummaryResponse:
    """Generate an executive financial summary for the specified workspace."""
    data = await get_ready_workspace_data(workspace_id, repository)
    try:
        return await generate_summary(data)
    except AIValidationError:
        raise _ai_validation_failed() from None
    except ValueError:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "invalid_workspace_data",
                "message": "The workspace cannot be summarized.",
            },
        ) from None
    except (GroqError, GeminiError) as exc:
        raise _handle_provider_error(exc) from exc


@router.post(
    "/{workspace_id}/chat",
    response_model=ChatResponse,
    responses={
        401: {
            "model": ErrorResponse,
            "description": "unauthorized: missing or rejected access token.",
        },
        404: {
            "model": ErrorResponse,
            "description": "workspace_not_found: missing or foreign workspace.",
        },
        409: {
            "model": ErrorResponse,
            "description": "document_not_ready or analysis_not_ready: required saved data is not ready.",
        },
        429: {
            **RATE_LIMIT_RESPONSES[429],
            "description": "rate_limit_exceeded: shared summary/chat allowance or provider limit reached. "
            "The application limiter returns Retry-After. A provider limit may omit it.",
        },
        502: {
            "model": ErrorResponse,
            "description": "ai_provider_error or ai_validation_failed: provider or numeric verification failed.",
        },
        503: {
            "model": ErrorResponse,
            "description": "auth_unavailable, database_unavailable, rate_limit_unavailable, "
            "provider_unavailable or chat_unavailable.",
            "headers": RATE_LIMIT_RESPONSES[429]["headers"],
        },
    },
)
async def chat_endpoint(
    workspace_id: UUID,
    request: ChatRequest,
    repository: Repository,
) -> ChatResponse:
    """Answer one explicit question about an owned, ready document.

    Accept only message, with at most 2,000 Python Unicode characters. Blank,
    oversized and unsupported request fields return the standard 422 validation
    response. Each request is independent and uses the shared AI allowance.
    """
    data = await get_ready_workspace_data(workspace_id, repository)
    try:
        return await chat_with_workspace(request.message, data)
    except AIValidationError:
        raise _ai_validation_failed() from None
    except ValueError:
        # Request text is already validated. A later value error is a service failure.
        raise HTTPException(
            status_code=503,
            detail={
                "code": "chat_unavailable",
                "message": "The chat response could not be completed.",
            },
        ) from None
    except (GroqError, GeminiError) as exc:
        raise _handle_provider_error(exc) from exc


@router.post(
    "/{workspace_id}/summary/v2",
    response_model=SummaryV2Response,
    responses={
        401: {"model": ErrorResponse, "description": "Authentication required."},
        404: {"model": ErrorResponse, "description": "Workspace not found."},
        409: {
            "model": ErrorResponse,
            "description": "Document or required metrics are not ready.",
        },
        429: {"model": ErrorResponse, "description": "AI rate limit reached."},
        502: {
            "model": ErrorResponse,
            "description": "Provider or numeric verification failed.",
        },
        503: {
            "model": ErrorResponse,
            "description": "Workspace data or provider unavailable.",
        },
    },
)
async def get_summary_v2_endpoint(
    workspace_id: UUID,
    repository: Repository,
    _request: SummaryV2Request | None = None,
) -> Response:
    """Generate a comprehensive, structured V2 financial assessment for the workspace."""
    ws_id, doc_id, data = await _v2_data(workspace_id, repository, diagnostic=True)
    try:
        async with asyncio.timeout(45):
            result = await generate_summary_v2(ws_id, doc_id, data)
        return Response(
            result.to_wire_json(document_id=doc_id), media_type="application/json"
        )
    except AIValidationError:
        raise _ai_validation_failed() from None
    except TimeoutError:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "summary_unavailable",
                "message": "The report could not be completed.",
            },
        ) from None
    except (ValueError, ArithmeticError):
        raise HTTPException(
            status_code=422,
            detail={
                "code": "invalid_workspace_data",
                "message": "The workspace cannot be summarized.",
            },
        ) from None
    except (GroqError, GeminiError) as exc:
        raise _handle_provider_error(exc) from exc


@router.post(
    "/{workspace_id}/chat/v2",
    response_model=ChatV2Response,
    responses={
        401: {"model": ErrorResponse, "description": "Authentication required."},
        404: {"model": ErrorResponse, "description": "Workspace not found."},
        409: {
            "model": ErrorResponse,
            "description": "Document or required metrics are not ready.",
        },
        429: RATE_LIMIT_RESPONSES[429],
        502: {
            "model": ErrorResponse,
            "description": "Provider or numeric verification failed.",
        },
        503: {
            "model": ErrorResponse,
            "description": "Workspace data or provider unavailable.",
        },
    },
)
async def chat_v2_endpoint(
    workspace_id: UUID,
    request: ChatV2Request,
    repository: Repository,
) -> Response:
    """History-aware, structured multi-block conversational assistant (V2)."""
    _, doc_id, data = await _v2_data(workspace_id, repository, chat=request)
    history = [{"role": t.role, "content": t.content} for t in request.history]
    try:
        async with asyncio.timeout(75):
            result = await chat_v2_with_workspace(
                request.message, data, history=history
            )
        return Response(_chat_payload(result, doc_id), media_type="application/json")
    except AIValidationError:
        raise _ai_validation_failed() from None
    except (ValueError, ArithmeticError, TimeoutError):
        raise HTTPException(
            status_code=503,
            detail={
                "code": "chat_unavailable",
                "message": "The chat response could not be completed.",
            },
        ) from None
    except (GroqError, GeminiError) as exc:
        raise _handle_provider_error(exc) from exc


@router.post(
    "/{workspace_id}/chat/v2/stream",
    response_class=StreamingResponse,
    responses={
        200: {
            "description": "Processing events followed by a verified Chat V2 response or terminal error.",
            "content": {"text/event-stream": {"schema": {"type": "string"}}},
        },
        401: {"model": ErrorResponse, "description": "Authentication required."},
        404: {"model": ErrorResponse, "description": "Workspace not found."},
        409: {
            "model": ErrorResponse,
            "description": "Document or required metrics are not ready.",
        },
        429: RATE_LIMIT_RESPONSES[429],
    },
)
async def chat_v2_stream_endpoint(
    workspace_id: UUID,
    body: ChatV2Request,
    repository: Repository,
) -> StreamingResponse:
    """Stream real-time processing events and final structured Chat V2 response over SSE."""
    _, doc_id, data = await _v2_data(workspace_id, repository, chat=body)
    history = [{"role": t.role, "content": t.content} for t in body.history]
    queue: asyncio.Queue[str | None] = asyncio.Queue(maxsize=8)

    async def on_event(event: str, payload: dict[str, Any]) -> None:
        await queue.put(format_sse_event(event, payload))

    async def worker() -> None:
        try:
            async with asyncio.timeout(75):
                result = await chat_v2_with_workspace(
                    body.message,
                    data,
                    history=history,
                    on_event=on_event,
                )
            await queue.put(f"event: done\ndata: {_chat_payload(result, doc_id)}\n\n")
        except AIValidationError:
            await queue.put(
                format_sse_event(
                    "error",
                    {
                        "code": "ai_validation_failed",
                        "message": "Numeric verification failed.",
                    },
                )
            )
        except (GroqError, GeminiError) as exc:
            http_exc = _handle_provider_error(exc)
            detail = (
                http_exc.detail
                if isinstance(http_exc.detail, dict)
                else {"code": "ai_provider_error", "message": str(http_exc.detail)}
            )
            await queue.put(format_sse_event("error", detail))
        except Exception:
            await queue.put(
                format_sse_event(
                    "error",
                    {
                        "code": "chat_unavailable",
                        "message": "The chat response could not be completed.",
                    },
                )
            )
        await queue.put(None)

    async def event_generator():
        task = asyncio.create_task(worker())
        try:
            while True:
                item = await queue.get()
                if item is None:
                    break
                yield item
        finally:
            task.cancel()
            with anyio.CancelScope(shield=True):
                await asyncio.gather(task, return_exceptions=True)

    return _ChatEventStream(
        event_generator(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
