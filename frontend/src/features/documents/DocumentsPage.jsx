import { usePreferences } from "../../hooks/usePreferences.js";
import { Link } from "react-router-dom";
import { useWorkspace, useFinancialData } from "../../state/index.js";
import { Notice } from "../../components/ui/Notice.jsx";

export default function DocumentsPage() {
  const privacy = usePreferences()?.interface?.privacy;
  const state = useWorkspace();
  const { deletionPending } = useFinancialData();

  if (deletionPending)
    return (
      <Notice title="Financial data hidden during deletion">
        <Link to="/settings">Resume in Settings</Link>
      </Notice>
    );

  return (
    <section className="fg-page">
      <header className="fg-upload-heading">
        <h1>Documents</h1>
        <p>
          One document per workspace. Select a workspace to view its document.
        </p>
      </header>
      <div className="actions">
        <Link to="/upload">Upload new</Link>
        <button type="button" onClick={state.refreshWorkspaces}>
          Refresh library
        </button>
      </div>
      {state.listStatus === "loading" && <Notice title="Loading workspaces…" />}
      {state.listError && (
        <Notice
          title="Library unavailable"
          error={state.listError}
          onRetry={state.refreshWorkspaces}
        />
      )}
      {state.listStatus === "ready" && (
        <>
          <p role="status">
            {state.page.total} workspaces · showing {state.workspaces.length} on
            this page
          </p>
          {!state.workspaces.length && (
            <Notice title="No workspaces on this page">
              <p>Upload a supported document or return to an earlier page.</p>
            </Notice>
          )}
          <ul className="workspace-list">
            {state.workspaces.map((workspace) => (
              <li className="panel" key={workspace.id}>
                <h2>
                  <Link to={`/documents/${encodeURIComponent(workspace.id)}`}>
                    {privacy
                      ? "Workspace hidden"
                      : workspace.original_filename || workspace.name}
                  </Link>
                </h2>
                <p>
                  {workspace.user_type} · {workspace.document_type} ·{" "}
                  {workspace.created_at}
                </p>
                <div className="actions">
                  <Link
                    to={`/workspaces/${encodeURIComponent(workspace.id)}/dashboard`}
                  >
                    Dashboard
                  </Link>
                  <Link
                    to={`/workspaces/${encodeURIComponent(workspace.id)}/chat`}
                  >
                    Chat
                  </Link>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="actions" aria-label="Library pagination">
        <button
          type="button"
          disabled={state.offset === 0 || state.listStatus === "loading"}
          onClick={() => state.setOffset(Math.max(0, state.offset - 50))}
        >
          Previous page
        </button>
        <button
          type="button"
          disabled={
            !state.page ||
            state.offset + state.page.limit >= state.page.total ||
            state.listStatus !== "ready"
          }
          onClick={() => state.setOffset(state.offset + state.page.limit)}
        >
          Next page
        </button>
      </div>
    </section>
  );
}
