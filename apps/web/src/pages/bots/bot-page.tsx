import { isHostManager } from "@ownbot/contracts";
import { queryKeys } from "@ownbot/client-core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate } from "react-router-dom";
import { ApiError, liftBotRestriction } from "../../lib/bots/restriction";
import type { Bot } from "../../lib/bots/types";
import { botChatPath, botPath, newChatPath, paths, type BotsUrl } from "../../app/routes";
import { useAppFrame } from "../../app/use-app-frame";
import { useShellNavigation } from "../../app/use-shell-navigation";
import BotProfile from "../../components/bots/bot-profile";
import UserComputerGrant from "../../components/bots/settings/user-computer-grant";
import BotEditor from "../../components/bots/bot-editor";
import RoutinesSection from "../../components/bots/routines/routines-section";
import PageShell from "../../components/layout/page-shell";
import { useMe } from "../../lib/auth/queries";
import { Button } from "../../components/ui/button";
import { Skeleton } from "../../components/ui/skeleton";
import { useRosterActions } from "../../lib/bots/use-roster-actions";
import { useVoiceStatus } from "../../lib/voice/queries";
import type { PanelOpenRequest } from "../../lib/panel/side-panel-state";

/** `/bots/<bot>` (profile) and `/bots/<bot>/<section>` (opens the chat's right panel on that settings section). */
export default function BotPage({ url }: { url: Extract<BotsUrl, { kind: "bot" }> }) {
  const frame = useAppFrame();
  const { location, navigate } = useShellNavigation();
  const manager = isHostManager(useMe().data?.role);
  const voiceEnabled = useVoiceStatus().data?.enabled === true;
  const roster = useRosterActions(() => void navigate(paths.bots, { replace: true }));
  const bot = frame.bots?.find((candidate) => candidate.id === url.botId);
  const back = { href: paths.bots, label: "Bots" };

  if (!frame.bots) {
    return <PageShell title="Bot" back={back} onOpenSidebar={frame.openSidebar}><div role="status" aria-label="Loading bot"><Skeleton className="h-40 w-full" /></div></PageShell>;
  }
  if (!bot) {
    return <PageShell title="Bot not found" description="It may have been archived, or it is not yours." back={back} onOpenSidebar={frame.openSidebar}>{null}</PageShell>;
  }
  if (!manager && !bot.workspaceOwned) return (
    <PageShell title={bot.name} back={back} onOpenSidebar={frame.openSidebar}>
      {bot.description && <p className="whitespace-pre-wrap text-sm">{bot.description}</p>}
      <Button render={<Link to={newChatPath(bot.id)} />}>Chat</Button>
      {bot.runtime.kind !== "agui_remote" && <UserComputerGrant key={bot.id} botId={bot.id} />}
      <h2 className="mt-5 font-semibold">Routines</h2>
      <RoutinesSection bot={bot} initialRoutine={url.routine} member />
      {bot.accessLevel === "manage" && <BotEditor key={bot.id} bot={bot} member voiceEnabled={voiceEnabled} onSave={(patch) => frame.saveBot(bot.id, patch)} />}
    </PageShell>
  );
  if (url.section !== null) {
    const openPanel: PanelOpenRequest = {
      botId: bot.id,
      face: "settings",
      section: url.section,
      routine: url.routine,
      nonce: `${bot.id}:${url.section}:${url.routine ?? ""}:${location.key}`,
    };
    return <Navigate to={botChatPath(bot.id)} replace state={{ openPanel }} />;
  }
  return (
    <PageShell title={bot.name} back={back} onOpenSidebar={frame.openSidebar}>
      {manager && bot.memberEdited && bot.updatedAt && <RestrictionReview key={`${bot.id}:${bot.updatedAt}`} bot={bot} updatedAt={bot.updatedAt} />}
      <BotProfile
        bot={bot}
        motion={frame.motionFor(bot, frame.now)}
        chatHref={newChatPath(bot.id)}
        onOpenSettings={(section, routine) => void navigate(botPath(bot.id, section, routine))}
        onAppearanceChange={(patch) => frame.changeBotAppearance(bot.id, patch)}
        roster={roster}
      />
    </PageShell>
  );
}

function RestrictionReview({ bot, updatedAt }: { bot: Bot; updatedAt: string }) {
  const client = useQueryClient();
  const review = useMutation({
    mutationFn: () => liftBotRestriction(bot.id, updatedAt),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.bots }),
    onError: (error) => { if (error instanceof ApiError && error.status === 409) void client.invalidateQueries({ queryKey: queryKeys.bots }); },
  });
  return <details className="mb-4 rounded-xl border border-border p-3 text-sm">
    <summary className="cursor-pointer font-medium">Review member edits</summary>
    <p className="mt-2">{bot.memberPrivate ? "Approve the current edits to clear the review flag. Private member bots use the shared provider restrictions." : "Approve the current edits to restore normal CLI access for the host owner."}</p>
    {bot.description && <p className="my-2 whitespace-pre-wrap">{bot.description}</p>}
    <h3 className="mt-2 font-medium">Instructions</h3>
    <pre className="my-2 max-h-60 overflow-auto whitespace-pre-wrap rounded-lg bg-surface p-2">{bot.instructions || "No custom instructions"}</pre>
    <Button size="sm" variant="outline" disabled={review.isPending} onClick={() => review.mutate()}>{bot.memberPrivate ? "Approve edits" : "Lift restriction"}</Button>
    {review.isError && <p role="alert">{review.error instanceof ApiError && review.error.status === 409 ? "This bot changed. Review its latest settings and try again." : "Could not approve the bot edits."}</p>}
  </details>;
}
