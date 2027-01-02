import { Redirect } from "expo-router";
import { SignInActivityScreen } from "../../components/settings/sign-in-activity-screen";
import { useHostManager } from "../../lib/settings/queries";

export default function HostSettingsRoute() {
  return useHostManager() ? <SignInActivityScreen /> : <Redirect href="/settings" />;
}
