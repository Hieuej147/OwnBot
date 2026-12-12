import { isHostManager } from "@ownbot/contracts";
import { useMe } from "../../lib/auth/queries";
import type { AccountSection } from "../../app/routes";
import { AccountConnectors } from "../bots/connectors/connectors-section";
import McpCredentials from "../bots/connectors/mcp-credentials";
import GeneralSection from "./general-section";

/** Titles and descriptions of the account pages. */
export const ACCOUNT_SECTIONS: Readonly<Record<AccountSection, { label: string; description: string }>> = {
  general: { label: "General", description: "Your account and sign-in." },
  connections: { label: "Connections", description: "Apps your bots may use on your behalf." },
  secrets: { label: "Secrets", description: "Values your bots’ connections use; never shown again." },
};

/** One account settings page's body; its layout guards unsaved drafts (secrets) on leaving. */
export default function AccountSettings({ section }: { section: AccountSection }) {
  const { data } = useMe();
  if (section === "general") return <GeneralSection />;
  if (!data) return null;
  if (!isHostManager(data.role)) return section === "connections" ? <McpCredentials /> : null;
  return <AccountConnectors key={section} section={section} owner={data.role === "owner"} />;
}
