import { PROVIDER_NATIVE_APPROVALS, WORKSPACE_PROVIDER_ACCESS_LABELS, type PersonalProviderFlow, type WorkspaceProvider } from "@ownbot/contracts";
import { ownerUsageText, personalProviderRow } from "@ownbot/client-core";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { Text } from "../shared/text";
import { useAction } from "../../lib/api/use-action";
import { useSession } from "../../lib/session/session";
import { answerPersonalProvider, cancelPersonalProvider, disconnectPersonalProvider, pollPersonalProvider, startPersonalProvider } from "../../lib/settings/api";
import { useWorkspaceProviders } from "../../lib/settings/queries";
import { copyText, openHttp } from "../content/primitives";
import { Button } from "../shared/button";
import { RowGroup } from "../shared/form";
import { Failure, ListScreen } from "../shared/list-screen";
import { SecretField } from "../shared/secret-field";

function PersonalProvider({ provider, changed }: { provider: WorkspaceProvider; changed: () => Promise<unknown> }) {
  const { request, foreground } = useSession();
  const { id, name } = provider;
  const [flow, setFlow] = useState<PersonalProviderFlow>();
  const [pollError, setPollError] = useState(false);
  const { busy, run, error } = useAction(() => "Could not update your account. Try again when the provider is idle.");
  const connecting = flow?.state === "connecting";
  const row = personalProviderRow(provider, flow?.state);
  const { connected } = row;

  useEffect(() => {
    if (!connecting || busy || !foreground) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void pollPersonalProvider(request, id, flow.id, controller.signal).then(async (result) => {
        if (controller.signal.aborted) return;
        setFlow(result);
        if (result.state !== "connecting") await changed();
      }).catch(() => {
        if (controller.signal.aborted) return;
        setFlow(undefined);
        setPollError(true);
      });
    }, 1500);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [busy, changed, connecting, flow, foreground, id, request]);

  const act = (action: () => Promise<PersonalProviderFlow | void>) => {
    setPollError(false);
    void run(async () => {
      const next = await action();
      setFlow(next || undefined);
      if (next?.state !== "connecting") await changed();
    });
  };
  const challenge = connecting ? flow.challenge : undefined;
  const nonce = flow?.nonce;
  const key = challenge?.kind === "key";
  const answerLabel = key ? challenge.named ? "API key (NAME=value)" : "API key" : "Sign-in code";

  return <View className="gap-2 border-b border-border px-3 py-3">
    <Text className="font-medium text-foreground">{name}</Text>
    <Text className="text-muted-foreground">{row.status}</Text>
    {row.usage && <Text className="text-muted-foreground">{row.usage}</Text>}
    {connected && PROVIDER_NATIVE_APPROVALS[id] !== "enforced" && <Text className="text-muted-foreground">This provider’s native tools can access its account files.</Text>}
    {connecting && !challenge && <Text className="text-muted-foreground">Waiting for sign-in instructions…</Text>}
    {challenge && <>
      {challenge.kind !== "key" && <Button label={`Open ${name} sign-in`} onPress={() => openHttp(challenge.url)} />}
      {challenge.kind === "device" && <>
        <Text selectable className="font-mono text-foreground">{challenge.code}</Text>
        <Button label="Copy code" secondary onPress={() => copyText(challenge.code)} />
      </>}
      {flow && nonce && <SecretField label={answerLabel} action={key ? "Save key" : "Send code"} busy={busy}
        onSave={(code) => act(() => answerPersonalProvider(request, id, flow.id, key ? { nonce, key: code } : { nonce, code }))} />}
    </>}
    {connecting ? <Button label="Cancel sign-in" secondary disabled={busy} onPress={() => act(() => cancelPersonalProvider(request, id, flow.id))} />
      : connected ? <Button label="Disconnect" secondary disabled={busy} onPress={() => act(() => disconnectPersonalProvider(request, id))} />
        : <Button label={row.connectLabel} secondary={row.granted} disabled={busy} onPress={() => act(() => startPersonalProvider(request, id))} />}
    <Failure text={error || (pollError ? "Could not check sign-in. Resume sign-in to try again." : flow?.state === "failed" ? "Sign-in ended. Connect again to retry." : undefined)} />
  </View>;
}

export function WorkspaceProvidersScreen() {
  const query = useWorkspaceProviders();
  return <ListScreen title="Providers" query={query} failure="Could not load workspace providers.">{({ providers }) =>
    <RowGroup>{providers.map((provider) => provider.personal && provider.personal !== "unavailable"
      ? <PersonalProvider key={provider.id} provider={provider} changed={query.refetch} />
      : <View key={provider.id} className="flex-row flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-3">
        <Text className="text-foreground">{provider.name}</Text>
        <Text className="text-muted-foreground">{WORKSPACE_PROVIDER_ACCESS_LABELS[provider.access]}</Text>
        {provider.sharedUsage && <Text className="w-full text-muted-foreground">{ownerUsageText(provider.sharedUsage)}</Text>}
        {provider.ownerUsage && <Text className="w-full text-muted-foreground">{ownerUsageText(provider.ownerUsage)}</Text>}
      </View>)}</RowGroup>
  }</ListScreen>;
}
