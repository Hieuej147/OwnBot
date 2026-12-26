import { WORKSPACE_PROVIDER_ACCESS_LABELS } from "@ownbot/contracts";
import { usePageSidebar } from "../../app/use-page-sidebar";
import PageShell from "../../components/layout/page-shell";
import { SettingsGroup, SettingsRow } from "../../components/ui/settings-rows";
import { useWorkspaceProviders } from "../../lib/providers/queries";

export default function WorkspaceProvidersPage() {
  const { openSidebar } = usePageSidebar();
  const providers = useWorkspaceProviders(true);
  return <PageShell title="Providers" description="Provider access for your workspace." onOpenSidebar={openSidebar}>
    {providers.isPending ? <p role="status">Loading providers…</p> : providers.isError ? <p role="alert">Could not load providers.</p> :
      <SettingsGroup label="Workspace providers">
        {providers.data.map(({ id, name, access }) => <SettingsRow key={id} label={name} control={WORKSPACE_PROVIDER_ACCESS_LABELS[access]} />)}
      </SettingsGroup>}
  </PageShell>;
}
