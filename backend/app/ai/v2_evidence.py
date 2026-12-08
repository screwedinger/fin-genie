"""Request-scoped V2 calculations and reuse of the existing claim verifiers."""

import asyncio
import json
from dataclasses import asdict
from datetime import date
from decimal import localcontext
from threading import Event
from time import monotonic

from app.ai.analysis_evidence import (
    DUPLICATES,
    MONTHLY,
    RECURRING,
    SPENDING,
    UNUSUAL,
    build_analysis_evidence,
)
from app.ai.chatbot import AIValidationError, _resolve_document_scope
from app.ai.claim_guard import (
    LABELS,
    evidence_from_tool_results,
    verify_claims_response,
)
from app.ai.number_guard import verify_tool_results_text
from app.ai.scenario_v2 import simulate
from app.ai.tools import (
    ToolResult,
    _execute_compare_months,
    _metric_dict_to_tool_result,
    _report_dict_to_tool_result,
    execute_tool,
)
from app.analysis.dashboard_metrics import _precision
from app.analysis.duplicate_detector import detect_duplicate_transactions
from app.analysis.projections import ProjectionUnavailable, build_bank_projections
from app.analysis.recurring_detector import detect_recurring_transactions

METRIC_KEYS = {
    "bank_total_credit": "total_credit",
    "bank_total_debit": "total_debit",
    "bank_net_cash_flow": "net_cash_flow",
    "bank_closing_balance": "closing_balance",
    "balance_sheet_working_capital": "working_capital",
    "balance_sheet_current_ratio": "current_ratio",
    "balance_sheet_verify_reconciliation": "balance_difference",
}

REPORT_FIELDS = {
    "bank_spending_categories": ("categories",),
    "bank_monthly_cash_flow": ("months",),
    "bank_compare_months": (
        "month_a",
        "month_b",
        "credit_difference",
        "debit_difference",
        "net_cash_flow_difference",
    ),
    "bank_query_transactions": ("match_count", "total_amount", "transactions"),
    "bank_recurring_transactions": ("recurring_streams",),
    "bank_duplicate_transactions": ("duplicate_groups",),
    "bank_unusual_transactions": ("unusual_transactions", "statistical_summary"),
    "bank_projections": ("points", "runway"),
    "bank_simulate_scenario": (
        "scope",
        "target_spend",
        "debit_tool",
        "net_tool",
        "estimated_savings",
        "projected_total_debit",
        "projected_net_cash_flow",
    ),
}


class V2Tools:
    def __init__(self, data):
        self.data = data
        self.metrics = {m.key: m for m in data.get("_v2_metrics", ())}
        self.results = {}
        self.cancelled = Event()
        self.precision = _precision(
            [
                tx[key]
                for tx in data.get("transactions", [])
                for key in ("credit", "debit")
                if tx.get(key) is not None
            ]
        )

    async def run_async(self, operation, *args):
        try:
            return await asyncio.to_thread(self._evaluate, operation, *args)
        except asyncio.CancelledError:
            self.cancelled.set()
            raise

    def _evaluate(self, operation, *args):
        with localcontext() as ctx:
            ctx.prec = max(ctx.prec, self.precision)
            return operation(*args)

    def __call__(self, name, args=None):
        if self.cancelled.is_set():
            raise TimeoutError("Analysis was cancelled.")
        return self._cached_result(name, args)

    def _cached_result(self, name, args=None):
        args = args or {}
        key = (name, json.dumps(args, sort_keys=True))
        if key not in self.results:
            metric = self.metrics.get(METRIC_KEYS.get(name))
            if metric is not None:
                result = _metric_dict_to_tool_result(
                    name, metric.model_dump(mode="python")
                )
            elif name == "bank_simulate_scenario" and "transactions" in self.data:
                result = simulate(self.data, args, self)
            elif name == "bank_compare_months" and "transactions" in self.data:
                result = _execute_compare_months(
                    name, args, self.data, report=self("bank_monthly_cash_flow").report
                )
            elif name == "bank_projections" and "transactions" in self.data:
                months = args.get("months", 3)
                if type(months) is not int or not 1 <= months <= 6:
                    raise ValueError(
                        "Projection horizon must be from one to six months."
                    )
                try:
                    report = build_bank_projections(self.data, months=months)
                except ProjectionUnavailable as exc:
                    result = ToolResult(
                        name,
                        None,
                        self.data["currency"],
                        "bank.balance_projection.v1",
                        status="unavailable",
                        reason=str(exc),
                    )
                else:
                    result = _report_dict_to_tool_result(name, report)
            elif (
                name in {"bank_recurring_transactions", "bank_duplicate_transactions"}
                and "transactions" in self.data
            ):
                detector = (
                    detect_recurring_transactions
                    if name == "bank_recurring_transactions"
                    else detect_duplicate_transactions
                )
                deadline = monotonic() + 3

                def checkpoint():
                    if self.cancelled.is_set() or monotonic() >= deadline:
                        raise TimeoutError

                try:
                    result = _report_dict_to_tool_result(
                        name, detector(self.data, checkpoint=checkpoint)
                    )
                except TimeoutError:
                    calculation = name.removeprefix("bank_")
                    result = ToolResult(
                        name,
                        None,
                        self.data["currency"],
                        f"bank.{calculation}.v1",
                        status="unavailable",
                        reason="The pattern analysis exceeded its processing budget.",
                    )
            else:
                result = execute_tool(name, args, self.data)
            self.results[key] = result
        return self.results[key]


