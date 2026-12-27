import { Connection, type ApprovalHandler, type DuplexTransport } from "@muse-code/sdk";
import { RUN_AGENT_TOOL, CliSessionMissingError, SandboxUnavailableError, contextCompacted, contextUsage, providerPlan, providerWebTool, readContextUsage, type ProviderEvent, type ProviderProcess, type ProviderSessionFactory } from "@ownbot/adapter-kit";
import { isOwnBotMcpTool, providerMcpEndpoints } from "../provider-mcp.ts";
import { eventQueue, permissionAnswers } from "./queue.ts";

const WORKSPACE = "/workspace";
const ASKING_APPROVAL_MODE = "promptUnmatched";
type ApprovalSubject = Parameters<ApprovalHandler>[0]["subject"];

type Item = {
  itemId?: string; kind?: string; turnId?: string; tool?: string; args?: string;
  status?: string; visibleOutput?: string; failureReason?: string;
  trigger?: string; tokensBefore?: number; tokensAfter?: number; outcome?: string;
};
type Approval = {
  approvalId?: string;
  itemId?: string;
  currentRequirementId?: { approvalId: string; sourceIndex: number };
  availableChoices?: Array<{ choiceId: string; decision: string; scope: string }>;
  subject?: ApprovalSubject;
};

function stepOf(item: Item) {
  if (item.kind !== "toolCall" && item.kind !== "webSearch") return;
  if (isOwnBotMcpTool(item.tool ?? "")) return;
  let input: unknown = item.args;
  if (item.args) {
    try { input = JSON.parse(item.args); } catch { /* Preserve the printable input. */ }
  }
  return { tool: item.tool ?? item.kind, input };
}

/** The CLI's stdio as the SDK's transport: its stdout as text, frames written to its stdin. */
function transport(process: ProviderProcess, closed: (error: unknown) => void): DuplexTransport {
  return {
    incoming: (async function* () {
      const decoder = new TextDecoder();
      try {
        for await (const chunk of process.stdout) yield decoder.decode(chunk, { stream: true });
      } catch (error) {
        closed(error);
        throw error;
      }
      closed(new Error("Muse exited"));
    })(),
    write: (chunk) => process.write(chunk).catch((error: unknown) => {
      closed(error);
      throw error;
    }),
    close: async () => { await process.end().catch(() => {}); },
  };
}

/** The approval subject describes the effect. The item supplies arguments for named tools. */
function nativeOf(subject: ApprovalSubject | undefined, item?: Item) {
  const providerTool = subject?.toolName || item?.tool || null;
  if (subject?.kind === "network") {
    const { host, port, protocol } = subject;
    const url = host && (protocol === "https" || protocol === "http")
      ? `${protocol}://${host}${port === undefined ? "" : `:${port}`}` : undefined;
    // A socket permission names the destination, with no evidence that the operation is a read.
    return { tool: RUN_AGENT_TOOL, input: { kind: "network", url }, providerTool: subject.toolName || null };
  }
  if (subject?.command) return { tool: "Bash", input: { command: subject.command } };
  if (subject?.kind === "fileAccess" && subject.path) {
    return { tool: subject.access === "read" ? "Read" : "Edit", input: { file_path: subject.path } };
  }
  const step = item && stepOf(item);
  const web = providerWebTool(subject?.toolName ?? step?.tool ?? "");
  if (web) return { tool: web, input: step?.input ?? {}, providerTool };
  return { tool: subject?.toolName || RUN_AGENT_TOOL, input: subject ?? {}, providerTool };
}

/**
 * Muse over the Muse Session Protocol,
 * `muse serve` in the bot's agent computer with the SDK's connection over the stdio channel.
 * OwnBot's tools are the session's MCP server (the computer's relay); each approval Muse asks for
 * is governed and decided once; the session id is the one OwnBot minted and resumes.
 */
