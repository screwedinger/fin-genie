"""Tool registry, schemas, and execution engine for deterministic financial tools."""

import ast
import calendar
import json
import operator
import re
from dataclasses import dataclass, field
from datetime import date
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from typing import Any, Literal

from app.schemas.responses import SourceRefModel

# Teammate Analysis KPI modules (Option A integration)
try:
    import app.analysis.bank_kpis as bank_kpis
except ImportError:
    bank_kpis = None

try:
    import app.analysis.balance_sheet_kpis as balance_sheet_kpis
except ImportError:
    balance_sheet_kpis = None

try:
    import app.analysis.duplicate_detector as duplicate_detector
except ImportError:
    duplicate_detector = None

try:
    import app.analysis.recurring_detector as recurring_detector
except ImportError:
    recurring_detector = None

try:
    import app.analysis.spending_category_analyzer as spending_category_analyzer
except ImportError:
    spending_category_analyzer = None

try:
    import app.analysis.unusual_detector as unusual_detector
except ImportError:
    unusual_detector = None

try:
    import app.analysis.projections as bank_projections
except ImportError:
    bank_projections = None


@dataclass
class SourceRef:
    """Audit reference pointing back to source file, sheet, rows, and JSON paths."""

    document_id: str
    sheet_name: str | None
    source_rows: list[int]
    field_paths: list[str]

    def to_dict(self) -> dict[str, Any]:
        return {
            "document_id": self.document_id,
            "sheet_name": self.sheet_name,
            "source_rows": self.source_rows,
            "field_paths": self.field_paths,
        }


def merge_source_refs(tool_results: list["ToolResult"]) -> list[SourceRefModel]:
    """Merge source rows and field paths across multiple tool results by document and sheet."""
    groups: dict[tuple[str, str | None], tuple[set[int], list[str]]] = {}

    for tr in tool_results:
        for ref in tr.source_refs:
            key = (ref.document_id, ref.sheet_name)
            if key not in groups:
                groups[key] = (set(), [])
            groups[key][0].update(ref.source_rows)
            for path in ref.field_paths:
                if path not in groups[key][1]:
                    groups[key][1].append(path)

    return [
        SourceRefModel(
            document_id=str(doc_id or ""),
            sheet_name=sheet,
            source_rows=sorted(list(rows)),
            field_paths=paths,
        )
        for (doc_id, sheet), (rows, paths) in groups.items()
    ]


@dataclass
class ToolResult:
    """Standardized output returned by every deterministic calculation tool."""

    name: str
    value: Decimal | float | int | None
    unit: str
    calculation_id: str
    status: Literal["available", "unavailable"] = "available"
    reason: str | None = None
    source_refs: list[SourceRef] = field(default_factory=list)
    report: dict[str, Any] | None = None

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "name": self.name,
            "value": str(self.value) if isinstance(self.value, Decimal) else self.value,
            "unit": self.unit,
            "calculation_id": self.calculation_id,
            "status": self.status,
            "reason": self.reason,
            "source_refs": [ref.to_dict() for ref in self.source_refs],
        }
        if self.report is not None:
            payload["report"] = json.loads(json.dumps(self.report, default=str))
        return payload

    def to_llm_dict(self) -> dict[str, Any]:
        """Compact representation sent to the LLM to save context tokens."""
        payload: dict[str, Any] = {
            "name": self.name,
            "calculation_id": self.calculation_id,
            "value": str(self.value) if isinstance(self.value, Decimal) else self.value,
            "unit": self.unit,
            "status": self.status,
            "reason": self.reason,
        }
        if self.report is not None:
            payload["report"] = json.loads(json.dumps(self.report, default=str))
        return payload


