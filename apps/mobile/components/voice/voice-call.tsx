import { createCall, type VoiceCall } from "@ownbot/client-core";
import type { ThreadMessage, ThreadRuntime } from "@assistant-ui/react-native";
import type { ThreadRecord } from "@ownbot/contracts";
import { uuid } from "expo";
import { useKeepAwake } from "expo-keep-awake";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Modal, Pressable, ScrollView, View } from "react-native";
import { Text } from "../shared/text";
import { useThreadWaiting } from "../../lib/approvals/use-thread-waiting";
import { useBots } from "../../lib/inbox/use-inbox";
import { lastPersonIndex, repliesAfter, turnIndex, type Turn } from "../../lib/voice/replies";
import { useVoicePlatform, useVoiceStatus } from "../../lib/voice/use-voice";
import { PendingAnswers } from "../approvals/pending-answers";
import { BotAvatar } from "../shared/bot-avatar";
import { Button } from "../shared/button";
import { Icon, type IconName } from "../shared/icon";
import { SafeArea } from "../shared/safe-area";

const REPLY_DEADLINE_MS = 120_000;
const status = { connecting: "Connecting…", listening: "Listening", transcribing: "Writing it down…", thinking: "Thinking…", speaking: "Speaking",
  waiting: "Waiting for you", ended: "Call ended" } as const;

type Props = {
  thread: ThreadRecord; runtime: ThreadRuntime; ready: boolean; historyVersion: number; failed: boolean;
  onClose: () => void; onSend: () => void;
};

/** A hands-free call with the chat's bot. It ends when the app leaves the screen. */
export function VoiceCallScreen(props: Props) {
  const platform = useVoicePlatform();
  const { onClose, onSend, runtime, thread, ready } = props;
  const [held, setHeld] = useState(platform);
  if (!held && platform) setHeld(platform);
  const [call, setCall] = useState<VoiceCall>();
  const turn = useRef<Turn | undefined>(undefined);
  const idle = useRef<(() => void)[]>([]);
  const running = useSyncExternalStore(runtime.subscribe, () => runtime.getState().isRunning);
  const free = useRef(false);
  free.current = ready && !running;
  useEffect(() => { if (ready && !running) idle.current.splice(0).forEach((resume) => resume()); }, [ready, running]);

  /** The phone does not queue messages, so a follow-up waits for the current reply to end. */
  const whenFree = useCallback((signal: AbortSignal) => free.current ? Promise.resolve() : new Promise<void>((resolve, reject) => {
    idle.current.push(resolve);
    signal.addEventListener("abort", () => reject(new Error("The call moved on.")), { once: true });
  }), []);

  useEffect(() => {
    if (!held) return;
    const next: VoiceCall = createCall({
      botId: thread.botId, threadId: () => thread.id, onClosed() {},
      async send(text, signal) {
        await whenFree(signal);
        signal.throwIfAborted();
        const id = uuid.v4();
        turn.current = { id };
        onSend();
        runtime.append({ role: "user", content: [{ type: "text", text }], metadata: { custom: { voiceCallTurn: id, voice: true } }, runConfig: { custom: { voice: true } } });
      },
    }, {
      ...held, openAudio: () => held.openAudio(() => next.end()), holdCallLock: async () => {}, now: () => Date.now(),
      deadline(callback) { const timer = setTimeout(callback, REPLY_DEADLINE_MS); return () => clearTimeout(timer); },
    });
    setCall(next);
    void next.start();
    return () => next.end();
  }, [held, onSend, runtime, thread.botId, thread.id, whenFree]);
  useEffect(() => { if (held && platform !== held) call?.end(); }, [call, held, platform]);

  return <Modal visible animationType="fade" onRequestClose={onClose}>
    <SafeArea className="flex-1 bg-background">{call && <CallView {...props} call={call} turn={turn} running={running} />}</SafeArea>
  </Modal>;
}

