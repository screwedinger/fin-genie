from decimal import Decimal
from pathlib import Path
from uuid import uuid4

import pytest

from app.parsers.bank_statement import parse_bank_statement


@pytest.mark.parametrize("kind", ["xls", "xlsx", "csv"])
def test_icici_source_and_money(kind):
    data = (
        Path(__file__).parents[1] / "fixtures" / "icici" / f"synthetic.{kind}"
    ).read_bytes()
    s = parse_bank_statement(data, file_kind=kind, document_id=uuid4())
    assert [r.source_row for r in s.transactions] == [14, 15]
    assert [r.date.isoformat() for r in s.transactions] == ["2026-06-01", "2026-06-02"]
    assert s.currency == "INR"
    assert s.opening_balance == Decimal("100025.75")
    assert s.closing_balance == Decimal("100051.25")
    assert sum(r.debit for r in s.transactions) == Decimal("25.25")
    assert sum(r.credit for r in s.transactions) == Decimal("50.75")
    running = s.opening_balance
    for r in s.transactions:
        running += r.credit - r.debit
        assert running == r.balance


def test_invalid_amount_and_renamed_workbook():
    from app.parsers.errors import InvalidStatementError, UnsupportedFormatError

    folder = Path(__file__).parents[1] / "fixtures" / "icici"
    with pytest.raises(InvalidStatementError):
        parse_bank_statement(
            (folder / "synthetic.csv").read_bytes().replace(b"25.25", b"bad-amount"),
            file_kind="csv",
            document_id=uuid4(),
        )
    with pytest.raises(UnsupportedFormatError):
        parse_bank_statement(
            (folder / "synthetic.xlsx").read_bytes(),
            file_kind="xls",
            document_id=uuid4(),
        )


def test_corrupt_biff8_container():
    from app.parsers.errors import InvalidStatementError

    folder = Path(__file__).parents[1] / "fixtures" / "icici"
    data = bytearray((folder / "synthetic.xls").read_bytes())
    data[28:30] = b"xx"
    with pytest.raises(InvalidStatementError):
        parse_bank_statement(bytes(data), file_kind="xls", document_id=uuid4())
