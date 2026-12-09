import { StrictMode } from "react";
import { it, expect, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { AuthContext } from "../../context/authContextDefinition.js";
import { FinancialContext, WorkspaceContext } from "../../state/contexts.js";
import { apiRequestWithResponse } from "../../services/api.js";
import {
  getWorkspaces,
  uploadBankStatement,
  MAX_FILE_SIZE,
} from "./uploadService.js";
import {
  buildUploadForm,
  validateUpload,
  uploadDocument,
} from "./uploadService.js";
import UploadPage from "./UploadPage.jsx";
vi.mock("../../services/api.js", () => ({
  apiRequestWithResponse: vi.fn(),
  apiRequest: vi.fn(),
  uploadBankStatement: vi.fn(),
  getWorkspaces: vi.fn(),
}));
import {
  getWorkspaces as getWorkspacesRequest,
  uploadBankStatement as uploadBankStatementRequest,
} from "../../services/api.js";
const values = (
  file = new File(["date,amount\n2026-01-01,0"], "synthetic.csv"),
) => ({ userType: "personal", documentType: "bank_statement", file });
const refreshWorkspaces = vi.fn();
it("validates and forwards the supported legacy upload shapes", async () => {
  uploadBankStatementRequest.mockReset().mockResolvedValue({ ok: true });
  const exactLimit = { name: "Statement.XLSX", size: MAX_FILE_SIZE };
  await expect(
    uploadBankStatement({ userType: "business", file: exactLimit }),
  ).resolves.toEqual({ ok: true });
  expect(uploadBankStatementRequest).toHaveBeenCalledWith(
    exactLimit,
    "business",
  );

  await expect(
    uploadBankStatement({ userType: "other", file: exactLimit }),
  ).rejects.toThrow("Please select Personal or Business account type.");
  await expect(
    uploadBankStatement({ userType: "personal", file: null }),
  ).rejects.toThrow("Please select a bank statement first.");
  for (const file of [
    { name: "statement.xlsb", size: 1 },
    { name: "empty.csv", size: 0 },
    { name: "large.csv", size: MAX_FILE_SIZE + 1 },
  ])
    await expect(
      uploadBankStatement({ userType: "personal", file }),
    ).rejects.toThrow();
  expect(uploadBankStatementRequest).toHaveBeenCalledTimes(1);
});
it("validates and forwards workspace pagination defaults and bounds", async () => {
  getWorkspacesRequest.mockReset().mockResolvedValue({ items: [] });
  await expect(getWorkspaces()).resolves.toEqual({ items: [] });
  expect(getWorkspacesRequest).toHaveBeenCalledWith(50, 0);
  await getWorkspaces({ limit: 100, offset: 4 });
  expect(getWorkspacesRequest).toHaveBeenLastCalledWith(100, 4);
  for (const options of [
    { limit: 0 },
    { limit: 101 },
    { limit: 1.5 },
    { offset: -1 },
    { offset: 0.5 },
  ])
    await expect(getWorkspaces(options)).rejects.toThrow();
  expect(getWorkspacesRequest).toHaveBeenCalledTimes(2);
});
it("checks exact byte limit and eligible combinations", () => {
  expect(() => validateUpload(values())).not.toThrow();
  expect(() =>
    validateUpload(values({ name: "exact.XLSX", size: MAX_FILE_SIZE })),
  ).not.toThrow();
  for (const file of [
    null,
    { name: "x.csv", size: 0 },
    { name: "x.csv", size: MAX_FILE_SIZE + 1 },
    { name: "x.xlsm", size: 1 },
    { name: "x.pdf", size: 1 },
    { name: "x.xlsb", size: 1 },
  ])
    expect(() => validateUpload(values(file))).toThrow();
  expect(() => validateUpload({ ...values(), userType: "other" })).toThrow(
    "Select Personal or Business.",
  );
  expect(() =>
    validateUpload({ ...values(), documentType: "balance_sheet" }),
  ).toThrow();
  expect(() =>
    validateUpload({
      ...values(),
      userType: "business",
      documentType: "balance_sheet",
    }),
  ).not.toThrow();
});
it("sends exactly three multipart fields without a manual Content-Type", async () => {
  const form = buildUploadForm(values());
  expect([...form.keys()]).toEqual(["user_type", "document_type", "file"]);
  apiRequestWithResponse.mockResolvedValue({
    status: 201,
    data: {
      workspace: { id: "original-w" },
      document: { id: "original-d", status: "parsed" },
    },
  });
  await uploadDocument(values());
  const [path, options] = apiRequestWithResponse.mock.calls.at(-1);
  expect(path).toBe("/upload");
  expect(options.headers).toBeUndefined();
  expect([...options.body.keys()]).toHaveLength(3);
});
it("rejects a 200 upload response even with success-shaped JSON", async () => {
  apiRequestWithResponse.mockResolvedValue({
    status: 200,
    data: { workspace: { id: "w" }, document: { id: "d", status: "parsed" } },
  });
  await expect(uploadDocument(values())).rejects.toMatchObject({
    code: "unconfirmed_response",
  });
});
it("requires both returned IDs and parsed status after a confirmed upload", async () => {
  apiRequestWithResponse.mockReset().mockResolvedValue({
    status: 201,
    data: { workspace: { id: "w" }, document: { id: "d", status: "failed" } },
  });
  await expect(uploadDocument(values())).rejects.toMatchObject({
    code: "unconfirmed_response",
  });
  apiRequestWithResponse.mockResolvedValue({
    status: 201,
    data: { workspace: { id: "w" }, document: { status: "parsed" } },
  });
  await expect(uploadDocument(values())).rejects.toMatchObject({
    code: "unconfirmed_response",
  });
});
function ReturnedDashboard() {
  const { pathname, search } = useLocation();
  return (
    <>
      <h1>Returned workspace dashboard</h1>
      <p>{pathname + search}</p>
    </>
  );
}
function mount({ strict = false, epoch = 0 } = {}) {
  const content = (
    <MemoryRouter initialEntries={["/upload"]}>
      <AuthContext.Provider value={{ user: { id: "a" } }}>
        <FinancialContext.Provider
          value={{ financialEpoch: epoch, deletionPending: false }}
        >
          <WorkspaceContext.Provider
            value={{ refreshWorkspaces, workspaces: [], listStatus: "ready" }}
          >
            <Routes>
              <Route path="/upload" element={<UploadPage />} />
              <Route
                path="/workspaces/:id/dashboard"
                element={<ReturnedDashboard />}
              />
            </Routes>
          </WorkspaceContext.Provider>
        </FinancialContext.Provider>
      </AuthContext.Provider>
    </MemoryRouter>
  );
  return render(strict ? <StrictMode>{content}</StrictMode> : content);
}
it("visually hides the native picker and exposes a styled refresh control", async () => {
  refreshWorkspaces.mockClear();
  mount();
  expect(screen.getByLabelText("Choose file")).toHaveClass(
    "fg-hidden-file-input",
  );
  expect(screen.getByRole("button", { name: "Upload document" })).toHaveClass(
    "upload-submit-button",
  );
  const refresh = screen.getByRole("button", { name: "Refresh" });
  expect(refresh).toHaveClass("upload-refresh-button");
  await userEvent.click(refresh);
  expect(refreshWorkspaces).toHaveBeenCalledOnce();
});
it("prevents duplicate submissions and navigates only on confirmed original IDs", async () => {
  let finish;
  apiRequestWithResponse.mockReset().mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  mount();
  const user = userEvent.setup();
  const selected = new File(
    ["date,amount\n2026-01-01,0"],
    "picked-statement.csv",
  );
  await user.upload(screen.getByLabelText("Choose file"), selected);
  await user.dblClick(screen.getByRole("button", { name: "Upload document" }));
  expect(apiRequestWithResponse).toHaveBeenCalledTimes(1);
  const [path, request] = apiRequestWithResponse.mock.calls[0];
  expect(path).toBe("/upload");
  expect(request.method).toBe("POST");
  expect(request.body.get("user_type")).toBe("personal");
  expect(request.body.get("document_type")).toBe("bank_statement");
  expect(request.body.get("file")).toBe(selected);
  expect(screen.getByRole("status")).toHaveTextContent(
    "Uploading and processing",
  );
  finish({
    status: 201,
    data: {
      workspace: { id: "original-w" },
      document: { id: "original-d", status: "parsed" },
    },
  });
  expect(
    await screen.findByText("Returned workspace dashboard"),
  ).toBeInTheDocument();
  expect(
    screen.getByText("/workspaces/original-w/dashboard?documentId=original-d"),
  ).toBeInTheDocument();
});
it("holds an uncertain upload without automatic replay", async () => {
  apiRequestWithResponse
    .mockReset()
    .mockRejectedValue(new TypeError("Network interrupted"));
  mount();
  const user = userEvent.setup();
  await user.upload(screen.getByLabelText("Choose file"), values().file);
  await user.click(screen.getByRole("button", { name: "Upload document" }));
  expect(
    await screen.findByText("The upload may have completed"),
  ).toBeInTheDocument();
  await waitFor(() => expect(apiRequestWithResponse).toHaveBeenCalledTimes(1));
  expect(
    screen.getByRole("button", { name: "Upload document" }),
  ).toBeDisabled();
});

it("retains the response guard during Strict Mode effect remounts", async () => {
  apiRequestWithResponse.mockReset().mockResolvedValue({
    status: 201,
    data: {
      workspace: { id: "w" },
      document: { id: "d", status: "parsed" },
    },
  });
  mount({ strict: true });
  const user = userEvent.setup();
  await user.upload(screen.getByLabelText("Choose file"), values().file);
  await user.click(screen.getByRole("button", { name: "Upload document" }));
  expect(
    await screen.findByText("Returned workspace dashboard"),
  ).toBeInTheDocument();
});
it("ignores an upload result after navigation unmounts the form", async () => {
  let finish;
  apiRequestWithResponse.mockReset().mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const view = mount();
  const user = userEvent.setup();
  await user.upload(screen.getByLabelText("Choose file"), values().file);
  await user.click(screen.getByRole("button", { name: "Upload document" }));
  const options = apiRequestWithResponse.mock.calls[0][1];
  view.unmount();
  expect(options.signal.aborted).toBe(true);
  await act(async () =>
    finish({
      status: 201,
      data: {
        workspace: { id: "old" },
        document: { id: "old", status: "parsed" },
      },
    }),
  );
  expect(
    screen.queryByText("Returned workspace dashboard"),
  ).not.toBeInTheDocument();
});
it("preserves attempt IDs and locks submissions during a rate-limit cooldown", async () => {
  apiRequestWithResponse.mockReset().mockRejectedValue(
    Object.assign(new Error("Slow down"), {
      status: 429,
      retryAfterSeconds: 30,
      rawDetail: { attempt_id: "attempt-1" },
    }),
  );
  mount();
  const user = userEvent.setup();
  await user.upload(screen.getByLabelText("Choose file"), values().file);
  await user.click(screen.getByRole("button", { name: "Upload document" }));
  expect(await screen.findByText("Attempt ID: attempt-1")).toBeInTheDocument();
  expect(screen.getByText(/Wait 30 seconds/)).toBeInTheDocument();
  await user.upload(screen.getByLabelText("Replace file"), values().file);
  expect(screen.getByText(/Wait \d+ seconds/)).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Upload document" }),
  ).toBeDisabled();
});
it("accepts business balance sheets and resets personal selection to bank statements", async () => {
  apiRequestWithResponse.mockReset();
  mount();
  const user = userEvent.setup();
  await user.selectOptions(screen.getByLabelText("Workspace type"), "business");
  await user.selectOptions(
    screen.getByLabelText("Document type"),
    "balance_sheet",
  );
  await user.selectOptions(screen.getByLabelText("Workspace type"), "personal");
  expect(screen.getByLabelText("Document type")).toHaveValue("bank_statement");
  expect(
    screen.queryByRole("option", { name: "Balance sheet" }),
  ).not.toBeInTheDocument();
  fireEvent.drop(screen.getByText("Or drop one file here.").parentElement, {
    dataTransfer: { files: [values().file, values().file] },
  });
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Choose exactly one file",
  );
  expect(apiRequestWithResponse).not.toHaveBeenCalled();
});

