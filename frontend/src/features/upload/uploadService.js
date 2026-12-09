import { confirmedRequest } from "../../app/confirmedRequest.js";
import {
  uploadBankStatement as uploadStatementRequest,
  getWorkspaces as getWorkspacesRequest,
} from "../../services/api.js";

const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5 MiB

/**
 * Validate and upload a bank statement.
 *
 * Uses the shared API client for:
 * - Backend URL
 * - Supabase access token
 * - Multipart request
 * - Backend error handling
 */
export async function uploadBankStatement({ userType, file }) {
  if (!["personal", "business"].includes(userType)) {
    throw new Error("Please select Personal or Business account type.");
  }

  if (!file) {
    throw new Error("Please select a bank statement first.");
  }

  const fileName = file.name.toLowerCase();

  if (
    !fileName.endsWith(".csv") &&
    !fileName.endsWith(".xlsx") &&
    !fileName.endsWith(".xls")
  ) {
    throw new Error("Only CSV and XLSX files are supported.");
  }

  if (file.size === 0) {
    throw new Error("The selected file is empty.");
  }

  if (file.size > MAX_FILE_SIZE) {
    throw new Error("File size exceeds the 5 MiB limit.");
  }

  // The shared API client handles the actual authenticated upload.
  return uploadStatementRequest(file, userType);
}

/**
 * Fetch the current user's recent workspaces.
 *
 * Backend supports limit 1-100 and offset >= 0.
 */
export async function getWorkspaces({ limit = 50, offset = 0 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("Workspace limit must be between 1 and 100.");
  }

  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error("Workspace offset cannot be negative.");
  }

  return getWorkspacesRequest(limit, offset);
}

export { MAX_FILE_SIZE };
/** Local eligibility only; the server validates encoding, workbook safety and layout. */
export function validateUpload({ userType, documentType, file }) {
  if (!["personal", "business"].includes(userType))
    throw new Error("Select Personal or Business.");
  if (
    !["bank_statement", "balance_sheet"].includes(documentType) ||
    (userType === "personal" && documentType !== "bank_statement")
  )
    throw new Error("Personal workspaces support bank statements only.");
  if (!file) throw new Error("Select a CSV or XLSX file.");
  if (
    !/\.(csv|xlsx)$/i.test(file.name) &&
    !(documentType === "bank_statement" && /\.xls$/i.test(file.name))
  )
    throw new Error(
      "Only CSV and XLSX files are supported. Bank statements also support XLS.",
    );
  if (!file.size) throw new Error("The selected file is empty.");
  if (file.size > MAX_FILE_SIZE)
    throw new Error("Choose a file at most 5 MiB (5,242,880 bytes).");
}
/** Exactly three multipart fields; browser supplies the Content-Type boundary. */
export function buildUploadForm(values) {
  validateUpload(values);
  const form = new FormData();
  form.append("user_type", values.userType);
  form.append("document_type", values.documentType);
  form.append("file", values.file);
  return form;
}
export async function uploadDocument(values, signal) {
  const result = await confirmedRequest(
    "/upload",
    { method: "POST", body: buildUploadForm(values), signal },
    201,
  );
  if (
    ![result?.workspace?.id, result?.document?.id].every(
      (id) => typeof id === "string" && /^[\w-]+$/.test(id),
    ) ||
    result.document.status !== "parsed"
  )
    throw Object.assign(
      new Error(
        "Upload completion could not be verified. Review recent attempts.",
      ),
      { code: "unconfirmed_response" },
    );
  return result;
}
