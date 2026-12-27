import { lazy, Suspense, useState } from "react";
import { isHostManager } from "@ownbot/contracts";
import { Link, Outlet } from "react-router-dom";
import { IconRobot } from "@tabler/icons-react";
import { botChatPath, groupPath } from "../app/routes";
import { useAppFrameController } from "../app/use-app-frame";
import AppSidebar from "../components/layout/app-sidebar";
import { ProviderRail } from "../components/layout/provider-rail";
import SidebarShell from "../components/layout/sidebar-shell";
import UserMenu from "../components/layout/user-menu";
import { ProviderUpdateToasts } from "../components/providers/provider-update-toasts";
import { Button } from "../components/ui/button";
import { Toaster } from "../components/ui/toast";
import { TooltipProvider } from "../components/ui/tooltip";
import { isProviderSettingsForbidden, useProviderSettings } from "../lib/providers/queries";

const NewBotDialog = lazy(() => import("../components/bots/new-bot-dialog"));
const NewChannelDialog = lazy(() => import("../components/channels/new-channel-dialog"));

/** The app frame of `/`, `/b/*`, `/c/*`, `/bots/*` and `/groups/*`: the sidebar of bots and groups beside the page. */
export default function AppLayout() {
  const c = useAppFrameController();
  const [newGroupOpen, setNewGroupOpen] = useState(false);
  const manager = isHostManager(c.me?.role);
  const providerSettings = useProviderSettings(manager, true);
  const providers = manager && !isProviderSettingsForbidden(providerSettings.error) ? providerSettings.data?.providers : undefined;

  if (!c.botList.data && c.botList.isError) {
    return (
      <div className="flex h-dvh flex-col items-center justify-center gap-3">
        <p role="alert">Could not load bots: {c.botList.error instanceof Error ? c.botList.error.message : String(c.botList.error)}</p>
        <Button variant="outline" size="sm" onClick={() => void c.botList.refetch()}>Try again</Button>
      </div>
    );
  }

  const bots = c.botList.data ?? [];
  const waiting = bots.reduce((sum, bot) => sum + bot.pendingApprovals, 0);
  const footer = (
    <div className="flex flex-col gap-px">
      <Button variant="ghost" className="h-10 w-full justify-start gap-2 px-2 hover:bg-foreground/5" render={<Link to={c.pages.bots} onClick={() => c.setDrawerOpen(false)} />}>
        <span className="grid size-7 place-items-center"><IconRobot className="size-4" /></span>
        <span className="flex-1 text-left text-sm">{manager ? "Manage bots" : "Bots"}</span>
        {waiting > 0 ? <span aria-label={`${waiting} waiting for approval`} className="rounded-full bg-primary px-1.5 text-xs text-primary-foreground">{waiting}</span> : null}
      </Button>
      <UserMenu label={c.me?.name ?? c.me?.email} isAdmin={manager} onSettings={c.pages.settings} onAdmin={c.pages.admin} />
    </div>
  );
  const sidebar = (
    <AppSidebar
      bots={bots}
      canManage={Boolean(c.me)}
      botsLoading={c.botList.isPending}
      activeBotId={c.activeBotId}
      activeChannelId={c.activeChannelId}
      homeHref={c.pages.home}
      botHref={botChatPath}
      groupHref={groupPath}
      groupsHref={c.pages.groups}
      now={c.frame.now}
      motionOf={(bot) => c.frame.motionFor(bot, c.frame.now)}
      wigglingBotIds={c.wigglingBotIds}
      onNewBot={c.frame.openNewBot}
      onNewGroup={() => { c.setDrawerOpen(false); setNewGroupOpen(true); }}
      onOpenSearchResult={c.pages.openChat}
      onNavigate={() => c.setDrawerOpen(false)}
      onClose={c.isMobile ? () => c.setDrawerOpen(false) : undefined}
      providerRail={providers && <ProviderRail providers={providers} onNavigate={() => c.setDrawerOpen(false)} />}
      footer={footer}
    />
  );

  return (
    <TooltipProvider delay={300}>
      <Toaster>
        <SidebarShell sidebar={sidebar} isMobile={c.isMobile} drawerOpen={c.drawerOpen} onDrawerOpenChange={c.setDrawerOpen}>
          <Outlet context={c.frame} />
        </SidebarShell>
        {c.isChat && c.me?.role === "owner" && providers && <ProviderUpdateToasts providers={providers} viewerId={c.me.id} />}
      </Toaster>
      {c.newBotOpen && (
        <Suspense fallback={<p role="status" className="p-4 text-sm">Loading new bot form…</p>}>
          <NewBotDialog open={c.newBotOpen} member={c.me?.role === "member"} privateWorkspace={c.me?.role === "admin"} onOpenChange={c.setNewBotOpen} onCreate={c.frame.createBot} onInstallTemplate={c.frame.installBotTemplate} onConnectProvider={c.frame.openProviderSettings} />
        </Suspense>
      )}
      {newGroupOpen && (
        <Suspense fallback={<p role="status" className="p-4 text-sm">Loading new group form…</p>}>
          <NewChannelDialog open bots={bots} onOpenChange={setNewGroupOpen}
            onCreated={(channel) => { setNewGroupOpen(false); c.pages.openGroup(channel.id); }} />
        </Suspense>
      )}
    </TooltipProvider>
  );
}
