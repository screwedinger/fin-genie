import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { parse, stringify } from "lossless-json";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { PreferencesContext } from "../../hooks/usePreferences.js";
import { decodeChat } from "../ai-v2/contracts.js";
import { AssistantPage } from "./AssistantPage.jsx";
import { createConversation } from "./conversation.js";
import { DEMO_DOCUMENTS } from "./demoChat.js";
import fixture from "../../../../contracts/examples/ai-v2/chat-blocks.json?raw";

const workspaceId = "20000000-0000-4000-8000-000000000017";
const documentId = "30000000-0000-4000-8000-000000000001";
const results = parse(fixture);
const example = (key) =>
  decodeChat(stringify(results[key].response), { documentId });

function tree(conversation, props = {}) {
  return (
    <MemoryRouter>
      <PreferencesContext.Provider
        value={{ interface: { privacy: props.privacy } }}
      >
        <AssistantPage
          conversation={conversation}
          version="2.0"
          workspaceId={workspaceId}
          document={{
            ...DEMO_DOCUMENTS.bank_statement,
            id: documentId,
            original_filename: "Private-statement.csv",
          }}
          documentType="bank_statement"
          token="owned"
          {...props}
        />
      </PreferencesContext.Provider>
    </MemoryRouter>
  );
}

it("prefills a balance-sheet starter without sending a question", async () => {
  const user = userEvent.setup();
  const fetch = vi.spyOn(globalThis, "fetch");
  const chat = createConversation({ retryAt: 0 }, workspaceId, "2.0");
  render(
    tree(chat, {
      document: { ...DEMO_DOCUMENTS.balance_sheet, id: documentId },
      documentType: "balance_sheet",
    }),
  );
  expect(
    screen.getByText(/Active document · Balance sheet/),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: /spending categories/i }),
  ).not.toBeInTheDocument();
  await user.click(
    screen.getByRole("button", { name: /does this balance sheet reconcile/i }),
  );
  const composer = screen.getByRole("textbox", { name: "Your question" });
  expect(composer).toHaveValue("Does this balance sheet reconcile?");
  expect(composer).toHaveFocus();
  expect(fetch).not.toHaveBeenCalled();
});

it("renders every structured block, source links and the exact chart data, then masks the entire transcript", async () => {
  const user = userEvent.setup();
  const chat = createConversation({ retryAt: 0 }, workspaceId, "2.0");
  for (const key of [
    "debits",
    "transactions",
    "flags",
    "total_scenario",
    "unavailable",
  ]) {
    chat.send(`Analyze private ${key}`, async () => example(key));
    await Promise.resolve();
  }
  const view = render(tree(chat));
  const log = screen.getByRole("log");
  expect(log).toHaveTextContent("Total debits");
  expect(log).toHaveTextContent("Recommendations");
  expect(log).toHaveTextContent("External data such as credit scores");
  expect(within(log).getByRole("slider")).toBeInTheDocument();
  const charts = [...log.querySelectorAll(".fg-v2-figure")];
  expect(charts.length).toBeGreaterThan(0);
  expect(charts[0].querySelector("svg")).not.toBeNull();
  await user.click(
    charts[0].closest(".fg-chat-exhibit").querySelector("summary"),
  );
  expect(
    within(charts[0]).getByLabelText("Selected chart values"),
  ).toHaveTextContent(/₹/);
  const metric = log.querySelector(".fg-v2-metrics");
  await user.click(metric.querySelector(".fg-v2-evidence > summary"));
  const link = await within(metric).findByRole("link", {
    name: /Inspect source row/i,
  });
  expect(link.getAttribute("href")).toContain(
    `/workspaces/${workspaceId}/dashboard?documentId=${documentId}`,
  );
  await user.click(within(metric).getByText(/More source rows/));
  const nextRow = await within(metric).findByRole("link", {
    name: "Inspect source row 8",
  });
  expect(nextRow.getAttribute("href")).toContain(
    `documentId=${documentId}&sourceRow=8`,
  );
  view.rerender(tree(chat, { privacy: true }));
  expect(screen.getByText("Conversation hidden")).toBeInTheDocument();
  expect(view.container.innerHTML).not.toMatch(
    /private debits|Private-statement|sourceRow|Selected chart values|conditional estimate|copy response|₹/i,
  );
  expect(screen.queryByRole("slider")).not.toBeInTheDocument();
  expect(screen.queryByRole("log")).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: /copy response/i }),
  ).not.toBeInTheDocument();
});

