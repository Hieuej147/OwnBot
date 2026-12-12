import { groupPath } from "../../app/routes";
import { useAppFrame } from "../../app/use-app-frame";
import ChannelView from "../../components/channels/channel-view";

/** `/groups/<channel>`: one group. Keyed by id, so another group starts with its own state. */
export default function GroupPage({ channelId }: { channelId: string }) {
  const frame = useAppFrame();
  return <ChannelView key={channelId} channelId={channelId} bots={frame.bots} now={frame.now} backHref={groupPath()} onOpenSidebar={frame.openSidebar} />;
}