# --- Tool Schemas for Groq Function Calling ---
FINANCIAL_TOOLS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "bank_total_credit",
            "description": "Total credits/deposits for the statement period.",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "bank_total_debit",
            "description": "Total debits/expenses for the statement period.",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "bank_net_cash_flow",
            "description": "Net cash flow (total credits minus total debits).",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "bank_closing_balance",
            "description": "Closing balance at the end of the statement period.",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "bank_monthly_cash_flow",
            "description": "Monthly credits, debits, net cash flow, highest/average months.",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "bank_duplicate_transactions",
            "description": "Detect potential duplicate transactions (same date, direction, amount, similar description).",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "bank_recurring_transactions",
            "description": "Detect recurring income/subscriptions (weekly, monthly, quarterly, annual).",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "bank_spending_categories",
            "description": "Group debit spending into Food and Groceries, Shopping, Travel, Bills, Healthcare, Entertainment, Other.",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "bank_unusual_transactions",
            "description": "Flag statistical outliers, spending spikes, same-day bursts, and penalty fees.",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "bank_category_transactions",
            "description": "List transactions and merchant names inside a spending category.",
            "parameters": {
                "type": "object",
                "properties": {
                    "category": {
                        "type": "string",
                        "description": "Category name (e.g. 'Food and Groceries', 'Shopping').",
                    }
                },
                "required": [],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "bank_projections",
            "description": "Forecast future balances (1-6 months) and cash runway.",
            "parameters": {
                "type": "object",
                "properties": {
                    "months": {
                        "type": "integer",
                        "description": "Months ahead (1-6, default 3).",
                    }
                },
                "required": [],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "bank_query_transactions",
            "description": "Filter transactions by keyword, month (YYYY-MM), direction, category, or amount range.",
            "parameters": {
                "type": "object",
                "properties": {
                    "keyword": {"type": "string"},
                    "month": {"type": "string"},
                    "direction": {"type": "string", "enum": ["credit", "debit"]},
                    "category": {"type": "string"},
                    "min_amount": {"type": "number"},
                    "max_amount": {"type": "number"},
                },
                "required": [],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "bank_compare_months",
            "description": "Compare credits, debits, and net cash flow between two YYYY-MM months.",
            "parameters": {
                "type": "object",
                "properties": {
                    "month_a": {"type": "string"},
                    "month_b": {"type": "string"},
                },
                "required": ["month_a", "month_b"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "bank_simulate_scenario",
            "description": "Simulate canceling a merchant or reducing a category by a %; returns exact savings and new net cash flow.",
            "parameters": {
                "type": "object",
                "properties": {
                    "cancel_keyword": {"type": "string"},
                    "reduce_category": {"type": "string"},
                    "reduce_percent": {"type": "number"},
                },
                "required": [],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "balance_sheet_working_capital",
            "description": "Working capital (current assets minus current liabilities).",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "balance_sheet_current_ratio",
            "description": "Current ratio (current assets divided by current liabilities).",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "balance_sheet_verify_reconciliation",
            "description": "Verify Assets = Liabilities + Equity and return balance difference.",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "financial_calculator",
            "description": "Evaluate safe Decimal math (+, -, *, /) for savings rate %, goal targets, or ratios.",
            "parameters": {
                "type": "object",
                "properties": {
                    "expression": {"type": "string"},
                    "unit": {
                        "type": "string",
                        "description": "'percent', 'ratio', 'months', or currency code.",
                    },
                    "label": {"type": "string"},
                },
                "required": ["expression"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "workspace_full_audit",
            "description": "Run a full multi-dimensional audit of the statement or balance sheet (KPIs, monthly flow, categories, recurring, duplicates, anomalies, projections).",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
]


class ToolExecutionError(Exception):
    """Raised when an unrecognized tool is requested or execution fails."""


def execute_tool(
    tool_name: str,
    arguments: dict[str, Any],
    workspace_data: dict[str, Any],
) -> ToolResult:
    """Executes a financial calculation tool deterministically on workspace data."""
    if tool_name == "financial_calculator":
        return _execute_financial_calculator(arguments, workspace_data)
    if tool_name == "workspace_full_audit":
        return _execute_workspace_full_audit(workspace_data)
    if "transactions" in workspace_data:
        return _execute_bank_tool(tool_name, arguments, workspace_data)
    if "assets" in workspace_data:
        return _execute_balance_sheet_tool(tool_name, arguments, workspace_data)

    raise ToolExecutionError(
        f"Unsupported or unrecognized workspace data format for tool '{tool_name}'."
    )


def _get_document_meta(data: dict[str, Any]) -> tuple[str, str | None]:
    source_meta = data.get("source_metadata", {})
    doc_id = source_meta.get("document_id", "")
    sheet_name = source_meta.get("sheet_name")
    return doc_id, sheet_name


def _extract_source_refs(metric: dict[str, Any]) -> list[SourceRef]:
    refs: list[SourceRef] = []
    raw_refs = metric.get("source_refs")
    if isinstance(raw_refs, list):
        for ref in raw_refs:
            if isinstance(ref, dict):
                refs.append(
                    SourceRef(
                        document_id=str(ref.get("document_id") or ""),
                        sheet_name=ref.get("sheet_name"),
                        source_rows=list(ref.get("source_rows") or []),
                        field_paths=list(ref.get("field_paths") or []),
                    )
                )
    return refs


def _metric_dict_to_tool_result(name: str, metric: dict[str, Any]) -> ToolResult:
    """Converts a standard Analysis metric dictionary into an AI ToolResult."""
    val = metric.get("value")
    decimal_val: Decimal | None = None
    if val is not None:
        try:
            decimal_val = Decimal(str(val))
        except Exception:
            decimal_val = None

    return ToolResult(
        name=name,
        value=decimal_val,
        unit=str(metric.get("unit") or "unknown"),
        calculation_id=str(metric.get("calculation_id") or f"analysis.{name}.v1"),
        status=str(metric.get("status") or "available"),
        reason=metric.get("reason"),
        source_refs=_extract_source_refs(metric),
    )


def _report_dict_to_tool_result(name: str, report: dict[str, Any]) -> ToolResult:
    """Converts a structured scoped analysis report into an AI ToolResult."""
    unit = report.get("currency") or report.get("unit") or "unknown"
    return ToolResult(
        name=name,
        value=None,
        unit=str(unit),
        calculation_id=str(report.get("calculation_id") or f"analysis.{name}.v1"),
        status=str(report.get("status") or "available"),
        reason=report.get("reason"),
        source_refs=_extract_source_refs(report),
        report=report,
    )


def _execute_bank_tool(
    name: str,
    _arguments: dict[str, Any],
    data: dict[str, Any],
) -> ToolResult:
    # 1. Route to Rashi's Bank Statement Analytics module if available
    if bank_kpis is not None:
        if name == "bank_total_credit" and hasattr(bank_kpis, "calculate_total_credit"):
            return _metric_dict_to_tool_result(
                name, bank_kpis.calculate_total_credit(data)
            )
        if name == "bank_total_debit" and hasattr(bank_kpis, "calculate_total_debit"):
            return _metric_dict_to_tool_result(
                name, bank_kpis.calculate_total_debit(data)
            )
        if name == "bank_net_cash_flow" and hasattr(
            bank_kpis, "calculate_net_cash_flow"
        ):
            return _metric_dict_to_tool_result(
                name, bank_kpis.calculate_net_cash_flow(data)
            )
        if name == "bank_closing_balance" and hasattr(
            bank_kpis, "calculate_closing_balance"
        ):
            return _metric_dict_to_tool_result(
                name, bank_kpis.calculate_closing_balance(data)
            )
        if name == "bank_monthly_cash_flow" and hasattr(
            bank_kpis, "calculate_monthly_cash_flow"
        ):
            return _report_dict_to_tool_result(
                name, bank_kpis.calculate_monthly_cash_flow(data)
            )

    if name == "bank_category_transactions":
        if spending_category_analyzer is None or not hasattr(
            spending_category_analyzer, "analyze_spending_categories"
        ):
            raise ToolExecutionError(
                "Analysis module for 'bank_category_transactions' is not available."
            )
        report = spending_category_analyzer.analyze_spending_categories(data)
        target_cat = str(_arguments.get("category") or "").strip().casefold()
        categories = report.get("categories") or []
        if target_cat:
            matched = [
                c
                for c in categories
                if str(c.get("category", "")).casefold() == target_cat
            ]
        else:
            matched = list(categories)
        total_amount = sum(
            (Decimal(str(c.get("amount", "0"))) for c in matched), Decimal("0")
        )
        rows: list[int] = []
        paths: list[str] = []
        for c in matched:
            for ref in c.get("source_refs") or []:
                rows.extend(ref.get("source_rows") or [])
                paths.extend(ref.get("field_paths") or [])
        summary_rows = [
            {
                "category": c.get("category"),
                "amount": str(c.get("amount")),
                "percentage": str(c.get("percentage")),
                "transactions": [
                    {
                        "description": tx.get("description"),
                        "amount": str(tx.get("amount")),
                        "source_row": tx.get("source_row"),
                    }
                    for tx in (c.get("transactions") or [])
                ],
            }
            for c in matched
        ]
        return ToolResult(
            name=name,
            value=total_amount,
            unit=str(report.get("currency") or "unknown"),
            calculation_id=str(
                report.get("calculation_id") or "bank.spending_categories.v1"
            ),
            status=str(report.get("status") or "available"),
            reason=report.get("reason"),
            source_refs=[
                SourceRef(
                    document_id=str(
                        (data.get("source_metadata") or {}).get("document_id") or ""
                    ),
                    sheet_name=(data.get("source_metadata") or {}).get("sheet_name"),
                    source_rows=sorted(set(rows)),
                    field_paths=list(dict.fromkeys(paths)),
                )
            ],
            report={"categories": summary_rows},
        )

    if name == "bank_projections":
        if bank_projections is None or not hasattr(
            bank_projections, "build_bank_projections"
        ):
            raise ToolExecutionError(
                "Analysis module for 'bank_projections' is not available."
            )
        months_raw = _arguments.get("months", 3)
        try:
            months = int(months_raw) if not isinstance(months_raw, bool) else 3
        except (TypeError, ValueError):
            months = 3
        months = max(1, min(6, months))
        proj_input = dict(data)
        for key in ("period_start", "period_end"):
            if isinstance(proj_input.get(key), str):
                try:
                    proj_input[key] = date.fromisoformat(proj_input[key])
                except ValueError:
                    pass
        for key in ("opening_balance", "closing_balance"):
            if isinstance(proj_input.get(key), str):
                proj_input[key] = Decimal(proj_input[key])
        if isinstance(proj_input.get("transactions"), list):
            norm_txs = []
            for tx in proj_input["transactions"]:
                if isinstance(tx, dict):
                    ntx = dict(tx)
                    if isinstance(ntx.get("date"), str):
                        try:
                            ntx["date"] = date.fromisoformat(ntx["date"])
                        except ValueError:
                            pass
                    for amt_k in ("credit", "debit", "balance"):
                        if isinstance(ntx.get(amt_k), str):
                            ntx[amt_k] = Decimal(ntx[amt_k])
                    norm_txs.append(ntx)
            proj_input["transactions"] = norm_txs
        try:
            proj = bank_projections.build_bank_projections(proj_input, months=months)
        except Exception as exc:
            return ToolResult(
                name=name,
                value=None,
                unit=str(data.get("currency") or "unknown"),
                calculation_id="bank.projections.v1",
                status="unavailable",
                reason=str(exc),
            )
        return _report_dict_to_tool_result(name, proj)

    if name == "bank_query_transactions":
        return _execute_query_transactions(name, _arguments, data)

    if name == "bank_compare_months":
        return _execute_compare_months(name, _arguments, data)

    if name == "bank_simulate_scenario":
        return _execute_simulate_scenario(name, _arguments, data)

    scoped_dispatch = {
        "bank_duplicate_transactions": (
            duplicate_detector,
            "detect_duplicate_transactions",
        ),
        "bank_recurring_transactions": (
            recurring_detector,
            "detect_recurring_transactions",
        ),
        "bank_spending_categories": (
            spending_category_analyzer,
            "analyze_spending_categories",
        ),
        "bank_unusual_transactions": (
            unusual_detector,
            "detect_unusual_transactions",
        ),
    }
    if name in scoped_dispatch:
        mod, fn_name = scoped_dispatch[name]
        if mod is None or not hasattr(mod, fn_name):
            raise ToolExecutionError(f"Analysis module for '{name}' is not available.")
        return _report_dict_to_tool_result(name, getattr(mod, fn_name)(data))

    # 2. Internal fallback arithmetic
    doc_id, sheet_name = _get_document_meta(data)
    currency = data.get("currency")
    if not currency:
        return ToolResult(
            name=name,
            value=None,
            unit="unknown",
            calculation_id=f"bank.{name}.v1",
            status="unavailable",
            reason="Missing currency in statement data.",
        )

    transactions = data.get("transactions", [])

    if name == "bank_total_credit":
        total = Decimal("0")
        source_rows: list[int] = []
        field_paths: list[str] = []
        for i, tx in enumerate(transactions):
            credit = Decimal(str(tx.get("credit", 0)))
            if credit > 0:
                total += credit
                row = tx.get("source_row")
                if isinstance(row, int) and row > 0:
                    source_rows.append(row)
                field_paths.append(f"transactions[{i}].credit")

        return ToolResult(
            name=name,
            value=total,
            unit=currency,
            calculation_id="bank.total_credit.v1",
            source_refs=[
                SourceRef(
                    document_id=doc_id,
                    sheet_name=sheet_name,
                    source_rows=source_rows,
                    field_paths=field_paths,
                )
            ],
        )

    if name == "bank_total_debit":
        total = Decimal("0")
        source_rows = []
        field_paths = []
        for i, tx in enumerate(transactions):
            debit = Decimal(str(tx.get("debit", 0)))
            if debit > 0:
                total += debit
                row = tx.get("source_row")
                if isinstance(row, int) and row > 0:
                    source_rows.append(row)
                field_paths.append(f"transactions[{i}].debit")

        return ToolResult(
            name=name,
            value=total,
            unit=currency,
            calculation_id="bank.total_debit.v1",
            source_refs=[
                SourceRef(
                    document_id=doc_id,
                    sheet_name=sheet_name,
                    source_rows=source_rows,
                    field_paths=field_paths,
                )
            ],
        )

    if name == "bank_net_cash_flow":
        credits = Decimal("0")
        debits = Decimal("0")
        source_rows = []
        field_paths = []
        for i, tx in enumerate(transactions):
            cr = Decimal(str(tx.get("credit", 0)))
            dr = Decimal(str(tx.get("debit", 0)))
            row = tx.get("source_row")
            if cr > 0:
                credits += cr
                if isinstance(row, int) and row > 0:
                    source_rows.append(row)
                field_paths.append(f"transactions[{i}].credit")
            if dr > 0:
                debits += dr
                if isinstance(row, int) and row > 0:
                    source_rows.append(row)
                field_paths.append(f"transactions[{i}].debit")

        net = credits - debits
        return ToolResult(
            name=name,
            value=net,
            unit=currency,
            calculation_id="bank.net_cash_flow.v1",
            source_refs=[
                SourceRef(
                    document_id=doc_id,
                    sheet_name=sheet_name,
                    source_rows=source_rows,
                    field_paths=field_paths,
                )
            ],
        )

    if name == "bank_closing_balance":
        closing_raw = data.get("closing_balance")
        if closing_raw is None:
            return ToolResult(
                name=name,
                value=None,
                unit=currency,
                calculation_id="bank.closing_balance.v1",
                status="unavailable",
                reason="Closing balance is missing in statement data.",
            )
        closing = Decimal(str(closing_raw))
        closing_row = (
            data.get("source_locations", {})
            .get("closing_balance", {})
            .get("source_row", 0)
        )
        return ToolResult(
            name=name,
            value=closing,
            unit=currency,
            calculation_id="bank.closing_balance.v1",
            source_refs=[
                SourceRef(
                    document_id=doc_id,
                    sheet_name=sheet_name,
                    source_rows=[closing_row]
                    if closing_row and closing_row > 0
                    else [],
                    field_paths=["closing_balance"],
                )
            ],
        )

    raise ToolExecutionError(f"Unknown bank statement tool: '{name}'.")


def _execute_query_transactions(
    name: str,
    arguments: dict[str, Any],
    data: dict[str, Any],
) -> ToolResult:
    doc_id, sheet_name = _get_document_meta(data)
    currency = str(data.get("currency") or "unknown")
    keyword = str(arguments.get("keyword") or "").strip().casefold()
    month = str(arguments.get("month") or "").strip()
    transaction_date = arguments.get("date")
    direction = str(arguments.get("direction") or "").strip().casefold()
    category_filter = str(arguments.get("category") or "").strip().casefold()
    min_amt = (
        Decimal(str(arguments["min_amount"]))
        if arguments.get("min_amount") is not None
        else None
    )
    max_amt = (
        Decimal(str(arguments["max_amount"]))
        if arguments.get("max_amount") is not None
        else None
    )

    classify_fn = (
        getattr(spending_category_analyzer, "_classify_description", None)
        if spending_category_analyzer is not None
        else None
    )
    norm_fn = (
        getattr(duplicate_detector, "_normalize_description", None)
        if duplicate_detector is not None
        else None
    )

    matches: list[dict[str, Any]] = []
    total = Decimal("0")
    source_rows: list[int] = []
    field_paths: list[str] = []

    for idx, tx in enumerate(data.get("transactions") or []):
        if not isinstance(tx, dict):
            continue
        tx_date = str(tx.get("date") or "")
        if (month and not tx_date.startswith(month)) or (
            transaction_date and transaction_date != tx_date
        ):
            continue
        desc = str(tx.get("description") or "")
        if keyword and keyword not in desc.casefold():
            continue

        credit = Decimal(str(tx.get("credit") or 0))
        debit = Decimal(str(tx.get("debit") or 0))
        tx_dir = "credit" if credit > 0 else "debit"
        amt = credit if credit > 0 else debit
        if direction and tx_dir != direction:
            continue
        if min_amt is not None and (
            amt < min_amt or (arguments.get("min_exclusive") and amt == min_amt)
        ):
            continue
        if max_amt is not None and (
            amt > max_amt or (arguments.get("max_exclusive") and amt == max_amt)
        ):
            continue

        tx_cat: str | None = None
        if tx_dir == "debit" and classify_fn is not None and norm_fn is not None:
            tx_cat = classify_fn(norm_fn(desc))
        if category_filter and (tx_cat or "").casefold() != category_filter:
            continue

        total += amt
        sr = tx.get("source_row")
        if isinstance(sr, int) and sr > 0:
            source_rows.append(sr)
        field_paths.append(f"transactions[{idx}].{tx_dir}")
        matches.append(
            {
                "date": tx_date,
                "description": desc,
                "direction": tx_dir,
                "amount": str(amt),
                "category": tx_cat,
                "source_row": sr,
            }
        )

    return ToolResult(
        name=name,
        value=total,
        unit=currency,
        calculation_id="bank.query_transactions.v1",
        status="available",
        source_refs=[
            SourceRef(
                document_id=doc_id,
                sheet_name=sheet_name,
                source_rows=sorted(set(source_rows)),
                field_paths=field_paths,
            )
        ],
        report={
            "match_count": len(matches),
            "total_amount": str(total),
            "transactions": matches[:25],
        },
    )


def _execute_compare_months(
    name: str,
    arguments: dict[str, Any],
    data: dict[str, Any],
    *,
    report: dict[str, Any] | None = None,
) -> ToolResult:
    if bank_kpis is None or not hasattr(bank_kpis, "calculate_monthly_cash_flow"):
        raise ToolExecutionError("Monthly cash flow module is not available.")
    month_a = str(arguments.get("month_a") or "").strip()
    month_b = str(arguments.get("month_b") or "").strip()
    supplied_report = report is not None
    if report is None:
        report = bank_kpis.calculate_monthly_cash_flow(data)
    if report.get("status") != "available":
        return _report_dict_to_tool_result(name, report)

    by_month = {m["month"]: m for m in (report.get("months") or [])}
    if month_a not in by_month or month_b not in by_month:
        return ToolResult(
            name=name,
            value=None,
            unit=str(report.get("currency") or "unknown"),
            calculation_id="bank.compare_months.v1",
            status="unavailable",
            reason=(
                "The requested months are not both present in the statement."
                if supplied_report
                else f"Requested months ({month_a}, {month_b}) not found in statement."
            ),
        )

    a, b = by_month[month_a], by_month[month_b]
    credit_diff = Decimal(str(b["total_credit"])) - Decimal(str(a["total_credit"]))
    debit_diff = Decimal(str(b["total_debit"])) - Decimal(str(a["total_debit"]))
    net_diff = Decimal(str(b["net_cash_flow"])) - Decimal(str(a["net_cash_flow"]))
    merged_rows = sorted(
        {
            r
            for m in (a, b)
            for ref in (m.get("source_refs") or [])
            for r in (ref.get("source_rows") or [])
        }
    )
    doc_id, sheet_name = _get_document_meta(data)
    return ToolResult(
        name=name,
        value=net_diff,
        unit=str(report.get("currency") or "unknown"),
        calculation_id="bank.compare_months.v1",
        status="available",
        source_refs=[
            SourceRef(
                document_id=doc_id,
                sheet_name=sheet_name,
                source_rows=merged_rows,
                field_paths=[],
            )
        ],
        report={
            "month_a": {
                "month": month_a,
                "total_credit": str(a["total_credit"]),
                "total_debit": str(a["total_debit"]),
                "net_cash_flow": str(a["net_cash_flow"]),
            },
            "month_b": {
                "month": month_b,
                "total_credit": str(b["total_credit"]),
                "total_debit": str(b["total_debit"]),
                "net_cash_flow": str(b["net_cash_flow"]),
            },
            "credit_difference": str(credit_diff),
            "debit_difference": str(debit_diff),
            "net_cash_flow_difference": str(net_diff),
        },
    )


def _execute_simulate_scenario(
    name: str,
    arguments: dict[str, Any],
    data: dict[str, Any],
) -> ToolResult:
    doc_id, sheet_name = _get_document_meta(data)
    currency = str(data.get("currency") or "unknown")
    cancel_kw = str(arguments.get("cancel_keyword") or "").strip().casefold()
    reduce_cat = str(arguments.get("reduce_category") or "").strip().casefold()
    reduce_pct_raw = arguments.get("reduce_percent")
    reduce_pct = (
        Decimal(str(reduce_pct_raw)) if reduce_pct_raw is not None else Decimal("0")
    )
    if reduce_pct < 0 or reduce_pct > 100:
        raise ToolExecutionError("reduce_percent must be between 0 and 100.")

    total_credit = Decimal("0")
    total_debit = Decimal("0")
    savings = Decimal("0")
    source_rows: list[int] = []

    classify_fn = (
        getattr(spending_category_analyzer, "_classify_description", None)
        if spending_category_analyzer is not None
        else None
    )
    norm_fn = (
        getattr(duplicate_detector, "_normalize_description", None)
        if duplicate_detector is not None
        else None
    )

    for tx in data.get("transactions") or []:
        if not isinstance(tx, dict):
            continue
        cr = Decimal(str(tx.get("credit") or 0))
        dr = Decimal(str(tx.get("debit") or 0))
        total_credit += cr
        total_debit += dr
        if dr <= 0:
            continue
        desc = str(tx.get("description") or "")
        matched = False
        if cancel_kw and cancel_kw in desc.casefold():
            savings += dr
            matched = True
        elif reduce_cat and reduce_pct > 0 and classify_fn and norm_fn:
            if classify_fn(norm_fn(desc)).casefold() == reduce_cat:
                savings += (dr * reduce_pct / Decimal("100")).quantize(Decimal("0.01"))
                matched = True
        if matched and isinstance(tx.get("source_row"), int) and tx["source_row"] > 0:
            source_rows.append(tx["source_row"])

    current_net = total_credit - total_debit
    projected_debit = total_debit - savings
    projected_net = total_credit - projected_debit

    return ToolResult(
        name=name,
        value=savings,
        unit=currency,
        calculation_id="bank.simulate_scenario.v1",
        status="available",
        source_refs=[
            SourceRef(
                document_id=doc_id,
                sheet_name=sheet_name,
                source_rows=sorted(set(source_rows)),
                field_paths=[],
            )
        ],
        report={
            "estimated_savings": str(savings),
            "current_total_debit": str(total_debit),
            "projected_total_debit": str(projected_debit),
            "current_net_cash_flow": str(current_net),
            "projected_net_cash_flow": str(projected_net),
            "reduce_percent": str(reduce_pct) if reduce_cat else None,
        },
    )


_AST_BIN_OPS = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
}
_AST_UNARY_OPS = {
    ast.UAdd: operator.pos,
    ast.USub: operator.neg,
}


def _eval_decimal_ast(node: ast.AST) -> Decimal:
    if isinstance(node, ast.Expression):
        return _eval_decimal_ast(node.body)
    if isinstance(node, ast.Constant):
        if isinstance(node.value, bool) or not isinstance(node.value, (int, float)):
            raise ToolExecutionError("Only numeric literals are allowed.")
        return Decimal(str(node.value))
    if isinstance(node, ast.UnaryOp) and type(node.op) in _AST_UNARY_OPS:
        return _AST_UNARY_OPS[type(node.op)](_eval_decimal_ast(node.operand))
    if isinstance(node, ast.BinOp) and type(node.op) in _AST_BIN_OPS:
        left = _eval_decimal_ast(node.left)
        right = _eval_decimal_ast(node.right)
        if isinstance(node.op, ast.Div) and right == 0:
            raise ToolExecutionError("Division by zero is not allowed.")
        return _AST_BIN_OPS[type(node.op)](left, right)
    raise ToolExecutionError(f"Unsupported expression node: {type(node).__name__}.")


def _execute_financial_calculator(
    arguments: dict[str, Any],
    data: dict[str, Any],
) -> ToolResult:
    expr = str(arguments.get("expression") or "").strip()
    if not expr or len(expr) > 200:
        raise ToolExecutionError("Expression must be 1 to 200 characters.")
    try:
        tree = ast.parse(expr, mode="eval")
        raw_val = _eval_decimal_ast(tree)
    except ToolExecutionError:
        raise
    except (SyntaxError, InvalidOperation, ZeroDivisionError) as exc:
        raise ToolExecutionError(f"Invalid arithmetic expression: {exc}") from exc

    rounded = raw_val.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    unit = str(arguments.get("unit") or data.get("currency") or "unknown").strip()
    label = str(arguments.get("label") or "derived_calculation").strip()
    return ToolResult(
        name="financial_calculator",
        value=rounded,
        unit=unit,
        calculation_id="ai.financial_calculator.v1",
        status="available",
        report={"label": label, "expression": expr, "result": str(rounded)},
    )


def _format_month_label(value: Any) -> str:
    text = str(value or "").strip()
    match = re.fullmatch(r"(\d{4})-(\d{2})(?:-(\d{2}))?", text)
    if match:
        month_num = int(match.group(2))
        if 1 <= month_num <= 12:
            return calendar.month_name[month_num]
    return text


def _strip_refs_for_audit(report: dict[str, Any] | None) -> dict[str, Any]:
    if not isinstance(report, dict):
        return {}
    return {k: v for k, v in report.items() if k != "source_refs"}


def _execute_workspace_full_audit(data: dict[str, Any]) -> ToolResult:
    doc_id, sheet_name = _get_document_meta(data)
    currency = str(data.get("currency") or "unknown")

    if "transactions" in data:
        credit = execute_tool("bank_total_credit", {}, data)
        debit = execute_tool("bank_total_debit", {}, data)
        net = execute_tool("bank_net_cash_flow", {}, data)
        closing = execute_tool("bank_closing_balance", {}, data)
        monthly = execute_tool("bank_monthly_cash_flow", {}, data)
        dups = execute_tool("bank_duplicate_transactions", {}, data)
        rec = execute_tool("bank_recurring_transactions", {}, data)
        cats = execute_tool("bank_spending_categories", {}, data)
        unusual = execute_tool("bank_unusual_transactions", {}, data)
        proj = execute_tool("bank_projections", {"months": 3}, data)

        savings_rate: str | None = None
        if (
            credit.status == "available"
            and net.status == "available"
            and isinstance(credit.value, Decimal)
            and credit.value > 0
            and isinstance(net.value, Decimal)
        ):
            savings_rate = str(
                (net.value / credit.value * Decimal("100")).quantize(
                    Decimal("0.01"), rounding=ROUND_HALF_UP
                )
            )

        non_zero_cats = [
            {
                "category": c.get("category"),
                "amount": str(c.get("amount")),
                "percentage": str(c.get("percentage")),
                "transaction_count": c.get("transaction_count"),
            }
            for c in ((cats.report or {}).get("categories") or [])
            if Decimal(str(c.get("amount") or 0)) > 0
        ]

        avg_exp_raw = (
            (monthly.report or {}).get("average_monthly_expenses") or {}
        ).get("value")
        avg_exp_str = (
            str(
                Decimal(str(avg_exp_raw)).quantize(
                    Decimal("0.01"), rounding=ROUND_HALF_UP
                )
            )
            if avg_exp_raw is not None
            else None
        )
        debit_stats = ((unusual.report or {}).get("statistical_summary") or {}).get(
            "debit"
        ) or {}
        upper_fence_val = debit_stats.get("upper_fence")

        all_rows = sorted(
            {
                r
                for tr in (credit, debit, closing, dups, rec, cats, unusual)
                for ref in tr.source_refs
                for r in ref.source_rows
            }
        )
        return ToolResult(
            name="workspace_full_audit",
            value=net.value,
            unit=currency,
            calculation_id="ai.workspace_full_audit.v1",
            status="available",
            source_refs=[
                SourceRef(
                    document_id=doc_id,
                    sheet_name=sheet_name,
                    source_rows=all_rows,
                    field_paths=[],
                )
            ],
            report={
                "kpis": {
                    "total_credit": str(credit.value),
                    "total_debit": str(debit.value),
                    "net_cash_flow": str(net.value),
                    "closing_balance": str(closing.value),
                    "savings_rate_percent": savings_rate,
                },
                "monthly_cash_flow": {
                    "months": [
                        {
                            "month": _format_month_label(m.get("month")),
                            "credit": str(m.get("total_credit")),
                            "debit": str(m.get("total_debit")),
                            "net": str(m.get("net_cash_flow")),
                        }
                        for m in ((monthly.report or {}).get("months") or [])
                    ],
                    "average_monthly_expenses": avg_exp_str,
                },
                "spending_categories": non_zero_cats,
                "duplicates_count": (dups.report or {}).get(
                    "duplicate_groups_count", 0
                ),
                "duplicate_groups": [
                    {
                        "group_id": g.get("group_id"),
                        "period": _format_month_label(g.get("date")),
                        "direction": g.get("direction"),
                        "amount": str(g.get("amount")),
                    }
                    for g in ((dups.report or {}).get("duplicate_groups") or [])[:10]
                ],
                "recurring_streams_count": (rec.report or {}).get(
                    "recurring_streams_count", 0
                ),
                "recurring_streams": [
                    {
                        "description": s.get("description"),
                        "cadence": s.get("cadence"),
                        "average_amount": str(s.get("average_amount")),
                        "total_amount": str(s.get("total_amount")),
                        "occurrence_count": s.get("occurrence_count"),
                    }
                    for s in sorted(
                        (rec.report or {}).get("recurring_streams") or [],
                        key=lambda x: Decimal(str(x.get("total_amount", "0"))),
                        reverse=True,
                    )[:10]
                ],
                "unusual_count": (unusual.report or {}).get(
                    "unusual_transactions_count", 0
                ),
                "unusual_debit_upper_fence": (
                    str(upper_fence_val) if upper_fence_val is not None else None
                ),
                "unusual_spike_threshold_percent": "30.0",
                "unusual_transactions": [
                    {
                        "description": u.get("description"),
                        "amount": str(u.get("amount")),
                        "reasons": u.get("reasons"),
                    }
                    for u in sorted(
                        (unusual.report or {}).get("unusual_transactions") or [],
                        key=lambda x: Decimal(str(x.get("amount", "0"))),
                        reverse=True,
                    )[:10]
                ],
                "projections": (
                    {
                        "status": proj.status,
                        "projected_balances": [
                            {
                                "month": _format_month_label(p.get("month")),
                                "expected_balance": str(p.get("expected_balance")),
                            }
                            for p in (
                                (proj.report or {}).get("projected_balances") or []
                            )
                        ],
                        "cash_runway": (proj.report or {}).get("cash_runway"),
                    }
                    if proj.status == "available"
                    else {"status": "unavailable", "reason": proj.reason}
                ),
            },
        )

    if "assets" in data:
        wc = execute_tool("balance_sheet_working_capital", {}, data)
        cr = execute_tool("balance_sheet_current_ratio", {}, data)
        rec = execute_tool("balance_sheet_verify_reconciliation", {}, data)
        all_rows = sorted(
            {
                r
                for tr in (wc, cr, rec)
                for ref in tr.source_refs
                for r in ref.source_rows
            }
        )
        return ToolResult(
            name="workspace_full_audit",
            value=wc.value,
            unit=currency,
            calculation_id="ai.workspace_full_audit.v1",
            status="available",
            source_refs=[
                SourceRef(
                    document_id=doc_id,
                    sheet_name=sheet_name,
                    source_rows=all_rows,
                    field_paths=[],
                )
            ],
            report={
                "working_capital": str(wc.value),
                "current_ratio": str(cr.value),
                "balance_difference": str(rec.value),
                "reconciled": rec.value == Decimal("0"),
            },
        )

    raise ToolExecutionError("Unsupported workspace data format for full audit.")


def _execute_balance_sheet_tool(
    name: str,
    _arguments: dict[str, Any],
    data: dict[str, Any],
) -> ToolResult:
    # 1. Route to Aarushi's Balance Sheet Analytics module if available
    if balance_sheet_kpis is not None:
        if name == "balance_sheet_working_capital" and hasattr(
            balance_sheet_kpis, "calculate_working_capital"
        ):
            return _metric_dict_to_tool_result(
                name, balance_sheet_kpis.calculate_working_capital(data)
            )
        if name == "balance_sheet_current_ratio" and hasattr(
            balance_sheet_kpis, "calculate_current_ratio"
        ):
            return _metric_dict_to_tool_result(
                name, balance_sheet_kpis.calculate_current_ratio(data)
            )
        if name == "balance_sheet_verify_reconciliation":
            fn = getattr(
                balance_sheet_kpis,
                "calculate_balance_difference",
                getattr(
                    balance_sheet_kpis,
                    "verify_balance_sheet_reconciliation",
                    None,
                ),
            )
            if fn is not None:
                return _metric_dict_to_tool_result(name, fn(data))

    # 2. Internal fallback arithmetic
    doc_id, sheet_name = _get_document_meta(data)
    currency = data.get("currency")
    if not currency:
        return ToolResult(
            name=name,
            value=None,
            unit="unknown",
            calculation_id=f"balance_sheet.{name}.v1",
            status="unavailable",
            reason="Missing currency in balance sheet data.",
        )

    scale_raw = data.get("unit_scale")
    if scale_raw is None:
        return ToolResult(
            name=name,
            value=None,
            unit=currency,
            calculation_id=f"balance_sheet.{name}.v1",
            status="unavailable",
            reason="Missing unit_scale in balance sheet data.",
        )
    scale = Decimal(str(scale_raw))

    assets = data.get("assets", {})
    liabilities = data.get("liabilities", {})
    equity = data.get("equity", {})

    curr_assets = sum(
        Decimal(str(item.get("value", 0))) for item in assets.get("current", [])
    )
    curr_liab = sum(
        Decimal(str(item.get("value", 0))) for item in liabilities.get("current", [])
    )

    if name == "balance_sheet_working_capital":
        working_capital = (curr_assets - curr_liab) * scale
        bs_rows = [
            item.get("source_row", 0)
            for item in assets.get("current", []) + liabilities.get("current", [])
            if item.get("source_row", 0) > 0
        ]
        return ToolResult(
            name=name,
            value=working_capital,
            unit=currency,
            calculation_id="balance_sheet.working_capital.v1",
            source_refs=[
                SourceRef(
                    document_id=doc_id,
                    sheet_name=sheet_name,
                    source_rows=bs_rows,
                    field_paths=["assets.current", "liabilities.current"],
                )
            ],
        )

    if name == "balance_sheet_current_ratio":
        if curr_liab == 0:
            return ToolResult(
                name=name,
                value=None,
                unit="ratio",
                calculation_id="balance_sheet.current_ratio.v1",
                status="unavailable",
                reason="Current liabilities are zero; cannot divide by zero.",
            )

        ratio = round(curr_assets / curr_liab, 2)
        cr_rows = [
            item.get("source_row", 0)
            for item in assets.get("current", []) + liabilities.get("current", [])
            if item.get("source_row", 0) > 0
        ]
        return ToolResult(
            name=name,
            value=ratio,
            unit="ratio",
            calculation_id="balance_sheet.current_ratio.v1",
            source_refs=[
                SourceRef(
                    document_id=doc_id,
                    sheet_name=sheet_name,
                    source_rows=cr_rows,
                    field_paths=["assets.current", "liabilities.current"],
                )
            ],
        )

    if name == "balance_sheet_verify_reconciliation":
        if "total" not in assets or "total" not in liabilities or "total" not in equity:
            return ToolResult(
                name=name,
                value=None,
                unit=currency,
                calculation_id="balance_sheet.balance_difference.v1",
                status="unavailable",
                reason="Missing total assets, liabilities, or equity for reconciliation check.",
            )

        total_assets = Decimal(str(assets.get("total", 0)))
        total_liab = Decimal(str(liabilities.get("total", 0)))
        total_eq = Decimal(str(equity.get("total", 0)))
        diff = total_assets - (total_liab + total_eq)

        recon_rows = [
            r
            for r in [
                data.get("source_locations", {})
                .get("assets.total", {})
                .get("source_row", 0),
                data.get("source_locations", {})
                .get("liabilities.total", {})
                .get("source_row", 0),
                data.get("source_locations", {})
                .get("equity.total", {})
                .get("source_row", 0),
            ]
            if r > 0
        ]

        return ToolResult(
            name=name,
            value=diff * scale,
            unit=currency,
            calculation_id="balance_sheet.balance_difference.v1",
            status="available" if diff == 0 else "unavailable",
            reason=None
            if diff == 0
            else "Balance sheet does not reconcile: Assets != Liabilities + Equity.",
            source_refs=[
                SourceRef(
                    document_id=doc_id,
                    sheet_name=sheet_name,
                    source_rows=recon_rows,
                    field_paths=["assets.total", "liabilities.total", "equity.total"],
                )
            ],
        )

    raise ToolExecutionError(f"Unknown balance sheet tool: '{name}'.")
