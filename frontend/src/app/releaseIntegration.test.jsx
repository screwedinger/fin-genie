import { beforeEach, afterEach, it, expect, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { App } from "../App.jsx";
import { AuthContext } from "../context/AuthContext.jsx";
import { setSupabaseClientForTesting } from "../services/supabase.js";
import dashboard from "../../../contracts/examples/bank-dashboard.json";
import summaryFixture from "../../../contracts/examples/ai-v2/summary-bank.json?raw";

function summaryReply(narrative) {
  return new Response(
    summaryFixture
      .replaceAll(
        "20000000-0000-4000-8000-000000000017",
        dashboard.workspace_id,
      )
      .replaceAll("30000000-0000-4000-8000-000000000001", dashboard.document_id)
      .replace(
        /"narrative": "[^"]+"/,
        `"narrative": ${JSON.stringify(narrative)}`,
      ),
    { headers: { "Content-Type": "application/json" } },
  );
}

const workspace = {
  id: dashboard.workspace_id,
  name: "Release synthetic workspace",
  user_type: "personal",
  document_type: "bank_statement",
};
const document = {
  id: dashboard.document_id,
  original_filename: "release-synthetic.csv",
  status: "parsed",
  ...dashboard.metadata,
};
const page = (items) => ({ items, total: items.length, limit: 50, offset: 0 });
const reply = (text) => ({
  version: "2.0",
  text,
  blocks: [{ type: "text", id: "answer", markdown: text }],
  suggestions: [],
  limitations: [],
  calculation_ids: ["bank.total_credit.v1"],
  source_refs: [
    {
      document_id: document.id,
      sheet_name: null,
      source_rows: [6],
      field_paths: ["transactions[0].credit"],
    },
  ],
  disclaimer: "This is not financial advice.",
});
function chatReply(text) {
  return new Response(`event: done\ndata: ${JSON.stringify(reply(text))}\n\n`, {
    headers: { "Content-Type": "text/event-stream" },
  });
}
let identity;
let requests;
let pendingSummary;
let summarySignal;
let pendingChat;
let chatSignal;
function auth() {
  return {
    status: "authenticated",
    loading: false,
    updateProfile: vi.fn(),
    user: { id: identity, email: `${identity}@example.test` },
    session: { access_token: identity },
  };
}
function tree(route = `/workspaces/${workspace.id}/dashboard`) {
  return (
    <MemoryRouter initialEntries={[route]}>
      <AuthContext.Provider value={auth()}>
        <App />
      </AuthContext.Provider>
    </MemoryRouter>
  );
}
beforeEach(() => {
  identity = "owner-a";
  requests = [];
  pendingSummary = null;
  pendingChat = null;
  chatSignal = null;
  summarySignal = null;
  setSupabaseClientForTesting({
    auth: {
      getSession: async () => ({
        data: { session: { access_token: identity } },
      }),
    },
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async (url, options = {}) => {
      const path = new URL(url).pathname;
      requests.push({ path, options });
      if (path.endsWith("/me/preferences"))
        return Response.json({ default_currency: "INR", theme: "light" });
      if (options.headers.Authorization !== "Bearer owner-a")
        return Response.json(
          {
            detail: {
              code: "workspace_not_found",
              message: "Workspace not found",
            },
          },
          { status: 404 },
        );
      if (path.endsWith("/summary/v2")) {
        if (pendingSummary) {
          summarySignal = options.signal;
          return new Promise((resolve) => {
            pendingSummary.resolve = resolve;
          });
        }
        return summaryReply("Verified synthetic summary.");
      }
      if (path.endsWith("/chat/v2/stream")) {
        if (pendingChat) {
          chatSignal = options.signal;
          return new Promise((resolve) => {
            pendingChat.resolve = resolve;
          });
        }
        return chatReply("Verified synthetic answer.");
      }
      if (path.endsWith("/dashboard")) return Response.json(dashboard);
      if (path.endsWith("/analysis")) return Response.json(dashboard.analysis);
      if (path.endsWith("/transactions")) return Response.json(page([]));
      if (path.endsWith("/workspaces")) return Response.json(page([workspace]));
      if (path.endsWith(`/workspaces/${workspace.id}`))
        return Response.json({ workspace, documents: [document] });
      throw new Error(`Unexpected synthetic request: ${path}`);
    },
  );
});
afterEach(() => setSupabaseClientForTesting(null));

it("loads transaction rows only on views that display the ledger", async () => {
  const user = userEvent.setup();
  render(tree(`/workspaces/${workspace.id}/chat`));
  await screen.findByRole("textbox", { name: "Your question" });
  await user.click(screen.getByRole("link", { name: "AI Summary" }));
  await screen.findByRole("button", { name: "Generate report" });
  expect(requests.filter(({ path }) => path.endsWith("/transactions"))).toEqual(
    [],
  );

  await user.click(screen.getByRole("link", { name: "Transactions" }));
  await screen.findByText("No transactions to display.");
  expect(
    requests.filter(({ path }) => path.endsWith("/transactions")),
  ).toHaveLength(1);
});

it("connects real dashboard, summary, assistant and ledger routes using one authenticated workspace", async () => {
  const user = userEvent.setup();
  render(tree());
  await screen.findByText(
    "Financial Statement Dashboard",
    {},
    { timeout: 5000 },
  );
  const generate = await screen.findByRole("button", { name: /^Generate/i });
  await waitFor(() => expect(generate).not.toBeDisabled());
  await user.click(generate);
  await screen.findByText("Verified synthetic summary.");
  await user.click(screen.getByRole("link", { name: "AI Summary" }));
  await screen.findByText("Verified synthetic summary.");
  expect(requests.filter((r) => r.path.endsWith("/summary/v2"))).toHaveLength(
    1,
  );
  await user.click(
    (await screen.findAllByRole("button", { name: /Ask Assistant/ }))[0],
  );
  const draft = await screen.findByRole("textbox", {
    name: /question|message/i,
  });
  expect(draft).toHaveValue(
    "Compare the recorded credits, debits, and net flow by month.",
  );
  expect(
    requests.filter((r) => r.path.endsWith("/chat/v2/stream")),
  ).toHaveLength(0);
  await user.clear(draft);
  await user.type(
    await screen.findByRole("textbox", { name: /question|message/i }),
    "What is my total credit?",
  );
  await user.click(screen.getByRole("button", { name: "Send question" }));
  await screen.findByText("Verified synthetic answer.");
  await user.click(screen.getByRole("link", { name: "Transactions" }));
  await screen.findByRole("heading", { name: "Transactions", level: 1 });
  const summaryRequest = requests.find((r) => r.path.endsWith("/summary/v2"));
  const chatRequest = requests.find((r) => r.path.endsWith("/chat/v2/stream"));
  expect(JSON.parse(summaryRequest.options.body)).toEqual({});
  expect(JSON.parse(chatRequest.options.body)).toEqual({
    message: "What is my total credit?",
    history: [],
  });
});

it("invalidates pending financial replies on an account change and never mounts a denied workspace", async () => {
  pendingSummary = {};
  const user = userEvent.setup();
  const view = render(tree());
  const generate = await screen.findByRole("button", { name: /^Generate/i });
  await waitFor(() => expect(generate).not.toBeDisabled());
  await user.click(generate);
  await waitFor(() => expect(pendingSummary.resolve).toBeTypeOf("function"));
  const finish = pendingSummary.resolve;
  identity = "owner-b";
  view.rerender(tree());
  await screen.findByText("Workspace unavailable");
  expect(summarySignal.aborted).toBe(true);
  await act(async () => finish(summaryReply("Old account private result.")));
  expect(
    screen.queryByText("Old account private result."),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: /^Generate/i }),
  ).not.toBeInTheDocument();
});

