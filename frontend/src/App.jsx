import { lazy } from "react";
import { WorkspaceFeature } from "./app/WorkspaceFeature.jsx";
import {
  Outlet,
  BrowserRouter,
  Link,
  Navigate,
  Route,
  Routes,
  useInRouterContext,
  useLocation,
} from "react-router-dom";
import { AuthEntry, Protected } from "./app/AuthBoundary.jsx";
import { useAppAuth } from "./app/authAdapter.js";
import { OwnerPage } from "./app/routeRegistry.jsx";
import { useWorkspace } from "./state/index.js";
import { AppProviders } from "./state/AppProviders.jsx";
import { ToastProvider } from "./components/layout/ToastProvider.jsx";
import {
  DemoPreferences,
  AuthPagePreferences,
} from "./state/PreferencesProvider.jsx";
import { usePreferences } from "./hooks/usePreferences.js";
import { landingPage, workspacePath } from "./context/interfacePreferences.js";
import { Notice } from "./components/ui/Notice.jsx";
import { RouteContent } from "./app/RouteContent.jsx";

const RoutedLayout = lazy(() => import("./components/layout/RoutedLayout.jsx"));
const DemoPage = lazy(() => import("./features/demo/DemoPage.jsx"));
const DocumentsPage = lazy(
  () => import("./features/documents/DocumentsPage.jsx"),
);
const DocumentDetail = lazy(
  () => import("./features/documents/DocumentDetail.jsx"),
);
const UploadPage = lazy(() => import("./features/upload/UploadPage.jsx"));
const SettingsPage = lazy(() => import("./features/settings/SettingsPage.jsx"));
function SelectedWorkspace({ view }) {
  const workspace = useWorkspace();
  const location = useLocation();
  const workspaceId =
    workspace.workspaceId ??
    (typeof location.state?.workspaceId === "string"
      ? location.state.workspaceId
      : null);
  return workspaceId ? (
    <Navigate
      to={`/workspaces/${encodeURIComponent(workspaceId)}/${view}`}
      replace
    />
  ) : view === "chat" ? (
    <OwnerPage feature="assistant" name="ChatPage" />
  ) : (
    <Notice title="Choose a workspace">
      <Link to="/documents">Open documents to select a workspace</Link>
    </Notice>
  );
}
function Landing() {
  const owned = useWorkspace();
  const page = landingPage(
    usePreferences()?.interface?.landingPage,
    Boolean(owned.workspace),
    owned.workspace?.document_type,
  );
  return <Navigate replace to={workspacePath(page, owned.workspaceId)} />;
}
function PrivateApp() {
  const { user } = useAppAuth();
  return (
    <Protected>
      <ToastProvider scope={user?.id}>
        <AppProviders key={user?.id ?? "signed-out"}>
          <RouteContent>
            <RoutedLayout />
          </RouteContent>
        </AppProviders>
      </ToastProvider>
    </Protected>
  );
}
function AppRoutes() {
  return (
    <Routes>
      <Route
        element={
          <AuthPagePreferences>
            <RouteContent>
              <Outlet />
            </RouteContent>
          </AuthPagePreferences>
        }
      >
        <Route path="/login" element={<AuthEntry />} />
        <Route
          path="/signup"
          element={
            import.meta.env?.VITE_OWNER_ONLY === "true" ? (
              <Navigate to="/login" replace />
            ) : (
              <AuthEntry signup />
            )
          }
        />
        <Route
          path="/forgot-password"
          element={<OwnerPage feature="auth" name="ForgotPasswordPage" />}
        />
        <Route
          path="/reset-password"
          element={<OwnerPage feature="auth" name="ResetPasswordPage" />}
        />
        <Route
          path="/auth/callback"
          element={<OwnerPage feature="auth" name="AuthCallbackPage" />}
        />
      </Route>
      <Route
        path="/demo"
        element={
          <ToastProvider scope="demo">
            <DemoPreferences>
              <RouteContent>
                <DemoPage />
              </RouteContent>
            </DemoPreferences>
          </ToastProvider>
        }
      />
      <Route
        path="/demo-unavailable"
        element={<Navigate to="/demo" replace />}
      />
      <Route element={<PrivateApp />}>
        <Route index element={<Landing />} />
        <Route path="/documents" element={<DocumentsPage />} />
        <Route path="/upload" element={<UploadPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route
          path="/dashboard"
          element={<SelectedWorkspace view="dashboard" />}
        />
        <Route
          path="/transactions"
          element={<SelectedWorkspace view="transactions" />}
        />
        <Route path="/summary" element={<SelectedWorkspace view="summary" />} />
        <Route path="/assistant" element={<SelectedWorkspace view="chat" />} />
        <Route
          path="/chat-history"
          element={<SelectedWorkspace view="chat" />}
        />
        <Route path="/documents/:workspaceId" element={<DocumentDetail />} />
        <Route
          path="/workspaces/:workspaceId/dashboard"
          element={
            <WorkspaceFeature feature="dashboard" name="DashboardPage" />
          }
        />
        <Route
          path="/workspaces/:workspaceId/chat"
          element={<WorkspaceFeature feature="assistant" name="ChatPage" />}
        />
        <Route
          path="/workspaces/:workspaceId/summary"
          element={<WorkspaceFeature feature="summary" name="SummaryPage" />}
        />
        <Route
          path="/workspaces/:workspaceId/transactions"
          element={
            <WorkspaceFeature feature="transactions" name="TransactionsPage" />
          }
        />
        <Route
          path="*"
          element={
            <Notice title="Page not found">
              <Link to="/documents">Open documents</Link>
            </Notice>
          }
        />
      </Route>
    </Routes>
  );
}
export function App() {
  const hasRouter = useInRouterContext();
  return hasRouter ? (
    <AppRoutes />
  ) : (
    <BrowserRouter>
      <AppRoutes />
    </BrowserRouter>
  );
}
export default App;
