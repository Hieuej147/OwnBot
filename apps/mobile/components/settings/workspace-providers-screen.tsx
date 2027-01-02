import { GatewayApiKeyProviderSchema, KUBERNETES_CLI_SIGNIN_UNAVAILABLE, PROVIDER_NATIVE_APPROVALS, WORKSPACE_PROVIDER_ACCESS_LABELS, type GatewaySignInFlow, type PersonalProviderFlow, type ProviderId, type WorkspaceProvider } from "@ownbot/contracts";
import { gatewayAnswerPrompt, gatewayDeviceProviderName, gatewaySignInRow, ownerUsageText, personalProviderRow } from "@ownbot/client-core";
import { Fragment, useEffect, useState } from "react";
import { View } from "react-native";
import { Text } from "../shared/text";
import { useAction } from "../../lib/api/use-action";
import { useSession } from "../../lib/session/session";
import { answerGatewaySignIn, answerPersonalProvider, cancelGatewaySignIn, cancelPersonalProvider, disconnectGatewaySignIn, disconnectPersonalProvider, pollGatewaySignIn, pollPersonalProvider, startGatewaySignIn, startPersonalProvider } from "../../lib/settings/api";
import { useWorkspaceProviders } from "../../lib/settings/queries";
import { copyText, openHttp } from "../content/primitives";
import { Button } from "../shared/button";
import { RowGroup } from "../shared/form";
import { Failure, ListScreen } from "../shared/list-screen";
import { SecretField } from "../shared/secret-field";

