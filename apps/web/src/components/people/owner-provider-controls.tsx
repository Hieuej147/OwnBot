import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  OWNER_PROVIDER_TERMS_VERSION, OwnerGatewayProviderSchema, OwnerProviderGrantBodySchema, OwnerProviderModeSchema, OwnerSubscriptionProviderSchema,
  SharedProviderQuotaSchema, type SharedProviderQuota, type SharedProviderUsage, ownerProviderTerms, PROVIDER_NAMES, type OwnerGatewayProvider, type OwnerProviderMode, type OwnerProviderUsage, type Person,
} from "@ownbot/contracts";
import { CLAUDE_SUBSCRIPTION_COST_NOTE, DAILY_COST_LIMIT_USD_MAX, DAILY_COST_LIMIT_USD_MIN, DAILY_TOKEN_LIMIT_MAX, providerReportsCost, type ProviderId } from "@ownbot/contracts";
import { ownerUsageText, providerUsageQuotaInput, queryKeys } from "@ownbot/client-core";
import { changeOwnerProvider, setSharedProviderQuota } from "../../lib/people/management";
import { useProviderModels } from "../../lib/providers/queries";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select } from "../ui/select";
import { Switch } from "../ui/switch";

export function OwnerProviderControls({ person }: { person: Person }) {
  return <div className="space-y-3">
    {OwnerGatewayProviderSchema.options.map((provider) => {
      const grant = person.ownerProviders?.find((entry) => entry.provider === provider);
      return <ProviderGrant key={provider + (grant?.mode ?? "")} provider={provider} grant={grant} personId={person.id} />;
    })}
    {person.sharedProviders?.map((usage) => <TeamProviderQuota key={usage.provider} personId={person.id} usage={usage} />)}
  </div>;
}

