import { stripVTControlCharacters } from "node:util";
import {
  applySandboxCommandPatch, COMPUTER_ACTIVITY_LIMIT, COMPUTER_ACTIVITY_TAIL_LENGTH, PROVIDER_ACTIVITY_TOOL, redactCliOutput,
  SANDBOX_COMMAND_ACTIVITY, SANDBOX_COMMAND_MAX_BYTES, SandboxCommandActivitySchema, storedCallTarget,
  TOOL_ARGUMENTS_MAX_BYTES, TOOL_CALL, type SandboxCommandActivity, type SandboxCommandStatus, type RunStatus,
} from "@ownbot/contracts";

export interface ComputerCommandEvent {
  id: string;
  threadId: string;
  runId: string | null;
  seq: number;
  createdAt: Date;
  type: string;
  payload: unknown;
  runStatus?: RunStatus | null;
}

interface CommandCall {
  event: ComputerCommandEvent;
  args: string;
  name: string;
  output?: string;
  error?: string;
}

const record = (value: unknown) => value && typeof value === "object" ? value as Record<string, unknown> : undefined;
const keyOf = (event: ComputerCommandEvent, id: string) => JSON.stringify([event.threadId, event.runId, id]);
const clean = (text: string) => redactCliOutput(stripVTControlCharacters(text));

function commandText(call: CommandCall | undefined) {
  if (!call) return;
  const target = storedCallTarget({ name: call.name, arguments: call.args });
  let args: Record<string, unknown> | undefined;
  try { args = record(JSON.parse(target.arguments)); } catch { return; }
  const input = target.name === "run_command" ? args
    : target.name === PROVIDER_ACTIVITY_TOOL && args?.tool === "Bash" ? record(args.input) : undefined;
  if (typeof input?.command !== "string" || !input.command.trim()) return;
  return clean(input.command).slice(0, SANDBOX_COMMAND_MAX_BYTES).replace(/[\uD800-\uDBFF]$/u, "");
}

function activityItem(event: ComputerCommandEvent, status: SandboxCommandStatus, rawOutput: string, command?: string,
  exitCode?: number | null, truncated?: boolean) {
  const output = clean(rawOutput);
  return {
    id: event.id, createdAt: event.createdAt.toISOString(), status, exitCode,
    ...(command ? { command } : {}),
    output: output.slice(-COMPUTER_ACTIVITY_TAIL_LENGTH).replace(/^[\uDC00-\uDFFF]/u, ""),
    truncated: Boolean(truncated || output.length > COMPUTER_ACTIVITY_TAIL_LENGTH),
  };
}

export function foldComputerActivity(events: ComputerCommandEvent[]) {
  const activities = new Map<string, { event: ComputerCommandEvent; content: SandboxCommandActivity }>();
  const calls = new Map<string, CommandCall>();
  for (const event of [...events].sort((a, b) => a.threadId.localeCompare(b.threadId) || a.seq - b.seq)) {
    const payload = record(event.payload);
    if (!event.runId || !payload) continue;
    if (payload.activityType === SANDBOX_COMMAND_ACTIVITY && typeof payload.messageId === "string") {
      const key = keyOf(event, payload.messageId);
      const previous = activities.get(key);
      if (event.type === "ACTIVITY_SNAPSHOT") {
        const parsed = SandboxCommandActivitySchema.safeParse(payload.content);
        if (parsed.success && (!previous || payload.replace !== false)) activities.set(key, { event, content: parsed.data });
      } else if (event.type === "ACTIVITY_DELTA" && previous) {
        const next = applySandboxCommandPatch(previous.content, payload.patch);
        if (next) previous.content = next;
      }
    } else if (typeof payload.toolCallId === "string") {
      const key = keyOf(event, payload.toolCallId);
      const call = calls.get(key);
      if (event.type === "TOOL_CALL_START" && !call &&
          (payload.toolCallName === "run_command" || payload.toolCallName === PROVIDER_ACTIVITY_TOOL || payload.toolCallName === TOOL_CALL)) {
        calls.set(key, { event, args: "", name: payload.toolCallName });
      } else if (call && event.type === "TOOL_CALL_ARGS" && typeof payload.delta === "string" && call.args.length <= TOOL_ARGUMENTS_MAX_BYTES) {
        call.args += payload.delta;
      } else if (call && event.type === "TOOL_CALL_RESULT" && typeof payload.content === "string") {
        const error = record(record(payload.metadata)?.ownbot)?.error ?? payload.error;
        call.output = payload.content;
        if (typeof error === "string") call.error = error;
      }
    }
  }
  const commands = [...activities.values()].map(({ event, content }) => {
    const key = keyOf(event, content.toolCallId);
    const command = commandText(calls.get(key));
    calls.delete(key);
    return { event, item: activityItem(event, content.status, content.chunks.map((chunk) => chunk.text).join(""),
      command, content.exitCode, content.truncated) };
  });
  for (const call of calls.values()) {
    const command = commandText(call);
    if (!command || call.error === "provider_permission_requested") continue;
    const { event, output, error } = call;
    let status: SandboxCommandStatus = "running";
    if (error === "cancelled" || (output === undefined && event.runStatus === "cancelled")) status = "cancelled";
    else if ((error && error !== "truncated") || (output === undefined && (event.runStatus === "failed" || event.runStatus === "completed"))) status = "failed";
    else if (output !== undefined) status = "completed";
    commands.push({ event, item: activityItem(event, status, output ?? "", command, undefined,
      error === "truncated" || output?.endsWith("\n[Output truncated]")) });
  }
  return {
    items: commands.sort(({ event: a }, { event: b }) =>
      b.createdAt.getTime() - a.createdAt.getTime() || b.threadId.localeCompare(a.threadId) || b.seq - a.seq,
    ).slice(0, COMPUTER_ACTIVITY_LIMIT).map(({ item }) => item),
  };
}
