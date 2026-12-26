import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { IconDots } from "@tabler/icons-react";
import { mayManageHostRole, type Person, type UserRole } from "@ownbot/contracts";
import { ApiError, listPeople, restorePerson, revokePerson, setPersonRole } from "../../lib/people/management";
import { AllMembersWebAccess } from "./member-web-access";
import { PersonAccessSection } from "./host-membership-section";
import { InvitationsSection } from "./invitations-section";
import { MemberProvidersSection } from "./member-providers-section";
import { queryKeys } from "@ownbot/client-core";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Badge, Initial, SettingsGroup } from "../ui/settings-rows";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { formatWhen } from "../../lib/people/when";

type Change = { kind: "role"; person: Person; role: "admin" | "member" } | { kind: "revoke"; person: Person } | { kind: "restore"; person: Person };

const ERRORS: Record<string, string> = {
  self: "You cannot change your own access here.",
  not_found: "This person no longer exists.",
  offboarding_cleanup_pending: "Access is revoked. Retry cleanup to finish stopping their work.",
};
const errorText = (error: unknown) => {
  const code = error instanceof ApiError && typeof (error.body as { error?: unknown } | null)?.error === "string" ? (error.body as { error: string }).error : "";
  return ERRORS[code] ?? "The change could not be saved. Try again.";
};

/**
 * Administrators manage roles and access here. The list follows rakazo's SpaceMembersSettings
 * layout and shows who is
 * in this deployment, their role and access. Each change goes to the server, which audits it.
 */
export default function PeopleSection({ selfId, role = "admin" }: { selfId: string; role?: UserRole }) {
  const queryClient = useQueryClient();
  const people = useQuery({ queryKey: queryKeys.people, queryFn: listPeople });
  const [confirm, setConfirm] = useState<Change | null>(null);
  const [error, setError] = useState<string | null>(null);
  const change = useMutation({
    mutationFn: (next: Change) => (next.kind === "role" ? setPersonRole(next.person.id, next.role) : next.kind === "revoke" ? revokePerson(next.person.id) : restorePerson(next.person.id)),
    onSuccess: async () => {
      setConfirm(null);
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["admin"] });
    },
    onError: (failure) => setError(errorText(failure)),
  });
  const ask = (next: Change) => {
    setError(null);
    if (next.kind === "revoke") setConfirm(next);
    else change.mutate(next);
  };

  return (
    <div className="space-y-6">
      <InvitationsSection owner={role === "owner"} />
      {role === "owner" && <><MemberProvidersSection /><AllMembersWebAccess /></>}
      <SettingsGroup title="People" label="People">
        {people.data ? (
          <ul className="divide-y divide-border" aria-label="People">
            {people.data.map((person) => (
              <PersonRow key={person.id} person={person} self={person.id === selfId} role={role} busy={change.isPending} onChange={ask} />
            ))}
          </ul>
        ) : (
          <p className="px-4 py-3 text-sm text-muted-foreground" role={people.isError ? "alert" : "status"}>{people.isError ? "Could not load people." : "Loading…"}</p>
        )}
      </SettingsGroup>
      {error && !confirm ? <p role="alert" className="px-1 text-sm font-medium">{error}</p> : null}
      {confirm?.kind === "revoke" ? (
        <ConfirmDialog
          title={`Remove ${confirm.person.name ?? confirm.person.email}?`}
          description="This ends their sessions, revokes device keys and grants, and stops their routines. The host keeps their bots and chats."
          confirmLabel="Remove access"
          busy={change.isPending}
          error={error}
          onCancel={() => { setConfirm(null); setError(null); }}
          onConfirm={() => change.mutate(confirm)}
        />
      ) : null}
    </div>
  );
}

function PersonRow({ person, self, role, busy, onChange }: { person: Person; self: boolean; role: UserRole; busy: boolean; onChange: (change: Change) => void }) {
  const label = person.name ?? person.email;
  const manageable = !self && person.role !== null && mayManageHostRole(role, person.role);
  return (
    <li className="flex items-start gap-3 px-4 py-3">
      <Initial text={label} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-sm text-foreground">{label}</span>
          {self ? <Badge>You</Badge> : null}
          {person.role === "admin" ? <Badge>Admin</Badge> : null}
          {person.role === "owner" ? <Badge>Owner</Badge> : null}
          {person.role === "member" ? <Badge>Member</Badge> : null}
          {person.revoked ? <Badge>Removed</Badge> : null}
        </div>
        <p className="truncate text-xs text-muted-foreground">
          {person.name ? `${person.email} · ` : ""}
          {person.lastSignedInAt ? `Last sign-in ${formatWhen(person.lastSignedInAt)}` : "Never signed in"}
        </p>
        {manageable && <div className="pt-2"><PersonAccessSection person={person} owner={role === "owner"} /></div>}
      </div>
      {manageable ? (
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label={`Actions for ${label}`} disabled={busy} />}><IconDots /></DropdownMenuTrigger>
          <DropdownMenuContent className="min-w-48">
            {person.role === "admin"
              ? <DropdownMenuItem onClick={() => onChange({ kind: "role", person, role: "member" })}>Make member</DropdownMenuItem>
              : <DropdownMenuItem onClick={() => onChange({ kind: "role", person, role: "admin" })}>Make administrator</DropdownMenuItem>}
            {person.revoked
              ? <>
                <DropdownMenuItem onClick={() => onChange({ kind: "restore", person })}>Restore access</DropdownMenuItem>
                <DropdownMenuItem onClick={() => onChange({ kind: "revoke", person })}>Retry cleanup</DropdownMenuItem>
              </>
              : <DropdownMenuItem onClick={() => onChange({ kind: "revoke", person })}>Remove access…</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </li>
  );
}
