import { memoryOriginText, memoryProblem, sortMemories } from "@ownbot/client-core";
import { BOT_MEMORY_LIMIT_DEFAULT, BOT_MEMORY_MAX_CHARACTERS, DEFAULT_MEMORY_REVIEW_INTERVAL, MEMORY_REVIEW_INTERVALS, type BotMemory, type BotMemoryInclusion, type BotMemoryList, type BotOverview, type MemoryReviewInterval } from "@ownbot/contracts";
import { useRouter } from "expo-router";
import { useState } from "react";
import { Alert, Pressable, View } from "react-native";
import { Text } from "../shared/text";
import { HostResponseError } from "../../lib/api/json";
import { useAction } from "../../lib/api/use-action";
import { updateBot } from "../../lib/bots/api";
import { useBotsChanged } from "../../lib/bots/queries";
import { useSession } from "../../lib/session/session";
import { createMemory, deleteMemory, updateMemory } from "../../lib/settings/api";
import { useMemories } from "../../lib/settings/queries";
import { IconButton, ScreenHeader } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { SelectField, Sheet, TextField } from "../shared/form";
import { Failure, ListBody } from "../shared/list-screen";
import { BotScreen } from "./bot-screen";

const kinds = [{ value: "essential", label: "Essential", detail: "Goes with every message" }, { value: "searchable", label: "Searchable", detail: "The bot looks it up when it needs it" }] as const;

export function BotMemoryScreen() {
  return <BotScreen title="Memory">{(bot) => <Memory bot={bot} />}</BotScreen>;
}

function Memory({ bot }: { bot: BotOverview }) {
  const router = useRouter();
  const memories = useMemories(bot.id);
  const [editing, setEditing] = useState<BotMemory | "new">();
  return <>
    <ScreenHeader title="Memory" back={() => router.back()}><IconButton icon="plus" label="Add a memory" testID="memory-new" onPress={() => setEditing("new")} /></ScreenHeader>
    <ListBody query={memories} failure="Could not load this bot's memories.">{(list) => <Memories bot={bot} list={list} edit={setEditing} />}</ListBody>
    {editing && <MemoryForm key={editing === "new" ? "new" : editing.id} bot={bot} memory={editing === "new" ? undefined : editing} limit={memories.data?.limit ?? BOT_MEMORY_LIMIT_DEFAULT}
      close={() => setEditing(undefined)} changed={memories.refetch} />}
  </>;
}

function Memories({ bot, list, edit }: { bot: BotOverview; list: BotMemoryList; edit: (memory: BotMemory) => void }) {
  const { request } = useSession();
  const changed = useBotsChanged();
  const { busy, error, run } = useAction(() => "Could not save. Try again.");
  const used = Math.min(100, Math.round(list.essentialBytes / list.essentialBudgetBytes * 100));
  return <>
    <Text className="text-muted-foreground">Facts this bot keeps across its chats. It cannot change or forget what you add or edit.</Text>
    <SelectField label="Review its chats for new facts" value={String(bot.memoryReviewInterval ?? DEFAULT_MEMORY_REVIEW_INTERVAL)} disabled={busy}
      options={MEMORY_REVIEW_INTERVALS.map((interval) => ({ value: String(interval), label: interval === 0 ? "Off" : `Every ${interval} turns` }))}
      onChange={(value) => { void run(async () => { await updateBot(request, bot.id, { memoryReviewInterval: Number(value) as MemoryReviewInterval }); await changed(); }); }} />
    <Failure text={error} />
    <Text className="text-sm text-muted-foreground">{list.memories.length} of {list.limit} memories. Essential ones use {used}% of their space.</Text>
    {!list.memories.length && <Text className="text-muted-foreground">No memories yet. The bot saves facts as you chat, or you can add one.</Text>}
    <View className="gap-2">{sortMemories(list.memories).map((memory) => <Pressable key={memory.id} accessibilityRole="button" accessibilityHint="Opens this memory to edit it" onPress={() => edit(memory)}
      className="gap-1 rounded-xl bg-card p-4 active:opacity-70">
      <Text className="text-base text-foreground">{memory.text}</Text>
      <Text className="text-sm text-muted-foreground">{[memory.inclusion === "essential" ? "Essential" : "Searchable", memory.site, memoryOriginText(memory)].filter(Boolean).join(" · ")}</Text>
    </Pressable>)}</View>
  </>;
}

function MemoryForm({ bot, memory, limit, close, changed }: { bot: BotOverview; memory: BotMemory | undefined; limit: number; close: () => void; changed: () => Promise<unknown> }) {
  const { request } = useSession();
  const [text, setText] = useState(memory?.text ?? "");
  const [inclusion, setInclusion] = useState<BotMemoryInclusion>(memory?.inclusion ?? "essential");
  const [site, setSite] = useState(memory?.site ?? "");
  const { busy, error, run } = useAction((cause) => cause instanceof HostResponseError ? memoryProblem(cause.status, cause.code, limit) : memoryProblem(undefined, undefined, limit));
  const change = (work: () => Promise<unknown>) => { void run(async () => { await work(); await changed(); close(); }); };
  const input = { text: text.trim(), inclusion, site: site.trim() || null };
  const remove = () => Alert.alert("Delete this memory?", "The bot forgets it in every chat.", [
    { text: "Cancel", style: "cancel" }, { text: "Delete", style: "destructive", onPress: () => change(() => deleteMemory(request, bot.id, memory!.id)) }]);
  return <Sheet title={memory ? "Edit memory" : "New memory"} open onClose={close}>
    <View className="gap-4 px-3 pb-1">
      <TextField label="Fact" testID="memory-text" lines={3} value={text} onChangeText={setText} maxLength={BOT_MEMORY_MAX_CHARACTERS} editable={!busy} />
      <SelectField label="Kept as" value={inclusion} options={kinds} disabled={busy} onChange={setInclusion} />
      <TextField label="Website (optional)" value={site} onChangeText={setSite} placeholder="example.com" maxLength={2048} editable={!busy} autoCapitalize="none" autoCorrect={false} keyboardType="url"
        note="A searchable memory with a website comes up when the bot opens that site." />
      <Failure text={error} />
      <Button label="Save memory" testID="memory-save" disabled={busy || !text.trim()} onPress={() => change(() => memory ? updateMemory(request, bot.id, memory.id, input) : createMemory(request, bot.id, input))} />
      {memory && <Button label="Delete" secondary disabled={busy} onPress={remove} />}
    </View>
  </Sheet>;
}
