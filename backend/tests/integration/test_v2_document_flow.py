"""Verify real parsers, saved records and V2 endpoints against known fixture totals."""

from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal

import simplejson

from tests.integration.test_bank_projection_pipeline import (
    ONE_MONTH_CSV_PATH,
    PROJECTION_CSV_PATH,
    csv_to_xlsx_bytes,
)
from tests.integration.test_sprint3_workflows import database as database
from tests.integration.test_sprint3_workflows import workflow_client as workflow_client

FIXTURES = ONE_MONTH_CSV_PATH.parent


@dataclass(frozen=True)
class UploadCase:
    filename: str
    content: bytes
    document_type: str
    dashboard_metrics: dict[str, Decimal]
    summary_metrics: dict[str, Decimal]
    source_rows: tuple[int, ...] = ()


def upload_cases():
    # Values are independently summed from the fixture rows and stated scale.
    one_month = {
        "total_credit": Decimal(5000),
        "total_debit": Decimal(2500),
        "net_cash_flow": Decimal(2500),
        "closing_balance": Decimal(12500),
    }
    quarter = {
        "total_credit": Decimal(21000),
        "total_debit": Decimal(30000),
        "net_cash_flow": Decimal(-9000),
        "closing_balance": Decimal(9000),
    }
    balance = {
        "working_capital": Decimal(7_000_000),
        "current_ratio": Decimal("1.875"),
        "balance_difference": Decimal(0),
    }
    return (
        UploadCase(
            "synthetic-bank-january.csv",
            ONE_MONTH_CSV_PATH.read_bytes(),
            "bank_statement",
            one_month,
            one_month,
            (6, 7, 8),
        ),
        UploadCase(
            "synthetic-bank-quarter.xlsx",
            csv_to_xlsx_bytes(PROJECTION_CSV_PATH.read_bytes()),
            "bank_statement",
            quarter,
            quarter,
            (6, 7, 8, 9),
        ),
        UploadCase(
            "synthetic-balance-sheet.xlsx",
            csv_to_xlsx_bytes(
                (FIXTURES / "synthetic_balance_sheet_layout_a.csv").read_bytes(),
                sheet_name="Synthetic balance sheet",
            ),
            "balance_sheet",
            balance,
            balance,
        ),
    )


def json_body(response, expected, step):
    # These helpers also run against hosted accounts. Avoid dumping responses,
    # request headers or URLs into verification logs when an assertion fails.
    assert response.status_code == expected, f"{step}: HTTP {response.status_code}"
    return simplejson.loads(response.content, use_decimal=True)


def evidence_ids(value):
    if isinstance(value, dict):
        if "document_id" in value:
            yield value["document_id"]
        for child in value.values():
            yield from evidence_ids(child)
    elif isinstance(value, list):
        for child in value:
            yield from evidence_ids(child)


def check_evidence(body, document_id):
    assert set(evidence_ids(body)) == {document_id}


def require_metrics(entries, expected, key):
    actual = {entry[key]: entry["value"] for entry in entries}
    for name, value in expected.items():
        assert actual.get(name) == value, f"Unexpected financial metric: {name}"


def read_stream(response):
    assert response.status_code == 200, f"SSE: HTTP {response.status_code}"
    assert response.headers["Content-Type"].startswith("text/event-stream")
    events = []
    for frame in response.text.split("\n\n"):
        lines = frame.splitlines()
        if (
            len(lines) >= 2
            and lines[0].startswith("event: ")
            and lines[1].startswith("data: ")
        ):
            events.append(
                (lines[0][7:], simplejson.loads(lines[1][6:], use_decimal=True))
            )
    assert events[0][0] == "status"
    assert events[-1][0] == "done"
    assert not any(event == "error" for event, _ in events)
    assert sum(event == "done" for event, _ in events) == 1
    return events[-1][1]


