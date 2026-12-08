import { usePreferences } from "../../hooks/usePreferences.js";
import React from "react";
import ReliabilityBanner from "./components/ReliabilityBanner.jsx";
import EvidenceFocusBanner from "./components/EvidenceFocusBanner.jsx";
import FinancialSummaryMount from "./components/FinancialSummaryMount.jsx";
import BankDashboardView from "./components/BankDashboardView.jsx";
import BalanceSheetDashboardView from "./components/BalanceSheetDashboardView.jsx";
import {
  DashboardLoadingState,
  DashboardEmptyState,
  DashboardErrorState,
  DashboardDeletionPendingState,
} from "./components/DashboardStates.jsx";
import { formatCurrencyLabel } from "../../utils/formatters.js";
import { useDashboardAnalysis } from "./useDashboardAnalysis.js";
import "./DashboardPage.css";

/**
 * Person 3: DashboardPage
 * Default export required by Person 1 router at /workspaces/:workspaceId/dashboard
 * Demo analysis is injected explicitly. Saved workspaces load their own analysis.
 */
export function DashboardPage({
  isDemoMode = false,
  workspaceId = null,
  analysis = null,
  analysisRequest = null,
  chartMotion,
  documentMetadata = null,
  transactions = [],
  total = 0,
  offset = 0,
  limit = 50,
  highlightSourceRow = null,
  highlightDocumentId = null,
  onClearEvidence,
  deletionPending = false,
  userId = null,
  financialEpoch = 0,
  SummaryComponent = null,
  summaryProps = null,
  loading = false,
  error = null,
  transactionLoading = false,
  transactionError = null,
  onNavigate = null,
  onRetry = null,
  onPageChange = null,
  onInspectEvidence = null,
  children = null,
}) {
  const privacy = Boolean(usePreferences()?.interface?.privacy);
  // Use custom hook if analysis is not explicitly injected as a prop
  const hookResult = useDashboardAnalysis(workspaceId, {
    userId,
    financialEpoch,
    skip:
      isDemoMode ||
      Boolean(analysis || analysisRequest) ||
      !workspaceId ||
      deletionPending,
  });

  const row = Number(highlightSourceRow);
  const activeSourceRow = Number.isSafeInteger(row) && row > 0 ? row : null;
  const activeDocId = highlightDocumentId;

  const activeLoading =
    loading ||
    (Boolean(workspaceId) &&
      !analysis &&
      (analysisRequest?.loading ?? hookResult.loading));
  const activeError =
    error ||
    (!analysis && (analysisRequest?.error?.message ?? hookResult.error));
  const handleRetryAction =
    error && onRetry ? onRetry : (analysisRequest?.retry ?? hookResult.reload);

  if (deletionPending) {
    return (
      <div className="fg-dashboard-page">
        <DashboardDeletionPendingState />
      </div>
    );
  }

  // 1. Loading State
  if (activeLoading) {
    return (
      <div className="fg-dashboard-page" aria-busy="true">
        <DashboardLoadingState />
      </div>
    );
  }

  // 2. Error State
  if (activeError) {
    return (
      <div className="fg-dashboard-page">
        <DashboardErrorState
          error={
            privacy
              ? "Could not load the selected financial analysis."
              : activeError
          }
          onRetry={handleRetryAction}
          onNavigateUpload={onNavigate ? () => onNavigate("upload") : null}
        />
      </div>
    );
  }

  // Determine active analysis: injected analysis or fetched analysis (NO automatic fixture fallback)
  const activeAnalysis =
    analysis || analysisRequest?.data?.analysis || hookResult.analysis;

  // 4. Empty State: No workspace selected, or no analysis and no document metadata
  if ((!isDemoMode && !workspaceId) || (!activeAnalysis && !documentMetadata)) {
    return (
      <div className="fg-dashboard-page">
        <DashboardEmptyState
          onNavigateUpload={onNavigate ? () => onNavigate("upload") : null}
        />
      </div>
    );
  }

  const docType =
    activeAnalysis?.document_type ||
    documentMetadata?.document_type ||
    "bank_statement";
  // Propagate null/unknown currency without defaulting to INR
  const currency =
    activeAnalysis?.currency || documentMetadata?.currency || null;
  const filename =
    documentMetadata?.original_filename || documentMetadata?.filename || null;
  const reliability =
    activeAnalysis?.reliability ||
    (activeAnalysis ? "unreliable" : "insufficient_data");
  const warnings = privacy ? [] : activeAnalysis?.warnings || [];
  const metrics = activeAnalysis?.metrics || [];

  const isBalanceSheet = docType === "balance_sheet";

  // Strict evidence matching: requires both matching source_row AND matching document_id
  const isRowLoaded =
    activeSourceRow !== null &&
    transactions.some((tx) => {
      const rowMatches = Number(tx.source_row) === Number(activeSourceRow);
      const docMatches =
        !activeDocId || !tx.document_id || tx.document_id === activeDocId;
      return rowMatches && docMatches;
    });

  return (
    <div className="fg-dashboard-page">
      {/* Workspace / Document Header */}
      <header className="fg-dashboard-page-header">
        <div>
          <h1 className="fg-dashboard-page-title">
            {isBalanceSheet
              ? "Corporate Balance Sheet Dashboard"
              : "Financial Statement Dashboard"}
          </h1>
          <div className="fg-dashboard-page-meta">
            {isDemoMode && (
              <span className="fg-dashboard-demo">Demo · Sample data</span>
            )}
            {filename && (
              <span>
                Source: <strong>{privacy ? "Hidden" : filename}</strong>
              </span>
            )}
            <span>
              Currency: <strong>{formatCurrencyLabel(currency)}</strong>
            </span>
            <span
              className={`fg-doc-type-badge ${isBalanceSheet ? "balance" : ""}`}
            >
              {isBalanceSheet ? "Balance Sheet" : "Bank Statement"}
            </span>
          </div>
        </div>

        {onNavigate && (
          <button
            type="button"
            className="fg-state-btn secondary"
            onClick={() => onNavigate("upload")}
          >
            Upload Document ↑
          </button>
        )}
      </header>

      {/* Evidence Focus Banner when query ?sourceRow=... is present */}
      {!privacy && activeSourceRow !== null && (
        <EvidenceFocusBanner
          sourceRow={activeSourceRow}
          documentId={activeDocId}
          isRowLoaded={isRowLoaded}
          offset={offset}
          limit={limit}
          total={total}
          isBalanceSheet={isBalanceSheet}
          onClearFocus={onClearEvidence}
        />
      )}

      {/* Reliability & Verification Warnings Banner */}
      {!isDemoMode && (
        <ReliabilityBanner reliability={reliability} warnings={warnings} />
      )}

      {/* Variant View: Bank vs Balance Sheet */}
      {isBalanceSheet ? (
        <BalanceSheetDashboardView
          metrics={metrics}
          chartMotion={chartMotion}
          currency={currency}
          onInspectEvidence={onInspectEvidence}
        >
          {children}
        </BalanceSheetDashboardView>
      ) : (
        <BankDashboardView
          metrics={metrics}
          chartMotion={chartMotion}
          transactions={transactions}
          total={total}
          offset={offset}
          limit={limit}
          currency={currency}
          highlightSourceRow={activeSourceRow}
          highlightDocumentId={activeDocId}
          onPageChange={onPageChange}
          loading={transactionLoading}
          error={transactionError}
          onRetry={onRetry}
          onInspectEvidence={onInspectEvidence}
        >
          {children}
        </BankDashboardView>
      )}

      {/* AI Financial Executive Summary Panel (Person 4 Component Mount) */}
      <FinancialSummaryMount
        workspaceId={workspaceId}
        SummaryComponent={SummaryComponent}
        summaryProps={summaryProps}
        onNavigateChat={
          !summaryProps && onNavigate ? () => onNavigate("assistant") : null
        }
      />
    </div>
  );
}

export default DashboardPage;
