import { WORKSPACE_PROVIDER_ACCESS_LABELS } from "@ownbot/contracts";
import { Text, View } from "react-native";
import { useWorkspaceProviders } from "../../lib/settings/queries";
import { RowGroup } from "../shared/form";
import { ListScreen } from "../shared/list-screen";

export function WorkspaceProvidersScreen() {
  return <ListScreen title="Providers" query={useWorkspaceProviders()} failure="Could not load workspace providers.">{({ providers }) =>
    <RowGroup>{providers.map(({ id, name, access }) =>
      <View key={id} className="flex-row flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-3">
        <Text className="text-foreground">{name}</Text>
        <Text className="text-muted-foreground">{WORKSPACE_PROVIDER_ACCESS_LABELS[access]}</Text>
      </View>)}</RowGroup>
  }</ListScreen>;
}