it("preserves completed chats through routes and isolates Assistant requests when the account changes", async () => {
  const user = userEvent.setup();
  const route = `/workspaces/${workspace.id}/chat`;
  const view = render(tree(route));
  const send = async (message) => {
    const composer = await screen.findByRole("textbox", {
      name: "Your question",
    });
    await user.clear(composer);
    await user.type(composer, message);
    await user.click(screen.getByRole("button", { name: "Send question" }));
  };
  await send("First question");
  await screen.findByText("Verified synthetic answer.");
  await user.click(screen.getByRole("link", { name: "AI Summary" }));
  await user.click(screen.getByRole("link", { name: "AI Assistant" }));
  await screen.findByText("Verified synthetic answer.");

  pendingChat = {};
  await send("Second question");
  await waitFor(() => expect(pendingChat.resolve).toBeTypeOf("function"));
  const question = requests.findLast(({ path }) =>
    path.endsWith("/chat/v2/stream"),
  );
  expect(JSON.parse(question.options.body)).toEqual({
    message: "Second question",
    history: [
      { role: "user", content: "First question" },
      { role: "assistant", content: "Verified synthetic answer." },
    ],
  });
  const finish = pendingChat.resolve;
  identity = "owner-b";
  view.rerender(tree(route));
  await screen.findByText("Workspace unavailable");
  expect(chatSignal.aborted).toBe(true);
  await act(async () =>
    finish(chatReply("Late answer from the previous account.")),
  );
  expect(
    screen.queryByText(
      /Verified synthetic answer|Late answer from the previous account/,
    ),
  ).not.toBeInTheDocument();
});