function PersonalProvider({ provider, changed, direct = false }: { provider: WorkspaceProvider; changed: () => Promise<unknown>; direct?: boolean }) {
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
    <Text className="font-medium text-foreground">{direct ? name + " CLI sign-in" : name}</Text>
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

const signInEnded = "Sign-in ended. Connect again to retry.";

/** A pasted key or token for the gateway, or the device code to enter on the provider's page. */
function GatewayChallenge({ flow, provider, busy, submit }: { flow: GatewaySignInFlow; provider: ProviderId; busy: boolean; submit(secret: string): void }) {
  const { challenge } = flow;
  if (challenge?.kind === "device") return <>
    <Button label={`Open ${gatewayDeviceProviderName(challenge.url)} sign-in`} onPress={() => openHttp(challenge.url)} />
    <Text selectable className="font-mono text-foreground">{challenge.code}</Text>
    <Button label="Copy code" secondary onPress={() => copyText(challenge.code)} />
  </>;
  const prompt = gatewayAnswerPrompt(challenge, provider);
  if (!prompt || !flow.nonce) return null;
  const { instruction } = prompt;
  return <>
    <Text className="text-foreground">{instruction.before}{instruction.code && <Text selectable className="font-mono">{instruction.code}</Text>}{instruction.after}</Text>
    <SecretField label={prompt.field} action={prompt.submit} busy={busy} testID={`gateway-${provider}-secret`} onSave={submit} />
  </>;
}

/** A personal account kept by the model gateway: an API key, a device sign-in or a Claude setup token. */
function GatewayProvider({ provider, changed }: { provider: WorkspaceProvider & { gatewaySignIn: NonNullable<WorkspaceProvider["gatewaySignIn"]> }; changed: () => Promise<unknown> }) {
  const { request, foreground } = useSession();
  const { id, gatewaySignIn } = provider;
  const [flow, setFlow] = useState<GatewaySignInFlow>();
  const [ended, setEnded] = useState<string>();
  const { busy, run, error } = useAction(() => "Could not update your account. Connect again to retry.");
  const state = flow?.state ?? gatewaySignIn.state;
  const connecting = flow?.state === "connecting";
  const { status, connectLabel } = gatewaySignInRow(state, gatewaySignIn.canConnect);

  useEffect(() => {
    if (!connecting || flow.pollAfterMs === undefined || busy || !foreground) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void pollGatewaySignIn(request, id, flow, controller.signal).then(async (next) => {
        if (controller.signal.aborted) return;
        setFlow(next.state === "connecting" ? next : undefined);
        if (next.state === "needs_reconnect") setEnded(signInEnded);
        if (next.state !== "connecting") await changed();
      }).catch(async () => {
        if (controller.signal.aborted) return;
        setFlow(undefined);
        setEnded("Could not check sign-in. Connect again to retry.");
        await changed();
      });
    }, flow.pollAfterMs);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [busy, changed, connecting, flow, foreground, id, request]);

  // A pasted-secret flow has no poll: it ends when it expires.
  useEffect(() => {
    if (!connecting || !flow.challenge || flow.challenge.kind === "device" || busy) return;
    const timer = setTimeout(() => { setFlow(undefined); setEnded(signInEnded); void changed(); }, Math.max(0, flow.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [busy, changed, connecting, flow]);

  const act = (action: () => Promise<GatewaySignInFlow | void>) => {
    setEnded(undefined);
    void run(async () => {
      try {
        const next = await action();
        setFlow(next?.state === "connecting" ? next : undefined);
        if (next?.state === "needs_reconnect") setEnded(signInEnded);
        if (next?.state !== "connecting") await changed();
      } catch (failure) {
        setFlow(undefined);
        await changed();
        throw failure;
      }
    });
  };
  const usage = provider.sharedUsage ?? provider.ownerUsage;

  return <View className="gap-2 border-b border-border px-3 py-3">
    <Text className="font-medium text-foreground">{id === "mistral" ? "Mistral Vibe" : provider.name}</Text>
    <Text className="text-muted-foreground">{status}</Text>
    {provider.access !== "own_sign_in" && provider.access !== "unavailable" && <Text className="text-muted-foreground">{WORKSPACE_PROVIDER_ACCESS_LABELS[provider.access]}</Text>}
    {usage && <Text className="text-muted-foreground">{ownerUsageText(usage)}</Text>}
    {state === "ready" && id === "kimi" && <Text className="text-muted-foreground">Manage devices in your Kimi account.</Text>}
    {state === "ready" && id === "mistral" && <Text className="text-muted-foreground">Revoke keys in the Mistral console.</Text>}
    {connecting && <GatewayChallenge key={flow.id} flow={flow} provider={id} busy={busy} submit={(secret) => act(() => answerGatewaySignIn(request, id, flow, secret))} />}
    {connecting ? <Button label="Cancel sign-in" secondary disabled={busy} onPress={() => act(() => cancelGatewaySignIn(request, id, flow.id))} />
      : <>
        {state === "ready" && <Button label="Disconnect" secondary disabled={busy} onPress={() => act(() => disconnectGatewaySignIn(request, id))} />}
        {connectLabel && <Button label={connectLabel} secondary={state === "ready"} disabled={busy} testID={`gateway-${id}-connect`}
          onPress={() => act(() => startGatewaySignIn(request, id))} />}
      </>}
    <Failure text={error || ended} />
  </View>;
}

function AccessRow({ provider }: { provider: WorkspaceProvider }) {
  return <View className="flex-row flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-3">
    <Text className="text-foreground">{provider.name}</Text>
    <Text className="text-muted-foreground">{WORKSPACE_PROVIDER_ACCESS_LABELS[provider.access]}</Text>
    {provider.sharedUsage && <Text className="w-full text-muted-foreground">{ownerUsageText(provider.sharedUsage)}</Text>}
    {provider.ownerUsage && <Text className="w-full text-muted-foreground">{ownerUsageText(provider.ownerUsage)}</Text>}
  </View>;
}

export function WorkspaceProvidersScreen() {
  const query = useWorkspaceProviders();
  return <ListScreen title="Providers" query={query} failure="Could not load workspace providers.">{({ providers }) => <>
    {providers.some(({ signInUnavailableReason }) => signInUnavailableReason) &&
      <Text className="px-1 text-sm text-muted-foreground">{KUBERNETES_CLI_SIGNIN_UNAVAILABLE}</Text>}
    <RowGroup>{providers.map((provider) => {
      const direct = !!provider.personal && provider.personal !== "unavailable";
      if (!provider.gatewaySignIn) return direct ? <PersonalProvider key={provider.id} provider={provider} changed={query.refetch} />
        : <AccessRow key={provider.id} provider={provider} />;
      return <Fragment key={provider.id}>
        <GatewayProvider provider={{ ...provider, gatewaySignIn: provider.gatewaySignIn }} changed={query.refetch} />
        {/* An API-key provider can also keep a key in the bot computer's own CLI home. */}
        {direct && GatewayApiKeyProviderSchema.safeParse(provider.id).success && <PersonalProvider provider={provider} changed={query.refetch} direct />}
      </Fragment>;
    })}</RowGroup>
  </>}</ListScreen>;
}
