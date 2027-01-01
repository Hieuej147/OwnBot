import { PROVIDER_NAMES, type BotOverview, type SandboxEgress } from "@ownbot/contracts";
import { useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { Alert, ScrollView, View } from "react-native";
import { Text } from "../shared/text";
import { archiveBot, getSandboxEgress, setSandboxWebAccess, updateBot } from "../../lib/bots/api";
import { useBotsChanged, useMember, useModels, useOwnerModel } from "../../lib/bots/queries";
import { HostResponseError } from "../../lib/api/json";
import { useSession } from "../../lib/session/session";
import { ScreenHeader } from "../inbox/screen-header";
import { BotAvatar } from "../shared/bot-avatar";
import { Row, RowGroup, ToggleField } from "../shared/form";
import { BotScreen } from "./bot-screen";

export const botSections = {
  general: { label: "General", detail: "Name, description and look", icon: "user" },
  instructions: { label: "Instructions", detail: "How the bot should work", icon: "file" },
  runtime: { label: "Model and behavior", detail: "Provider, model and effort", icon: "server" },
} as const;
export type BotSection = keyof typeof botSections;

export function BotSettingsScreen() {
  return <BotScreen title="Bot">{(bot) => <BotSettings bot={bot} />}</BotScreen>;
}

function BotSettings({ bot }: { bot: BotOverview }) {
  const router = useRouter();
  const { request } = useSession();
  const changed = useBotsChanged();
  const member = useMember();
  const workspaceAccess = !member || bot.workspaceOwned === true;
  const editable = workspaceAccess || bot.accessLevel === "manage";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const provider = bot.runtime.kind === "cli" ? bot.runtime.provider : null;
  const ownerModel = useOwnerModel(provider, bot.memberPrivate === true);
  const catalog = useModels(ownerModel.model ? provider : null);
  const model = ownerModel.model === undefined ? bot.modelId
    : `Model chosen by the host owner: ${catalog.data?.find(({ id }) => id === ownerModel.model)?.name ?? ownerModel.model ?? "Provider default"}`;
  const runtime = bot.runtime.kind === "agui_remote" ? "External AG-UI agent"
    : [bot.runtime.provider ? PROVIDER_NAMES[bot.runtime.provider] : "No provider", model].filter(Boolean).join(" · ");

  async function change(action: () => Promise<unknown>, failure: string, done?: () => void) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try { await action(); done?.(); await changed(); }
    catch (cause) { setError(cause instanceof HostResponseError && cause.status === 409 ? "The default bot cannot be archived." : failure); }
    finally { setBusy(false); }
  }
  const archive = () => Alert.alert(`Archive ${bot.name}?`, "Its chats leave your list. The host keeps the history.", [
    { text: "Cancel", style: "cancel" },
    { text: "Archive", style: "destructive", onPress: () => { void change(() => archiveBot(request, bot.id), "Could not archive this bot. Try again.", () => router.dismissTo("/")); } },
  ]);

  return <>
    <ScreenHeader title="Bot" back={() => router.back()} />
    <ScrollView contentContainerClassName="gap-5 px-4 pb-6">
      <View className="items-center gap-1 py-2">
        <BotAvatar bot={bot} size={88} />
        <Text testID="bot-title" className="text-center text-xl font-semibold text-foreground">{bot.name}</Text>
        <Text className="text-center text-muted-foreground">{runtime}</Text>
      </View>
      {editable && <RowGroup>
        {(Object.keys(botSections) as BotSection[]).filter((section) => bot.runtime.kind !== "agui_remote" || section !== "instructions").map((section) => <Row key={section} {...botSections[section]} testID={`bot-${section}`}
          onPress={() => router.push({ pathname: "/bot/[botId]/[section]", params: { botId: bot.id, section } })} />)}
      </RowGroup>}
      <RowGroup>
        <Row icon="clock" label="Routines" detail="Work the bot does on a schedule" testID="bot-routines"
          onPress={() => router.push({ pathname: "/bot/[botId]/routines", params: { botId: bot.id } })} />
        {workspaceAccess && bot.runtime.kind !== "agui_remote" && <Row icon="computer" label="Computer" detail="Screen, files and commands" testID="bot-computer"
          onPress={() => router.push({ pathname: "/bot/[botId]/computer", params: { botId: bot.id } })} />}
        {workspaceAccess && <Row icon="heart" label="Memory" detail="Facts it keeps across chats" testID="bot-memory"
          onPress={() => router.push({ pathname: "/bot/[botId]/memory", params: { botId: bot.id } })} />}
        {workspaceAccess && <>
          <Row icon="package" label="Skills" detail="Instructions for special tasks" testID="bot-skills"
            onPress={() => router.push({ pathname: "/bot/[botId]/skills", params: { botId: bot.id } })} />
          <Row icon="link" label="Apps" detail="Connected accounts it may use" testID="bot-apps"
            onPress={() => router.push({ pathname: "/bot/[botId]/apps", params: { botId: bot.id } })} />
        </>}
      </RowGroup>
      {workspaceAccess && bot.runtime.kind === "cli" && <WebAccess key={bot.id} bot={bot} />}
      {error && <Text accessibilityRole="alert" className="text-destructive">{error}</Text>}
      {workspaceAccess && <>
        <ToggleField label="Pin to the top of chats" testID="bot-pinned" value={bot.pinned} disabled={busy}
          onChange={(pinned) => { void change(() => updateBot(request, bot.id, { pinned }), "Could not save. Check your connection and try again."); }} />
        <RowGroup><Row icon="close" label="Archive bot" testID="bot-archive" destructive disabled={busy} onPress={archive} /></RowGroup>
      </>}
    </ScrollView>
  </>;
}

function WebAccess({ bot }: { bot: BotOverview }) {
  const { request } = useSession();
  const [egress, setEgress] = useState<SandboxEgress>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void getSandboxEgress(request, bot.id, controller.signal).then(({ egress }) => {
      if (!controller.signal.aborted) setEgress(egress);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [request, bot.id]);
  const toggle = async (webAccess: boolean) => {
    setBusy(true);
    setFailed(false);
    try {
      setEgress((await setSandboxWebAccess(request, bot.id, webAccess)).egress);
    } catch {
      setFailed(true);
      const latest = await getSandboxEgress(request, bot.id).catch(() => null);
      if (latest) setEgress(latest.egress);
    } finally {
      setBusy(false);
    }
  };
  return <>
    {egress && (egress.maySetWebAccess ?? !bot.memberPrivate) && <ToggleField label="Web access" testID="bot-web-access"
      value={egress.webAccess} disabled={busy} onChange={(allowed) => void toggle(allowed)} />}
    {failed && <Text accessibilityRole="alert" className="text-destructive">Could not complete the Web access request. Try again.</Text>}
  </>;
}
