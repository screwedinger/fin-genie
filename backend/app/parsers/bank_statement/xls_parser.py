"""Read BIFF8 cell values and reuse the bank parser with original row coordinates."""

import csv
import io
import struct
from uuid import UUID

import xlrd
from xlrd.compdoc import CompDocError

from app.parsers.bank_statement.csv_parser import (
    MAX_COLUMNS,
    MAX_SOURCE_BYTES,
    _match_header_row,
    parse_bank_statement_csv,
)
from app.parsers.errors import (
    AmbiguousWorksheetError,
    InvalidStatementError,
    ResourceLimitError,
    UnsupportedFormatError,
)

OLE_MAGIC = bytes.fromhex("d0cf11e0a1b11ae1")


def parse_bank_statement_xls(content: bytes, *, document_id: UUID):
    if len(content) > MAX_SOURCE_BYTES:
        raise ResourceLimitError("Workbook exceeds the file limit")
    if not content.startswith(OLE_MAGIC):
        raise UnsupportedFormatError("Expected an OLE BIFF8 workbook")
    try:
        book = xlrd.open_workbook(
            file_contents=content, on_demand=True, ragged_rows=True
        )
        with book:
            if book.biff_version != 80 or book.nsheets > 32:
                raise UnsupportedFormatError("Expected a bounded BIFF8 workbook")
            result = None
            for index in range(book.nsheets):
                sheet = book.sheet_by_index(index)
                if sheet.nrows > 20000 or sheet.ncols > MAX_COLUMNS:
                    raise ResourceLimitError("Worksheet exceeds the processing limits")
                header = None
                out = io.StringIO(newline="")
                writer = csv.writer(out)
                for i in range(sheet.nrows):
                    cells = sheet.row(i)
                    values = [str(c.value) for c in cells]
                    if header is None:
                        header = _match_header_row(values)
                    elif len(cells) > header["date"]:
                        c = cells[header["date"]]
                        if c.ctype in (xlrd.XL_CELL_DATE, xlrd.XL_CELL_NUMBER):
                            values[header["date"]] = (
                                xlrd.xldate_as_datetime(c.value, book.datemode)
                                .date()
                                .isoformat()
                            )
                    writer.writerow(values)
                if header:
                    if result is not None:
                        raise AmbiguousWorksheetError(
                            "Multiple bank statement worksheets"
                        )
                    result = parse_bank_statement_csv(
                        out.getvalue().encode(), document_id=document_id
                    )
                    result.source_metadata.sheet_name = sheet.name
                book.unload_sheet(index)
            if result is None:
                raise UnsupportedFormatError("No supported bank statement worksheet")
            return result
    except (
        CompDocError,
        xlrd.XLRDError,
        ValueError,
        IndexError,
        struct.error,
        OverflowError,
    ) as exc:
        raise InvalidStatementError("Invalid BIFF8 workbook") from exc
