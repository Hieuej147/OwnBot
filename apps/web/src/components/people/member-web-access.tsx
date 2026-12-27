import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Person } from "@ownbot/contracts";
import { getMemberWebAccess, getMemberWebVisits, setMemberWebAccess } from "../../lib/people/management";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsGroup } from "../ui/settings-rows";

const webAccessKey = ["admin", "member-web-access"] as const;

function useWebAccessChange(personId?: string) {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: (allowed: boolean) => setMemberWebAccess(allowed, personId),
    onSettled: async () => {
      await cache.invalidateQueries({ queryKey: webAccessKey });
    },
  });
}

export function AllMembersWebAccess() {
  const setting = useQuery({ queryKey: webAccessKey, queryFn: () => getMemberWebAccess() });
  const change = useWebAccessChange();
  return <SettingsGroup title="Members may turn on Web access" label="Members may turn on Web access">
    <div className="space-y-2 px-4 py-3">
      {setting.isError ? <p role="alert">Could not load the Web access setting.</p>
        : <p className="text-sm">Default for members is {setting.data === undefined ? "loading…" : setting.data ? "on" : "off"}.</p>}
      <p className="text-sm text-muted-foreground">Applying this setting replaces individual permissions.</p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={change.isPending || setting.data === undefined} onClick={() => change.mutate(true)}>Allow all members</Button>
        <Button size="sm" variant="outline" disabled={change.isPending || setting.data === undefined} onClick={() => change.mutate(false)}>Revoke for all members</Button>
      </div>
      {change.isError && <p role="alert">Could not complete the Web access change. Try again.</p>}
    </div>
  </SettingsGroup>;
}

export function MemberWebAccess({ person }: { person: Person }) {
  const change = useWebAccessChange(person.id);
  const setting = useQuery({
    queryKey: [...webAccessKey, person.id],
    queryFn: () => getMemberWebAccess(person.id),
    enabled: !person.revoked,
  });
  const [showVisits, setShowVisits] = useState(false);
  const visits = useQuery({
    queryKey: ["admin", "member-web-visits", person.id],
    queryFn: () => getMemberWebVisits(person.id),
    enabled: showVisits,
  });
  return <div className="space-y-2">
    {!person.revoked && <div className="flex items-center gap-2">
      {/* Show the requested value while the change is saved. */}
      <Switch label="Members may turn on Web access" checked={change.isPending ? change.variables === true : setting.data === true}
        disabled={change.isPending || setting.data === undefined} onChange={(checked) => change.mutate(checked)} />
      <span className="text-sm">Members may turn on Web access</span>
    </div>}
    {setting.isError && <p role="alert">Could not load this member’s Web access setting.</p>}
    {change.isError && <p role="alert">Could not complete the Web access change. Try again.</p>}
    <Button size="sm" variant="outline" aria-expanded={showVisits} onClick={() => setShowVisits(!showVisits)}>Visited hosts</Button>
    {showVisits && (visits.isError ? <p role="alert">Could not load visited hosts.</p>
      : !visits.data ? <p>Loading visited hosts…</p>
      : visits.data.length === 0 ? <p>No recent hosts recorded.</p>
      : <ul aria-label="Visited hosts" className="max-h-64 overflow-y-auto">
        {visits.data.map(({ host, at }) => <li key={host + at} className="break-all">{host} · <time dateTime={at}>{new Date(at).toLocaleString()}</time></li>)}
      </ul>)}
  </div>;
}
