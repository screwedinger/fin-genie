import { useAmountDisplay } from "../../hooks/useAmountDisplay.js";
import React, { useState, useMemo } from "react";
import { formatDate, formatCurrencyLabel } from "../../utils/formatters.js";
import "./Transactions.css";

export function TransactionHistoryPage({
  transactions = [],
  total = 0,
  offset = 0,
  limit = 50,
  loading = false,
  error = null,
  documentMetadata = {},
  analysisKpis = null,
  onPageChange,
  onRetry,
  onSelectTransaction,
  onNavigateUpload,
}) {
  const {
    privacy,
    currency: showCurrency,
    balance: showBalance,
  } = useAmountDisplay();
  const [pageSearchTerm, setPageSearchTerm] = useState("");
  const [selectedType, setSelectedType] = useState("all");
  const [pageOrder, setPageOrder] = useState("source");
  const filename =
    documentMetadata?.original_filename || documentMetadata?.filename;
  const currency = documentMetadata?.currency ?? null;
  const status = documentMetadata?.status;

  const filteredPageTransactions = useMemo(() => {
    const query = privacy ? "" : pageSearchTerm.toLowerCase();
    const matches = transactions.filter(
      (transaction) =>
        (selectedType === "all" || transaction.type === selectedType) &&
        (!query ||
          (transaction.description || "").toLowerCase().includes(query)),
    );
    if (pageOrder !== "source") matches.sort((a,b) => {
      const order=String(a.date).localeCompare(String(b.date));
      return (pageOrder === "newest" ? -order : order) || a.source_row-b.source_row;
    });
    return matches;
  }, [transactions, pageSearchTerm, selectedType, privacy, pageOrder]);

  const currentPage = Math.floor(offset / limit) + 1;
  const totalPages = Math.max(1, Math.ceil(total / limit));

  return (
    <div className="fg-transactions-view">
      <header className="fg-ledger-header">
        <div>
          <h1>Transactions</h1>
          <div className="fg-ledger-meta">
            {filename && (
              <span>
                Document: <strong>{privacy ? "Hidden" : filename}</strong>
              </span>
            )}
            <span>
              Currency: <strong>{formatCurrencyLabel(currency)}</strong>
            </span>
            {status && (
              <span
                className={status === "parsed" ? "badge-credit" : "badge-debit"}
              >
                {status.toUpperCase()}
              </span>
            )}
          </div>
        </div>
        {onNavigateUpload && (
          <button
            type="button"
            className="fg-ledger-button"
            onClick={onNavigateUpload}
          >
            ← Upload Another Statement
          </button>
        )}
      </header>

      {/* Only explicit demo KPIs are shown. The current transaction page is partial. */}
      {analysisKpis && (
        <dl className="fg-ledger-kpis">
          <div className="fg-card fg-ledger-lead">
            <dt>Closing balance (demo)</dt>
            <dd>{showBalance(analysisKpis.closing_balance, currency)}</dd>
          </div>
          <div className="fg-card">
            <dt>Total inflows (demo)</dt>
            <dd className="fg-ledger-credit">
              {showCurrency(analysisKpis.total_inflow, currency)}
            </dd>
          </div>
          <div className="fg-card">
            <dt>Total outflows (demo)</dt>
            <dd className="fg-ledger-debit">
              {showCurrency(analysisKpis.total_outflow, currency)}
            </dd>
          </div>
        </dl>
      )}

      {loading && (
        <div className="fg-card fg-ledger-state" role="status">
          <span>Loading transactions from workspace…</span>
          <div className="fg-ledger-skeleton" aria-hidden="true">
            <span className="fg-skeleton" />
            <span className="fg-skeleton" />
            <span className="fg-skeleton" />
          </div>
        </div>
      )}

      {!loading && error && (
        <div className="fg-ledger-error" role="alert">
          <strong>Unable to load transactions</strong>
          <p>{privacy ? "Try loading the transactions again." : error}</p>
          {onRetry && (
            <button
              type="button"
              className="fg-ledger-button fg-ledger-retry"
              onClick={onRetry}
            >
              Retry
            </button>
          )}
        </div>
      )}

      {!loading && !error && (
        <>
          <div className="fg-ledger-filters">
            <div className="fg-ledger-search">
              <input
                value={privacy ? "" : pageSearchTerm}
                disabled={privacy}
                onChange={(event) => setPageSearchTerm(event.target.value)}
                aria-label="Search transactions on this page"
                placeholder="Search within this page…"
              />
              <small>
                {privacy
                  ? "Description search is hidden in Privacy mode."
                  : "Filters only the currently loaded page of records"}
              </small>
            </div>
            <select aria-label="Sort transactions on this page" value={pageOrder} onChange={e=>setPageOrder(e.target.value)}>
              <option value="source">Source order</option>
              <option value="newest">Newest first</option>
              <option value="oldest">Oldest first</option>
            </select>
            <select
              aria-label="Filter by movement type"
              value={selectedType}
              onChange={(event) => setSelectedType(event.target.value)}
            >
              <option value="all">All Movements</option>
              <option value="credit">Credits only</option>
              <option value="debit">Debits only</option>
            </select>
          </div>

          <div className="fg-card">
            {filteredPageTransactions.length === 0 ? (
              <div className="fg-ledger-state">
                <strong>No transactions to display.</strong>
                <p>
                  {transactions.length === 0
                    ? "This workspace has no transaction rows in this page."
                    : "No transactions match your page search."}
                </p>
              </div>
            ) : (
              <div
                className="fg-ledger-scroll"
                role="region"
                aria-label="Scrollable financial transactions"
                tabIndex={0}
              >
                <table className="fg-ledger-table">
                  <thead>
                    <tr>
                      <th scope="col">Date</th>
                      <th scope="col">Description</th>
                      <th scope="col">Debit</th>
                      <th scope="col">Credit</th>
                      <th scope="col">Balance</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredPageTransactions.map((tx) => (
                      <tr
                        key={tx.id}
                        onClick={
                          onSelectTransaction
                            ? () => onSelectTransaction(tx)
                            : undefined
                        }
                        className={
                          onSelectTransaction
                            ? "fg-ledger-selectable"
                            : undefined
                        }
                      >
                        <td>{formatDate(tx.date)}</td>
                        <td>
                          {onSelectTransaction ? (
                            <button
                              type="button"
                              className="fg-ledger-detail-button"
                            >
                              {privacy
                                ? `Transaction row ${tx.source_row}`
                                : tx.description || "View transaction"}
                            </button>
                          ) : (
                            <strong>
                              {privacy
                                ? `Transaction row ${tx.source_row}`
                                : tx.description}
                            </strong>
                          )}
                          <small>
                            Row #{tx.source_row}
                            {!privacy &&
                              tx.source_file &&
                              ` • ${tx.source_file}`}
                          </small>
                        </td>
                        <td className="fg-ledger-debit">
                          {tx.debit !== null && tx.debit > 0
                            ? showCurrency(tx.debit, tx.currency)
                            : "—"}
                        </td>
                        <td className="fg-ledger-credit">
                          {tx.credit !== null && tx.credit > 0
                            ? showCurrency(tx.credit, tx.currency)
                            : "—"}
                        </td>
                        <td className="fg-ledger-balance">
                          {showBalance(tx.balance, tx.currency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="fg-ledger-pagination">
              <span>
                Showing {transactions.length} record
                {transactions.length === 1 ? "" : "s"} (total: {total})
              </span>
              <div className="fg-ledger-pagination-controls">
                <button
                  className="fg-ledger-button"
                  type="button"
                  disabled={offset <= 0}
                  onClick={() => onPageChange?.(Math.max(0, offset - limit))}
                >
                  ← Previous
                </button>
                <span>
                  Page {currentPage} of {totalPages}
                </span>
                <button
                  className="fg-ledger-button"
                  type="button"
                  disabled={offset + limit >= total}
                  onClick={() => onPageChange?.(offset + limit)}
                >
                  Next →
                </button>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

export default TransactionHistoryPage;
