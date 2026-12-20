import { EventType, type RunFinishedEvent } from "@ag-ui/core";
import { redactCliOutput } from "@ownbot/contracts";
import { getAccessibleBot, insertUsageRecord, type Db } from "@ownbot/db";
import { createActionGateway, createDbAuditStore, createDbPolicySource } from "../gateway/gateway.ts";
import { toolPolicyMode } from "../gateway/mode.ts";
import type { AgentRuntime } from "./agent-runtime.ts";
import type { ProviderShortCallInput } from "./provider-short-call.ts";
import { remoteDial } from "./remote-runtime.ts";
import type { RuntimeBot } from "./runtime-registry.ts";
import { createRunUsageRecorder } from "./usage-recorder.ts";

/** A bounded control task with its own agent checkpoint and no host tool authority. */
export async function completeRemoteShortCall(db: Db, bot: RuntimeBot, runtime: AgentRuntime, input: ProviderShortCallInput & { onRemoteActivity?: () => void }) {
  const { userId, botId, threadId, runId } = input;
  const verify = async () => {
    await input.verify?.();
    const current = await getAccessibleBot(db, { userId, botId });
    if (bot.id !== botId || !current || current.archivedAt || current.runtimeKind !== "agui_remote" ||
      current.runtimeEndpointUrl !== bot.runtimeEndpointUrl ||
      (bot.remoteSurfaceEpoch !== undefined && current.remoteSurfaceEpoch !== bot.remoteSurfaceEpoch)) {
      throw new Error("The remote short call is no longer authorized.");
    }
    return current;
  };
  const gateway = createActionGateway({ mode: toolPolicyMode(), audit: createDbAuditStore(db), policies: createDbPolicySource(db), verify: async () => { await verify(); } });
  const timeout = AbortSignal.timeout(input.timeoutMs ?? 15_000);
  const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;
  const instructions = `${input.system}\nAnswer in at most ${input.maxOutputTokens} tokens. Do not use tools.`;
  let text = "";
  let complete = false;
  const { name } = await verify();
  await runtime.run({ threadId: runId, runId, signal, remotePurpose: "control", turnInstruction: instructions,
    ...(name ? { remoteContext: { name } } : {}),
    ...(input.onRemoteActivity ? { onRemoteActivity: input.onRemoteActivity } : {}),
    messages: [{ id: crypto.randomUUID(), role: "system", text: instructions },
      { id: crypto.randomUUID(), role: "user", text: redactCliOutput(input.user) }],
    dial: remoteDial(gateway, { userId, botId, threadId: null, runId: null, initiator: input.initiator }),
    recordRunUsage: createRunUsageRecorder({ write: (record) => insertUsageRecord(db, record), run: { userId, botId, threadId, runId } }),
  }, async (frame) => {
    if (frame.type === EventType.TEXT_MESSAGE_CONTENT && "delta" in frame && typeof frame.delta === "string") {
      text += frame.delta;
      if (text.length > 8192) throw new Error("The remote short answer exceeded its length limit.");
    }
    if (frame.type === EventType.RUN_FINISHED) complete = ((frame as RunFinishedEvent).outcome?.type ?? "success") === "success";
  });
  if (!complete) throw new Error("The remote short call did not complete.");
  await verify();
  return redactCliOutput(text);
}
