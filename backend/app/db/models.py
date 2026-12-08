"""Typed database read results; HTTP response schemas belong to the API team."""

from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal
from typing import Generic, Literal, TypeVar
from uuid import UUID

from pydantic import BaseModel, Field

from app.schemas.common import DocumentType, UserType

T = TypeVar("T")


@dataclass(frozen=True)
class Page(Generic[T]):
    items: list[T]
    limit: int
    offset: int
    total: int


class WorkspaceRecord(BaseModel):
    id: UUID
    name: str
    user_type: UserType
    document_type: DocumentType
    created_at: datetime


class DocumentMetadata(BaseModel):
    id: UUID
    status: Literal["uploaded", "parsed", "failed"]
    original_filename: str
    currency: str | None
    period_start: date | None
    period_end: date | None


class WorkspaceFilename(BaseModel):
    original_filename: str


class WorkspaceLibraryRecord(WorkspaceRecord):
    # The unique documents.workspace_id makes this a one-to-one PostgREST embed.
    documents: WorkspaceFilename | None = None

    @property
    def original_filename(self) -> str | None:
        return self.documents.original_filename if self.documents is not None else None


class WorkspaceDetails(BaseModel):
    workspace: WorkspaceRecord
    documents: list[DocumentMetadata]


class TransactionRecord(BaseModel):
    id: UUID
    document_id: UUID
    date: date
    description: str
    debit: Decimal = Field(ge=0, allow_inf_nan=False)
    credit: Decimal = Field(ge=0, allow_inf_nan=False)
    balance: Decimal = Field(allow_inf_nan=False)
    source_row: int = Field(gt=0)