export const museSession: ProviderSessionFactory = async (start) => {
  const answers = permissionAnswers(false);
  if (start.nativeTools === "ownbot_only") throw new SandboxUnavailableError();
  const process = await start.launch(["serve", "--trust-workspace", "--disable-sandbox"], start.signal, { relay: !start.noTools });
  let transportFailure: unknown;
  let events = eventQueue<ProviderEvent>();
  const connection = new Connection(transport(process, (error) => {
    transportFailure ??= error;
    events.fail(transportFailure);
  }));
  let turnId: string | undefined;
  let manual = false;
  let compactTurnId: string | undefined;
  let manualTerminal = false;
  let manualUsage: ReturnType<typeof contextUsage>;
  let finishManual: (() => void) | undefined;
  let usage: { input: number; output: number } | undefined;
  let sequence = 0;
  const items = new Map<string, Item>();
  const decided = new Set<string>();
  const requested = new Set<string>();
  const active = new Set<string>();

  connection.onServerRequest(async (request) => {
    // Approvals and questions also arrive as notifications, which are answered by command.
    if (request.method === "approval/request" || request.method === "userInput/request") return {};
    throw new Error("unsupported request");
  });
  connection.onNotification(({ method, params }) => {
    const value = (params ?? {}) as Record<string, unknown>;
    if (value.sessionId !== sessionId || !turnId) return;
    if (method === "session/contextUsage") {
      const sample = contextUsage(value.usedTokens, value.windowTokens);
      if (manual) {
        if (manualTerminal && sample) manualUsage = sample;
      } else if (sample) events.push(sample);
    } else if (method === "item/started" || method === "item/updated" || method === "item/completed") {
      const item = value.item as Item | undefined;
      if (!item?.itemId || !item.kind) return;
      if (item.kind === "compaction" && (manual ? item.trigger === "manual" : item.turnId === turnId)) {
        if (manual && item.turnId) compactTurnId = item.turnId;
        if (method === "item/completed" && !manualTerminal) {
          if (item.status === "completed" && !["noop", "failed", "cancelled"].includes(item.outcome ?? "")) {
            events.push(contextCompacted(item.trigger, item.tokensBefore, item.tokensAfter));
            if (manual) {
              manualTerminal = true;
              finishManual?.();
            }
          } else if (manual) events.fail(new Error("Muse did not confirm context compaction"));
        }
        return;
      }
      if (item.turnId !== turnId || manual) return;
      const id = item.itemId;
      items.set(id, { ...items.get(id), ...item });
      const step = stepOf(items.get(id)!);
      if (!step || requested.has(id) || item.status === "rejected") return;
      if (method === "item/completed") {
        events.push({ type: "activity", id, ...step, phase: item.status === "completed" ? "completed" : "failed", output: item.visibleOutput ?? item.failureReason });
      } else if (!active.has(id) && item.status === "inProgress") {
        active.add(id);
        events.push({ type: "activity", id, ...step, phase: "started" });
      }
    } else if (method === "item/delta" && typeof value.delta === "string") {
      const id = typeof value.itemId === "string" ? value.itemId : "";
      const item = items.get(id);
      const field = typeof value.field === "string" ? value.field : "text";
      if (item?.kind === "agentMessage" && field === "text") events.push({ type: "text", delta: value.delta });
      else if (item?.kind === "reasoning") events.push({ type: "reasoning", delta: value.delta });
      else if (item && field === "output" && !active.has(id) && !requested.has(id)) {
        const step = stepOf(item);
        if (!step) return;
        active.add(id);
        events.push({ type: "activity", id, ...step, phase: "started" });
      }
    } else if (!manual && method === "session/todoListChanged") {
      const plan = providerPlan(value.items, "text", "status");
      if (plan) events.push(plan);
    } else if (method === "approval/requested" || method === "approval/updated") {
      void approve(value as Approval);
    } else if (method === "session/tokenUsage" && value.turnId === turnId) {
      const cumulative = value.cumulative as { promptTokens?: number; outputTokens?: number } | undefined;
      usage = { input: cumulative?.promptTokens ?? 0, output: cumulative?.outputTokens ?? 0 };
    } else if (!manual && method === "turn/completed" && value.turnId === turnId) {
      if (value.terminal === "completed") {
        if (usage) events.push({ type: "usage", usage: { model: start.model ?? "muse", inputTokens: usage.input, outputTokens: usage.output, costUsd: null } });
        events.push({ type: "done" });
        events.close();
      } else {
        const error = value.error as { message?: string } | undefined;
        events.fail(new Error(`Muse turn ${String(value.terminal)}${error?.message ? `: ${error.message.slice(0, 300)}` : ""}`));
      }
    }
  });

  async function approve(approval: Approval): Promise<void> {
    const requirement = approval.currentRequirementId;
    if (!approval.approvalId || !requirement) return;
    const key = `${approval.approvalId}:${requirement.sourceIndex}`;
    if (decided.has(key)) return;
    decided.add(key);
    if (approval.itemId) requested.add(approval.itemId);
    const requestId = `muse-${++sequence}`;
    const answer = answers.wait(requestId, start.signal);
    events.push({ type: "permission", request: { requestId, ...nativeOf(approval.subject, approval.itemId ? items.get(approval.itemId) : undefined), activityId: approval.itemId } });
    const allowed = await answer;
    const choices = approval.availableChoices ?? [];
    const choice = allowed
      ? choices.find((candidate) => candidate.decision === "approved" && candidate.scope === "once")
      : choices.find((candidate) => candidate.decision === "denied") ?? choices.find((candidate) => candidate.decision === "abort");
    if (!choice) return;
    await connection.command("approval/decide", { sessionId, approvalId: approval.approvalId, requirementId: requirement, choiceId: choice.choiceId }, { maxAttempts: 1 })
      .catch(() => {});
  }

  let sessionId: string;
  try {
    const init = await connection.request("initialize", { clientInfo: { name: "ownbot", version: "1" }, capabilities: { requestedCapabilities: ["sessionMcp"] } });
    connection.notify("initialized");
    const granted = Array.isArray(init.grantedCapabilities) && init.grantedCapabilities.includes("sessionMcp");
    const relay = process.relay;
    const mcpServers = relay && granted
      ? Object.fromEntries(providerMcpEndpoints(relay, start.tools.list).map(({ name, url }) => [
        name, { transport: "streamableHttp", url, headers: { Authorization: `Bearer ${relay.token}` } },
      ]))
      : {};
    sessionId = start.sessionId ?? connection.mintCommandId();
    const config = { mcpServers };
    if (start.sessionId) {
      try {
        await connection.command("session/resume", { sessionId, config, excludeItems: true }, { maxAttempts: 1 });
      } catch {
        throw transportFailure ?? new CliSessionMissingError();
      }
      const { status, effectiveMode } = await connection.command("session/setApprovalMode", {
        sessionId, mode: ASKING_APPROVAL_MODE,
      }, { maxAttempts: 1 });
      if (status !== "accepted" || (effectiveMode as { mode?: unknown } | undefined)?.mode !== ASKING_APPROVAL_MODE) {
        throw new Error("Muse did not apply its asking mode");
      }
      if (start.model && start.model !== "default") {
        const ack = await connection.command("session/setModel", { sessionId, model: { providerId: "meta", modelId: start.model } }, { maxAttempts: 1 });
        if (ack.status !== "accepted") throw new Error("Muse did not accept the selected model");
      }
    } else {
      await connection.command("session/start", {
        sessionId, config, workspaceRoot: WORKSPACE, providerId: "meta", approvalMode: ASKING_APPROVAL_MODE,
        ...(start.model && start.model !== "default" ? { modelId: start.model } : {}),
      }, { maxAttempts: 1 });
    }
  } catch (error) {
    process.kill();
    throw transportFailure ?? error;
  }
  let first = true;

  return {
    async *compact(signal) {
      signal.throwIfAborted();
      if (transportFailure !== undefined) throw transportFailure;
      manual = true;
      manualTerminal = false;
      manualUsage = undefined;
      compactTurnId = undefined;
      turnId = connection.mintCommandId();
      const compaction = eventQueue<ProviderEvent>();
      events = compaction;
      finishManual = () => {
        // The terminal item and the occupancy notification are separate. Read the snapshot even
        // when the runtime has no changed occupancy to publish on this connection.
        void readContextUsage(connection.request("session/read", { sessionId, excludeItems: false }), signal).then((result) => {
          if (signal.aborted) return;
          const session = result?.session as { sessionId?: unknown } | undefined;
          const history = result?.history as { snapshot?: { state?: { contextUsage?: { usedTokens?: unknown; windowTokens?: unknown } } } } | undefined;
          const usage = session?.sessionId === sessionId ? history?.snapshot?.state?.contextUsage : undefined;
          const sample = manualUsage ?? contextUsage(usage?.usedTokens, usage?.windowTokens);
          if (sample) compaction.push(sample);
          compaction.push({ type: "done" });
          compaction.close();
        });
      };
      const interrupt = () => {
        if (compactTurnId) void connection.command("turn/interrupt", { sessionId, turnId: compactTurnId }, { maxAttempts: 1 }).catch(() => {});
        answers.denyAll();
        events.fail(new Error("Muse compaction aborted"));
      };
      signal.addEventListener("abort", interrupt, { once: true });
      try {
        const ack = await connection.command("session/compact", { sessionId }, { commandId: turnId, maxAttempts: 1 });
        if (ack.status !== "accepted") throw new Error("Muse found no context to compact");
        yield* compaction.drain();
      } catch (error) {
        throw transportFailure ?? error;
      } finally {
        signal.removeEventListener("abort", interrupt);
        finishManual = undefined;
        turnId = undefined;
        manual = false;
      }
    },
    async *turn({ text, signal }) {
      if (transportFailure !== undefined) throw transportFailure;
      events = eventQueue<ProviderEvent>();
      usage = undefined;
      items.clear();
      decided.clear();
      requested.clear();
      active.clear();
      const id = connection.mintCommandId();
      turnId = id;
      events.push({ type: "session", sessionId });
      // MSP has no instructions field: a new session gets them as the first block of its first turn.
      const instructions = first
        ? [start.sessionId ? undefined : start.instructions, start.skillInstructions].filter(Boolean).join("\n\n")
        : "";
      const input = [
        ...(instructions ? [{ type: "text", text: instructions }] : []),
        { type: "text", text },
      ];
      first = false;
      const interrupt = () => {
        void connection.command("turn/interrupt", { sessionId, turnId: id }, { maxAttempts: 1 }).catch(() => {});
        answers.denyAll();
      };
      signal.addEventListener("abort", interrupt, { once: true });
      const started = connection.command("turn/start", {
        sessionId, input, workspaceRoots: [WORKSPACE], ifBusy: "queue",
        ...(start.thinkingLevel ? { reasoningEffort: start.thinkingLevel } : {}),
      }, { commandId: id, maxAttempts: 1 }).then((ack) => {
        if (ack.turnId !== id) throw new Error("Muse started another turn");
      }).catch((error: unknown) => events.fail(transportFailure ?? error));
      try {
        yield* events.drain();
      } finally {
        signal.removeEventListener("abort", interrupt);
        await started;
        turnId = undefined;
      }
    },
    async steer(text) {
      const expectedTurnId = turnId;
      if (!expectedTurnId) return false;
      try {
        await connection.command("turn/steer", { sessionId, expectedTurnId, input: [{ type: "text", text }] }, { maxAttempts: 1 });
        return true;
      } catch {
        return false;
      }
    },
    async answerPermission(requestId, allowed) {
      answers.answer(requestId, allowed);
    },
    async close() {
      answers.denyAll();
      await connection.close().catch(() => {});
      process.kill();
      await process.exited;
    },
  };
};
