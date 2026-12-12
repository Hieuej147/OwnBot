import { useState } from "react";
import { Link } from "react-router-dom";
import { isHostManager, type ApprovalInboxItem } from "@ownbot/contracts";
import { botComputerPath, chatPath } from "../../app/routes";
import { useMe } from "../../lib/auth/queries";
import { alwaysAllow, alwaysAllowRule } from "../../lib/chat/tool-card";
import { useApprovalInbox } from "../../lib/governance/queries";
import { usePendingTakeovers } from "../../lib/panel/computer-queries";
import { Button } from "../ui/button";
import { SettingsGroup } from "../ui/settings-rows";
import { QuestionCard } from "./question-card";
import { ConfirmCard } from "./confirm-card";
import { SkillPackageDetails } from "../skills/skill-package-details";

type AllowTool = ReturnType<typeof useApprovalInbox>["allowTool"];

function Item({ item, botName, busy, onAnswer, allowTool }: {
  item: ApprovalInboxItem; botName: string; busy: boolean; onAnswer: (approved: boolean) => Promise<void>; allowTool: AllowTool;
}) {
  const handOff = item.kind === "hand_off";
  const rule = alwaysAllowRule({ name: item.toolName, arguments: item.arguments ?? "" }, { handOff });
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<"not_saved" | "not_sent" | null>(null);
  const disabled = busy || saving;

  async function answerAlwaysAllow() {
    if (!rule) return;
    setSaving(true);
    setFailure(null);
    const outcome = await alwaysAllow({
      saveRule: () => allowTool({ botId: item.botId, tool: rule.tool, ...(rule.withInterrupt ? { interruptId: item.interruptId } : {}) }),
      approve: () => onAnswer(true),
    });
    if (outcome !== "done") setFailure(outcome);
    setSaving(false);
  }

  function answerOnce(approved: boolean) {
    setFailure(null);
    void onAnswer(approved).catch(() => {});
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
      <div className="min-w-0 grow basis-60">
        <p className="break-words text-sm">{botName} {handOff ? "hands this to you" : "wants to"}: <code className="text-xs">{item.toolName}</code></p>
        <p className="break-words text-xs text-muted-foreground">{handOff ? item.message : `Waiting since ${new Date(item.createdAt).toLocaleString()}`}</p>
        {item.skillPreview && <div className="mt-2"><SkillPackageDetails {...item.skillPreview} /></div>}
        {item.live && item.arguments && <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 text-xs">{item.arguments}</pre>}
        {failure && <p role="alert" className="mt-2 text-xs">{failure === "not_saved"
          ? "Always allow could not be saved. Try again."
          : "Always allow was saved. Try sending your answer again."}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        {item.answerInChat ? (
          <Link className="text-sm underline" to={chatPath(item.threadId)}>Answer in the chat</Link>
        ) : handOff ? (
          <>
            <Button size="sm" disabled={disabled} onClick={() => answerOnce(true)}>I did it myself</Button>
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => answerOnce(false)}>Don't do it</Button>
          </>
        ) : (
          <>
            <Button size="sm" disabled={disabled} onClick={() => answerOnce(true)}>Allow once</Button>
            {rule && <Button size="sm" variant="outline" disabled={disabled} onClick={() => void answerAlwaysAllow()}>
              {rule.host ? `Always allow ${rule.host}` : "Always allow"}
            </Button>}
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => answerOnce(false)}>Deny</Button>
          </>
        )}
        <Link className="self-center text-sm underline" to={chatPath(item.threadId)}>Open chat</Link>
      </div>
    </div>
  );
}

/** "Needs you" (OpenBot): what the person's bots wait for, answered here or in the chat. */
export default function WaitingForYou({ botName, liveThreadId }: { botName: (id: string) => string; liveThreadId?: string }) {
  const { inbox, answer, allowTool } = useApprovalInbox();
  const me = useMe();
  const showTakeovers = !liveThreadId && isHostManager(me.data?.role);
  const takeovers = usePendingTakeovers(showTakeovers);
  const pendingTakeovers = showTakeovers ? takeovers.data?.items ?? [] : [];
  const items = (inbox.data ?? []).filter((item) => !liveThreadId || (item.live && item.threadId === liveThreadId));
  const takeoverError = showTakeovers && takeovers.isError;
  if (items.length === 0 && pendingTakeovers.length === 0 && !takeoverError) return null;
  return (
    <SettingsGroup title="Needs you">
      {pendingTakeovers.map((item) => <div key={item.takeoverId} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
        <p>{botName(item.botId)} asks you to take over its computer.</p>
        <Link className="underline" to={botComputerPath(item.botId)}>Open computer</Link>
      </div>)}
      {takeoverError && <p role="alert" className="px-4 py-2 text-sm">Could not check for computer takeovers.</p>}
      {items.map((item) => item.kind === "question" && item.confirmBlock ? (
        <ConfirmCard key={item.interruptId} block={item.confirmBlock} busy={answer.isPending}
          onAnswer={(questionAnswer) => answer.mutate({ interruptId: item.interruptId, questionAnswer })} />
      ) : item.kind === "question" && item.question ? (
        <QuestionCard key={item.interruptId} botName={botName(item.botId)} questions={item.question} busy={answer.isPending}
          onAnswer={(questionAnswer) => answer.mutate({ interruptId: item.interruptId, questionAnswer })} />
      ) : (
        <Item key={item.interruptId} item={item} botName={botName(item.botId)} busy={answer.isPending} allowTool={allowTool}
          onAnswer={async (approved) => { await answer.mutateAsync({
            interruptId: item.interruptId, approved,
            ...(item.live && item.kind === "hand_off" ? { liveHandOff: true } : {}),
          }); }} />
      ))}
      {answer.isError && <p role="alert" className="px-4 py-2 text-sm">The answer was not sent. Try again, or answer in the chat.</p>}
    </SettingsGroup>
  );
}
