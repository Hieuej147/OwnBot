import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { IconPlus } from "@tabler/icons-react";
import { groupPath } from "../../app/routes";
import { useAppFrame } from "../../app/use-app-frame";
import ChannelList from "../../components/channels/channel-list";
import NewChannelDialog from "../../components/channels/new-channel-dialog";
import PageShell from "../../components/layout/page-shell";
import { Button } from "../../components/ui/button";

/** `/groups`: the person's groups and a way to start one. */
export default function GroupsPage() {
  const frame = useAppFrame();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const [archived, setArchived] = useState(false);
  return (
    <PageShell
      title="Groups"
      description="Bots share one history in a group. Ask one with @, several with @A @B, or everyone; replies go to the bot you answer, and a lead routes the rest."
      action={<Button onClick={() => setCreating(true)}><IconPlus />New group</Button>}
      onOpenSidebar={frame.openSidebar}
    >
      <div role="group" aria-label="Which groups" className="mb-3 flex gap-1">
        {([false, true] as const).map((value) => (
          <Button key={String(value)} size="sm" variant={archived === value ? "secondary" : "ghost"} aria-pressed={archived === value} onClick={() => setArchived(value)}>
            {value ? "Archived" : "Open"}
          </Button>
        ))}
      </div>
      <ChannelList key={String(archived)} bots={frame.bots} now={frame.now} groupHref={groupPath} archived={archived} />
      {creating ? (
        <NewChannelDialog open bots={frame.bots ?? []} onOpenChange={setCreating}
          onCreated={(channel) => { setCreating(false); void navigate(groupPath(channel.id)); }} />
      ) : null}
    </PageShell>
  );
}
