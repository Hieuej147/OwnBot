import { isHostManager } from "@ownbot/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { IconPlus } from "@tabler/icons-react";
import { listRoutines, routineKey } from "../../lib/routines/listing";
import { botPath } from "../../app/routes";
import { useAppFrame } from "../../app/use-app-frame";
import BotRoster from "../../components/bots/bot-roster";
import { ManagedRoutine } from "../../components/bots/routines/routines-section";
import PageShell from "../../components/layout/page-shell";
import { Button } from "../../components/ui/button";
import { Skeleton } from "../../components/ui/skeleton";
import { useMe } from "../../lib/auth/queries";
import { useRosterActions } from "../../lib/bots/use-roster-actions";
import { routinePauseText } from "../../lib/routines/presentation";

/** `/bots`: the roster (OpenBot `bots.index`), with pin, order and archive. */
export default function BotsPage() {
  const frame = useAppFrame();
  const roster = useRosterActions(() => {});
  const manager = isHostManager(useMe().data?.role);
  const client = useQueryClient();
  const routines = useQuery({ queryKey: routineKey, queryFn: listRoutines, enabled: !!frame.bots });
  const activeBotIds = new Set(frame.bots?.map((bot) => bot.id));
  const unlisted = frame.bots ? routines.data?.filter((routine) => routine.managed
    ? routine.channelId || !activeBotIds.has(routine.botId)
    : routine.pauseReason && !activeBotIds.has(routine.botId)) ?? [] : [];
  return (
    <PageShell
      title="Bots"
      description={manager ? "Open a bot to manage its profile and settings." : "Bots you can use on this host."}
      action={<Button onClick={frame.openNewBot}><IconPlus />New bot</Button>}
      onOpenSidebar={frame.openSidebar}
    >
      {frame.bots
        ? <BotRoster bots={frame.bots} roster={roster} canManage={manager} botHref={(id) => botPath(id)} motionOf={(bot) => frame.motionFor(bot, frame.now)} />
        : <div role="status" aria-label="Loading bots" className="flex flex-col gap-2">{Array.from({ length: 3 }, (_, index) => <Skeleton key={index} className="h-14 w-full" />)}</div>}
      {unlisted.length > 0 && <section aria-label="Routines" className="mt-5 grid gap-2">
        <h2 className="font-semibold">Routines</h2>
        {unlisted.map((routine) => routine.managed
          ? <ManagedRoutine key={routine.id} routine={routine} refresh={() => client.invalidateQueries({ queryKey: routineKey })} />
          : <p key={routine.id} className="text-sm"><strong>{routine.name}</strong> · {routinePauseText[routine.pauseReason!]}</p>)}
      </section>}
    </PageShell>
  );
}
