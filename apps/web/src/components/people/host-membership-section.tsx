import { useState } from "react";
import type { Person } from "@ownbot/contracts";
import { usePersonAccess, usePersonSessions } from "../../lib/people/queries";
import { Button } from "../ui/button";
import { MemberWebAccess } from "./member-web-access";
import { PersonGrants } from "./person-grants";
import { OwnerProviderControls } from "./owner-provider-controls";
import { PersonSessions } from "./person-sessions";

export function PersonAccessSection({ person, owner }: { person: Person; owner: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-2">
      <Button size="sm" variant="outline" onClick={() => setOpen(!open)} aria-expanded={open}>Access and sessions</Button>
      {open && <PersonAccess person={person} owner={owner} />}
    </div>
  );
}

function PersonAccess({ person, owner }: { person: Person; owner: boolean }) {
  const access = usePersonAccess(person.id);
  const sessions = usePersonSessions(person.id);
  return (
    <div className="space-y-2 text-sm">
      <PersonGrants owner={owner} member={person.role === "member"} data={access} />
      <PersonSessions data={sessions} />
      {owner && person.role && person.role !== "owner" && <MemberWebAccess person={person} />}
      {owner && person.ownerProviders && !person.revoked && <OwnerProviderControls person={person} />}
      {(access.isError || sessions.isError) && <p role="alert">Could not manage access or sessions.</p>}
    </div>
  );
}