it("keeps an explicitly selected sample across rapid demo navigation", async () => {
  render(
    <MemoryRouter initialEntries={["/demo"]}>
      <App />
    </MemoryRouter>,
  );
  const open = await screen.findByRole("button", {
    name: "Open Bank statement",
  });
  const summary = screen.getByRole("button", { name: "AI Summary" });
  act(() => {
    fireEvent.click(open);
    fireEvent.click(summary);
  });
  await screen.findByRole("heading", {
    name: "Bank statement review",
    level: 1,
  });
  expect(screen.getByText("Sample Bank Statement.csv")).toBeInTheDocument();
});

it("keeps the synthetic demo usable without a live account or backend", async () => {
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={["/demo"]}>
      <App />
    </MemoryRouter>,
  );
  expect(
    await screen.findByRole("heading", { name: "Documents" }),
  ).toBeInTheDocument();
  act(() => {
    fireEvent.click(
      screen.getByRole("button", { name: "Open Bank statement" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "AI Assistant" }));
  });
  expect(
    await screen.findByRole("button", { name: "Send question" }),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "AI Summary" }));
  await screen.findByRole("heading", {
    name: "Bank statement review",
    level: 1,
  });
  const generateReport = await screen.findByRole("button", {
    name: "Generate report",
  });
  expect(screen.getByText("Sample Bank Statement.csv")).toBeInTheDocument();
  await user.click(generateReport);
  await screen.findByRole("heading", { name: "Cash flow", level: 2 });
  await user.click(screen.getByRole("button", { name: /Switch workspace/i }));
  await user.click(
    screen.getByRole("option", {
      name: /^Balance sheet[^a-z]*Balance sheet$/i,
    }),
  );
  await user.click(screen.getByRole("button", { name: "Generate report" }));
  await screen.findByRole("heading", { name: "Financial structure", level: 2 });
  await user.click(screen.getByRole("button", { name: /Switch workspace/i }));
  await user.click(
    screen.getByRole("option", { name: /Unreconciled balance sheet/i }),
  );
  await user.click(screen.getByRole("button", { name: "Generate report" }));
  expect(
    await screen.findByText("Unreconciled", { exact: true }),
  ).toBeInTheDocument();
  expect(requests).toHaveLength(0);
});

