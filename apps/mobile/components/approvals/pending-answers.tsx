import { useAgUiSubmitInterruptResponses, type AgUiInterrupt } from "@assistant-ui/react-ag-ui";
import { useAui, type ThreadMessage, type ToolCallMessagePart } from "@assistant-ui/react-native";
import { alwaysAllowRule, approvalDetails } from "@ownbot/client-core";
import {
  InterruptOriginSchema, RUN_AGENT_TOOL, SECRET_REQUEST_TOOL, stepLabel,
  type AnswerApprovalBody, type ApprovalInboxItem, type SecretRequestCard, type ThreadRecord,
} from "@ownbot/contracts";
import { useImperativeHandle, useReducer, useRef, useState, type ComponentRef, type Ref } from "react";
import { AccessibilityInfo, ScrollView, View } from "react-native";
import { Text } from "../shared/text";
import { foregroundRequest } from "../../lib/api/host";
import { answerPath, createAnswerQueue, decision, isExpired } from "../../lib/approvals/answers";
import { AnswerError, answerInbox, saveAllowRule } from "../../lib/approvals/api";
import { useSession } from "../../lib/session/session";
import { useSessionServices } from "../../lib/session/session-root";
import { CodeBlock, Disclosure } from "../content/primitives";
import { Button } from "../shared/button";
import { answerActions, Card, ConfirmCard, QuestionCard } from "./answer-cards";
import { SecretRequest } from "./secret-request";

function findTool(messages: readonly ThreadMessage[], callId: string | undefined): ToolCallMessagePart | undefined {
  if (!callId) return;
  for (let index = messages.length - 1; index >= 0; index--) {
    for (const part of messages[index]!.content) {
      if (part.type !== "tool-call") continue;
      if (part.toolCallId === callId) return part;
      if (part.messages) {
        const nested = findTool(part.messages, callId);
        if (nested) return nested;
      }
    }
  }
  return undefined;
}

function formatArguments(args: string) {
  try { return JSON.stringify(JSON.parse(args), null, 2); }
  catch { return args; }
}