def verify_v2_document_flow(client, headers, *, on_uploaded=lambda *_: None):
    """Add three synthetic documents to an explicitly disposable account."""
    saved = []
    for case in upload_cases():
        xlsx = case.filename.endswith(".xlsx")
        receipt = json_body(
            client.post(
                "/api/upload",
                headers=headers,
                data={
                    "user_type": "business"
                    if case.document_type == "balance_sheet"
                    else "personal",
                    "document_type": case.document_type,
                },
                files={
                    "file": (
                        case.filename,
                        case.content,
                        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                        if xlsx
                        else "text/csv",
                    ),
                },
            ),
            201,
            f"Upload {case.filename}",
        )
        assert receipt["document"]["status"] == "parsed"
        workspace_id = receipt["workspace"]["id"]
        document_id = receipt["document"]["id"]
        saved.append((case, workspace_id, document_id))
        on_uploaded(case.filename, workspace_id)

    assert len({workspace_id for _, workspace_id, _ in saved}) == 3
    assert len({document_id for _, _, document_id in saved}) == 3
    library = json_body(
        client.get("/api/workspaces?limit=50&offset=0", headers=headers), 200, "Library"
    )
    assert {workspace_id for _, workspace_id, _ in saved} <= {
        entry["id"] for entry in library["items"]
    }

    for case, workspace_id, document_id in saved:
        url = f"/api/workspaces/{workspace_id}"
        detail = json_body(client.get(url, headers=headers), 200, "Document detail")
        assert detail["workspace"]["document_type"] == case.document_type
        assert {entry["id"] for entry in detail["documents"]} == {document_id}

        dashboard = json_body(
            client.get(f"{url}/dashboard", headers=headers), 200, "Dashboard"
        )
        assert dashboard["document_id"] == document_id
        require_metrics(dashboard["analysis"]["metrics"], case.dashboard_metrics, "key")

        summary = json_body(
            client.post(f"{url}/summary/v2", headers=headers, json={}),
            200,
            "Summary V2",
        )
        assert summary["version"] == "2.0"
        assert summary["workspace_id"] == workspace_id
        assert summary["document_type"] == case.document_type
        check_evidence(summary, document_id)
        require_metrics(summary["metrics"], case.summary_metrics, "id")
        assert summary["findings"] and summary["recommendations"]

        if case.source_rows:
            ledger = json_body(
                client.get(f"{url}/transactions", headers=headers), 200, "Ledger"
            )
            assert {row["source_row"] for row in ledger["items"]} == set(
                case.source_rows
            )
            check_evidence(ledger, document_id)
            assert (
                sum(row["credit"] for row in ledger["items"])
                == case.summary_metrics["total_credit"]
            )
            assert (
                sum(row["debit"] for row in ledger["items"])
                == case.summary_metrics["total_debit"]
            )
            spending = summary["sections"]["spending_analysis"]
            table = next(
                table
                for table in spending["tables"]
                if table["id"] == "category_breakdown"
            )
            assert (
                sum(row["amount"] for row in table["rows"])
                == case.summary_metrics["total_debit"]
            )

            breakdown = json_body(
                client.post(
                    f"{url}/chat/v2",
                    headers=headers,
                    json={"message": "Show my spending categories"},
                ),
                200,
                "Chat V2 JSON",
            )
            check_evidence(breakdown, document_id)
            assert {"chart", "table"} <= {
                block["type"] for block in breakdown["blocks"]
            }

            answer = read_stream(
                client.post(
                    f"{url}/chat/v2/stream",
                    headers=headers,
                    json={"message": "Reduce spending by 10.01%"},
                )
            )
            check_evidence(answer, document_id)
            scenario = next(
                block for block in answer["blocks"] if block["type"] == "scenario"
            )
            debit = case.summary_metrics["total_debit"]
            net = case.summary_metrics["net_cash_flow"]
            savings = (debit * Decimal("0.1001")).quantize(
                Decimal("0.01"), ROUND_HALF_UP
            )
            assert {
                item["key"]: item["value"] for item in scenario["verified_inputs"]
            } == {
                "target_spend": debit,
                "current_total_debit": debit,
                "current_net_cash_flow": net,
            }
            assert {item["key"]: item["value"] for item in scenario["results"]} == {
                "estimated_savings": savings,
                "projected_total_debit": debit - savings,
                "projected_net_cash_flow": net + savings,
            }
        else:
            json_body(
                client.get(f"{url}/transactions", headers=headers),
                409,
                "Balance sheet ledger restriction",
            )
            assert (
                summary["sections"]["position_and_reconciliation"]["reconciled"] is True
            )
            assert summary["sections"]["asset_liability_composition"]["charts"]
            answer = read_stream(
                client.post(
                    f"{url}/chat/v2/stream",
                    headers=headers,
                    json={
                        "message": "What are the working capital, current ratio, and reconciliation difference?"
                    },
                )
            )
            check_evidence(answer, document_id)
            metrics = [
                item
                for block in answer["blocks"]
                if block["type"] == "metrics"
                for item in block["items"]
            ]
            require_metrics(
                metrics,
                {
                    "balance_sheet_working_capital": Decimal(7_000_000),
                    "balance_sheet_current_ratio": Decimal("1.875"),
                    "balance_sheet_verify_reconciliation": Decimal(0),
                },
                "id",
            )

    first, first_id, first_doc = saved[0]
    again = json_body(
        client.post(f"/api/workspaces/{first_id}/summary/v2", headers=headers, json={}),
        200,
        "Return to the first workspace",
    )
    check_evidence(again, first_doc)
    require_metrics(again["metrics"], first.summary_metrics, "id")
    return tuple((case.filename, workspace_id) for case, workspace_id, _ in saved)


def test_v2_financial_views_are_bound_to_fresh_uploads(workflow_client, monkeypatch):
    from types import SimpleNamespace

    def offline(*_args, **_kwargs):
        return SimpleNamespace(is_configured=False)

    monkeypatch.setattr("app.ai.chatbot_v2.GroqProvider", offline)
    monkeypatch.setattr("app.ai.chatbot_v2.GeminiProvider", offline)
    client, _, _ = workflow_client
    workspaces = verify_v2_document_flow(client, {"Authorization": "Bearer token-a"})
    other = {"Authorization": "Bearer token-b"}
    foreign_library = json_body(
        client.get("/api/workspaces", headers=other), 200, "Foreign library"
    )
    assert not {workspace_id for _, workspace_id in workspaces}.intersection(
        entry["id"] for entry in foreign_library["items"]
    )
    for _, workspace_id in workspaces:
        url = f"/api/workspaces/{workspace_id}"
        json_body(
            client.get(f"{url}/dashboard", headers=other), 404, "Foreign Dashboard"
        )
        json_body(
            client.post(f"{url}/summary/v2", headers=other, json={}),
            404,
            "Foreign Summary V2",
        )
        for suffix in ("chat/v2", "chat/v2/stream"):
            json_body(
                client.post(
                    f"{url}/{suffix}",
                    headers=other,
                    json={"message": "What is the current balance?"},
                ),
                404,
                "Foreign Chat V2",
            )
