import { useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { WorkspaceExperienceProvider } from "../../state/WorkspaceExperienceProvider.jsx";
import { FinancialOutlet } from "./FinancialOutlet.jsx";
import { useAppAuth } from "../../app/authAdapter.js";
import { useWorkspace, useFinancialData } from "../../state/index.js";
import { workspacePath } from "../../context/interfacePreferences.js";
import { RouteContent } from "../../app/RouteContent.jsx";
import { AppLayout } from "./AppLayout.jsx";

export default function RoutedLayout({ children }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { user, signOut } = useAppAuth();
  const owned = useWorkspace();
  const { deletionPending } = useFinancialData();
  const signingOut = useRef(false);
  const segment = pathname.split("/").filter(Boolean).at(-1);
  const activePage = pathname.startsWith("/documents")
    ? "home"
    : segment === "chat"
      ? "assistant"
      : segment;
  const pathFor = (page) => workspacePath(page, owned.workspaceId);
  const currentSeparate =
    owned.workspace &&
    !owned.workspaces.some(({ id }) => id === owned.workspace.id);
  const currentFilename = owned.documents?.[0]?.original_filename;
  const pickerWorkspaces = currentSeparate
    ? [
        {
          ...owned.workspace,
          original_filename: currentFilename,
        },
        ...owned.workspaces,
      ]
    : owned.workspaces;
  async function logout() {
    if (signingOut.current) return;
    signingOut.current = true;
    const result = await signOut();
    const logoutNotice =
      result?.remoteRevoked === false || result?.localCleared === false
        ? result.error || "Sign-out could not be fully confirmed."
        : null;
    navigate("/login", { replace: true, state: { logoutNotice } });
  }
  return (
    <AppLayout
      activePage={activePage}
      pathFor={pathFor}
      onNavigate={(page) => navigate(pathFor(page))}
      user={user}
      onLogout={logout}
      selectedWorkspaceId={owned.workspaceId}
      workspaceLabel={
        deletionPending ? undefined : currentFilename || owned.workspace?.name
      }
      workspaceList={{
        paged: owned.page?.total > owned.workspaces?.length,
        items: pickerWorkspaces,
        status: owned.listStatus,
        refresh: owned.refreshWorkspaces,
      }}
      onSelectWorkspace={deletionPending ? undefined : owned.selectWorkspace}
    >
      <WorkspaceExperienceProvider>
        <RouteContent>
          <FinancialOutlet>{children}</FinancialOutlet>
        </RouteContent>
      </WorkspaceExperienceProvider>
    </AppLayout>
  );
}