function ProviderGrant({ personId, provider, grant }: { personId: string; provider: OwnerGatewayProvider; grant?: OwnerProviderUsage }) {
  const subscription = OwnerSubscriptionProviderSchema.safeParse(provider).success;
  const [mode, setMode] = useState<OwnerProviderMode>(grant?.mode ?? (subscription ? "owner_subscription" : "owner_api_key"));
  const [daily, setDaily] = useState(String(grant?.dailyRunLimit ?? ""));
  const [concurrent, setConcurrent] = useState(String(grant?.concurrentRunLimit ?? ""));
  const [tokens, setTokens] = useState(String(grant?.dailyTokenLimit ?? ""));
  const [cost, setCost] = useState(String(grant?.dailyCostLimitUsd ?? ""));
  const [model, setModel] = useState(grant?.model ?? "");
  const [terms, setTerms] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const models = useProviderModels(provider).data?.models ?? [];
  const client = useQueryClient();
  const change = useMutation({
    mutationFn: (body?: import("@ownbot/contracts").OwnerProviderGrantBody) => changeOwnerProvider(personId, provider, body),
    onSuccess: async () => {
      setTerms(false);
      await client.invalidateQueries({ queryKey: queryKeys.people });
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const body = OwnerProviderGrantBodySchema.safeParse({
      mode, dailyRunLimit: daily === "" ? null : Number(daily), concurrentRunLimit: concurrent === "" ? null : Number(concurrent),
      ...providerUsageQuotaInput(provider, tokens, cost),
      termsVersion: OWNER_PROVIDER_TERMS_VERSION, model: model || null,
    });
    setInvalid(!body.success);
    if (body.success && terms) change.mutate(body.data);
  };
  return <form className="space-y-3 rounded-lg border bg-background p-3" onSubmit={submit}>
    <p className="text-sm font-medium text-foreground">Use my {PROVIDER_NAMES[provider]} account</p>
    <div className="grid gap-3 sm:grid-cols-3">
      <label className="space-y-1 text-xs text-muted-foreground">Credential
        <Select className="w-full" value={mode} disabled={!subscription} onChange={(event) => setMode(OwnerProviderModeSchema.parse(event.target.value))}>
          {subscription && <option value="owner_subscription">My provider sign-in</option>}
          <option value="owner_api_key">My API key</option>
        </Select>
      </label>
      <label className="space-y-1 text-xs text-muted-foreground">Model
        <Select className="w-full" value={model} onChange={(event) => setModel(event.target.value)}>
          <option value="">Provider default</option>
          {model && !models.some(({ id }) => id === model) && <option value={model}>{model}</option>}
          {models.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </Select>
      </label>
      <label className="space-y-1 text-xs text-muted-foreground">Daily run limit
        <Input type="number" min={1} max={10000} placeholder="Unlimited" value={daily} onChange={(event) => setDaily(event.target.value)} />
      </label>
      <label className="space-y-1 text-xs text-muted-foreground">Concurrent run limit
        <Input type="number" min={1} max={100} placeholder="Unlimited" value={concurrent} onChange={(event) => setConcurrent(event.target.value)} />
      </label>
      <UsageQuotaFields provider={provider} tokens={tokens} setTokens={setTokens} cost={cost} setCost={setCost} />
    </div>
    {provider === "claude" && mode === "owner_subscription" && <p className="text-xs text-muted-foreground">{CLAUDE_SUBSCRIPTION_COST_NOTE}</p>}
    <label className="flex items-start gap-2">
      <Switch label={`Accept the ${PROVIDER_NAMES[provider]} terms`} checked={terms} onChange={setTerms} />
      <span className="text-muted-foreground">{ownerProviderTerms(provider)}</span>
    </label>
    <div className="flex gap-2">
      <Button size="sm" type="submit" disabled={!terms || change.isPending}>{grant ? "Update access" : "Grant access"}</Button>
      {grant && <Button size="sm" type="button" variant="outline" disabled={change.isPending} onClick={() => change.mutate(undefined)}>Revoke access</Button>}
    </div>
    {(invalid || change.isError) && <p role="alert" className="text-destructive">Could not save provider access.</p>}
  </form>;
}

function TeamProviderQuota({ personId, usage }: { personId: string; usage: SharedProviderUsage }) {
  const [daily, setDaily] = useState(String(usage.dailyRunLimit ?? ""));
  const [concurrent, setConcurrent] = useState(String(usage.concurrentRunLimit ?? ""));
  const [tokens, setTokens] = useState(String(usage.dailyTokenLimit ?? ""));
  const [cost, setCost] = useState(String(usage.dailyCostLimitUsd ?? ""));
  const client = useQueryClient();
  const change = useMutation({
    mutationFn: (quota: SharedProviderQuota) => setSharedProviderQuota(personId, usage.provider, quota),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.people }),
  });
  const quota = SharedProviderQuotaSchema.safeParse({
    dailyRunLimit: daily ? Number(daily) : null,
    concurrentRunLimit: concurrent ? Number(concurrent) : null,
    ...providerUsageQuotaInput(usage.provider, tokens, cost),
  });
  return <form className="space-y-3 rounded-lg border bg-background p-3" onSubmit={(event) => {
    event.preventDefault();
    if (quota.success) change.mutate(quota.data);
  }}>
    <p className="text-sm font-medium text-foreground">{PROVIDER_NAMES[usage.provider]} Team key</p>
    <p className="text-sm text-muted-foreground">{ownerUsageText(usage)}</p>
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="space-y-1 text-xs text-muted-foreground">Daily run limit
        <Input type="number" min={1} max={10000} placeholder="Unlimited" value={daily} onChange={(event) => setDaily(event.target.value)} />
      </label>
      <label className="space-y-1 text-xs text-muted-foreground">Concurrent run limit
        <Input type="number" min={1} max={100} placeholder="Unlimited" value={concurrent} onChange={(event) => setConcurrent(event.target.value)} />
      </label>
      <UsageQuotaFields provider={usage.provider} tokens={tokens} setTokens={setTokens} cost={cost} setCost={setCost} />
    </div>
    <Button size="sm" type="submit" disabled={!quota.success || change.isPending}>Save Team key quota</Button>
    {change.isError && <p role="alert" className="text-destructive">Could not save the Team key quota.</p>}
  </form>;
}

function UsageQuotaFields({ provider, tokens, setTokens, cost, setCost }: {
  provider: ProviderId; tokens: string; setTokens(value: string): void; cost: string; setCost(value: string): void;
}) {
  return <>
    <label className="space-y-1 text-xs text-muted-foreground">Daily token limit
      <Input type="number" min={1} max={DAILY_TOKEN_LIMIT_MAX} placeholder="Unlimited" value={tokens} onChange={(event) => setTokens(event.target.value)} />
    </label>
    {providerReportsCost(provider) && <label className="space-y-1 text-xs text-muted-foreground">Daily cost limit (USD)
      <Input type="number" min={DAILY_COST_LIMIT_USD_MIN} max={DAILY_COST_LIMIT_USD_MAX} step="any" placeholder="Unlimited" value={cost} onChange={(event) => setCost(event.target.value)} />
    </label>}
  </>;
}
