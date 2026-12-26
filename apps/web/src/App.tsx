import TasksPage, { TaskPage } from "./pages/tasks/tasks-page";
import FilesPage from "./pages/files/files-page";
import { lazy, Suspense } from "react";
import { createBrowserRouter, Navigate, Outlet, Route, RouterProvider, createRoutesFromElements, useLocation } from "react-router-dom";
import { legacyRedirect, paths, readTaskId } from "./app/routes";
import { useShellNavigation } from "./app/use-shell-navigation";
import AppLayout from "./pages/app-layout";
import ChatPage from "./pages/chat/chat-page";
import BotsPage from "./pages/bots/bots-page";
import BotPage from "./pages/bots/bot-page";
import GroupsPage from "./pages/groups/groups-page";
import GroupPage from "./pages/groups/group-page";
import SettingsLayout from "./pages/settings/settings-layout";
import AccountPage from "./pages/settings/account";
import AdminPage from "./pages/admin/admin-page";
import NotFoundPage from "./pages/not-found";
import IntegrationCallbackPage from "./pages/integration-callback";
import { TooltipProvider } from "./components/ui/tooltip";
const WorkspaceProvidersPage = lazy(() => import("./pages/settings/workspace-providers"));
const ProvidersPage = lazy(() => import("./pages/settings/providers"));
const VoiceSettingsPage = lazy(() => import("./pages/settings/voice"));
const SkillsPage = lazy(() => import("./pages/settings/skills"));
const ApprovalsPage = lazy(() => import("./pages/settings/governance").then((page) => ({ default: page.ApprovalsPage })));
const AuditPage = lazy(() => import("./pages/settings/governance").then((page) => ({ default: page.AuditPage })));
const NotificationsPage = lazy(() => import("./pages/settings/notifications"));
const DevicesPage = lazy(() => import("./pages/settings/devices"));
const VaultPage = lazy(() => import("./pages/settings/vault"));

/** Old links redirect once. */
function Root() {
  const location = useLocation();
  const redirect = legacyRedirect(location.pathname, location.search);
  if (redirect) return <Navigate to={redirect.includes("#") ? redirect : redirect + location.hash} replace />;
  return <Suspense fallback={<p role="status" className="p-4">Loading…</p>}><Outlet /></Suspense>;
}
/** One chat page for `/`, `/b/<bot>`, `/c/new` and `/c/<thread>`: moving between them keeps it (and a running chat) mounted. */
function ChatRoute() {
  const { state } = useShellNavigation();
  return state.chat ? <ChatPage chat={state.chat} /> : <NotFoundPage />;
}
/** `/bots`, `/bots/<bot>` and `/bots/<bot>/<section>`: one bot page across its sections. */
function BotsRoute() {
  const { state } = useShellNavigation();
  if (state.bots?.kind === "roster") return <BotsPage />;
  return state.bots?.kind === "bot" ? <BotPage url={state.bots} /> : <NotFoundPage />;
}
/** `/groups` and `/groups/<channel>`. */
function GroupsRoute() {
  const { state } = useShellNavigation();
  if (state.groups?.kind === "list") return <GroupsPage />;
  return state.groups?.kind === "group" ? <GroupPage channelId={state.groups.channelId} /> : <NotFoundPage />;
}
function TaskRoute() {
  const { pathname } = useLocation();
  const id = readTaskId(pathname);
  return <TaskPage key={id} id={id} />;
}
function SettingsRoute() {
  const { state } = useShellNavigation();
  switch (state.settings) {
    case "general": case "connections": case "secrets": return <AccountPage section={state.settings} />;
    case "workspace-providers": return <WorkspaceProvidersPage />;
    case "providers": return <ProvidersPage />;
    case "voice": return <VoiceSettingsPage />;
    case "skills": return <SkillsPage />;
    case "notifications": return <NotificationsPage />;
    case "devices": return <DevicesPage />;
    case "vault": return <VaultPage />;
    case "approvals": return <ApprovalsPage />;
    case "audit": return <AuditPage />;
    default: return <NotFoundPage />;
  }
}
function AdminRoute() {
  const { state } = useShellNavigation();
  return state.admin ? <AdminPage section={state.admin} /> : <NotFoundPage />;
}

/** A data router: drafts in bot and account settings hold a route change (useBlocker). */
const router = createBrowserRouter(createRoutesFromElements(
  <Route element={<Root />}>
    <Route element={<AppLayout />}>
      <Route element={<ChatRoute />}>
        <Route path={paths.root} element={null} />
        <Route path={paths.botChat} element={null} />
        <Route path={paths.newChat} element={null} />
        <Route path={paths.chat} element={null} />
      </Route>
      <Route element={<BotsRoute />}>
        <Route path={paths.bots} element={null} />
        <Route path={paths.bot} element={null} />
        <Route path={paths.botSection} element={null} />
      </Route>
      <Route path={paths.tasks} element={<TasksPage />} />
      <Route path={paths.files} element={<FilesPage />} />
      <Route path={paths.task} element={<TaskRoute />} />
      <Route element={<GroupsRoute />}>
        <Route path={paths.groups} element={null} />
        <Route path={paths.group} element={null} />
      </Route>
    </Route>
    <Route element={<SettingsLayout />}>
      <Route element={<SettingsRoute />}>
        <Route path={paths.settings} element={null} />
        <Route path={paths.settingsSection} element={null} />
      </Route>
      <Route path={paths.adminSection} element={<AdminRoute />} />
    </Route>
    <Route path={paths.integrationCallback} element={<IntegrationCallbackPage />} />
    <Route path={paths.missing} element={<NotFoundPage />} />
  </Route>,
));

export default function App() {
  return <TooltipProvider delay={300}><RouterProvider router={router} /></TooltipProvider>;
}
