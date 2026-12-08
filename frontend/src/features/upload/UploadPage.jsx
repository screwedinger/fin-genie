import { useToast } from "../../hooks/useToast.js";
import { usePreferences } from "../../hooks/usePreferences.js";
import RecoveryPanel from "./RecoveryPanel.jsx";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { UploadDocumentScreen } from "./UploadDocumentScreen.jsx";
import { useAppAuth } from "../../app/authAdapter.js";
import {
  mutationTransportAvailable,
  operationError,
} from "../../app/confirmedRequest.js";
import { useFinancialData, useWorkspace } from "../../state/index.js";
import { Notice } from "../../components/ui/Notice.jsx";
import { uploadDocument, validateUpload } from "./uploadService.js";
export default function UploadPage() {
  const notify = useToast();
  const privacy = usePreferences()?.interface?.privacy;
  const { user } = useAppAuth();
  const { financialEpoch, deletionPending } = useFinancialData();
  const { refreshWorkspaces, workspaces, listStatus, listError } =
    useWorkspace();
  const navigate = useNavigate();
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [now, setNow] = useState(Date.now());
  const lock = useRef(false);
  const controller = useRef(null);
  const scope = `${user?.id}:${financialEpoch}:${deletionPending}`;
  const current = useRef(scope);
  current.current = scope;
  useEffect(() => {
    current.current = scope;
    return () => {
      current.current = null;
      controller.current?.abort();
    };
  }, [scope]);
  useEffect(() => {
    if (!cooldown) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [cooldown]);
  const submit = async (values) => {
    if (lock.current || deletionPending || uncertain || cooldown > Date.now())
      return;
    try {
      validateUpload(values);
    } catch (problem) {
      setError(operationError(problem));
      return;
    }
    lock.current = true;
    setBusy(true);
    setError(null);
    const stamp = scope;
    controller.current = new AbortController();
    try {
      const result = await uploadDocument(values, controller.current.signal);
      if (current.current !== stamp) return;
      refreshWorkspaces();
      notify("Document uploaded. Opening its dashboard.");
      navigate(
        `/workspaces/${encodeURIComponent(result.workspace.id)}/dashboard?documentId=${encodeURIComponent(result.document.id)}`,
      );
    } catch (problem) {
      if (current.current !== stamp) return;
      const normalized = operationError(problem);
      setError(normalized);
      notify("Upload not confirmed.", "error");
      if (normalized.status === 429) {
        const receivedAt = Date.now();
        setNow(receivedAt);
        setCooldown(receivedAt + (normalized.retryAfterSeconds ?? 60) * 1000);
      }
      if (
        normalized.code !== "transport_unavailable" &&
        (!normalized.status ||
          normalized.status >= 500 ||
          normalized.code === "unconfirmed_response")
      )
        setUncertain(true);
    } finally {
      lock.current = false;
      if (current.current === stamp) setBusy(false);
    }
  };
  if (deletionPending)
    return (
      <Notice title="Uploads paused during deletion">
        <Link to="/settings">Resume deletion in Settings</Link>
      </Notice>
    );
  return (
    <UploadDocumentScreen
      busy={busy}
      privacy={privacy}
      disabled={uncertain || cooldown > now || !mutationTransportAvailable()}
      onSubmit={submit}
      onSelectionChange={() => {
        if (!uncertain && cooldown <= Date.now()) setError(null);
      }}
      warning={
        !mutationTransportAvailable() && (
          <Notice
            title="Uploads unavailable"
            error="The authenticated connection is awaiting a response-confirmation update. No file will be sent."
          />
        )
      }
      feedback={
        <>
          {error && (
            <Notice title="Upload not confirmed" error={error.message}>
              {error.attemptId && <p>Attempt ID: {error.attemptId}</p>}
              {error.status === 401 && (
                <p>
                  <Link to="/login?reauth=1" state={{ returnTo: "/upload" }}>
                    Sign in again
                  </Link>{" "}
                  with the same account before reviewing the attempt.
                </p>
              )}
              {["data_deletion_in_progress", "data_deletion_pending"].includes(
                error.code,
              ) && <Link to="/settings">Resume deletion in Settings</Link>}
              {cooldown > now && (
                <p>
                  Wait {Math.ceil((cooldown - now) / 1000)} seconds before
                  another deliberate submission.
                </p>
              )}
            </Notice>
          )}
          {uncertain && (
            <Notice title="The upload may have completed">
              <p>
                Do not resubmit this file. Review recent upload attempts,
                including when the response and attempt ID were lost.
              </p>
            </Notice>
          )}
        </>
      }
      recent={
        <section
          className="upload-recent-documents"
          aria-label="Recent documents"
        >
          <div className="upload-section-heading">
            <h2>Recent documents</h2>
            <button
              className="fg-button upload-refresh-button"
              type="button"
              disabled={listStatus === "loading"}
              onClick={refreshWorkspaces}
            >
              <span aria-hidden="true">↻</span> Refresh
            </button>
          </div>
          {listStatus === "loading" && (
            <div role="status">
              Loading recent documents…
              <div className="fg-recent-skeleton" aria-hidden="true">
                <div className="fg-skeleton" />
                <div className="fg-skeleton" />
              </div>
            </div>
          )}
          {listError && (
            <Notice
              title="Recent documents unavailable"
              error={listError}
              onRetry={refreshWorkspaces}
            />
          )}
          {listStatus === "ready" && !workspaces.length && (
            <p>No documents on this page.</p>
          )}
          <ul>
            {(workspaces ?? []).map((workspace) => (
              <li key={workspace.id}>
                <Link to={`/documents/${encodeURIComponent(workspace.id)}`}>
                  {privacy
                    ? "Document hidden"
                    : workspace.original_filename || workspace.name}
                </Link>
              </li>
            ))}
          </ul>
          <Link to="/documents">View document library</Link>
        </section>
      }
    >
      <RecoveryPanel
        key={`${user?.id}:${financialEpoch}`}
        knownAttemptId={error?.attemptId}
      />
    </UploadDocumentScreen>
  );
}
