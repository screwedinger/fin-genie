import { useRef, useState } from "react";
import { validateUpload } from "./uploadService.js";
import "./UploadPage.css";

export function UploadDocumentScreen({
  demo = false,
  busy = false,
  disabled = false,
  privacy,
  onSubmit,
  onSelectionChange,
  warning,
  recent,
  feedback,
  children,
}) {
  const [userType, setUserType] = useState("personal");
  const [documentType, setDocumentType] = useState("bank_statement");
  const [file, setFile] = useState(null);
  const [selectionError, setSelectionError] = useState("");
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);

  const values = { userType, documentType, file };
  let fileError = "";
  if (file) {
    try {
      validateUpload(values);
    } catch (error) {
      fileError = error.message;
    }
  }

  function choose(candidate) {
    if (busy) return;
    onSelectionChange?.();
    setFile(candidate);
    setSelectionError("");
  }

  function drop(event) {
    event.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    if (busy) return;
    const files = event.dataTransfer.files;
    if (files.length !== 1) {
      choose(null);
      setSelectionError("Choose exactly one file.");
      return;
    }
    choose(files[0]);
  }

  function submit(event) {
    event.preventDefault();
    if (busy || disabled || fileError) return;
    if (!demo && !file) {
      setSelectionError("Select a CSV or XLSX file.");
      return;
    }
    onSubmit(values);
  }

  return (
    <section className="fg-page fg-upload-page">
      <header className="fg-upload-heading">
        <h1>Upload document</h1>
        <p>
          Choose a workspace and add a bank statement or business balance sheet.
        </p>
      </header>
      {demo && (
        <aside
          className="fg-upload-simulation"
          aria-label="Synthetic upload simulation"
        >
          <strong>Synthetic upload simulation</strong>
          <p>
            Try the upload controls with a built-in sample or a file you select.
            The demo checks file type and size locally, then opens the built-in
            sample. It does not read, save, or send your file.
          </p>
        </aside>
      )}
      {warning}
      <form className="panel upload-document-form" onSubmit={submit}>
        <fieldset disabled={busy}>
          <legend>Document selection</legend>
          <label>
            Workspace type
            <select
              value={userType}
              onChange={(event) => {
                setUserType(event.target.value);
                if (event.target.value === "personal")
                  setDocumentType("bank_statement");
              }}
            >
              <option value="personal">Personal</option>
              <option value="business">Business</option>
            </select>
          </label>
          <label>
            Document type
            <select
              value={documentType}
              onChange={(event) => setDocumentType(event.target.value)}
            >
              <option value="bank_statement">Bank statement</option>
              {userType === "business" && (
                <option value="balance_sheet">Balance sheet</option>
              )}
            </select>
          </label>
          <div
            className="drop-zone"
            data-dragging={dragging && !busy ? "true" : undefined}
            onDragEnter={(event) => {
              if (
                busy ||
                !Array.from(event.dataTransfer.types ?? []).includes("Files")
              )
                return;
              event.preventDefault();
              dragDepth.current++;
              setDragging(true);
            }}
            onDragLeave={() => {
              dragDepth.current = Math.max(0, dragDepth.current - 1);
              if (!dragDepth.current) setDragging(false);
            }}
            onDragOver={(event) => {
              event.preventDefault();
              event.dataTransfer.dropEffect = busy ? "none" : "copy";
            }}
            onDrop={drop}
          >
            <label className="fg-upload-file-picker">
              <span>{file ? "Replace file" : "Choose file"}</span>
              <input
                type="file"
                accept={
                  values.documentType === "bank_statement"
                    ? ".csv,.xls,.xlsx"
                    : ".csv,.xlsx"
                }
                className="fg-hidden-file-input"
                aria-describedby={
                  fileError || selectionError
                    ? "fg-upload-file-rules fg-upload-file-error"
                    : "fg-upload-file-rules"
                }
                aria-invalid={Boolean(fileError || selectionError) || undefined}
                onChange={(event) => {
                  const picked = event.target.files[0];
                  if (picked) choose(picked);
                  event.target.value = "";
                }}
              />
            </label>
            <p id="fg-upload-file-rules">Or drop one file here.</p>
            <p>
              CSV or XLSX, plus legacy XLS for bank statements. Up to 5 MiB.
            </p>
            <div
              className="fg-upload-file-summary"
              aria-live="polite"
              aria-atomic="true"
            >
              {file && (
                <>
                  <p className="fg-upload-file-name">
                    {privacy ? "File selected" : file.name}
                  </p>
                  <p>{file.size.toLocaleString()} bytes</p>
                  <p
                    className="fg-upload-eligibility"
                    data-invalid={fileError ? "true" : undefined}
                  >
                    {fileError
                      ? "File cannot be uploaded."
                      : demo
                        ? "Eligible for simulation."
                        : "Ready to upload."}
                  </p>
                </>
              )}
            </div>
            {file && (
              <div className="fg-upload-selected-file">
                <button
                  type="button"
                  className="fg-button"
                  onClick={() => choose(null)}
                >
                  Remove file
                </button>
              </div>
            )}
          </div>
          {(fileError || selectionError) && (
            <p
              id="fg-upload-file-error"
              className="fg-upload-file-error"
              role="alert"
            >
              {fileError || selectionError}
            </p>
          )}
          <button
            type="submit"
            className="fg-button fg-button--primary upload-submit-button"
            disabled={busy || disabled || Boolean(fileError)}
          >
            {busy
              ? "Processing…"
              : demo
                ? "Simulate upload"
                : "Upload document"}
          </button>
        </fieldset>
        {busy && (
          <p className="fg-upload-processing" role="status">
            <span
              className="fg-upload-processing-indicator"
              aria-hidden="true"
            />
            Uploading and processing your document. The dashboard opens when the
            upload is confirmed.
          </p>
        )}
      </form>
      {feedback}
      {recent}
      {children}
    </section>
  );
}
