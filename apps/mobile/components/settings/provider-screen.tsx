import { isConnected, managedProviders, providerStatus } from "@ownbot/client-core";
import { CLI_APPROVAL_LIMIT, DEFAULT_PROVIDER_NATIVE_TOOL_MODE, NATIVE_TOOL_APPROVAL_NOTICE, OWNBOT_ONLY_UNAVAILABLE_NOTICE, PROVIDER_NAMES, PROVIDER_NATIVE_APPROVALS, supportsOwnBotOnly, type ProviderNativeToolMode, type ProviderCommand, type ProviderSetting } from "@ownbot/contracts";
import { useLocalSearchParams } from "expo-router";
import { Alert, Switch, View } from "react-native";
import { Text } from "../shared/text";
import { useAction } from "../../lib/api/use-action";
import { useSession } from "../../lib/session/session";
import { commandProvider, setProviderNativeTools } from "../../lib/settings/api";
import { useProviderSettings, useRole } from "../../lib/settings/queries";
import { usageText } from "../../lib/settings/text";
import { copyText, openHttp } from "../content/primitives";
import { Button } from "../shared/button";
import { Failure, ListScreen } from "../shared/list-screen";
import { SecretField } from "../shared/secret-field";

export function ProviderScreen() {
  const { provider } = useLocalSearchParams<{ provider: string }>();
  const query = useProviderSettings();
  const title = managedProviders(query.data?.providers ?? []).find(({ id }) => id === provider);
  return <ListScreen title={title ? PROVIDER_NAMES[title.id] : "Provider"} query={query} failure="Could not load this provider.">{(data) => {
    const setting = managedProviders(data.providers).find(({ id }) => id === provider);
    return setting ? <Provider setting={setting} changed={query.refetch} nativeTools={data.nativeTools?.[setting.id]} /> : <Text className="text-muted-foreground">This host does not run that provider.</Text>;
  }}</ListScreen>;
}

function Provider({ setting, changed, nativeTools }: {
  setting: ProviderSetting;
  changed: () => Promise<unknown>;
  nativeTools?: ProviderNativeToolMode | undefined;
}) {
  const { request } = useSession();
  const owner = useRole() === "owner";
  const { busy, error, run } = useAction(() => "That did not work. Check the provider and try again.");
  const { id, status, login, installTask, version, updateVersion, usage } = setting;
  const name = PROVIDER_NAMES[id];
  const installing = !!installTask && !installTask.failed;
  const locked = busy || installing;
  const connected = isConnected(setting);
  const connecting = status === "connecting";
  const send = (command: ProviderCommand) => { void run(async () => { await commandProvider(request, id, command); await changed(); }); };
  const disconnect = () => Alert.alert(`Disconnect ${name}?`, "Bots that use this account stop working until someone signs in again.", [
    { text: "Cancel", style: "cancel" }, { text: "Disconnect", style: "destructive", onPress: () => send({ action: "disconnect" }) }]);

  return <>
    <View className="gap-1">
      <Text testID="provider-status" accessibilityLiveRegion="polite" className="text-lg font-semibold text-foreground">{connected && status === "ready" ? "Signed in" : providerStatus(setting)}</Text>
      {version && <Text className="text-muted-foreground">Version {version}</Text>}
      {usage?.map((window) => <Text key={window.kind} className="text-muted-foreground">{usageText(window)}</Text>)}
      {!owner && PROVIDER_NATIVE_APPROVALS[id] !== "enforced" && <Text className="text-sm text-muted-foreground">{CLI_APPROVAL_LIMIT}</Text>}
    </View>
    {owner && <View className="gap-2 rounded-xl bg-card p-4">
      <View className="flex-row items-center justify-between">
        <Text className="text-foreground">Native tools for members</Text>
        <Switch accessibilityLabel="Native tools for members" disabled={busy}
          value={(nativeTools ?? DEFAULT_PROVIDER_NATIVE_TOOL_MODE) === "native_on"}
          onValueChange={(enabled) => void run(async () => {
            await setProviderNativeTools(request, id, enabled ? "native_on" : "ownbot_only");
            await changed();
          })} />
      </View>
      <Text className="text-sm text-muted-foreground">{NATIVE_TOOL_APPROVAL_NOTICE}</Text>
      {!supportsOwnBotOnly(id) && <Text className="text-sm text-muted-foreground">{OWNBOT_ONLY_UNAVAILABLE_NOTICE}</Text>}
    </View>}
    {installing && <Text accessibilityLiveRegion="polite" className="text-muted-foreground">Installing…</Text>}
    {installTask?.failed && <Text accessibilityRole="alert" className="text-destructive">The last installation failed. The web shows its details.</Text>}
    {status === "not_installed" && owner && setting.versions[0] && <Button label={`Install version ${setting.versions[0]}`} testID="provider-install" disabled={locked}
      onPress={() => send({ action: "install", version: setting.versions[0]! })} />}
    {status === "not_installed" && !owner && <Text className="text-muted-foreground">Only the host owner can install it.</Text>}
    {owner && version && updateVersion && !connecting && <Button label={`Update to ${updateVersion}`} secondary disabled={locked} onPress={() => send({ action: "update", version: updateVersion })} />}
    {connecting && <View className="gap-3 rounded-xl bg-card p-4">
      {!login ? <Text accessibilityLiveRegion="polite" className="text-muted-foreground">Waiting for sign-in instructions…</Text> : <>
        <Text className="text-foreground">Sign in on the provider&apos;s page, then come back here.</Text>
        {login.kind === "device" && <View className="gap-2">
          <Text selectable accessibilityLabel={`Device code ${login.code}`} className="text-center font-mono text-2xl text-foreground">{login.code}</Text>
          <Button label="Copy code" secondary onPress={() => copyText(login.code)} />
        </View>}
        <Button label={`Open ${name} sign-in`} testID="provider-open" onPress={() => openHttp(login.url)} />
        {login.kind === "url" && login.acceptsCode && <SecretField label="Sign-in code" action="Send code" busy={locked} onSave={(code) => send({ action: "answer", code })} />}
      </>}
      <Button label="Cancel sign-in" secondary disabled={busy} onPress={() => send({ action: "disconnect" })} />
    </View>}
    {(status === "signed_out" || (status === "ready" && setting.signInOptional && !connected)) &&
      <Button label="Connect account" testID="provider-connect" disabled={locked} onPress={() => send({ action: "connect" })} />}
    {setting.acceptsKey && (status === "signed_out" || (status === "ready" && (setting.signInOptional || (owner && (id === "copilot" || id === "antigravity"))))) &&
      <SecretField label={id === "copilot" ? "API key (OPENAI_API_KEY=value for Team or owner grants)" : setting.signInOptional ? "API key (free models work without it)" : "Or use an API key"} action="Save API key" busy={locked} onSave={(key) => send({ action: "key", key })} />}
    {connected && <Button label="Disconnect" secondary testID="provider-disconnect" disabled={locked} onPress={disconnect} />}
    <Failure text={error} />
  </>;
}
