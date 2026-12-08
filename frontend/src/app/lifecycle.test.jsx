import { StrictMode } from "react";
import { it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, act, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { App } from "../App.jsx";
import { AuthContext } from "../context/AuthContext.jsx";
import { apiRequest, apiRequestWithResponse } from "../services/api.js";
const auth = vi.hoisted(() => ({
  user: { id: "a", email: "synthetic@example.test" },
  status: "authenticated",
  session: { token: "one" },
  signOut: vi.fn(),
}));
vi.mock("./authAdapter.js", () => ({
  useAppAuth: () => auth,
  authContract: null,
}));
vi.mock("../services/api.js", () => ({
  apiRequest: vi.fn(),
  apiRequestWithResponse: vi.fn(),
}));
// Synthetic owner consumer exercises published context/reset contracts, not teammate implementation.
vi.mock("./routeRegistry.jsx", () => ({
  OwnerPage: function OwnerConsumer({ feature, name }) {
    const location = useLocation();
    return (
      <section>
        <h1>Owner consumer: {name}</h1>
        <p>
          {feature} {location.pathname}
          {location.search}
        </p>
      </section>
    );
  },
}));
const workspace = {
  id: "w",
  name: "Synthetic workspace",
  document_type: "bank_statement",
  user_type: "personal",
};
const page = (items = []) => ({
  items,
  limit: 50,
  offset: 0,
  total: items.length,
});
function NavigationProbe() {
  const navigate = useNavigate();
  return (
    <>
      <button onClick={() => navigate(-1)}>Browser back</button>
      <button onClick={() => navigate(1)}>Browser forward</button>
    </>
  );
}
function mount(route = "/documents", strict = false) {
  const content = (
    <MemoryRouter initialEntries={[route]}>
      <NavigationProbe />
      <AuthContext.Provider value={auth}>
        <App />
      </AuthContext.Provider>
    </MemoryRouter>
  );
  return render(strict ? <StrictMode>{content}</StrictMode> : content);
}
beforeEach(() => {
  auth.user = { id: "a", email: "synthetic@example.test" };
  auth.status = "authenticated";
  auth.session = { token: "one" };
  apiRequest.mockReset().mockImplementation((url) =>
    Promise.resolve(
      url === "/me/preferences"
        ? { default_currency: "INR", theme: "dark" }
        : url.includes("?")
          ? page([workspace])
          : {
              workspace,
              documents: [
                {
                  id: "d",
                  original_filename: "synthetic.csv",
                  status: "parsed",
                  currency: "INR",
                },
              ],
            },
    ),
  );
  auth.signOut
    .mockReset()
    .mockResolvedValue({ remoteRevoked: true, localCleared: true });
  apiRequestWithResponse.mockReset();
});
it("runs the Shlok Thakkar upload/library/direct-dashboard path using the real providers", async () => {
  apiRequestWithResponse.mockResolvedValue({
    status: 201,
    data: {
      workspace,
      document: { id: "returned-document", status: "parsed" },
    },
  });
  mount();
  const user = userEvent.setup();
  await screen.findByRole(
    "link",
    { name: "Synthetic workspace" },
    { timeout: 5000 },
  );
  await user.click(screen.getByRole("link", { name: "Upload" }));
  await user.upload(
    await screen.findByLabelText("Choose file"),
    new File(["date,amount\n2026-01-01,0"], "synthetic.csv"),
  );
  await user.click(screen.getByRole("button", { name: "Upload document" }));
  expect(
    await screen.findByText("Owner consumer: DashboardPage"),
  ).toBeInTheDocument();
  expect(
    screen.getByText(/dashboard.*documentId=returned-document/),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Browser back" }));
  await screen.findByRole("heading", { name: "Upload document" });
  await user.click(screen.getByRole("button", { name: "Browser forward" }));
  await screen.findByText("Owner consumer: DashboardPage");
});
it("hides partial-deletion data, discards a late library reply and preserves saved theme", async () => {
  let oldList;
  apiRequest.mockImplementation((url) =>
    url === "/me/preferences"
      ? Promise.resolve({ default_currency: "INR", theme: "dark" })
      : new Promise((resolve) => {
          oldList = resolve;
        }),
  );
  apiRequestWithResponse.mockRejectedValueOnce(
    Object.assign(new Error("Pending"), {
      status: 503,
      code: "data_deletion_pending",
    }),
  );
  mount();
  const user = userEvent.setup();
  await waitFor(() => expect(oldList).toBeTypeOf("function"));
  const old = oldList;
  await user.click(await screen.findByRole("link", { name: "Settings" }));
  await screen.findByLabelText("Default currency");
  await user.click(screen.getByText("Delete all financial data"));
  await user.click(screen.getByText("Confirm deletion"));
  await screen.findByText("Deletion not confirmed");
  await act(async () => {
    old(page([{ ...workspace, name: "Stale secret" }]));
  });
  await user.click(screen.getByRole("link", { name: "Documents" }));
  expect(
    await screen.findByText("Financial data hidden during deletion"),
  ).toBeInTheDocument();
  expect(screen.queryByText("Stale secret")).not.toBeInTheDocument();
  expect(document.documentElement.dataset.theme).toBe("dark");
  apiRequest.mockImplementation((url) =>
    Promise.resolve(
      url === "/me/preferences"
        ? { default_currency: "INR", theme: "dark" }
        : page(),
    ),
  );
  apiRequestWithResponse.mockResolvedValue({
    status: 200,
    data: { status: "deleted" },
  });
  await user.click(screen.getByRole("link", { name: "Settings" }));
  await user.click(screen.getByText("Resume deletion"));
  await screen.findByText(
    "Financial data deleted. Your account and preferences remain.",
  );
  await user.click(screen.getByRole("link", { name: "Documents" }));
  await screen.findByText("No workspaces on this page");
  expect(document.documentElement.dataset.theme).toBe("dark");
});
it("removes private route content on logout and account switch", async () => {
  const content = () => (
    <MemoryRouter initialEntries={["/documents"]}>
      <App />
    </MemoryRouter>
  );
  const view = render(content());
  await screen.findByRole("link", { name: "Synthetic workspace" });
  auth.user = { id: "b", email: "other@example.test" };
  apiRequest.mockImplementation((url) =>
    Promise.resolve(
      url === "/me/preferences"
        ? { default_currency: "JPY", theme: "light" }
        : page(),
    ),
  );
  view.rerender(content());
  await screen.findByText("No workspaces on this page");
  expect(screen.queryByText("Synthetic workspace")).not.toBeInTheDocument();
  auth.user = null;
  auth.status = "unavailable";
  view.rerender(content());
  expect(
    await screen.findByText("Sign-in service unavailable"),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole("heading", { name: "Documents" }),
  ).not.toBeInTheDocument();
});
it("does not redirect auth callback/reset routes through ordinary login", async () => {
  auth.user = null;
  auth.status = "unauthenticated";
  mount("/auth/callback");
  expect(
    screen.getByText("Owner consumer: AuthCallbackPage"),
  ).toBeInTheDocument();
});
it("does not reset preferences or financial identity on a same-user token refresh", async () => {
  const content = () => (
    <MemoryRouter initialEntries={["/settings"]}>
      <App />
    </MemoryRouter>
  );
  const view = render(content());
  await screen.findByLabelText("Default currency");
  const calls = apiRequest.mock.calls.length;
  auth.session = { token: "refreshed" };
  view.rerender(content());
  expect(screen.getByLabelText("Default currency")).toHaveValue("INR");
  expect(apiRequest).toHaveBeenCalledTimes(calls);
  expect(document.documentElement.dataset.theme).toBe("dark");
});
it("works under StrictMode and prevents late stopped-request settlement", async () => {
  let late;
  apiRequestWithResponse.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        late = resolve;
      }),
  );
  mount("/settings", true);
  const user = userEvent.setup();
  await screen.findByLabelText("Default currency");
  await user.click(screen.getByText("Delete all financial data"));
  await user.click(screen.getByText("Confirm deletion"));
  await screen.findByText("Waiting for deletion confirmation…");
  await user.click(screen.getByText("Stop waiting"));
  await act(async () => {
    late({ status: 200, data: { status: "deleted" } });
  });
  expect(
    screen.queryByText(
      "Financial data deleted. Your account and preferences remain.",
    ),
  ).not.toBeInTheDocument();
  expect(screen.getByText(/Financial data is hidden/)).toBeInTheDocument();
});
it("supports protected 404 routes", async () => {
  mount("/no-such-page");
  expect(await screen.findByText("Page not found")).toBeInTheDocument();
});

