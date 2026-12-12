import { Suspense } from "react";
import { isHostManager } from "@ownbot/contracts";
import { Navigate, Outlet } from "react-router-dom";
import { IconBell, IconBook, IconDevices, IconHandStop, IconHistory, IconKey, IconListDetails, IconMicrophone, IconPlug, IconRobot, IconSettings, IconShieldLock, IconUsers } from "@tabler/icons-react";
import { adminPath, paths, settingsPath, type AdminSection, type SettingsSection } from "../../app/routes";
import type { PageSidebar } from "../../app/use-page-sidebar";
import { useShellNavigation } from "../../app/use-shell-navigation";
import { DraftGuard } from "../../components/account/draft-guard";
import SectionSidebar from "../../components/layout/section-sidebar";
import SidebarShell from "../../components/layout/sidebar-shell";
import { TooltipProvider } from "../../components/ui/tooltip";
import { useMe } from "../../lib/auth/queries";
import { useSidebarDrawer } from "../../hooks/use-sidebar-drawer";

const ITEMS: readonly { section: SettingsSection; title: string; icon: typeof IconSettings }[] = [
  { section: "general", title: "General", icon: IconSettings },
  { section: "providers", title: "Providers", icon: IconRobot },
  { section: "voice", title: "Voice", icon: IconMicrophone },
  { section: "skills", title: "Skills", icon: IconBook },
  { section: "connections", title: "Connections", icon: IconPlug },
  { section: "devices", title: "Devices", icon: IconDevices },
  { section: "vault", title: "Vault", icon: IconKey },
  { section: "secrets", title: "Secrets", icon: IconKey },
  { section: "notifications", title: "Notifications", icon: IconBell },
  { section: "approvals", title: "Approvals", icon: IconHandStop },
  { section: "audit", title: "Audit", icon: IconListDetails },
];

/** `/settings/*`: the settings sidebar beside one page (OpenBot `settings/route`); drafts hold route changes. */
const HOST_CONFIGURATION = ["providers", "voice", "skills", "secrets"];
const ADMIN_ITEMS: readonly { section: AdminSection; title: string; icon: typeof IconSettings }[] = [
  { section: "people", title: "People", icon: IconUsers },
  { section: "sign-in-activity", title: "Sign-in activity", icon: IconHistory },
  { section: "boundaries", title: "Boundaries", icon: IconShieldLock },
  { section: "approvals", title: "Host approvals", icon: IconHandStop },
  { section: "audit", title: "Host audit", icon: IconListDetails },
];

export default function SettingsLayout() {
  const { state } = useShellNavigation();
  const { isMobile, drawerOpen, setDrawerOpen } = useSidebarDrawer();
  const me = useMe();
  const manager = isHostManager(me.data?.role);
  if (me.isPending) return <p role="status" className="p-4 text-sm">Loading…</p>;
  if (!manager && state.admin) return <Navigate to={paths.root} replace />;
  if (!manager && state.settings && HOST_CONFIGURATION.includes(state.settings)) return <Navigate to={paths.settings} replace />;
  const settingsItems = ITEMS.filter(({ section }) => !HOST_CONFIGURATION.includes(section));
  const hostSettings = ITEMS.filter(({ section }) => HOST_CONFIGURATION.includes(section));
  const sidebar = (
    <SectionSidebar
      label={manager ? "Host administration" : "Settings"}
      backHref={paths.root}
      groups={[
        ...(manager ? [{ label: "Host", items: [
          ...ADMIN_ITEMS.map((item) => ({ href: adminPath(item.section), title: item.title, icon: item.icon, active: state.admin === item.section })),
          ...hostSettings.map((item) => ({ href: settingsPath(item.section), title: item.title, icon: item.icon, active: state.settings === item.section })),
        ] }] : []),
        { label: "Personal", items: settingsItems.map((item) => ({
          href: settingsPath(item.section), title: item.title, icon: item.icon, active: state.settings === item.section,
        })) },
      ]}
      onNavigate={() => setDrawerOpen(false)}
      onClose={isMobile ? () => setDrawerOpen(false) : undefined}
    />
  );
  const context: PageSidebar = { openSidebar: isMobile ? () => setDrawerOpen(true) : undefined };
  return (
    <TooltipProvider delay={300}>
      <SidebarShell width="pages" sidebar={sidebar} isMobile={isMobile} drawerOpen={drawerOpen} onDrawerOpenChange={setDrawerOpen}>
        <DraftGuard blockNavigation><Suspense fallback={<p role="status" className="p-4 text-sm">Loading…</p>}><Outlet context={context} /></Suspense></DraftGuard>
      </SidebarShell>
    </TooltipProvider>
  );
}