it("gives immediate feedback for a chosen, replaced or reselected file and blocks an invalid replacement", async () => {
  apiRequestWithResponse.mockReset();
  const user = userEvent.setup({ applyAccept: false });
  mount();
  const file = values().file;
  await user.upload(screen.getByLabelText("Choose file"), file);
  expect(screen.getByText("synthetic.csv")).toBeInTheDocument();
  expect(screen.getByText(`${file.size} bytes`)).toBeInTheDocument();
  expect(screen.getByText("Ready to upload.")).toBeInTheDocument();
  const replacement = screen.getByLabelText("Replace file");
  await user.upload(replacement, file);
  expect(screen.getByText("Ready to upload.")).toBeInTheDocument();
  await user.upload(replacement, new File([], "empty.xlsx"));
  expect(screen.getByText("empty.xlsx")).toBeInTheDocument();
  expect(screen.getByText("0 bytes")).toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent(
    "The selected file is empty.",
  );
  expect(
    screen.getByRole("button", { name: "Upload document" }),
  ).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Remove file" }));
  expect(screen.queryByText(/empty.xlsx/)).not.toBeInTheDocument();
  expect(screen.getByLabelText("Choose file")).toBeInTheDocument();
  expect(apiRequestWithResponse).not.toHaveBeenCalled();
});

