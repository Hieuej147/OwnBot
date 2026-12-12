import { type FormEvent, useState } from "react";
import { invitationLink } from "../../app/routes";
import { useInvitations } from "../../lib/people/queries";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select } from "../ui/select";

export function InvitationsSection({ owner }: { owner: boolean }) {
  const [role, setRole] = useState<"admin" | "member">("member");
  const { invitations, create, revoke } = useInvitations();
  const created = create.data;
  const link = created && invitations.data?.some(({ id }) => id === created.id) ? invitationLink(created.code) : undefined;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const email = new FormData(event.currentTarget).get("email");
    if (typeof email === "string") create.mutate({ email, role: owner ? role : "member" });
  }
  return (
    <section className="space-y-3" aria-labelledby="host-invitations">
      <h2 id="host-invitations" className="text-base font-semibold">Invitations</h2>
      <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1 text-sm">Email<Input name="email" type="email" required /></label>
        <label className="grid gap-1 text-sm">Role
          <Select value={role} onChange={(event) => setRole(event.target.value === "admin" ? "admin" : "member")}>
            <option value="member">Member</option>{owner && <option value="admin">Admin</option>}
          </Select>
        </label>
        <Button type="submit" disabled={create.isPending}>Create invitation</Button>
      </form>
      {link && <label className="grid gap-1 text-sm">Invitation link (expires in 24 hours)
        <Input readOnly value={link} onFocus={(event) => event.target.select()} />
      </label>}
      {(create.isError || revoke.isError || invitations.isError) && <p role="alert">Could not manage invitations.</p>}
      <ul className="space-y-2">
        {invitations.data?.map((invitation) => <li key={invitation.id} className="flex items-center gap-2 text-sm">
          <span>{invitation.email} · {invitation.role}</span>
          {(owner || invitation.role === "member") &&
            <Button size="sm" variant="outline" onClick={() => revoke.mutate(invitation.id)} disabled={revoke.isPending}>Revoke</Button>}
        </li>)}
      </ul>
    </section>
  );
}