function CallView({ thread, runtime, ready, historyVersion, failed, onClose, call, turn, running }: Props & {
  call: VoiceCall; turn: React.RefObject<Turn | undefined>; running: boolean;
}) {
  useKeepAwake();
  const state = useSyncExternalStore(call.subscribe, call.snapshot);
  const messages = useSyncExternalStore(runtime.subscribe, () => runtime.getState().messages) as readonly ThreadMessage[];
  const { awaiting, pending } = useThreadWaiting(thread.id);
  const worker = useVoiceStatus(state.phase === "thinking").data?.workerReady;
  const bot = useBots(true).data?.find(({ id }) => id === thread.botId) ?? { name: "OwnBot", avatar: null };
  const { phase, resumed, muted } = state;
  const ended = phase === "ended";

  useEffect(() => {
    if (ended || phase === "connecting") return;
    const sent = turn.current;
    const anchor = turnIndex(messages, sent);
    const latest = lastPersonIndex(messages);
    if (awaiting) { call.wait(repliesAfter(messages, Math.max(anchor, latest))); return; }
    if (phase === "waiting") { call.answered(); return; }
    if (phase !== "speaking" && phase !== "thinking") return;
    if (failed && !running) { turn.current = undefined; call.failure("The bot could not finish. Open the chat for details, or try again."); return; }
    if (anchor < 0 && (sent || !resumed)) return;
    if (sent && anchor >= 0) sent.id = messages[anchor]!.id;
    const replies = repliesAfter(messages, anchor < 0 ? latest : anchor);
    const busy = running || !ready;
    if (!replies.length && (!resumed || busy)) return;
    call.reply({ messages: replies, finished: !busy && (resumed || replies.some(({ complete }) => complete)) });
  }, [awaiting, call, ended, failed, messages, phase, ready, resumed, running, turn]);

  return <View className="flex-1 px-5 pb-5">
    <Text accessibilityRole="header" numberOfLines={1} className="py-3 text-center font-semibold text-foreground">{bot.name}</Text>
    <ScrollView className="flex-1" contentContainerClassName="grow items-center justify-center gap-5 py-4">
      <BotAvatar bot={bot} size={phase === "waiting" ? 96 : 180} />
      <View className="items-center gap-1">
        <Text testID="call-status" accessibilityLiveRegion="polite" className="text-xl font-medium text-foreground">{muted && phase === "listening" ? "Muted" : status[phase]}</Text>
        {phase === "thinking" && worker === false && <Text className="text-center text-muted-foreground">No worker is online. Your message runs when one connects.</Text>}
        {state.issue && <Text accessibilityRole="alert" className="text-center text-muted-foreground">{state.issue}</Text>}
      </View>
      {phase === "waiting" && <View className="w-full"><PendingAnswers key={thread.id} thread={thread} {...pending} running={running} ready={ready} historyVersion={historyVersion} /></View>}
      {state.captions && !ended && <View accessibilityLabel="Captions" className="w-full gap-1">
        {!!state.heard && <Text numberOfLines={3} className="text-center text-muted-foreground">{state.heard}</Text>}
        {!!state.spoken && <Text numberOfLines={5} className="text-center font-medium text-foreground">{state.spoken}</Text>}
      </View>}
    </ScrollView>
    {ended ? <Button label="Back to chat" testID="call-close" onPress={onClose} /> : <View className="items-center gap-4">
      {phase === "speaking" && !muted && <Button label="Stop and talk" secondary testID="call-interrupt" onPress={call.interrupt} />}
      <View className="flex-row justify-center gap-5">
        <CallButton icon={muted ? "microphoneOff" : "microphone"} label={muted ? "Unmute microphone" : "Mute microphone"} selected={muted} onPress={call.mute} />
        <CallButton icon="captions" label="Captions" selected={state.captions} onPress={call.captions} />
        <CallButton icon="phoneOff" label="End call" testID="call-end" destructive onPress={onClose} />
      </View>
    </View>}
  </View>;
}

function CallButton({ icon, label, selected, destructive, testID, onPress }: {
  icon: IconName; label: string; selected?: boolean; destructive?: boolean; testID?: string; onPress: () => void;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected }} testID={testID} onPress={onPress}
    className={`size-16 items-center justify-center rounded-full active:opacity-80 ${destructive ? "bg-destructive" : selected ? "bg-primary" : "bg-muted"}`}>
    <Icon name={icon} className={destructive || selected ? "text-primary-foreground" : "text-foreground"} />
  </Pressable>;
}
