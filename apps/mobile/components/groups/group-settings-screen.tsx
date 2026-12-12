import { CHANNEL_INSTRUCTIONS_MAX_LENGTH, CHANNEL_MEMBER_MAX, CHANNEL_MEMORY_LIMIT, CHANNEL_MEMORY_MAX_CHARACTERS, CHANNEL_NAME_MAX_LENGTH,
  type ChannelRecord } from "@ownbot/contracts";
import { useIsFocused, useRouter } from "expo-router";
import { useState } from "react";
import { Alert, KeyboardAvoidingView, Platform, ScrollView, Text, View } from "react-native";
import { addGroupMemory, addMember, deleteGroupMemory, groupFailure, removeMember, resetGroup, updateGroup } from "../../lib/groups/api";
import { useGroupChanged, useGroupMemories } from "../../lib/groups/queries";
import { useBots } from "../../lib/inbox/use-inbox";
import { useRoutines } from "../../lib/routines/queries";
import { useSession } from "../../lib/session/session";
import { IconButton, ScreenHeader } from "../inbox/screen-header";
import { RoutineRow } from "../routines/routine-row";
import { BotAvatar } from "../shared/bot-avatar";
import { Button } from "../shared/button";
import { Row, RowGroup, SelectField, Sheet, SheetItem, TextField, ToggleField } from "../shared/form";
import { useLeave } from "../shared/use-leave";
import { GroupRoute } from "./group-screen";

export function GroupSettingsScreen() {
  return <GroupRoute>{(group) => <GroupSettings group={group} />}</GroupRoute>;
}

const details = ({ name, instructions, leadBotId, isolated }: ChannelRecord) => ({ name, instructions, leadBotId, isolated });

function GroupSettings({ group }: { group: ChannelRecord }) {
  const { request } = useSession();
  const changed = useGroupChanged(group.id);
  const [saved, setSaved] = useState(() => details(group));
  const [form, setForm] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string }>();
  const keys = (Object.keys(form) as (keyof typeof form)[]).filter((key) => form[key] !== saved[key]);
  const leave = useLeave(keys.length > 0 && !busy);
  const update = (change: Partial<typeof form>) => { setMessage(undefined); setForm((current) => ({ ...current, ...change })); };

  async function act(work: () => Promise<unknown>, done?: string) {
    if (busy) return;
    setBusy(true);
    setMessage(undefined);
    try { await work(); await changed(); if (done) setMessage({ error: false, text: done }); }
    catch (cause) { setMessage({ error: true, text: groupFailure(cause) }); }
    finally { setBusy(false); }
  }
  const save = () => act(async () => {
    const next = details(await updateGroup(request, group.id, Object.fromEntries(keys.map((key) => [key, typeof form[key] === "string" && key === "name" ? form.name.trim() : form[key]]))));
    setSaved(next);
    setForm(next);
  }, "Saved.");
  const confirm = (title: string, text: string, label: string, work: () => void) => Alert.alert(title, text, [
    { text: "Cancel", style: "cancel" }, { text: label, style: "destructive", onPress: work },
  ]);

  return <KeyboardAvoidingView className="flex-1" behavior={Platform.OS === "ios" ? "padding" : undefined}>
    <ScreenHeader title="Group settings" back={leave} />
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerClassName="gap-5 px-5 pb-6">
      <View className="gap-4">
        <TextField label="Name" maxLength={CHANNEL_NAME_MAX_LENGTH} editable={!busy} value={form.name} onChangeText={(name) => update({ name })} />
        <TextField label="Instructions" note="Every bot in the group reads these." lines={4} maxLength={CHANNEL_INSTRUCTIONS_MAX_LENGTH} editable={!busy}
          value={form.instructions} onChangeText={(instructions) => update({ instructions })} />
        <SelectField label="Lead" note="The lead picks who answers when you ask nobody by name." value={form.leadBotId ?? ""} disabled={busy}
          options={[{ value: "", label: "No lead" }, ...group.members.map(({ botId, name }) => ({ value: botId, label: name }))]}
          onChange={(leadBotId) => update({ leadBotId: leadBotId || null })} />
        <ToggleField label="Keep memories in this group" note="Bots then use what they learn here only here." value={form.isolated} disabled={busy}
          onChange={(isolated) => update({ isolated })} />
        {message && <Text accessibilityRole={message.error ? "alert" : undefined} accessibilityLiveRegion="polite"
          className={message.error ? "text-destructive" : "text-muted-foreground"}>{message.text}</Text>}
        <Button label={busy ? "Saving…" : "Save"} testID="group-save" disabled={busy || !keys.length || !form.name.trim()} onPress={() => { void save(); }} />
      </View>
      <Members group={group} busy={busy} onAdd={(botId) => { void act(() => addMember(request, group.id, botId)); }}
        onRemove={(botId, name) => confirm(`Remove ${name}?`, "Its earlier messages stay. It no longer reads or posts here.", "Remove",
          () => { void act(() => removeMember(request, group.id, botId)); })} />
      <Routines group={group} />
      <Memories group={group} busy={busy} act={act} />
      <RowGroup>
        {!group.archivedAt && <Row icon="refresh" label="Reset what the bots read" detail="They read only new messages. You still see everything." disabled={busy}
          onPress={() => confirm("Reset what the bots read?", "The bots no longer read the messages so far.", "Reset", () => { void act(() => resetGroup(request, group.id), "Reset."); })} />}
        {group.archivedAt ? <Row icon="refresh" label="Restore group" disabled={busy} onPress={() => { void act(() => updateGroup(request, group.id, { archived: false })); }} />
          : <Row icon="close" label="Archive group" destructive disabled={busy} onPress={() => confirm(`Archive ${group.name}?`,
            "Running work stops. The history and the members are kept.", "Archive", () => { void act(() => updateGroup(request, group.id, { archived: true })); })} />}
      </RowGroup>
    </ScrollView>
  </KeyboardAvoidingView>;
}

