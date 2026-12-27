import { Redirect } from "expo-router";
import { ProvidersScreen } from "../../../components/settings/providers-screen";
import { useHostManager } from "../../../lib/settings/queries";

export default function HostSettingsRoute() {
  return useHostManager() ? <ProvidersScreen /> : <Redirect href="/settings" />;
}
