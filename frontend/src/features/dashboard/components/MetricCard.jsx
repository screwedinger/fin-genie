import {
  useAmountDisplay,
  HIDDEN_AMOUNT,
} from "../../../hooks/useAmountDisplay.js";
import React, { useState } from "react";

const METRIC_LABELS = {
  total_credit: {
    label: "Total Inflow / Credits",
    description: "Total deposits recorded in statement",
  },
  total_debit: {
    label: "Total Outflow / Debits",
    description: "Total withdrawals and expenses",
  },
  net_cash_flow: {
    label: "Net Cash Flow",
    description: "Net surplus or deficit (Credits - Debits)",
  },
  working_capital: {
    label: "Working Capital",
    description: "Current Assets minus Current Liabilities",
  },
  current_ratio: {
    label: "Current Ratio (Liquidity)",
    description: "Current Assets divided by Current Liabilities",
  },
  balance_difference: {
    label: "Balance Difference",
    description: "Assets minus (Liabilities + Equity)",
  },
};

/**
 * Renders an individual KPI card from the backend analysis contract.
 * Preserves raw base currency, zero values, negative amounts, and document evidence.
 */
export function MetricCard({
  metric,
  currency = null,
  onInspectEvidence,
  lead = false,
}) {
  const { privacy, currency: showCurrency } = useAmountDisplay();
  const [showEvidence, setShowEvidence] = useState(false);

  if (!metric) return null;

  const {
    key,
    value,
    unit = null,
    status = "available",
    reason = null,
    calculation_id = null,
    source_refs = [],
  } = metric;

  const meta = METRIC_LABELS[key] || {
    label: key ? key.replace(/_/g, " ").toUpperCase() : "UNKNOWN METRIC",
    description: null,
  };

  const isAvailable =
    status === "available" &&
    value !== null &&
    value !== undefined &&
    value !== "";

  let displayValue;
  if (!isAvailable) {
    displayValue = "—";
  } else if (privacy) {
    displayValue = HIDDEN_AMOUNT;
  } else if (unit === "ratio") {
    displayValue = Number(value).toFixed(2);
  } else {
    // Preserve confirmed currency or null without defaulting to INR
    const effectiveCurrency = unit || currency || null;
    displayValue = showCurrency(value, effectiveCurrency);
  }

  const isNegative = isAvailable && unit !== "ratio" && Number(value) < 0;

  return (
    <div
      className={`fg-kpi-card ${!isAvailable ? "unavailable" : ""}${lead ? " fg-kpi-lead" : ""}`}
      data-metric-key={key}
    >
      <div className="fg-kpi-card-header">
        <span className="fg-kpi-card-label">{meta.label}</span>
      </div>

      <div className="fg-kpi-card-body">
        <div
          className={`fg-kpi-card-value ${isNegative ? "negative" : isAvailable && lead ? "positive" : ""}`}
        >
          {displayValue}
        </div>

        {!privacy && !isAvailable && reason && (
          <p className="fg-kpi-unavailable-reason" role="note">
            {reason}
          </p>
        )}

        {meta.description && isAvailable && (
          <p className="fg-kpi-card-desc">{meta.description}</p>
        )}
      </div>

      {!privacy && (calculation_id || source_refs?.length > 0) && (
        <div className="fg-kpi-card-footer">
          {calculation_id && (
            <span
              className="fg-kpi-calc-id"
              title={`Engine calculation ID: ${calculation_id}`}
            >
              {calculation_id}
            </span>
          )}

          {source_refs && source_refs.length > 0 && (
            <button
              type="button"
              className="fg-kpi-evidence-btn"
              onClick={() => {
                setShowEvidence(!showEvidence);
                if (onInspectEvidence) onInspectEvidence(metric);
              }}
              aria-expanded={showEvidence}
            >
              {showEvidence
                ? "Hide Source"
                : `Evidence (${source_refs.length})`}
            </button>
          )}
        </div>
      )}

      {!privacy && showEvidence && source_refs && source_refs.length > 0 && (
        <div className="fg-kpi-evidence-drawer">
          <div className="fg-evidence-title">Source Rows & Fields:</div>
          <ul className="fg-evidence-list">
            {source_refs.map((ref, idx) => (
              <li key={idx}>
                {ref.document_id && (
                  <span>
                    Doc: <strong>{ref.document_id}</strong> •{" "}
                  </span>
                )}
                {ref.sheet_name && (
                  <span>
                    Sheet: <strong>{ref.sheet_name}</strong> •{" "}
                  </span>
                )}
                {ref.source_rows && ref.source_rows.length > 0 && (
                  <span>
                    Row(s): <strong>{ref.source_rows.join(", ")}</strong>
                  </span>
                )}
                {ref.field_paths && ref.field_paths.length > 0 && (
                  <div className="fg-evidence-fields">
                    Fields: {ref.field_paths.join(", ")}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export default MetricCard;
