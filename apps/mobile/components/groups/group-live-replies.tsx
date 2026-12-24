import type { LiveDraft, LiveDraftTarget } from "@ownbot/client-core";
import { Text, View } from "react-native";
import { useLiveDraft } from "../../lib/groups/live-draft";
import { PlanCard } from "../chat/plan-card";
import { BotMarkdown } from "../content/markdown";
import { copyText } from "../content/primitives";

function stepText(draft: LiveDraft): string {
  if (draft.step?.kind === "thinking") return "Thinking";
  if (draft.step?.kind === "tool") return `Using ${draft.step.name}`;
  return "Writing";
}

/** One member's reply as it is written. Nothing shows until it has text, a step or a plan; it goes when the answer is posted. */
function LiveReply({ target, name }: { target: LiveDraftTarget; name: string }) {
  const draft = useLiveDraft(target.executionThreadId, target.runId);
  if (!draft || draft.finished || (!draft.text && !draft.step && !draft.plan)) return null;
  return <View testID={`group-live-${target.id}`} accessibilityState={{ busy: true }} className="gap-1.5">
    <Text className="text-sm">
      <Text className="font-semibold text-foreground">{name}</Text>
      <Text testID="group-live-step" className="text-working"> · {stepText(draft)}…</Text>
    </Text>
    {draft.plan ? <PlanCard plan={draft.plan} /> : null}
    {draft.text ? <BotMarkdown text={draft.text} copyMessage={() => copyText(draft.text)} streaming /> : null}
  </View>;
}

/** The replies members are writing now, streamed from their runs. */
export function GroupLiveReplies({ targets, nameOf }: { targets: readonly LiveDraftTarget[]; nameOf: (botId: string) => string }) {
  if (!targets.length) return null;
  return <View accessibilityLabel="Replies being written" className="gap-4">
    {targets.map((target) => <LiveReply key={`${target.id}@${target.runId}`} target={target} name={nameOf(target.recipientBotId)} />)}
  </View>;
}