export function PendingAnswers({ thread, items, interrupts, secrets, running, ready, unavailable, now, historyVersion, ref }: {
  thread: ThreadRecord; items: ApprovalInboxItem[]; interrupts: readonly AgUiInterrupt[]; secrets: SecretRequestCard[];
  running: boolean; ready: boolean; unavailable: boolean; now: number; historyVersion: number;
  ref?: Ref<(id: string) => void>;
}) {
  const aui = useAui();
  const { request, foreground } = useSession();
  const { changes } = useSessionServices();
  const resume = useAgUiSubmitInterruptResponses();
  const [queue] = useState(createAnswerQueue);
  const [, update] = useReducer((n: number) => n + 1, 0);
  const [error, setError] = useState<{ id: string; message: string }>();
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [submission, setSubmission] = useState<{ entries: readonly AgUiInterrupt[]; historyVersion: number }>();
  const active = new Map(interrupts.map((entry) => [entry.id, entry]));
  const visibleSubmission = submission?.historyVersion === historyVersion ? submission.entries : [];
  const pending = new Map([...visibleSubmission, ...interrupts].map((entry) => [entry.id, entry]));
  const inbox = new Map(items.map((item) => [item.interruptId, item]));
  const ids = [...new Set([...inbox.keys(), ...pending.keys()])].filter((id) => !hidden.has(id) && !queue.answered(id));
  const panel = useRef<ComponentRef<typeof ScrollView>>(null);
  const offsets = useRef(new Map<string, number>());
  const [focused, setFocused] = useState<string>();
  useImperativeHandle(ref, () => (id) => {
    if (!ids.includes(id)) return;
    panel.current?.scrollTo({ y: offsets.current.get(id) ?? 0, animated: false });
    setFocused(id);
    AccessibilityInfo.announceForAccessibility("Pending approval");
  }, [ids]);
  if (!ids.length && !secrets.length && !unavailable && !error) return null;

  function refresh() {
    changes.publish({ topic: "thread", id: thread.id });
  }

  return <ScrollView ref={panel} testID="pending-answers" className="max-h-[50vh] shrink grow-0 rounded-3xl border border-border bg-card shadow-sm"
    contentContainerClassName="gap-5 p-4" nestedScrollEnabled keyboardShouldPersistTaps="handled">
    {unavailable && <Text accessibilityRole="alert" className="text-destructive">Could not check all pending requests.</Text>}
    {error && !ids.includes(error.id) && <Text accessibilityRole="alert" className="text-destructive">{error.message}</Text>}
    {ids.map((id) => {
      const item = inbox.get(id);
      const interrupt = pending.get(id);
      const expired = isExpired(item ?? interrupt ?? {}, now);
      if (expired) return <Text key={id} accessibilityLiveRegion="polite" className="text-muted-foreground">This request expired.</Text>;
      const path = answerPath(item, interrupt);
      const origin = InterruptOriginSchema.safeParse(interrupt?.metadata?.ownbot).data;
      const live = !!item?.live;
      const disabled = !foreground || foreground.aborted || !path || queue.isBusy() || queue.waiting(id) ||
        (path === "resume" && (!ready || running || !active.has(id)));
      const handOff = item?.kind === "hand_off" || origin?.kind === "hand_off";
      const tool = findTool(aui.thread.getState().messages, interrupt?.toolCallId ?? origin?.toolCallId);
      const name = tool?.toolName ?? item?.toolName ?? origin?.toolName ?? "Requested action";
      const args = item?.arguments ?? tool?.argsText;
      const details = !handOff && args && origin?.kind !== "remote_approval" ? approvalDetails({ name, arguments: args }) : [];
      const skill = item?.skillPreview ?? origin?.skillPreview;
      const rule = origin?.kind === "remote_approval" || !args && !item ? undefined
        : alwaysAllowRule({ name, arguments: args ?? "", provider: item?.provider, providerTool: item?.providerTool }, { handOff });

      async function send(body: AnswerApprovalBody, always = false) {
        if (disabled || !foreground || foreground.aborted || !path || queue.isBusy() || queue.waiting(id) || queue.answered(id)) return;
        const scoped = foregroundRequest(request, foreground);
        let ruleSaved = false;
        let failureMessage = "Could not send your answer. Try again.";
        setError(undefined);
        try {
          await queue.answer({ id, expiresAt: (item ?? interrupt)?.expiresAt, body,
            open: path === "resume" ? interrupts : undefined, update,
            before: always && rule ? async () => {
              failureMessage = "Always allow could not be saved. Try again.";
              await saveAllowRule(scoped, thread.botId, rule.tool, rule.withInterrupt ? id : undefined, rule.providerTool);
              ruleSaved = true;
            } : undefined,
            submit: async (entries) => {
              if (path === "inbox") await answerInbox(scoped, id, body);
              else {
                setSubmission({ entries: interrupts, historyVersion });
                await resume(entries);
                setSubmission(undefined);
              }
              refresh();
            },
          });
        } catch (cause) {
          if (foreground.aborted) return;
          if (cause instanceof AnswerError && cause.unavailable) {
            setHidden((previous) => new Set(previous).add(id));
            setSubmission(undefined);
          }
          const authoritative = cause instanceof AnswerError ? cause.message : undefined;
          setError({ id, message: authoritative ?? (ruleSaved ? "Always allow was saved. Try sending your answer again."
            : isExpired(item ?? interrupt ?? {}, Date.now()) ? "This request expired." : failureMessage) });
          refresh();
        }
      }

      const answer = (body: AnswerApprovalBody) => { void send(body); };
      const label = name === RUN_AGENT_TOOL ? stepLabel(name, item?.providerTool ? item : tool?.args)
        : tool ? stepLabel(tool.toolName, tool.args) : name;
      const title = name === SECRET_REQUEST_TOOL ? "Call an API with a saved key" : label === "Working…" ? name : label;
      return <View key={id} onLayout={({ nativeEvent }) => offsets.current.set(id, nativeEvent.layout.y)}
        className={focused === id ? "gap-1.5 rounded-lg bg-muted" : "gap-1.5"}>
        {item?.confirmBlock ? <ConfirmCard block={item.confirmBlock} busy={disabled} answer={answer} />
          : item?.question ? <QuestionCard questions={item.question} busy={disabled} answer={answer} />
          : <Card title={handOff ? "The bot asks you to take over" : title} testID={handOff ? "handoff-card" : "approval-card"}>
            {handOff && <Text selectable className="text-foreground">{item?.message ?? origin?.handOffReason ?? interrupt?.message ?? title}</Text>}
            {handOff && name === RUN_AGENT_TOOL && <Text selectable className="text-muted-foreground">{label}</Text>}
            {title !== name && name !== RUN_AGENT_TOOL && <Text selectable className="text-muted-foreground">{name}</Text>}
            {!handOff && !args && interrupt?.message && <Text selectable className="text-foreground">{interrupt.message}</Text>}
            {details.length > 0 ? details.map(({ label, value }) => <View key={label}>
              <Text className="text-xs text-muted-foreground">{label}</Text>
              <Text selectable className="text-foreground">{value}</Text>
            </View>) : args && <CodeBlock code={formatArguments(args)} language="Arguments" wrap />}
            {args && details.length > 0 && <Disclosure label={`Full tool arguments (${new TextEncoder().encode(args).length.toLocaleString()} bytes)`}>
              <Text selectable className="text-foreground">{args}</Text>
            </Disclosure>}
            {skill && <Disclosure label={`Skill details · ${skill.name}`}>
              <View className="gap-1.5">
                <Text selectable className="text-foreground">{skill.description}</Text>
                {skill.files.map(({ path, size }) => <Text key={path} selectable className="text-muted-foreground">{path} · {size} B</Text>)}
                <CodeBlock code={skill.content} language="SKILL.md" wrap />
              </View>
            </Disclosure>}
            <View className={answerActions}>
              <Button label={handOff ? "I did it myself" : "Allow once"} testID="approval-allow" disabled={disabled}
                onPress={() => answer(decision(true, handOff, live))} />
              {rule && !handOff && <Button label={rule.host ? `Always allow ${rule.host}` : rule.tool === SECRET_REQUEST_TOOL ? "Always allow this key" : "Always allow"}
                secondary disabled={disabled} onPress={() => { void send(decision(true, false, live), true); }} />}
              <Button label={handOff ? "Don't do it" : "Deny"} testID="approval-deny" secondary disabled={disabled}
                onPress={() => answer(decision(false, handOff, live))} />
            </View>
          </Card>}
        {queue.waiting(id) && <Text className="text-muted-foreground">Answer the remaining requests to continue.</Text>}
        {error?.id === id && <Text accessibilityRole="alert" className="text-destructive">{error.message}</Text>}
      </View>;
    })}
    {secrets.map((item) => <SecretRequest key={item.id} item={item} />)}
  </ScrollView>;
}