it("shows when a dragged file is accepted and keeps the actual file when changing document type", async () => {
  apiRequestWithResponse.mockReset().mockRejectedValue(
    Object.assign(new Error("Required worksheet is missing."), {
      status: 422,
    }),
  );
  const user = userEvent.setup();
  mount();
  const file = new File(["fixture input"], "company.xlsx");
  const zone = screen.getByText("Or drop one file here.").parentElement;
  const dataTransfer = { types: ["Files"], files: [file] };
  fireEvent.dragEnter(zone, { dataTransfer });
  expect(zone).toHaveAttribute("data-dragging", "true");
  fireEvent.drop(zone, { dataTransfer });
  expect(zone).not.toHaveAttribute("data-dragging");
  expect(screen.getByText(/company.xlsx/)).toBeInTheDocument();
  await user.selectOptions(screen.getByLabelText("Workspace type"), "business");
  await user.selectOptions(
    screen.getByLabelText("Document type"),
    "balance_sheet",
  );
  expect(screen.getByText("Ready to upload.")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Upload document" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Required worksheet is missing.",
  );
  const [, request] = apiRequestWithResponse.mock.calls[0];
  expect(request.body.get("document_type")).toBe("balance_sheet");
  expect(request.body.get("file")).toBe(file);
  expect(screen.getByRole("button", { name: "Upload document" })).toBeEnabled();
  expect(
    screen.queryByText("Returned workspace dashboard"),
  ).not.toBeInTheDocument();
});

it.each([17, "../other", "   "])(
  "rejects unsafe confirmation IDs (%s)",
  async (id) => {
    apiRequestWithResponse.mockReset().mockResolvedValue({
      status: 201,
      data: {
        workspace: { id },
        document: { id: "document", status: "parsed" },
      },
    });
    await expect(uploadDocument(values())).rejects.toMatchObject({
      code: "unconfirmed_response",
    });
  },
);