it("shows scoped sample ledgers, dashboard figures, evidence and Assistant across document navigation", async () => {
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={["/demo"]}>
      <App />
    </MemoryRouter>,
  );
  await user.click(
    await screen.findByRole("button", {
      name: "Inspect Partial bank statement",
    }),
  );
  expect(
    screen.getByRole("heading", { name: "Partial bank statement" }),
  ).toBeInTheDocument();
  const main = within(screen.getByRole("main"));
  await user.click(main.getByRole("button", { name: "Dashboard" }));
  await main.findByText("₹12,500.00");
  expect(main.queryByText("₹9,100.00")).not.toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "AI Assistant" }));
  const send = async (message) => {
    await user.type(
      screen.getByRole("textbox", { name: "Your question" }),
      message,
    );
    await user.click(screen.getByRole("button", { name: "Send question" }));
  };
  await send("Hi");
  await main.findByText(/Hi! Ask me about/);
  await send("How much was left at the end?");
  await main.findByText(/Closing balance was ₹12,500.00/);
  // The closing balance is attributed to a statement summary row. Use
  // transaction evidence to verify that inspecting a real row opens this ledger.
  await send("Show the transactions");
  await user.click(
    await main.findByText("Statement transactions", { selector: "summary" }),
  );
  const row = main.getByRole("row", { name: /Synthetic rent/ });
  await user.click(within(row).getByText("Sources and calculation"));
  await user.click(
    await within(row).findByRole("button", { name: "Inspect source row 7" }),
  );
  expect(
    await main.findByRole("heading", { name: "Transactions" }),
  ).toBeInTheDocument();
  expect(
    main.getAllByText("Sample Partial Statement.csv").length,
  ).toBeGreaterThan(0);
  expect(
    main.queryByText("Synthetic streaming subscription"),
  ).not.toBeInTheDocument();
  expect(
    await screen.findByRole("dialog", { name: /transaction detail/i }),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: /close/i }));

  await user.click(screen.getByRole("button", { name: "Documents" }));
  await user.click(screen.getByRole("button", { name: "Open Balance sheet" }));
  expect(
    await main.findByRole("heading", { name: "Balance Sheet Dashboard" }),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Transactions" }));
  expect(
    main.getByText("No transaction ledger for this balance sheet"),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "AI Assistant" }));
  await send("Does it balance?");
  await main.findByText(/sample reconciles/i);
  expect(
    main.queryByText(/Closing balance was ₹12,500.00/),
  ).not.toBeInTheDocument();
  expect(requests).toHaveLength(0);
});

it("uses keyboard navigation and account-local privacy and motion controls without reloading workspace data", async () => {
  const user = userEvent.setup();
  render(tree("/documents"));
  const libraryItem = await screen.findByRole("link", { name: workspace.name });
  libraryItem.focus();
  await user.keyboard("{Control>}k{/Control}");
  const search = screen.getByRole("combobox", { name: "Search commands" });
  expect(search).toHaveFocus();
  await user.type(search, "settings");
  await user.keyboard("{ArrowDown}{Enter}");
  await screen.findByRole("heading", { name: "Settings", level: 1 });
  const privacy = screen.getByRole("checkbox", { name: /Privacy mode/ });
  await user.click(privacy);
  await user.click(
    screen.getByRole("checkbox", { name: /Interface animations/ }),
  );
  expect(globalThis.document.documentElement.dataset.motion).toBe("off");
  const trigger = screen.getByRole("button", { name: "Search commands" });
  await user.click(trigger);
  fireEvent(
    globalThis.document.querySelector("dialog[open]"),
    new Event("cancel", { cancelable: true }),
  );
  expect(trigger).toHaveFocus();
  await user.keyboard("{Alt>}{Shift>}b{/Shift}{/Alt}");
  expect(
    screen.getByRole("button", { name: "Expand sidebar" }),
  ).toBeInTheDocument();
  const name = screen.getByLabelText("Full name");
  await user.click(name);
  expect(name).toHaveFocus();
  await user.keyboard("{Alt>}{Shift>}b{/Shift}{/Alt}");
  expect(
    screen.getByRole("button", { name: "Expand sidebar" }),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("link", { name: "Documents" }));
  await screen.findByRole("link", { name: "Workspace hidden" });
  expect(screen.queryByText(workspace.name)).not.toBeInTheDocument();
  expect(requests.filter((r) => r.path.endsWith("/workspaces"))).toHaveLength(
    1,
  );
});