it("does not mount an owner consumer until a direct-link workspace read succeeds", async () => {
  let complete;
  apiRequest.mockImplementation((url) =>
    url === "/me/preferences"
      ? Promise.resolve({ default_currency: "INR", theme: "light" })
      : url.includes("?")
        ? Promise.resolve(page())
        : new Promise((resolve) => {
            complete = resolve;
          }),
  );
  mount("/workspaces/w/dashboard");
  await waitFor(() => expect(complete).toBeTypeOf("function"));
  expect(screen.getByText("Verifying workspace…")).toBeInTheDocument();
  expect(
    screen.queryByText("Owner consumer: DashboardPage"),
  ).not.toBeInTheDocument();
  await act(async () => complete({ workspace, documents: [] }));
  expect(
    await screen.findByText("Owner consumer: DashboardPage"),
  ).toBeInTheDocument();
});
it.each(["foreign", "mismatched"])(
  "keeps %s workspace data from mounting owner pages",
  async (mode) => {
    apiRequest.mockImplementation((url) => {
      if (url === "/me/preferences")
        return Promise.resolve({ default_currency: "INR", theme: "light" });
      if (url.includes("?")) return Promise.resolve(page());
      return mode === "foreign"
        ? Promise.reject(
            Object.assign(new Error("Private details"), { status: 404 }),
          )
        : Promise.resolve({
            workspace: { ...workspace, id: "different" },
            documents: [],
          });
    });
    mount("/workspaces/w/chat");
    expect(
      await screen.findByText("Workspace unavailable"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Owner consumer: ChatPage"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Private details")).not.toBeInTheDocument();
  },
);

