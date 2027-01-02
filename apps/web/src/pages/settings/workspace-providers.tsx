import { CLAUDE_SETUP_TOKEN_MAX_LENGTH, CODEX_DEVICE_VERIFICATION_URL, GATEWAY_API_KEY_MAX_LENGTH, GatewayApiKeyProviderSchema, PROVIDER_NAMES, type ProviderId, type GatewaySignInFlow, KUBERNETES_CLI_SIGNIN_UNAVAILABLE, PROVIDER_NATIVE_APPROVALS, WORKSPACE_PROVIDER_ACCESS_LABELS, type PersonalProviderFlow, type WorkspaceProvider } from "@ownbot/contracts";
import { ownerUsageText, personalProviderRow } from "@ownbot/client-core";
import { useEffect, useState } from "react";
import { answerGatewaySignIn, cancelGatewaySignIn, disconnectGatewaySignIn, pollGatewaySignIn, startGatewaySignIn, answerPersonalProvider, cancelPersonalProvider, disconnectPersonalProvider, pollPersonalProvider, startPersonalProvider } from "../../lib/providers/personal";
import { usePageSidebar } from "../../app/use-page-sidebar";
import PageShell from "../../components/layout/page-shell";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { SettingsGroup, SettingsRow } from "../../components/ui/settings-rows";
import { useWorkspaceProviders } from "../../lib/providers/queries";

/** A provider the member can sign in to. Until their own account is ready, an owner grant serves their runs. */
export function PersonalProviderRow({ provider, changed, direct = false }: { provider: WorkspaceProvider; changed: () => Promise<unknown>; direct?: boolean }) {
  const { id, name } = provider;
  const [flow, setFlow] = useState<PersonalProviderFlow>();
  const [code, setCode] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const connecting = flow?.state === "connecting";
  const row = personalProviderRow(provider, flow?.state);
  const { connected, granted } = row;

  useEffect(() => {
    if (!connecting || pending) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void pollPersonalProvider(id, flow.id, controller.signal).then(async (result) => {
        if (controller.signal.aborted) return;
        setFlow(result);
        if (result.state !== "connecting") await changed();
      }).catch(() => {
        if (controller.signal.aborted) return;
        setFlow(undefined);
        setError("Could not check sign-in. Resume sign-in to try again.");
      });
    }, 1500);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [changed, connecting, flow, id, pending]);

  async function act(action: () => Promise<PersonalProviderFlow | void>) {
    setPending(true);
    setError("");
    try {
      const next = await action();
      setFlow(next || undefined);
      if (next?.state !== "connecting") await changed();
    } catch {
      setError("Could not update your account. Try again when the provider is idle.");
    } finally {
      setPending(false);
    }
  }

  const challenge = connecting ? flow.challenge : undefined;
  const key = challenge?.kind === "key";
  const answerLabel = key ? challenge.named ? "API key (NAME=value)" : "API key" : "Sign-in code";
  return <SettingsRow label={direct ? name + " CLI sign-in" : name} control={<>
    <span className="text-sm text-muted-foreground">{row.status}</span>
    {connecting ? <Button size="sm" variant="outline" disabled={pending} onClick={() => void act(() => cancelPersonalProvider(id, flow.id))}>Cancel sign-in</Button>
      : connected ? <Button size="sm" variant="outline" disabled={pending} onClick={() => void act(() => disconnectPersonalProvider(id))}>Disconnect</Button>
        : <Button size="sm" variant={granted ? "outline" : "default"} disabled={pending} onClick={() => void act(() => startPersonalProvider(id))}>
          {row.connectLabel}
        </Button>}
  </>}>
    {row.usage && <p className="text-sm text-muted-foreground">{row.usage}</p>}
    {connected && PROVIDER_NATIVE_APPROVALS[id] !== "enforced" && <p className="text-sm text-muted-foreground">This provider’s native tools can access its account files.</p>}
    {connecting && !challenge && <p role="status" className="text-sm text-muted-foreground">Waiting for sign-in instructions…</p>}
    {challenge && <div className="space-y-2 pt-2 text-sm">
      {challenge.kind !== "key" && <a href={challenge.url} target="_blank" rel="noopener noreferrer" className="underline underline-offset-4">Open {name} sign-in</a>}
      {challenge.kind === "device" && <p>Device code <code>{challenge.code}</code></p>}
      {flow?.nonce && <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => {
        event.preventDefault();
        if (pending || !code.trim() || !flow.nonce) return;
        const nonce = flow.nonce;
        void act(() => answerPersonalProvider(id, flow.id, key ? { nonce, key: code.trim() } : { nonce, code: code.trim() }));
        setCode("");
      }}>
        <Input type="password" aria-label={key ? `${name} API key` : `${name} sign-in code`} placeholder={answerLabel} autoComplete="off"
          value={code} maxLength={key ? 4096 : 2048} onChange={(event) => setCode(event.target.value)} className="w-60" />
        <Button size="sm" type="submit" disabled={pending || !code.trim()}>{key ? "Save key" : "Submit code"}</Button>
      </form>}
    </div>}
    {(error || flow?.state === "failed") && <p role="alert" className="text-sm text-destructive">{error || "Sign-in ended. Connect again to retry."}</p>}
  </SettingsRow>;
}