function Members({ group, busy, onAdd, onRemove }: { group: ChannelRecord; busy: boolean; onAdd: (botId: string) => void; onRemove: (botId: string, name: string) => void }) {
  const bots = useBots(useIsFocused()).data ?? [];
  const [adding, setAdding] = useState(false);
  const addable = bots.filter(({ id }) => !group.members.some(({ botId }) => botId === id));
  return <View className="gap-1">
    <View className="flex-row items-center">
      <Text accessibilityRole="header" className="flex-1 font-medium text-foreground">Bots ({group.members.length}/{CHANNEL_MEMBER_MAX})</Text>
      {addable.length > 0 && group.members.length < CHANNEL_MEMBER_MAX && <IconButton icon="plus" label="Add a bot" testID="group-add-bot" onPress={() => setAdding(true)} />}
    </View>
    {!group.members.length && <Text className="text-muted-foreground">No bots yet.</Text>}
    {group.members.map(({ botId, name }) => {
      const bot = bots.find(({ id }) => id === botId);
      return <View key={botId} className="min-h-13 flex-row items-center gap-3">
        <BotAvatar bot={bot ?? { name, avatar: null }} size={36} />
        <View className="flex-1">
          <Text numberOfLines={1} className="text-base text-foreground">{name}</Text>
          {!bot && <Text className="text-sm text-muted-foreground">Cannot take work</Text>}
        </View>
        <IconButton icon="close" label={`Remove ${name}`} onPress={() => { if (!busy) onRemove(botId, name); }} />
      </View>;
    })}
    <Sheet title="Add a bot" open={adding} onClose={() => setAdding(false)}>
      {addable.map((bot) => <SheetItem key={bot.id} label={bot.name} disabled={busy} onPress={() => { setAdding(false); onAdd(bot.id); }} />)}
    </Sheet>
  </View>;
}

function Routines({ group }: { group: ChannelRecord }) {
  const router = useRouter();
  const [choosing, setChoosing] = useState(false);
  const routines = useRoutines().data?.filter(({ channelId }) => channelId === group.id) ?? [];
  const open = (botId: string, routineId: string) => router.push({ pathname: "/bot/[botId]/routines/[routineId]", params: { botId, routineId, channelId: group.id } });
  return <View className="gap-2">
    <View className="flex-row items-center">
      <Text accessibilityRole="header" className="flex-1 font-medium text-foreground">Routines</Text>
      {group.members.length > 0 && !group.archivedAt && <IconButton icon="plus" label="New group routine" onPress={() => setChoosing(true)} />}
    </View>
    {!routines.length && <Text className="text-muted-foreground">A routine writes to this group on a schedule and asks one bot.</Text>}
    {routines.map((routine) => <RoutineRow key={routine.id} routine={routine} onOpen={() => open(routine.botId, routine.id)} />)}
    <Sheet title="Which bot should it ask?" open={choosing} onClose={() => setChoosing(false)}>
      {group.members.map(({ botId, name }) => <SheetItem key={botId} label={name} onPress={() => { setChoosing(false); open(botId, "new"); }} />)}
    </Sheet>
  </View>;
}

function Memories({ group, busy, act }: { group: ChannelRecord; busy: boolean; act: (work: () => Promise<unknown>) => Promise<void> }) {
  const { request } = useSession();
  const { data = [], isError } = useGroupMemories(group.id);
  const [text, setText] = useState("");
  return <View className="gap-2">
    <Text accessibilityRole="header" className="font-medium text-foreground">Memories ({data.length}/{CHANNEL_MEMORY_LIMIT})</Text>
    {isError && <Text accessibilityRole="alert" className="text-destructive">Could not load the memories.</Text>}
    {data.map((memory) => <View key={memory.id} className="flex-row items-center gap-2">
      <Text className="flex-1 text-foreground">{memory.text}</Text>
      <IconButton icon="close" label="Delete memory" onPress={() => { if (!busy) void act(() => deleteGroupMemory(request, group.id, memory.id)); }} />
    </View>)}
    {data.length < CHANNEL_MEMORY_LIMIT && <>
      <TextField label="Add a memory" lines={2} maxLength={CHANNEL_MEMORY_MAX_CHARACTERS} editable={!busy} value={text} onChangeText={setText} />
      <Button label="Add" secondary disabled={busy || !text.trim()} onPress={() => { void act(async () => { await addGroupMemory(request, group.id, text.trim()); setText(""); }); }} />
    </>}
  </View>;
}