it("preserves a direct-link workspace when navigating through legacy sidebar links", async () => {
  mount("/workspaces/w/dashboard");
  await screen.findByText("Owner consumer: DashboardPage");
  await userEvent.click(screen.getByRole("link", { name: "AI Assistant" }));
  await screen.findByText("Owner consumer: ChatPage");
  expect(screen.getByText("assistant /workspaces/w/chat")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("link", { name: "Transactions" }));
  await screen.findByText("Owner consumer: TransactionsPage");
  expect(
    screen.getByText("transactions /workspaces/w/transactions"),
  ).toBeInTheDocument();
});

it("retains the verified active workspace in the picker across library pages and a refused selection", async () => {
  const other = {
    id: "denied",
    name: "Other library workspace",
    document_type: "bank_statement",
  };
  apiRequest.mockImplementation(async (url) => {
    if (url === "/me/preferences")
      return { default_currency: "INR", theme: "dark" };
    if (url.includes("?")) return { ...page([other]), total: 60 };
    if (url.endsWith("/denied"))
      throw Object.assign(new Error("Not found"), { status: 404 });
    return { workspace, documents: [{ id: "d", status: "parsed" }] };
  });
  const user = userEvent.setup();
  mount("/documents/w");
  await screen.findByRole("heading", { name: "Synthetic workspace" });
  await user.click(screen.getByRole("button", { name: /Switch workspace/ }));
  expect(
    screen.getByRole("option", {
      name: /Synthetic workspace.*Current workspace/i,
    }),
  ).toBeInTheDocument();
  await user.click(
    screen.getByRole("option", { name: /Other library workspace/i }),
  );
  await screen.findByText("Workspace unavailable");
  await user.click(screen.getByRole("link", { name: "Documents" }));
  const nav = screen.getByRole("navigation", { name: "Main navigation" });
  expect(within(nav).getByRole("link", { name: "Dashboard" })).toHaveAttribute(
    "href",
    "/workspaces/w/dashboard",
  );
});

it("keeps Sign out available when collapsed and from the mobile drawer, using secure logout once", async () => {
  const user = userEvent.setup();
  mount();
  await screen.findByRole("link", { name: "Synthetic workspace" });
  const action = screen.getByRole("button", { name: "Sign out" });
  expect(action).toHaveTextContent("Sign out");
  await user.click(screen.getByRole("button", { name: "Collapse sidebar" }));
  act(() => action.focus());
  expect(action).toHaveFocus();
  expect(document.body.querySelector(".fg-sidebar-tooltip")).toHaveTextContent(
    "Sign out",
  );
  auth.signOut.mockImplementation(async () => {
    auth.user = null;
    auth.session = null;
    auth.status = "unauthenticated";
    return {
      remoteRevoked: false,
      localCleared: true,
      error: "Revocation could not be confirmed.",
    };
  });
  await user.click(screen.getByRole("button", { name: "Open navigation" }));
  const drawer = screen.getByRole("dialog", { name: "FinGenie navigation" });
  await user.click(within(drawer).getByRole("button", { name: "Sign out" }));
  expect(
    await screen.findByText("Revocation could not be confirmed."),
  ).toBeInTheDocument();
  expect(auth.signOut).toHaveBeenCalledOnce();
});

it("exits the demo directly to sign-in without ending an existing authenticated session", async () => {
  const user = userEvent.setup();
  mount("/demo");
  expect(
    await screen.findByText("Demo mode", { exact: true }),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Sign out" }),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Exit demo" }),
  ).toHaveAccessibleName("Exit demo");
  await user.click(screen.getByRole("button", { name: "Open navigation" }));
  await user.click(
    within(
      screen.getByRole("dialog", { name: "FinGenie navigation" }),
    ).getByRole("button", { name: "Exit demo" }),
  );
  expect(
    await screen.findByRole("button", { name: /sign in/i }),
  ).toBeInTheDocument();
  expect(auth.signOut).not.toHaveBeenCalled();
});

it("requires authentication before the demo upload link can open the real upload form", async () => {
  auth.user = null;
  auth.session = null;
  auth.status = "unauthenticated";
  const user = userEvent.setup();
  mount("/demo");
  await user.click(
    await screen.findByRole("link", { name: "sign in to upload a file" }),
  );
  expect(
    await screen.findByRole("button", { name: /sign in/i }),
  ).toBeInTheDocument();
  expect(screen.queryByLabelText("Choose file")).not.toBeInTheDocument();
  expect(apiRequestWithResponse).not.toHaveBeenCalled();
});
