import { stripVTControlCharacters } from "node:util";
import {
  applySandboxCommandPatch, COMPUTER_ACTIVITY_LIMIT, COMPUTER_ACTIVITY_TAIL_LENGTH, redactCliOutput,
  SANDBOX_COMMAND_ACTIVITY, SandboxCommandActivitySchema, type SandboxCommandActivity,
} from "@ownbot/contracts";

export interface ComputerCommandEvent {
  id: string;
  threadId: string;
  runId: string | null;
  seq: number;
  createdAt: Date;
  type: string;
  payload: unknown;
}

export function foldComputerActivity(events: ComputerCommandEvent[]) {
  const commands = new Map<string, { event: ComputerCommandEvent; content: SandboxCommandActivity }>();
  for (const event of [...events].sort((a, b) => a.threadId.localeCompare(b.threadId) || a.seq - b.seq)) {
    if (!event.runId || !event.payload || typeof event.payload !== "object") continue;
    const payload = event.payload as Record<string, unknown>;
    if (payload.activityType !== SANDBOX_COMMAND_ACTIVITY || typeof payload.messageId !== "string") continue;
    const key = JSON.stringify([event.threadId, event.runId, payload.messageId]);
    const previous = commands.get(key);
    if (event.type === "ACTIVITY_SNAPSHOT") {
      const parsed = SandboxCommandActivitySchema.safeParse(payload.content);
      if (parsed.success && (!previous || payload.replace !== false)) commands.set(key, { event, content: parsed.data });
    } else if (event.type === "ACTIVITY_DELTA" && previous) {
      const next = applySandboxCommandPatch(previous.content, payload.patch);
      if (next) previous.content = next;
    }
  }
  return {
    items: [...commands.values()].sort(({ event: a }, { event: b }) =>
      b.createdAt.getTime() - a.createdAt.getTime() || b.threadId.localeCompare(a.threadId) || b.seq - a.seq,
    ).slice(0, COMPUTER_ACTIVITY_LIMIT).map(({ event, content }) => {
      const output = redactCliOutput(stripVTControlCharacters(content.chunks.map((chunk) => chunk.text).join("")));
      const tail = output.slice(-COMPUTER_ACTIVITY_TAIL_LENGTH).replace(/^[\uDC00-\uDFFF]/u, "");
      return {
        id: event.id, createdAt: event.createdAt.toISOString(),
        status: content.status, exitCode: content.exitCode, output: tail,
        truncated: Boolean(content.truncated || output.length > COMPUTER_ACTIVITY_TAIL_LENGTH),
      };
    }),
  };
}