export function GatewaySignInPanel({ flow, pending, submit, provider }: {
  flow: GatewaySignInFlow;
  provider?: ProviderId;
  pending: boolean;
  submit: (token: string) => void;
}) {
  const [copied, setCopied] = useState("");
  const [token, setToken] = useState("");
  const { challenge } = flow;
  if (challenge?.kind === "device") {
    const provider = challenge.url === CODEX_DEVICE_VERIFICATION_URL ? "Codex" : "Kimi";
    return <div className="space-y-2 pt-2 text-sm">
      <a href={challenge.url} target="_blank" rel="noopener noreferrer" className="underline underline-offset-4">Open {provider} sign-in</a>
      <div className="flex flex-wrap items-center gap-2">
        <span>Device code <code>{challenge.code}</code></span>
        <Button size="sm" variant="outline" onClick={async () => {
          try {
            await navigator.clipboard.writeText(challenge.code);
            setCopied("Copied");
          } catch {
            setCopied("Select and copy the displayed code.");
          }
        }}>Copy code</Button>
        {copied && <span role="status">{copied}</span>}
      </div>
    </div>;
  }
  if (!challenge || !flow.nonce) return null;
  const mistral = challenge.kind === "mistral_api_key";
  const apiKey = mistral || challenge.kind === "api_key";
  const providerName = mistral ? "Mistral" : provider ? PROVIDER_NAMES[provider] : "Provider";
  const apiKeyName = provider === "copilot" ? "OpenAI API key" : provider === "antigravity" ? "Gemini API key" : providerName + " API key";
  return <div className="space-y-2 pt-2 text-sm">
    {mistral ? <p>Paste your personal <code>MISTRAL_API_KEY</code>.</p>
      : provider === "pi" ? <p>Paste a named model provider key in <code>NAME=value</code> format.</p>
      : apiKey ? <p>Paste your {provider === "opencode" ? "OpenCode Go API key" : apiKeyName}.</p>
      : <p>Run <code>claude setup-token</code> on your machine and paste the token here.</p>}
    <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => {
      event.preventDefault();
      if (pending || !token.trim()) return;
      submit(token.trim());
      setToken("");
    }}>
      <Input type="password" aria-label={apiKey ? apiKeyName : "Claude setup token"} autoComplete="off" value={token}
        maxLength={apiKey ? GATEWAY_API_KEY_MAX_LENGTH : CLAUDE_SETUP_TOKEN_MAX_LENGTH} onChange={(event) => setToken(event.target.value)} className="w-60" />
      <Button size="sm" type="submit" disabled={pending || !token.trim()}>Connect {mistral ? "Vibe" : apiKey ? providerName : "Claude"}</Button>
    </form>
  </div>;
}

