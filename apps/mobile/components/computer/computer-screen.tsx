import type { BotOverview } from "@ownbot/contracts";
import { Redirect, useRouter } from "expo-router";
import { useEffect, useRef, useState, type ComponentRef } from "react";
import { AccessibilityInfo, Alert, Platform, Pressable, View } from "react-native";
import { Text } from "../shared/text";
import { useLoadingStatus } from "../../lib/appearance/use-loading-status";
import { useComputer } from "../../lib/computer/queries";
import { BotScreen } from "../bots/bot-screen";
import { ScreenHeader } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { ComputerActivity } from "./computer-activity";
import { ComputerFiles } from "./computer-files";
import { ComputerScreenStatus, screenOffMessage } from "./computer-screen-status";
import { ComputerView } from "./computer-view";

const tabs = ["Screen", "Files", "Activity"] as const;
const stateText = {
  off: "The computer is off.", starting: "Starting…", suspending: "Stopping the computer…", suspended: "The computer is asleep.",
  error: "The computer could not start.", unavailable: "Computer screens are unavailable on this server.", load_error: "Could not check the computer.",
  firewall_required: "Web access needs the host firewall. Ask the operator to set it up, or turn off Web access in the bot's sandbox settings.",
} as const;

export function ComputerScreen() {
  return <BotScreen title="Computer">{(bot) => bot.runtime.kind === "agui_remote"
    ? <Redirect href={{ pathname: "/bot/[botId]", params: { botId: bot.id } }} />
    : <Computer bot={bot} />}</BotScreen>;
}

function Computer({ bot }: { bot: BotOverview }) {
  const router = useRouter();
  const [tab, setTab] = useState<(typeof tabs)[number]>("Screen");
  const computer = useComputer(bot.id);
  const { state, view, takeoverId, changing, screen, desktopOff } = computer;
  const running = state === "running";
  const control = running && view.session?.mode === "control";
  const startable = state === "off" || state === "suspended" || state === "error";
  const locked = view.busy || changing || (running && !screen);
  const screenTab = useRef<ComponentRef<typeof Pressable>>(null);
  const opening = useRef(false);
  useLoadingStatus(Platform.OS === "ios" && tab === "Screen" && desktopOff && !locked ? screenOffMessage : undefined);
  useEffect(() => {
    if (!opening.current || !view.session) return;
    opening.current = false;
    if (tab === "Screen" && screenTab.current) AccessibilityInfo.sendAccessibilityEvent(screenTab.current, "focus");
  }, [tab, view.session]);
  const stop = () => Alert.alert("Stop the computer?", "Open programs close. Files in the workspace stay.", [
    { text: "Cancel", style: "cancel" }, { text: "Stop", style: "destructive", onPress: () => { void computer.change("stop"); } }]);

  return <>
    <ScreenHeader title={`${bot.name}'s computer`} back={() => router.back()} />
    <View accessibilityRole="tablist" className="flex-row gap-1 px-4 pb-2">
      {tabs.map((name) => <Pressable key={name} ref={name === "Screen" ? screenTab : undefined} accessibilityRole="tab" accessibilityState={{ selected: tab === name }} testID={`computer-${name.toLowerCase()}`}
        onPress={() => { opening.current = false; setTab(name); }} className={`min-h-11 flex-1 items-center justify-center rounded-lg active:opacity-70 ${tab === name ? "bg-muted" : ""}`}>
        <Text className={tab === name ? "font-semibold text-foreground" : "text-muted-foreground"}>{name}</Text>
      </Pressable>)}
    </View>
    {(computer.failure ?? view.error) && <Text accessibilityRole="alert" className="px-4 pb-2 text-destructive">{computer.failure ?? view.error}</Text>}
    {tab === "Activity" ? <ComputerActivity botId={bot.id} /> : tab === "Files" && running ? <ComputerFiles bot={bot} />
      : running ? <>
        {takeoverId && <Text accessibilityLiveRegion="polite" className="px-4 pb-2 font-medium text-foreground">The bot needs you to do something on this screen.</Text>}
        {view.session ? <ComputerView key={view.session.url} session={view.session} busy={locked} onRetry={() => { void screen?.refresh(); }} />
          : <ComputerScreenStatus desktopOff={desktopOff} busy={locked}
            onOpen={() => {
              if (!screen) return;
              opening.current = true;
              void screen.act("view").then((opened) => { if (!opened) opening.current = false; });
            }}
            onRetry={view.error ? () => { void screen?.refresh(); } : undefined} />}
        <View className="flex-row flex-wrap gap-2 px-4 py-3">
          <Button label={control ? "Release control" : "Take control"} secondary={control || undefined} testID="computer-control" disabled={locked}
            onPress={() => { void screen?.act(control ? "release" : "control"); }} />
          {takeoverId && <>
            <Button label="I am done" testID="computer-done" disabled={locked} onPress={() => { void computer.answer("done"); }} />
            <Button label="Skip" secondary disabled={locked} onPress={() => { void computer.answer("skip"); }} />
          </>}
          <Button label="Stop computer" secondary testID="computer-stop" disabled={locked} onPress={stop} />
        </View>
      </> : <View className="flex-1 items-center justify-center gap-4 p-5">
        <Text testID="computer-state" accessibilityLiveRegion="polite" className="text-center text-muted-foreground">{state ? stateText[state] : "Checking the computer…"}</Text>
        {startable && <Button label={state === "suspended" ? "Wake" : "Start"} testID="computer-start" disabled={changing}
          onPress={() => { void computer.change(state === "suspended" ? "wake" : "start"); }} />}
        {(state === "load_error" || state === "unavailable") && <Button label="Check again" secondary onPress={computer.refetch} />}
      </View>}
  </>;
}
