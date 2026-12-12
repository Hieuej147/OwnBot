import { usePageSidebar } from "../../app/use-page-sidebar";
import NotificationsSection from "../../components/bots/settings/notifications-section";
import PageShell from "../../components/layout/page-shell";

/** `/settings/notifications`: routine updates from all bots, read or unread. */
export default function NotificationsPage() {
  const { openSidebar } = usePageSidebar();
  return <PageShell title="Notifications" description="Updates from all your bots." onOpenSidebar={openSidebar}><NotificationsSection /></PageShell>;
}
