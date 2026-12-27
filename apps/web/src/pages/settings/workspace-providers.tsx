import { KUBERNETES_CLI_SIGNIN_UNAVAILABLE, PROVIDER_NATIVE_APPROVALS, WORKSPACE_PROVIDER_ACCESS_LABELS, type PersonalProviderFlow, type WorkspaceProvider } from "@ownbot/contracts";
import { ownerUsageText, personalProviderRow } from "@ownbot/client-core";
import { useEffect, useState } from "react";
import { answerPersonalProvider, cancelPersonalProvider, disconnectPersonalProvider, pollPersonalProvider, startPersonalProvider } from "../../lib/providers/personal";
import { usePageSidebar } from "../../app/use-page-sidebar";
import PageShell from "../../components/layout/page-shell";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { SettingsGroup, SettingsRow } from "../../components/ui/settings-rows";
import { useWorkspaceProviders } from "../../lib/providers/queries";

/** A provider the member can sign in to. Until their own account is ready, an owner grant serves their runs. */
export function PersonalProviderRow({ provider, changed }: { provider: WorkspaceProvider; changed: () => Promise<unknown> }) {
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
  return <SettingsRow label={name} control={<>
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
        {providers.data.map((provider) => provider.personal && provider.personal !== "unavailable"
          ? <PersonalProviderRow key={provider.id} provider={provider} changed={providers.refetch} />
          : <WorkspaceAccessRow key={provider.id} provider={provider} />)}
      </SettingsGroup>}
  </PageShell>;
}