it("adjusts and resets scenarios locally, and queues server follow-ups before sending", async () => {
  const user = userEvent.setup();
  const fetch = vi.spyOn(globalThis, "fetch");
  const chat = createConversation({ retryAt: 0 }, workspaceId, "2.0");
  chat.send("What if I reduce spending by 20%?", async () =>
    example("total_scenario"),
  );
  await Promise.resolve();
  render(tree(chat));
  const scenario = screen.getByRole("region", { name: /scenario/i });
  const amount = within(scenario).getByRole("textbox", {
    name: "Reduction (%)",
  });
  expect(amount).toHaveValue("20");
  expect(scenario).toHaveTextContent("₹480.00");
  await user.clear(amount);
  await user.type(amount, "12.50");
  expect(scenario).toHaveTextContent("₹300.00");
  await user.clear(amount);
  await user.type(amount, "100.01");
  expect(amount).toHaveAttribute("aria-invalid", "true");
  expect(scenario).not.toHaveTextContent("Conditional estimate");
  await user.click(within(scenario).getByRole("button", { name: "Reset" }));
  expect(amount).toHaveValue("20");
  await user.click(
    screen.getByRole("button", { name: "Show my spending categories" }),
  );
  const composer = screen.getByRole("textbox", { name: "Your question" });
  expect(composer).toHaveValue("Show my spending categories");
  expect(composer).toHaveFocus();
  expect(fetch).not.toHaveBeenCalled();
});

it("plays fixture-backed multi-turn, errors and cancellation without a private request", async () => {
  const user = userEvent.setup();
  const fetch = vi.spyOn(globalThis, "fetch");
  const errors = vi.spyOn(console, "error");
  const chat = createConversation({ retryAt: 0 }, workspaceId, "2.0");
  render(tree(chat, { demo: true, token: null }));
  await user.click(screen.getByText("Demo developer controls"));
  const outcome = screen.getByLabelText("Next demo response");
  const selectReplay = async (question) => {
    await user.selectOptions(outcome, "replay");
    await user.selectOptions(
      screen.getByLabelText("Sample question"),
      question,
    );
  };
  const send = () =>
    user.click(screen.getByRole("button", { name: "Send question" }));
  await selectReplay("Show my spending categories");
  expect(screen.queryByRole("log")).not.toBeInTheDocument();
  await send();
  await screen.findByText("Checking spending categories");
  expect(
    screen.queryByText(/Top spending category is Other/),
  ).not.toBeInTheDocument();
  await screen.findByText(
    /Top spending category is Other/,
    {},
    { timeout: 3000 },
  );
  const activity = screen.getByText("Processing activity");
  const disclosure = activity.closest("details");
  expect(disclosure).not.toHaveAttribute("open");
  await user.click(activity);
  expect(disclosure).toHaveAttribute("open");
  expect(
    within(disclosure)
      .getAllByRole("listitem")
      .map((item) => item.textContent),
  ).toEqual([
    "Workspace document loaded",
    "Checking spending categories",
    "Verifying figures and evidence",
  ]);
  await selectReplay("Why is that so high?");
  await send();
  await screen.findByText(
    /Other: 3 recorded debit entries/,
    {},
    { timeout: 3000 },
  );
  await user.selectOptions(outcome, "slow");
  await user.selectOptions(
    screen.getByLabelText("Sample question"),
    "What are my total debits?",
  );
  await send();
  await user.click(screen.getByRole("button", { name: "Stop generation" }));
  expect(screen.getByText("Generation stopped.")).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Your question" })).toHaveFocus();
  expect(screen.queryByText(/Total debits \(2026/)).not.toBeInTheDocument();
  await user.selectOptions(outcome, "terminal");
  await user.click(screen.getByRole("button", { name: "Retry question" }));
  await screen.findByText(
    /answer failed numeric verification/,
    {},
    { timeout: 3000 },
  );
  expect(
    errors.mock.calls.some(([message]) => String(message).includes("same key")),
  ).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps finished messages through route unmount and cancels pending work before a late result", async () => {
  const chat = createConversation({ retryAt: 0 }, workspaceId, "2.0");
  chat.send("Verified", async () => example("debits"));
  await Promise.resolve();
  let finish, signal;
  chat.send("Pending", (_, requestSignal) => {
    signal = requestSignal;
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  const view = render(tree(chat));
  view.unmount();
  expect(signal.aborted).toBe(true);
  await act(async () => finish(example("total_scenario")));
  render(tree(chat));
  expect(screen.getByText(/Total debits \(2026/)).toBeInTheDocument();
  expect(screen.getByText("Generation stopped.")).toBeInTheDocument();
  expect(screen.queryByRole("slider")).not.toBeInTheDocument();
});