export function GatewayProviderRow({ provider, changed }: {
  provider: WorkspaceProvider & { gatewaySignIn: NonNullable<WorkspaceProvider["gatewaySignIn"]> };
  changed: () => Promise<unknown>;
}) {
  const { id, gatewaySignIn } = provider;
  const [flow, setFlow] = useState<GatewaySignInFlow>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const state = flow?.state ?? gatewaySignIn.state;
  const connecting = flow?.state === "connecting";

  useEffect(() => {
    if (!connecting || flow.pollAfterMs === undefined) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void pollGatewaySignIn(id, flow, controller.signal).then(async (next) => {
        if (controller.signal.aborted) return;
        setFlow(next.state === "connecting" ? next : undefined);
        if (next.state === "needs_reconnect") setError("Sign-in ended. Connect again to retry.");
        if (next.state !== "connecting") await changed();
      }).catch(async () => {
        if (controller.signal.aborted) return;
        setFlow(undefined);
        setError("Could not check sign-in. Connect again to retry.");
        await changed();
      });
    }, flow.pollAfterMs);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [changed, connecting, flow, id]);

  useEffect(() => {
    if (!connecting || !flow.challenge || flow.challenge.kind === "device" || pending) return;
    const timer = setTimeout(() => {
      setFlow(undefined);
      setError("Sign-in ended. Connect again to retry.");
      void changed();
    }, Math.max(0, flow.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [changed, connecting, flow, pending]);

  async function act(action: () => Promise<GatewaySignInFlow | void>) {
    setPending(true);
    setError("");
    try {
      const next = await action();
      setFlow(next?.state === "connecting" ? next : undefined);
      if (next?.state === "needs_reconnect") setError("Sign-in ended. Connect again to retry.");
      if (next?.state !== "connecting") await changed();
    } catch {
      setFlow(undefined);
      setError("Could not update your account. Connect again to retry.");
      await changed();
    } finally {
      setPending(false);
    }
  }

  const label = state === "connecting" ? "Connecting" : state === "ready" ? "Ready" : state === "not_connected" ? "Not connected" : "Needs reconnect";
  const usage = provider.sharedUsage ?? provider.ownerUsage;
  return <SettingsRow label={id === "mistral" ? "Mistral Vibe" : provider.name} control={<>
    <span className="rounded-full bg-muted px-2 py-1 text-xs text-muted-foreground">{label}</span>
    {connecting
      ? <Button size="sm" variant="outline" disabled={pending} onClick={() => void act(() => cancelGatewaySignIn(id, flow.id))}>Cancel sign-in</Button>
      : <>
        {state === "ready" && <Button size="sm" variant="outline" disabled={pending}
          onClick={() => void act(() => disconnectGatewaySignIn(id))}>Disconnect</Button>}
        {gatewaySignIn.canConnect && <Button size="sm" variant={state === "ready" ? "outline" : "default"} disabled={pending}
          onClick={() => void act(() => startGatewaySignIn(id))}>{state === "ready" ? "Reconnect" : state === "connecting" ? "Resume sign-in" : "Connect"}</Button>}
      </>}
  </>}>
    {provider.access !== "own_sign_in" && provider.access !== "unavailable" &&
      <p className="text-sm text-muted-foreground">{WORKSPACE_PROVIDER_ACCESS_LABELS[provider.access]}</p>}
    {usage && <p className="text-sm text-muted-foreground">{ownerUsageText(usage)}</p>}
    {state === "ready" && id === "kimi" && <p className="text-sm text-muted-foreground">Manage devices in your Kimi account.</p>}
    {state === "ready" && id === "mistral" && <p className="text-sm text-muted-foreground">Revoke keys in the Mistral console.</p>}
    {connecting && <GatewaySignInPanel key={flow.id} flow={flow} provider={id} pending={pending}
      submit={(token) => void act(() => answerGatewaySignIn(id, flow, token))} />}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </SettingsRow>;
}

/** A provider the member reaches through the host: its access mode and, for an owner grant, today's use. */
export function WorkspaceAccessRow({ provider }: { provider: WorkspaceProvider }) {
  const usage = provider.sharedUsage ?? provider.ownerUsage;
  return <SettingsRow label={provider.name} control={<span className="text-sm text-muted-foreground">{WORKSPACE_PROVIDER_ACCESS_LABELS[provider.access]}</span>}>
    {usage && <p className="text-sm text-muted-foreground">{ownerUsageText(usage)}</p>}
  </SettingsRow>;
}

export default function WorkspaceProvidersPage() {
  const { openSidebar } = usePageSidebar();
  const providers = useWorkspaceProviders(true);
  return <PageShell title="Providers" description="Provider access for your workspace." onOpenSidebar={openSidebar}>
    {providers.isPending ? <p role="status">Loading providers…</p> : providers.isError ? <p role="alert">Could not load providers.</p> :
      <SettingsGroup label="Workspace providers">
        {providers.data.some(({ signInUnavailableReason }) => signInUnavailableReason) &&
          <p className="px-4 py-3 text-sm text-muted-foreground">{KUBERNETES_CLI_SIGNIN_UNAVAILABLE}</p>}
        {providers.data.map((provider) => provider.gatewaySignIn
          ? [
            <GatewayProviderRow key={provider.id} provider={{ ...provider, gatewaySignIn: provider.gatewaySignIn }} changed={providers.refetch} />,
            GatewayApiKeyProviderSchema.safeParse(provider.id).success && provider.personal && provider.personal !== "unavailable" &&
              <PersonalProviderRow key={provider.id + "-cli"} provider={provider} changed={providers.refetch} direct />,
          ]
          : provider.personal && provider.personal !== "unavailable"
            ? <PersonalProviderRow key={provider.id} provider={provider} changed={providers.refetch} />
            : <WorkspaceAccessRow key={provider.id} provider={provider} />)}
      </SettingsGroup>}
  </PageShell>;
}
