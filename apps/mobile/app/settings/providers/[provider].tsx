import { Redirect } from "expo-router";
import { ProviderScreen } from "../../../components/settings/provider-screen";
import { useHostManager } from "../../../lib/settings/queries";

export default function HostSettingsRoute() {
  return useHostManager() ? <ProviderScreen /> : <Redirect href="/settings" />;
}
