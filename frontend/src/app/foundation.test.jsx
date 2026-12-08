import { describe, it, expect } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { AuthContext } from "../context/authContextDefinition.js";
import { Protected } from "./AuthBoundary.jsx";
import AppLayout from "../components/layout/RoutedLayout.jsx";
import { FinancialContext, WorkspaceContext } from "../state/contexts.js";
import { Dialog } from "../components/ui/Dialog.jsx";
import { PreferencesContext } from "../hooks/usePreferences.js";
import { MetricCard } from "../features/dashboard/components/MetricCard.jsx";
describe("foundation", () => {
  it("keeps private routes closed when auth cannot be verified", () => {
    render(
      <MemoryRouter>
        <AuthContext.Provider value={{ status: "unavailable" }}>
          <Protected>
            <p>Private data</p>
          </Protected>
        </AuthContext.Provider>
      </MemoryRouter>,
    );
    expect(screen.queryByText("Private data")).not.toBeInTheDocument();
    expect(screen.getByText("Sign-in service unavailable")).toBeInTheDocument();
  });
  it("navigates using real links and exposes mobile menu state", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/documents"]}>
        <AuthContext.Provider
          value={{ user: { email: "synthetic@example.test" } }}
        >
          <Routes>
            <Route
              element={
                <FinancialContext.Provider value={{ deletionPending: false }}>
                  <WorkspaceContext.Provider value={{ workspaces: [] }}>
                    <AppLayout />
                  </WorkspaceContext.Provider>
                </FinancialContext.Provider>
              }
            >
              <Route path="documents" element={<h1>Library</h1>} />
              <Route path="upload" element={<h1>Import</h1>} />
            </Route>
          </Routes>
        </AuthContext.Provider>
      </MemoryRouter>,
    );
    await user.click(screen.getByRole("button", { name: "Open navigation" }));
    expect(
      screen.getByRole("button", { name: "Open navigation" }),
    ).toHaveAttribute("aria-expanded", "true");
    await user.click(
      within(screen.getByRole("dialog")).getByRole("link", { name: "Upload" }),
    );
    expect(screen.getByRole("heading", { name: "Import" })).toBeInTheDocument();
  });
  it("opens a native labelled modal", () => {
    render(
      <Dialog title="Confirm removal" onClose={() => {}}>
        Review
      </Dialog>,
    );
    expect(
      screen.getByRole("dialog", { name: "Confirm removal" }),
    ).toHaveAttribute("open");
  });
  it("removes already-open dashboard evidence when Privacy mode is enabled", async () => {
    const metric = {
      key: "working_capital",
      value: "9007199254740993.1234",
      unit: "USD",
      calculation_id: "fixture.calculation",
      source_refs: [
        {
          document_id: "private-document",
          sheet_name: "Private ledger",
          source_rows: [6],
        },
      ],
    };
    const card = (privacy) => (
      <PreferencesContext.Provider value={{ interface: { privacy } }}>
        <MetricCard metric={metric} />
      </PreferencesContext.Provider>
    );
    const view = render(card(false));
    expect(
      screen.getByText("USD 9,007,199,254,740,993.1234"),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Evidence (1)" }));
    expect(screen.getByText("Private ledger")).toBeInTheDocument();
    view.rerender(card(true));
    expect(screen.queryByText("Private ledger")).not.toBeInTheDocument();
    expect(screen.queryByText("private-document")).not.toBeInTheDocument();
    expect(screen.queryByText("fixture.calculation")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /evidence|source/i }),
    ).not.toBeInTheDocument();
  });
});
