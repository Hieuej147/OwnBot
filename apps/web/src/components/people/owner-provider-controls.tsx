import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  OWNER_PROVIDER_TERMS_VERSION, OwnerGatewayProviderSchema, OwnerProviderGrantBodySchema, OwnerProviderModeSchema,
  ownerProviderTerms, PROVIDER_NAMES, type OwnerGatewayProvider, type OwnerProviderMode, type OwnerProviderUsage, type Person,
} from "@ownbot/contracts";
import { queryKeys } from "@ownbot/client-core";
import { changeOwnerProvider } from "../../lib/people/management";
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
  </div>;
}

function ProviderGrant({ personId, provider, grant }: { personId: string; provider: OwnerGatewayProvider; grant?: OwnerProviderUsage }) {
  const [mode, setMode] = useState<OwnerProviderMode>(grant?.mode ?? "owner_subscription");
  const [daily, setDaily] = useState(String(grant?.dailyRunLimit ?? ""));
  const [concurrent, setConcurrent] = useState(String(grant?.concurrentRunLimit ?? ""));
  const [terms, setTerms] = useState(false);
  const [invalid, setInvalid] = useState(false);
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
      termsVersion: OWNER_PROVIDER_TERMS_VERSION,
    });
    setInvalid(!body.success);
    if (body.success && terms) change.mutate(body.data);
  };
  return <form className="space-y-3 rounded-lg border bg-background p-3" onSubmit={submit}>
    <p className="text-sm font-medium text-foreground">Use my {PROVIDER_NAMES[provider]} account</p>
    <div className="grid gap-3 sm:grid-cols-3">
      <label className="space-y-1 text-xs text-muted-foreground">Credential
        <Select className="w-full" value={mode} onChange={(event) => setMode(OwnerProviderModeSchema.parse(event.target.value))}>
          <option value="owner_subscription">My provider sign-in</option>
          <option value="owner_api_key">My API key</option>
        </Select>
      </label>
      <label className="space-y-1 text-xs text-muted-foreground">Daily run limit
        <Input type="number" min={1} max={10000} placeholder="Unlimited" value={daily} onChange={(event) => setDaily(event.target.value)} />
      </label>
      <label className="space-y-1 text-xs text-muted-foreground">Concurrent run limit
        <Input type="number" min={1} max={100} placeholder="Unlimited" value={concurrent} onChange={(event) => setConcurrent(event.target.value)} />
      </label>
    </div>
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
