import { usePageSidebar } from "../../app/use-page-sidebar";
import ApprovalSettings from "../../components/approvals/approval-settings";
import AuditTrail from "../../components/audit/audit-trail";
import PageShell from "../../components/layout/page-shell";

/** `/settings/approvals` (OpenBot Settings → Approvals). */
export function ApprovalsPage() {
  const { openSidebar } = usePageSidebar();
  return (
    <PageShell title="Approvals" description="Whether your bots ask before they change things, and rules that apply to all of them." width="wide" onOpenSidebar={openSidebar}>
      <ApprovalSettings />
    </PageShell>
  );
}

/** `/settings/audit`: the person's own trail (it replaced Settings → Activity). */
export function AuditPage() {
  const { openSidebar } = usePageSidebar();
  return (
    <PageShell title="Audit" description="What your bots did and tried to do, with what decided each action. Allowed records permission; a later failure is its own row." width="wide" onOpenSidebar={openSidebar}>
      <AuditTrail scope="mine" />
    </PageShell>
  );
}
