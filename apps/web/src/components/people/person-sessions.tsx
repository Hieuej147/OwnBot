import type { usePersonSessions } from "../../lib/people/queries";
import { Button } from "../ui/button";

export function PersonSessions({ data }: { data: ReturnType<typeof usePersonSessions> }) {
  const { sessions, revoke } = data;
  return (
    <>
      <h3 className="font-medium">Sessions</h3>
      {sessions.data?.length === 0 && <p>No active sessions.</p>}
      {sessions.data?.map((session) => <div key={session.id} className="flex items-center gap-2">
        <span>{session.name ?? (session.kind === "device" ? "Device" : "Browser session")}</span>
        <Button size="sm" variant="outline" disabled={revoke.isPending} onClick={() => revoke.mutate(session)}>Revoke session</Button>
      </div>)}
    </>
  );
}
