import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { type AdminSection, adminPath } from "../../app/routes";
import { usePageSidebar } from "../../app/use-page-sidebar";
import SkillLearningSetting from "../../components/account/skill-learning-setting";
import TeamApprovalSettings from "../../components/approvals/team-approval-settings";
import AuditTrail from "../../components/audit/audit-trail";
import BoundariesSection from "../../components/governance/boundaries-section";
import PageShell from "../../components/layout/page-shell";
import PeopleSection from "../../components/people/people-section";
import SignInActivitySection from "../../components/people/sign-in-activity-section";
import { useMe } from "../../lib/auth/queries";

const PAGES: Readonly<Record<AdminSection, { title: string; description: ReactNode }>> = {
  people: { title: "People", description: "Invite people and manage their access to this host." },
  "sign-in-activity": { title: "Sign-in activity", description: "Recent sign-ins and refusals, newest first." },
  boundaries: {
    title: "Boundaries",
    description: <>What every bot may never do. Rules are checked on every action before it happens, and a refusal is recorded in <Link className="underline" to={adminPath("audit")}>Audit</Link> with the rule that refused it.</>,
  },
  approvals: { title: "Approvals", description: "What members' bots must ask before acting, and rules for everyone." },
  "skill-learning": { title: "Skill learning", description: "Controls how bots on this host learn from chats." },
  audit: { title: "Audit", description: "Everything every bot did or tried to do, who started it, and what decided it." },
};

/** `/admin/<section>` (the layout lets administrators only in). */
export default function AdminPage({ section }: { section: AdminSection }) {
  const { openSidebar } = usePageSidebar();
  const me = useMe();
  const page = PAGES[section];
  const body = (() => {
    switch (section) {
      case "people": return me.data ? <PeopleSection selfId={me.data.id} role={me.data.role} /> : null;
      case "sign-in-activity": return <SignInActivitySection />;
      case "boundaries": return <BoundariesSection />;
      case "approvals": return <TeamApprovalSettings />;
      case "skill-learning": return <SkillLearningSetting />;
      case "audit": return <AuditTrail scope="everyone" />;
    }
  })();
  return (
    <PageShell title={page.title} description={page.description} width="wide" onOpenSidebar={openSidebar}>
      {body}
    </PageShell>
  );
}