def scoped_claims(results, data):
    document, start, end = _resolve_document_scope(data, strict=True)
    if not (document and start and end):
        return ()
    return evidence_from_tool_results(
        [t for t in results if t.name in LABELS and t.status == "available"],
        document_id=document,
        period_start=start,
        period_end=end,
    )


def validate_chat_tool_scope(results, data):
    document, start, end = _resolve_document_scope(data, strict=True)
    for result in results:
        if any(str(ref.document_id) != document for ref in result.source_refs):
            raise AIValidationError("Tool evidence refers to another document.")
        if result.status != "available":
            continue
        try:
            valid_period = bool(document and start and end) and (
                date.fromisoformat(start) <= date.fromisoformat(end)
            )
        except ValueError:
            valid_period = False
        if not valid_period or not result.source_refs:
            raise AIValidationError(
                "The result is missing document or period evidence."
            )
        if result.name in LABELS:
            verified_kpi_text(scoped_claims([result], data))
            continue
        if (
            not result.report
            or not set(REPORT_FIELDS[result.name]) <= result.report.keys()
        ):
            raise AIValidationError("An available tool returned an incomplete report.")
        if result.calculation_id in {DUPLICATES, MONTHLY, RECURRING, SPENDING, UNUSUAL}:
            if result.report.get("calculation_id") != result.calculation_id:
                raise AIValidationError("Report evidence uses a different calculation.")
            verified_report_text(result, data)


def claims_payload(evidence):
    return {
        "claims": [
            {
                key: (format(value, "f") if key == "value" else value)
                for key, value in asdict(item).items()
                if key != "status"
            }
            for item in evidence
        ]
    }


def verified_kpi_text(evidence, response=None):
    if not evidence:
        return ""
    content = (
        json.dumps(claims_payload(evidence))
        if response is None
        else (response.content or "")
    )
    result = verify_claims_response(
        content,
        evidence,
        require_all=response is None,
        finish_reason="stop"
        if response is None
        else getattr(response, "finish_reason", ""),
        has_tool_calls=response is not None and bool(response.tool_calls),
    )
    if not result.valid:
        raise AIValidationError("A claim did not match verified workspace evidence.")
    return result.text


def verified_report_text(tool, data, limit=3):
    document, start, end = _resolve_document_scope(data, strict=True)
    if not (document and start and end and tool.report and tool.status == "available"):
        return ""
    if (
        tool.calculation_id not in {DUPLICATES, MONTHLY, RECURRING, SPENDING, UNUSUAL}
        or tool.report.get("calculation_id") != tool.calculation_id
    ):
        return ""
    evidence = build_analysis_evidence(
        tool.report,
        document_id=document,
        period_start=start,
        period_end=end,
    )
    lines = "\n".join(fact.line for fact in evidence.facts[:limit])
    if (
        lines
        and not verify_tool_results_text(lines, (), analysis_evidence=evidence).valid
    ):
        raise AIValidationError("Analysis text did not match scoped evidence.")
    return lines
