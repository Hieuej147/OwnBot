import { managedProviders, providerStatus } from "@ownbot/client-core";
import { PROVIDER_NAMES } from "@ownbot/contracts";
import { useRouter } from "expo-router";
import { Text } from "../shared/text";
import { useProviderSettings } from "../../lib/settings/queries";
import { Row, RowGroup } from "../shared/form";
import { ListScreen } from "../shared/list-screen";

export function ProvidersScreen() {
  const router = useRouter();
  return <ListScreen title="Providers" query={useProviderSettings()} failure="Could not load the providers.">{(data) => {
    const providers = managedProviders(data.providers);
    return providers.length ? <RowGroup>{providers.map((setting) => <Row key={setting.id} icon="server" label={PROVIDER_NAMES[setting.id]} value={providerStatus(setting)}
      testID={`provider-${setting.id}`} onPress={() => router.push({ pathname: "/settings/providers/[provider]", params: { provider: setting.id } })} />)}</RowGroup>
      : <Text className="text-muted-foreground">This host runs no providers.</Text>;
  }}</ListScreen>;
}