it("finds Assistant tools locally and fills an example without posting a chat request", async () => {
  const user = userEvent.setup();
  render(tree(`/workspaces/${workspace.id}/chat`));
  const composer = await screen.findByRole("textbox", {
    name: "Your question",
  });
  await waitFor(() => expect(composer).toBeEnabled());
  const tools = within(composer.closest("form")).getByRole("button", {
    name: "Tools",
  });
  await user.click(
    screen.getByRole("button", { name: /Break down my monthly cash flow/i }),
  );
  expect(composer).toHaveValue("Break down my monthly cash flow.");
  await user.click(tools);
  const browser = screen.getByRole("dialog", { name: "Assistant tools" });
  expect(within(browser).getByRole("searchbox")).toHaveFocus();
  await user.click(
    within(browser).getByRole("button", { name: "Close Assistant tools" }),
  );
  expect(tools).toHaveFocus();
  expect(composer).toHaveValue("Break down my monthly cash flow.");
  await user.clear(composer);
  for (const message of ["/help", "What can you do?", "/tools cash flow"]) {
    await user.type(composer, message);
    await user.click(screen.getByRole("button", { name: "Send question" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Assistant tools",
    });
    const search = within(dialog).getByRole("searchbox", {
      name: "Search tools",
    });
    expect(search).toHaveFocus();
    if (message === "/tools cash flow") {
      expect(search).toHaveValue("cash flow");
      await user.click(
        within(dialog).getByRole("button", {
          name: "What was my net cash flow for the statement period?",
        }),
      );
      expect(composer).toHaveValue(
        "What was my net cash flow for the statement period?",
      );
      await waitFor(() => expect(composer).toHaveFocus());
    } else {
      expect(within(dialog).getByText("19 tools found")).toBeInTheDocument();
      await user.type(search, "current ratio");
      expect(
        within(dialog).getByText(/Balance sheets · Balance sheets only/),
      ).toBeInTheDocument();
      expect(
        within(dialog).queryByRole("button", { name: /current ratio/i }),
      ).not.toBeInTheDocument();
      await user.click(
        within(dialog).getByRole("button", { name: "Close Assistant tools" }),
      );
    }
  }
  expect(requests.filter(({ path }) => path.includes("/chat"))).toHaveLength(0);
});

it("lets a demo visitor browse the Assistant tools before selecting a sample", async () => {
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={["/demo?view=assistant"]}>
      <App />
    </MemoryRouter>,
  );
  await user.click(await screen.findByRole("button", { name: "Tools" }));
  const dialog = screen.getByRole("dialog", { name: "Assistant tools" });
  expect(within(dialog).getByText("19 tools found")).toBeInTheDocument();
  expect(
    within(dialog).getAllByText(/Bank statements · Choose a document/).length,
  ).toBeGreaterThan(0);
  expect(requests).toHaveLength(0);
});

it("uses the original upload controls in demo and opens only the chosen built-in sample", async () => {
  const user = userEvent.setup({ applyAccept: false });
  render(
    <MemoryRouter initialEntries={["/demo"]}>
      <App />
    </MemoryRouter>,
  );
  await user.click(await screen.findByRole("button", { name: "Upload" }));
  expect(
    await screen.findByRole("heading", { name: "Upload document" }),
  ).toBeInTheDocument();
  expect(
    screen.getByLabelText("Synthetic upload simulation"),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole("heading", { name: "Documents", level: 1 }),
  ).not.toBeInTheDocument();
  const picker = screen.getByLabelText("Choose file");
  await user.upload(picker, new File(["invalid"], "test.pdf"));
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Only CSV and XLSX files are supported.",
  );
  await user.click(screen.getByRole("button", { name: "Simulate upload" }));
  expect(
    screen.getByRole("heading", { name: "Upload document" }),
  ).toBeInTheDocument();
  await user.selectOptions(screen.getByLabelText("Workspace type"), "business");
  await user.selectOptions(
    screen.getByLabelText("Document type"),
    "balance_sheet",
  );
  const file = new File(["opaque test input"], "local-only.xlsx");
  const read = vi.fn();
  Object.defineProperties(file, {
    text: { value: read },
    arrayBuffer: { value: read },
  });
  await user.upload(picker, file);
  await user.click(screen.getByRole("button", { name: "Simulate upload" }));
  expect(
    await screen.findByRole("heading", { name: "Balance Sheet Dashboard" }),
  ).toBeInTheDocument();
  expect(screen.getByText(/Sample Balance Sheet.xlsx/)).toBeInTheDocument();
  expect(screen.queryByText(/local-only.xlsx/)).not.toBeInTheDocument();
  expect(read).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Documents" }));
  expect(
    await screen.findByRole("heading", { name: "Documents", level: 1 }),
  ).toBeInTheDocument();
  expect(requests).toHaveLength(0);
});
