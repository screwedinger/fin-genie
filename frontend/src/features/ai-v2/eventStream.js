import { parse } from "lossless-json";
import { ApiError } from "../../services/api.js";
import { validateChat } from "./contracts.js";

const tools = {
  bank_total_credit: "total credits",
  bank_total_debit: "total debits",
  bank_net_cash_flow: "net cash flow",
  bank_closing_balance: "closing balance",
  bank_monthly_cash_flow: "monthly cash flow",
  bank_spending_categories: "spending categories",
  bank_recurring_transactions: "recurring payments",
  bank_unusual_transactions: "unusual transactions",
  bank_duplicate_transactions: "potential duplicates",
  bank_projections: "balance outlook",
  bank_category_transactions: "category transactions",
  bank_query_transactions: "matching transactions",
  bank_compare_months: "monthly comparisons",
  bank_simulate_scenario: "scenario inputs",
  balance_sheet_working_capital: "working capital",
  balance_sheet_current_ratio: "current ratio",
  balance_sheet_verify_reconciliation: "balance sheet reconciliation",
  financial_calculator: "the financial calculation",
};
const terminalStatus = {
  ai_validation_failed: 502,
  ai_provider_error: 502,
  provider_unavailable: 503,
  rate_limit_unavailable: 503,
  rate_limit_exceeded: 429,
  database_unavailable: 503,
  data_deletion_in_progress: 409,
  document_not_ready: 409,
  analysis_not_ready: 409,
};

export function mediaType(response) {
  return response.headers
    .get("content-type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();
}

export function invalidChat() {
  return new ApiError(
    502,
    "invalid_chat_response",
    "The answer could not be verified.",
  );
}

function progress(event, data) {
  if (event === "status" && data.stage === "retrieving_data")
    return "Workspace document loaded";
  if (event === "verifying") return "Verifying figures and evidence";
  const tool = Object.hasOwn(tools, data.tool)
    ? tools[data.tool]
    : "workspace analysis";
  if (event === "tool_start") return `Checking ${tool}`;
  if (event === "tool_result" && data.status === "unavailable")
    return `No result for ${tool}`;
}

function readFrame(frame, documentId, onProgress) {
  let event;
  const lines = [];
  for (const line of frame.split(/\r\n|\n|\r/)) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    if (line.startsWith("data:")) lines.push(line.slice(5).replace(/^ /, ""));
  }
  if (
    ![
      "status",
      "tool_start",
      "tool_result",
      "verifying",
      "done",
      "error",
    ].includes(event)
  )
    return;
  let data;
  try {
    data = parse(lines.join("\n"));
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw invalidChat();
    if (event === "done") return validateChat(data, documentId);
    if (
      event === "error" &&
      (typeof data.code !== "string" || typeof data.message !== "string")
    )
      throw invalidChat();
  } catch {
    throw invalidChat();
  }
  if (event === "error") {
    const known = Object.hasOwn(terminalStatus, data.code);
    throw new ApiError(
      known ? terminalStatus[data.code] : 502,
      known ? data.code : "chat_unavailable",
    );
  }
  const label = progress(event, data);
  if (label) onProgress?.(label);
}

export async function readChatEvents(
  response,
  { documentId, signal, onProgress },
) {
  if (mediaType(response) !== "text/event-stream" || !response.body)
    throw invalidChat();
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  function cancel() {
    void reader.cancel().catch(() => {});
  }
  signal?.addEventListener("abort", cancel, { once: true });
  let buffer = "";
  // Match two complete line endings. Never backtrack into the middle of CRLF.
  const separator = /(?:\r\n|\r(?!\n)|\n)(?:\r\n|\r(?!\n)|\n)/;
  const maxFrame = 4 * 1024 * 1024;
  try {
    signal?.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      try {
        buffer += decoder.decode(value, { stream: !done });
      } catch {
        throw invalidChat();
      }
      // Hold a trailing CR until its following byte determines the line ending.
      const nextBoundary = () =>
        separator.exec(
          !done && buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer,
        );
      let boundary = nextBoundary();
      while (boundary) {
        if (boundary.index > maxFrame) throw invalidChat();
        const end = boundary.index + boundary[0].length;
        const reply = readFrame(
          buffer.slice(0, boundary.index),
          documentId,
          onProgress,
        );
        signal?.throwIfAborted();
        if (reply) return reply;
        buffer = buffer.slice(end);
        boundary = nextBoundary();
      }
      if (buffer.length > maxFrame) throw invalidChat();
      if (done) break;
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, "interrupted_chat_stream");
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
  throw new ApiError(502, "interrupted_chat_stream");
}
