import type { AccountSection } from "../../app/routes";
import { usePageSidebar } from "../../app/use-page-sidebar";
import AccountSettings, { ACCOUNT_SECTIONS } from "../../components/account/account-settings";
import PageShell from "../../components/layout/page-shell";

/** `/settings` (General), `/settings/connections` and `/settings/secrets`. */
export default function AccountPage({ section }: { section: AccountSection }) {
  const { openSidebar } = usePageSidebar();
  const page = ACCOUNT_SECTIONS[section];
  return <PageShell title={page.label} description={page.description} onOpenSidebar={openSidebar}><AccountSettings section={section} /></PageShell>;
}
