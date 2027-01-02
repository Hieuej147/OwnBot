import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import fc from "fast-check";
import type { AuditRecord, AuditStore } from "@ownbot/adapter-kit";
import { AGENT_RELAY_RESPONSE_MAX_BYTES, ASK_UI_TOOL, ASK_USER_TOOL, AuditTargetSchema, TOOL_RESULT_MAX_BYTES, CHANNEL_TOOLS, MESSAGING_MEMORY_TOOLS, RECALL_MEMORY_TOOL, REPORT_ROUTINE_OUTCOME_TOOL, SKILL_WRITE_TOOLS, USER_COMPUTER_COMMAND_TOOL, USER_COMPUTER_TOOLS, type UserComputerFrame, type UserComputerWorkerRequest, type InitiatorKind, type Policy, type PolicyRule, defaultPolicy } from "@ownbot/contracts";
import type { Db } from "@ownbot/db";
import { createActionGateway } from "../gateway/gateway.ts";
import { captureLogs } from "../logging/memory-sink.ts";
import { argumentsFingerprint } from "./fingerprint.ts";
import {
  ApprovalPending,
  QuestionPending,
  cliQuestionToolResult,
  cliToolResult,
  type EffectLedger,
  ToolCallError,
  createToolRegistry,
  permittedToolNames,
  governedTools,
  isApprovalPending,
  toolOutcome,
  runTools,
  safeCliJson,
} from "./governed.ts";
import { toolRegistry } from "./registry.ts";
import type { RegisteredTool, ToolCallContext } from "./types.ts";
import { z } from "zod";
import { EventType } from "@ag-ui/core";
import type { ProviderToolResult } from "@ownbot/adapter-kit";
import { createCliRuntime } from "../executor/cli-runtime.ts";
import type { SandboxLifecycle } from "../sandbox/lifecycle.ts";
import { createSandboxTools } from "./builtin/sandbox.ts";
import { UserComputerError } from "../services/user-computer-gateway.ts";

const scope = {
  userId: "00000000-0000-4000-8000-000000000001",
  botId: "00000000-0000-4000-8000-000000000002",
  threadId: "00000000-0000-4000-8000-000000000003",
  runId: "00000000-0000-4000-8000-000000000004",
  initiator: "person" as const,
};

/** Valid input for every registry tool; a tool added without one fails the coverage test. */
const SAMPLE_INPUT: Record<string, unknown> = {
  my_computer_run_command: { command: "printf ok" },
  my_computer_list_files: { path: "~/Documents" },
  my_computer_read_file: { path: "~/note.txt", encoding: "text" },
  my_computer_write_file: { path: "~/note.txt", encoding: "text", mode: "create", data: "hello" },
  my_computer_edit_file: { path: "~/note.txt", edits: [{ oldString: "old", newString: "new" }] },
  my_computer_apply_patch: { patch: "*** Begin Patch\n*** Add File: note.txt\n+sample\n*** End Patch" },
  my_computer_find_files: { pattern: "**/*.txt" },
  my_computer_search: { pattern: "sample" },
  my_computer_delete: { path: "~/note.txt" },
  my_computer_move: { path: "~/note.txt", target: "~/draft.txt" },
  my_computer_command_output: { processId: "10000000-0000-4000-8000-000000000001" },
  my_computer_command_stop: { processId: "10000000-0000-4000-8000-000000000001" },
  my_computer_screenshot: {},
  my_computer_windows: {},
  my_computer_ui_tree: {},
  my_computer_set_value: { element: "a".repeat(32), snapshot: "b".repeat(32), text: "sample" },
  my_computer_activate_window: { id: "11111111-1111-4111-8111-111111111111" },
  my_computer_click: { x: 10, y: 20 },
  my_computer_type: { text: "sample" },
  my_computer_key: { keys: ["ctrl+s"] },
  my_computer_scroll: { x: 10, y: 20, dx: 0, dy: 3 },
  my_computer_drag: { from: { x: 1, y: 2 }, to: { x: 3, y: 4 } },
  my_computer_move_pointer: { x: 10, y: 20 },
  get_current_time: { timeZone: "Asia/Ho_Chi_Minh" },
  read_tool_result: { id: "kK3Hc1oB7yQe", offset: 0 },
  task_create: { title: "Báo cáo tuần", brief: "Tóm tắt email tuần này." },
  task_update: { summary: "Đã đọc email", note: "Còn hai luồng cần xem." },
  task_continue: { afterMinutes: 60, next: "Review the updated draft." },
  ask_user: { questions: [{ question: "Which colour?" }] },
  ask_ui: { block: { type: "confirm", title: "Publish?", actions: [{ id: "publish", label: "Publish" }] } },
  rename_thread: { title: "Kế hoạch tuần 🚀" },
  [REPORT_ROUTINE_OUTCOME_TOOL]: { notify: true, urgency: "now", summary: "The report is ready." },
  remember: { text: "Người dùng thích câu trả lời ngắn" },
  forget_memory: { memoryId: "10000000-0000-4000-8000-0000000000aa" },
  search_memories: { query: "cà phê" },
  history_search: { query: "cà phê" },
  history_read: { limit: 5 },
  list_skills: {},
  read_skill: { skillId: "10000000-0000-4000-8000-0000000000aa" },
  read_skill_file: { skillId: "10000000-0000-4000-8000-0000000000aa", path: "guide.md" },
  create_skill: { name: "daily-report", description: "Draft a daily report.", body: "Summarize open items." },
  update_skill: { skillId: "10000000-0000-4000-8000-0000000000aa", expectedRevision: 1, body: "Summarize outcomes." },
  messaging_remember: { text: "The launch is on Monday." },
  messaging_forget_memory: { memoryId: "10000000-0000-4000-8000-0000000000aa" },
  list_agents: {},
  send_message: { recipientAgentIds: ["10000000-0000-4000-8000-000000000001"], text: "Please check the report." },
  interrupt_agent: { agentId: "10000000-0000-4000-8000-000000000001", reason: "Plans changed" },
  channel_history: { limit: 10 },
  channel_assign: { recipientAgentId: "10000000-0000-4000-8000-000000000002", task: "Please review the draft.", expectedResult: "Notes on the draft.", sourceMessageIds: ["10000000-0000-4000-8000-000000000001"] },
  channel_result: { text: "Review: ship it." },
  channel_reply: { messageId: "10000000-0000-4000-8000-000000000001", text: "Which date did you mean?" },
  channel_transfer: { recipientAgentId: "10000000-0000-4000-8000-000000000002", task: "Please write the draft.", expectedResult: "The draft.", sourceMessageIds: ["10000000-0000-4000-8000-000000000001"] },
  channel_cancel: { taskId: "10000000-0000-4000-8000-000000000004" },
  channel_remember: { text: "The launch is on Monday." },
  channel_forget_memory: { text: "The launch is on Monday." },
  channel_add_member: { agentId: "10000000-0000-4000-8000-000000000002" },
  channel_remove_member: { agentId: "10000000-0000-4000-8000-000000000002" },
  channel_set_instructions: { instructions: "Answer in English." },
  channel_list_routines: {},
  channel_create_routine: { name: "Standup", instruction: "Post the standup", cron: "0 9 * * 1-5" },
  channel_update_routine: { routineId: "11111111-1111-4111-8111-111111111111", active: false },
  channel_delete_routine: { routineId: "11111111-1111-4111-8111-111111111111" },
  create_channel: { name: "Launch", memberAgentIds: ["10000000-0000-4000-8000-000000000002"] },
  update_channel: { channelId: "10000000-0000-4000-8000-000000000003", name: "Launch team" },
  list_channels: {},
  send_to_channel: { channelId: "10000000-0000-4000-8000-000000000003", text: "Please plan the launch." },
};

const rule = (id: string, effect: string, match: unknown = {}): PolicyRule => ({ id, label: `rule ${id}`, botId: null, effect, match });

const NOW = new Date("2026-10-18T03:04:05.678Z");
const inputTools: readonly string[] = [ASK_USER_TOOL, ASK_UI_TOOL];

/** The registry with each execute spied (and stubbed: no tool may run in these tests unless allowed). */
function spiedRegistry(results: Record<string, unknown> = {}) {
  const spies = new Map<string, ReturnType<typeof vi.fn>>();
  const registry = toolRegistry.map((entry): RegisteredTool => {
    const spy = vi.fn(async (args: unknown, permit: Parameters<RegisteredTool["execute"]>[1], context: Parameters<RegisteredTool["execute"]>[2]) =>
      entry.name in results ? results[entry.name] : entry.execute(args, permit, context),
    );
    spies.set(entry.name, spy);
    return { ...entry, execute: spy };
  });
  return { registry, spy: (name: string) => spies.get(name)! };
}

/** external_effects in memory: one row per (run, tool call), status changes along EFFECT_TRANSITIONS. */
function memoryLedger() {
  const effects = new Map<string, { toolCallId: string; status: string; argsFingerprint: string; decidedAuditId: string }>();
  const move = (effectId: string, from: string[], to: string): boolean => {
    const effect = effects.get(effectId);
    if (!effect || !from.includes(effect.status)) return false;
    effect.status = to;
    return true;
  };
  const ledger: EffectLedger = {
    async start(call) {
      if (effects.has(call.toolCallId)) {
        const existing = effects.get(call.toolCallId)!;
        return { ok: false, reason: existing.argsFingerprint === call.argsFingerprint ? "replayed" : "fingerprint_mismatch" };
      }
      effects.set(call.toolCallId, { ...call, status: "executing" });
      return { ok: true, effectId: call.toolCallId };
    },
    async resume(call) {
      if (effects.get(call.effectId)?.argsFingerprint !== call.argsFingerprint) return false;
      return move(call.effectId, ["approved"], "executing");
    },
    async end(effectId, to) {
      move(effectId, to === "denied" ? ["approved"] : ["executing"], to);
    },
  };
  return { ledger, effects };
}

function setup(policy: Policy, registry = spiedRegistry(), offered?: ReadonlySet<string>, cli = false, messagingTurn = false, initiator: InitiatorKind = "person", remote = false,
  desktop: { userComputer?: ToolCallContext["userComputer"]; taskThread?: boolean; mode?: "rules" | "always_allow"; beforeAudit?: () => Promise<void> } = {},
) {
  const rows: Array<AuditRecord & { id: string }> = [];
  const audit: AuditStore = {
    async append(record) {
      await desktop.beforeAudit?.();
      const id = `audit-${rows.length + 1}`;
      rows.push({ ...record, id });
      return { id };
    },
  };
  const gateway = createActionGateway({ audit, policies: { load: async () => policy }, mode: desktop.mode });
  // The arguments "the run stored" for each call; by default the input the call is made with.
  const stored = new Map<string, string | Error>();
  const pending: ApprovalPending[] = [];
  const { ledger, effects } = memoryLedger();
  const set = governedTools({
    cli,
    remote,
    messagingTurn,
    userComputer: desktop.userComputer,
    taskThread: desktop.taskThread,
    gateway,
    scope: { ...scope, initiator },
    lease: { userId: scope.userId, threadId: scope.threadId, runId: scope.runId, owner: "20000000-0000-4000-8000-000000000001", fence: 1 },
    // No tool in these tests reaches the database: rename_thread's execute is stubbed when it runs.
    db: {} as Db,
    now: () => NOW,
    registry: registry.registry,
    ...(offered ? { offered } : {}),
    storedArguments: async (toolCallId) => {
      const value = stored.get(toolCallId);
      if (value === undefined || value instanceof Error) throw value ?? new Error(`no stored call ${toolCallId}`);
      return value;
    },
    onApprovalPending: (call) => pending.push(call),
    effects: ledger,
  });
  const tool = (name: string) => {
    const entry = set.tools.find((candidate) => candidate.name === name)!;
    return {
      ...entry,
      execute: (input: unknown, call: { toolCallId: string }) => {
        if (!stored.has(call.toolCallId)) stored.set(call.toolCallId, JSON.stringify(input));
        return entry.execute(input, call);
      },
    };
  };
  return { rows, tool, spy: registry.spy, stored, pending, effects, set };
}

afterEach(() => {
  vi.restoreAllMocks();
});

test("managed shell launch and cancellation go through approvals and job status goes through the read audit", async () => {
  const run = vi.fn();
  const jobId = `1.${scope.runId}`;
  const commandJob = vi.fn(async () => ({ jobId, status: "completed" }));
  const lifecycle = { run, commandJob, expectedGeneration: async () => 1 } as unknown as SandboxLifecycle;
  const policy = defaultPolicy({ personalRules: [rule("read-job", "allow", { tools: ["command_job_status"] })] });
  const { tool, rows } = setup(policy, { registry: createSandboxTools(lifecycle), spy: vi.fn() });
  expect(isApprovalPending(await tool("run_command").execute({ command: "printf ok", background: true }, { toolCallId: "launch" }))).toBe(true);
  expect(isApprovalPending(await tool("cancel_command_job").execute({ jobId }, { toolCallId: "cancel" }))).toBe(true);
  expect(run).not.toHaveBeenCalled();
  expect(commandJob).not.toHaveBeenCalled();
  expect(await tool("command_job_status").execute({ jobId }, { toolCallId: "status" })).toEqual({ jobId, status: "completed" });
  expect(commandJob).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ botId: scope.botId }), expect.anything(), "status", jobId);
  expect(rows.map(({ action, decision }) => [action, decision])).toEqual([
    ["run_command", "ask"], ["cancel_command_job", "ask"], ["command_job_status", "allow"],
  ]);
});

test.each([
  { name: "schedule_create", viaCatalog: true, ask: true, result: { routineId: "routine" } },
  { name: "computer_observe", viaCatalog: false, ask: true, result: { image: "YWJj", mimeType: "image/jpeg", width: 1280, height: 800 } },
  { name: "computer_observe", viaCatalog: true, ask: false, result: {
    image: "YWJj", mimeType: "image/jpeg", width: 1280, height: 800, resourceNote: "Another conversation may have changed the page.",
  } },
  { name: "computer_observe", viaCatalog: false, ask: false, result: { error: "in_use", message: "The desktop is in use." } },
])("CLI delivers $name through governance (catalog=$viaCatalog, approval=$ask)", async ({ name, viaCatalog, ask, result }) => {
  const execute = vi.fn(async () => result);
  const policy = defaultPolicy({ personalRules: [
    rule("decision", ask ? "ask" : "allow", { tools: [name] }),
    rule("discovery", "allow", { tools: ["tool_search"] }),
  ] });
  const entry: RegisteredTool = {
    name, description: name, inputSchema: z.object({ label: z.string() }),
    intent: name === "schedule_create" ? "write" : "read",
    recordsEffect: name === "schedule_create",
    ...(viaCatalog ? { exposure: "deferred" } : {}), describe: () => ({}), execute,
  };
  const { registry, offered } = runTools({ base: [entry], connectors: [], policy, initiator: "person" });
  const { set, stored, effects, rows } = setup(policy, { registry: [...registry], spy: () => execute }, offered);
  const args = { label: "Daily summary" };
  let outcome: ProviderToolResult | undefined;
  const approve = vi.fn(async (pending: ApprovalPending) => {
    expect(execute).not.toHaveBeenCalled();
    expect(pending).toMatchObject({ tool: name, argsFingerprint: argumentsFingerprint(JSON.stringify(args)) });
    effects.set("effect", { toolCallId: pending.toolCallId, status: "approved", argsFingerprint: pending.argsFingerprint, decidedAuditId: pending.auditId });
    return { effectId: "effect", approvedAuditId: "person-approved", approvedTarget: {} };
  });
  const runtime = createCliRuntime({
    provider: "claude",
    start: async ({ tools }) => ({
      async *turn() {
        outcome = await tools.call(viaCatalog ? "tool_call" : name, viaCatalog
          ? { id: `ownbot${name === "computer_observe" ? "_browser" : ""}.${name}`, arguments: args }
          : args);
        yield { type: "done" };
      },
      answerPermission: vi.fn(), close: async () => {},
    }),
  });
  const persisted = vi.fn();
  await runtime.run({
    threadId: scope.threadId, runId: scope.runId, messages: [], tools: set,
    cli: { permission: vi.fn(), observe: vi.fn(), ask: vi.fn(), approve, launch: vi.fn() },
  }, async (frame) => {
    if (frame.type === EventType.TOOL_CALL_ARGS && "delta" in frame && "toolCallId" in frame) stored.set(String(frame.toolCallId), String(frame.delta));
    if (frame.type === EventType.TOOL_CALL_RESULT) persisted(frame);
  });
  expect(approve).toHaveBeenCalledTimes(ask ? 1 : 0);
  expect(execute, JSON.stringify({ outcome, rows })).toHaveBeenCalledExactlyOnceWith(args, expect.anything(), expect.anything());
  expect(rows.map(({ action, decision }) => [action, decision])).toEqual(ask ? [[name, "ask"], [name, "allow"]] : [[name, "allow"]]);
  if ("image" in result) {
    const note = result.resourceNote ? `\n${result.resourceNote}` : "";
    expect(outcome).toMatchObject({ error: false, image: { data: "YWJj", mimeType: "image/jpeg" } });
    expect(persisted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: `Desktop screenshot (1280 × 800 pixels).${note}` }));
  } else {
    expect(outcome).toEqual({ error: false, text: JSON.stringify(result) });
    if (name === "schedule_create") expect(effects.get("effect")?.status).toBe("completed");
  }
});

test("a catalog call wrapped in an extra arguments object is told the exact shape, and runs nothing", async () => {
  const policy = defaultPolicy({ personalRules: [rule("a", "allow")] });
  const execute = vi.fn(async () => "ran");
  const entry: RegisteredTool = { name: "probe", description: "probe", inputSchema: z.object({ text: z.string() }),
    intent: "read", recordsEffect: false, exposure: "deferred", describe: () => ({}), execute };
  const { registry, offered } = runTools({ base: [entry], connectors: [], policy, initiator: "person" });
  const { tool, rows } = setup(policy, { registry: [...registry], spy: () => execute }, offered);
  await expect(tool("tool_call").execute({ arguments: { id: "probe", arguments: { text: "a private fact" } } }, { toolCallId: "wrapped" }))
    .rejects.toMatchObject({ code: "invalid_arguments",
      message: 'invalid arguments: pass exactly {"id":"<tool ID>","arguments":{...}}, with id and arguments side by side' });
  expect(execute).not.toHaveBeenCalled();
  expect(rows).toEqual([]);
});

describe("governedTools", () => {
  test("every registry tool names its approval target in the audit's own shape", () => {
    const context = { threadId: "10000000-0000-4000-8000-000000000009", userId: "u", runId: "r", botId: "b" } as never;
    for (const entry of toolRegistry) {
      const args = entry.inputSchema.parse(SAMPLE_INPUT[entry.name]);
      expect(() => AuditTargetSchema.parse(entry.describe(args, context)), entry.name).not.toThrow();
    }
  });

  test("offers the registry tools for each context with their descriptions and input schemas", () => {
    const regular = setup(defaultPolicy());
    const messaging = setup(defaultPolicy(), undefined, undefined, false, true);
    const routine = setup(defaultPolicy(), undefined, undefined, false, false, "routine");
    expect(toolRegistry.map((entry) => entry.name).sort()).toEqual(Object.keys(SAMPLE_INPUT).sort());
    expect(regular.set.tools.some(({ name }) => USER_COMPUTER_TOOLS.includes(name))).toBe(false);
    for (const entry of toolRegistry.filter(({ name }) => !inputTools.includes(name) && !USER_COMPUTER_TOOLS.includes(name))) {
      const { tool } = entry.name === REPORT_ROUTINE_OUTCOME_TOOL ? routine : MESSAGING_MEMORY_TOOLS.includes(entry.name) ? messaging : regular;
      expect(tool(entry.name)).toMatchObject({ description: entry.description, inputSchema: entry.inputSchema });
    }
  });

  test("allow → runs once with the parsed input and returns its result; the row names the call", async () => {
    const { rows, tool, spy } = setup(defaultPolicy({ personalRules: [rule("a", "allow", { tools: ["get_current_time"] })] }));

    const result = await tool("get_current_time").execute({ timeZone: "Asia/Ho_Chi_Minh" }, { toolCallId: "call-1" });

    expect(result).toEqual({
      iso: "2026-10-18T03:04:05.678Z",
      timeZone: "Asia/Ho_Chi_Minh",
      local: "Sunday, October 18, 2026 at 10:04:05 AM GMT+7",
    });
    expect(spy("get_current_time")).toHaveBeenCalledTimes(1);
    expect(rows).toEqual([
      expect.objectContaining({
        eventType: "action.decided",
        action: "get_current_time",
        intent: "read",
        decision: "allow",
        carriedOut: true,
        toolCallId: "call-1",
        target: {},
      }),
    ]);
  });

  test("get_current_time without a time zone answers in UTC", async () => {
    const { tool } = setup(defaultPolicy({ personalRules: [rule("a", "allow")] }));
    expect(await tool("get_current_time").execute({}, { toolCallId: "call-utc" })).toMatchObject({
      iso: NOW.toISOString(),
      timeZone: "UTC",
    });
  });

  test("an allowed effect waits for the audit decision to be stored", async () => {
    let reachedAudit!: () => void;
    let releaseAudit!: () => void;
    const reached = new Promise<void>((resolve) => { reachedAudit = resolve; });
    const release = new Promise<void>((resolve) => { releaseAudit = resolve; });
    const registry = spiedRegistry({ rename_thread: { title: "Updated" } });
    const { rows, tool, spy } = setup(defaultPolicy({ personalRules: [rule("allow", "allow")] }),
      registry, undefined, false, false, "person", false, {
        beforeAudit: async () => { reachedAudit(); await release; },
      });
    const result = tool("rename_thread").execute({ title: "Updated" }, { toolCallId: "audit-barrier" });
    try {
      await Promise.race([reached, result.then(() => { throw new Error("The tool finished before reaching the audit store"); })]);
      expect(spy("rename_thread")).not.toHaveBeenCalled();
    } finally {
      releaseAudit();
      await result;
    }
    expect(rows[0]).toMatchObject({ decision: "allow", toolCallId: "audit-barrier" });
    expect(spy("rename_thread")).toHaveBeenCalledTimes(1);
  });

  test("ask → ApprovalPending (the sentinel), nothing runs; the row is ask with the run's own thread as target", async () => {
    const { rows, tool, spy, pending } = setup(defaultPolicy({ personalRules: [rule("a", "allow"), rule("k", "ask", { tools: ["rename_thread"] })] }));

    const outcome = await tool("rename_thread").execute({ title: "Mới" }, { toolCallId: "call-2" });

    expect(outcome).toBeInstanceOf(ApprovalPending);
    expect(outcome).toEqual(
      new ApprovalPending("call-2", "rename_thread", "write", "audit-1", argumentsFingerprint('{"title":"Mới"}')!),
    );
    expect(pending).toEqual([outcome]);
    expect(isApprovalPending(outcome)).toBe(true);
    expect(isApprovalPending({ toolCallId: "call-2", auditId: "audit-1" })).toBe(false);
    expect(spy("rename_thread")).not.toHaveBeenCalled();
    expect(rows).toEqual([
      expect.objectContaining({
        action: "rename_thread",
        intent: "write",
        decision: "ask",
        carriedOut: false,
        toolCallId: "call-2",
        target: { threadId: scope.threadId },
      }),
    ]);
  });

  test("a failing tool → ToolCallError failed with a fixed message; the cause goes to the audit row and the log, never the message", async () => {
    const registry = spiedRegistry();
    const { rows, tool, spy, effects } = setup(defaultPolicy({ personalRules: [rule("a", "allow")] }), registry);
    spy("rename_thread").mockRejectedValueOnce(new RangeError("secret SQL params: Kế hoạch"));
    const logs = captureLogs();
    onTestFinished(() => logs.restore());

    const error = await tool("rename_thread").execute({ title: "x" }, { toolCallId: "call-3" }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ToolCallError);
    expect(error).toMatchObject({ code: "failed", message: "tool rename_thread failed" });
    expect(rows.map((row) => [row.eventType, row.errorName])).toEqual([
      ["action.decided", null],
      ["action.failed", "RangeError"],
    ]);
    expect(effects.get("call-3")?.status).toBe("failed");
    expect(logs.events).toEqual([
      {
        event: "tool.failed",
        threadId: scope.threadId,
        runId: scope.runId,
        tool: "rename_thread",
        toolCallId: "call-3",
        errorName: "RangeError",
      },
    ]);
  });

  test("input the schema refuses is invalid_arguments and never reaches the gateway", async () => {
    const { rows, tool, spy } = setup(defaultPolicy({ personalRules: [rule("a", "allow")] }));
    const refusedInputs: Array<[string, unknown]> = [
      ["get_current_time", { timeZone: "Mars/Olympus_Mons" }],
      ["get_current_time", { timeZone: "UTC", extra: 1 }],
      ["rename_thread", { title: "   " }],
      ["rename_thread", { title: "x".repeat(201) }],
      ["rename_thread", { title: "ok", threadId: "00000000-0000-4000-8000-000000000099" }],
      ["rename_thread", "not an object"],
    ];
    for (const [name, input] of refusedInputs) {
      await expect(tool(name).execute(input, { toolCallId: `call-bad-${JSON.stringify(input)}` })).rejects.toMatchObject({
        code: "invalid_arguments",
        message: "invalid arguments",
      });
    }
    expect(rows).toEqual([]);
    expect(spy("get_current_time")).not.toHaveBeenCalled();
    expect(spy("rename_thread")).not.toHaveBeenCalled();
  });

  test("the tool runs on the stored arguments: an input that differs from them, or stored text that is not JSON, is refused", async () => {
    const { rows, tool, spy, stored } = setup(defaultPolicy({ personalRules: [rule("a", "allow")] }));
    // What a provider does with unparsable streamed arguments: it hands over {} instead.
    stored.set("call-cut", '{"timeZone":');
    stored.set("call-other", '{"title":"Shown to the user"}');
    stored.set("call-reordered", ' { "timeZone" : "UTC" } ');

    await expect(tool("get_current_time").execute({}, { toolCallId: "call-cut" })).rejects.toMatchObject({
      code: "invalid_arguments",
    });
    await expect(tool("rename_thread").execute({ title: "Something else" }, { toolCallId: "call-other" })).rejects.toMatchObject({
      code: "invalid_arguments",
    });
    expect(rows).toEqual([]);
    expect(spy("get_current_time")).not.toHaveBeenCalled();
    expect(spy("rename_thread")).not.toHaveBeenCalled();

    // Same JSON, other spacing: the same arguments.
    await expect(tool("get_current_time").execute({ timeZone: "UTC" }, { toolCallId: "call-reordered" })).resolves.toMatchObject({
      timeZone: "UTC",
    });
    expect(spy("get_current_time")).toHaveBeenCalledTimes(1);
  });

  test("arguments that will never be stored (the run stopped): failed, never governed, never run", async () => {
    const { rows, tool, spy, stored } = setup(defaultPolicy({ personalRules: [rule("a", "allow")] }));
    const logs = captureLogs();
    onTestFinished(() => logs.restore());
    stored.set("call-gone", new Error("run stopped"));

    await expect(tool("get_current_time").execute({}, { toolCallId: "call-gone" })).rejects.toMatchObject({
      code: "failed",
      message: "tool get_current_time failed",
    });
    expect(rows).toEqual([]);
    expect(spy("get_current_time")).not.toHaveBeenCalled();
    expect(logs.events).toEqual([
      {
        event: "tool.failed",
        threadId: scope.threadId,
        runId: scope.runId,
        tool: "get_current_time",
        toolCallId: "call-gone",
        errorName: "Error",
      },
    ]);
  });

  test("property, every registry tool is blocked without an allow, private sends included", async () => {
    const policies = (name: string, intent: string): Policy[] => [
      defaultPolicy({ personalRules: [] }),
      defaultPolicy({ personalRules: [rule("o", "allow", { tools: ["some_other_tool"] })] }),
      defaultPolicy({ personalRules: [rule("a", "allow"), rule("d", "deny", { tools: [name] })] }),
      defaultPolicy({ personalRules: [rule("a", "allow", { tools: [name] }), rule("d", "deny", { intents: [intent] })] }),
      defaultPolicy({ personalRules: [rule("k", "ask"), rule("d", "deny")] }),
    ];
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...toolRegistry.filter(({ name }) => !USER_COMPUTER_TOOLS.includes(name))), fc.nat(4), async (entry, which) => {
        const policyIndex = SKILL_WRITE_TOOLS.includes(entry.name) && which < 2 ? which + 2 : which;
        const initiator = entry.name === REPORT_ROUTINE_OUTCOME_TOOL ? "routine" : "person";
        const { rows, tool, spy } = setup(policies(entry.name, entry.intent)[policyIndex]!, spiedRegistry(), undefined, inputTools.includes(entry.name), MESSAGING_MEMORY_TOOLS.includes(entry.name), initiator);
        const outcome = await tool(entry.name)
          .execute(SAMPLE_INPUT[entry.name], { toolCallId: "call-p" })
          .catch((e: unknown) => e);
        expect(outcome).toBeInstanceOf(ToolCallError);
        expect(outcome).toMatchObject({ code: "refused", message: expect.stringMatching(new RegExp(`^action ${entry.name} refused: `)) });
        expect(spy(entry.name)).not.toHaveBeenCalled();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ eventType: "action.decided", decision: "deny", carriedOut: false, toolCallId: "call-p" });
      }),
      { numRuns: 200 },
    );
  });
});

describe("effects and approved calls", () => {
  const approved = (overrides: Partial<Parameters<ReturnType<typeof setup>["set"]["runApproved"]>[0]> = {}) => ({
    toolCallId: "call-a",
    tool: "rename_thread",
    arguments: '{"title":"Mới"}',
    argsFingerprint: argumentsFingerprint('{"title":"Mới"}')!,
    effectId: "effect-a",
    approvedAuditId: "approved-1",
    approvedTarget: { threadId: scope.threadId },
    ...overrides,
  });
  const approvedEffect = (ledger: ReturnType<typeof setup>["effects"]) =>
    ledger.set("effect-a", { toolCallId: "call-a", status: "approved", argsFingerprint: approved().argsFingerprint, decidedAuditId: "ask-1" });

  test("a pending approval for a withheld remote tool ends as a refusal", async () => {
    const registry = spiedRegistry();
    const at = runTools({ base: registry.registry, remote: true, connectors: [], policy: defaultPolicy(), initiator: "person" });
    const { set, effects, rows, spy } = setup(defaultPolicy(), { ...registry, registry: [...at.registry] }, at.offered, false, false, "person", true);
    approvedEffect(effects);
    expect(await set.runApproved(approved())).toEqual({
      content: '{"error":"tool rename_thread is no longer available"}', error: "refused",
    });
    expect(spy("rename_thread")).not.toHaveBeenCalled();
    expect(effects.get("effect-a")?.status).toBe("denied");
    expect(rows).toEqual([expect.objectContaining({ decisionSource: "unknown_tool", carriedOut: false })]);
  });

  test("an approval is about what the ask row described: another target asks anew, nothing runs", async () => {
    const { set, effects, rows, spy } = setup(defaultPolicy({ personalRules: [rule("k", "ask", { tools: ["rename_thread"] })] }));
    approvedEffect(effects);

    expect(await set.runApproved(approved({ approvedTarget: { threadId: "another-thread" } }))).toEqual({
      content: "tool rename_thread is no longer available",
      error: "refused",
    });

    expect(spy("rename_thread")).not.toHaveBeenCalled();
    expect(effects.get("effect-a")?.status).toBe("denied");
    expect(rows).toEqual([expect.objectContaining({ decisionSource: "unknown_tool", carriedOut: false })]);
  });

  test("an approved MCP tool the run no longer has is refused and audited; any other name stays unknown", async () => {
    const { set, effects, rows } = setup(defaultPolicy({ personalRules: [] }));
    approvedEffect(effects);
    expect(await set.runApproved(approved({ tool: "mcp__docs__gone" }))).toEqual({ content: "tool mcp__docs__gone is no longer available", error: "refused" });
    expect(effects.get("effect-a")?.status).toBe("denied");
    expect(rows).toEqual([expect.objectContaining({ action: "mcp__docs__gone", decisionSource: "unknown_tool" })]);

    expect(await set.runApproved(approved({ tool: "gone" }))).toEqual({ content: "unknown tool", error: "unknown_tool" });
  });

  test("an allowed write call is recorded executing with its decision, then completed; a read call is not recorded", async () => {
    const registry = spiedRegistry({ rename_thread: { title: "Mới" } });
    const { tool, effects, rows } = setup(defaultPolicy({ personalRules: [rule("a", "allow")] }), registry);

    expect(await tool("rename_thread").execute({ title: "Mới" }, { toolCallId: "call-w" })).toEqual({ title: "Mới" });
    await tool("get_current_time").execute({}, { toolCallId: "call-r" });

    expect([...effects.values()]).toEqual([
      { toolCallId: "call-w", status: "completed", argsFingerprint: argumentsFingerprint('{"title":"Mới"}'), decidedAuditId: rows[0]!.id, tool: "rename_thread", intent: "write" },
    ]);
  });

  test("the same call again never runs twice: refused, whatever the first run did", async () => {
    const registry = spiedRegistry({ rename_thread: { title: "Mới" } });
    const { tool, spy, rows } = setup(defaultPolicy({ personalRules: [rule("a", "allow")] }), registry);

    await tool("rename_thread").execute({ title: "Mới" }, { toolCallId: "call-w" });
    const again = await tool("rename_thread").execute({ title: "Mới" }, { toolCallId: "call-w" }).catch((e: unknown) => e);

    expect(again).toMatchObject({ code: "refused", message: "tool rename_thread already ran for this call" });
    expect(spy("rename_thread")).toHaveBeenCalledTimes(1);
    expect(rows.map((row) => [row.eventType, row.errorName])).toEqual([
      ["action.decided", null],
      ["action.decided", null],
      ["action.failed", "ToolCallError"],
    ]);
  });

  test.each([
    { tool: "web_search", input: { query: "example" }, host: "api.openai.com" },
    { tool: "fetch_url", input: { url: "https://example.com/" }, host: "example.com" },
  ])("a stored $tool approval cannot run after the built-in tool is removed", async ({ tool, input, host }) => {
    const { set, rows } = setup(defaultPolicy());
    const args = JSON.stringify(input);
    expect(await set.runApproved(approved({
      tool, arguments: args, argsFingerprint: argumentsFingerprint(args)!,
      approvedTarget: { host },
    }))).toEqual({ content: "unknown tool", error: "unknown_tool" });
    expect(rows).toEqual([]);
  });

  test("an approved call runs once under the ask rule, recorded as allow from approval; its effect completes", async () => {
    const registry = spiedRegistry({ rename_thread: { title: "Mới" } });
    const { set, effects, rows, spy } = setup(defaultPolicy({ personalRules: [rule("k", "ask", { tools: ["rename_thread"] })] }), registry);
    approvedEffect(effects);

    expect(await set.runApproved(approved())).toEqual({ content: '{"title":"Mới"}' });
    expect(spy("rename_thread")).toHaveBeenCalledTimes(1);
    expect(effects.get("effect-a")?.status).toBe("completed");
    expect(rows).toEqual([
      expect.objectContaining({ decision: "allow", decisionSource: "approval", carriedOut: true, toolCallId: "call-a" }),
    ]);
    // Already executed: a second run of the approval does nothing.
    expect(await set.runApproved(approved())).toEqual({ content: "tool rename_thread already ran for this call", error: "refused" });
    expect(spy("rename_thread")).toHaveBeenCalledTimes(1);
    expect(effects.get("effect-a")?.status).toBe("completed");
  });

  test("a deny rule added after the approval wins: nothing runs, the effect ends denied", async () => {
    const registry = spiedRegistry();
    const { set, effects, spy } = setup(defaultPolicy({ personalRules: [rule("k", "ask"), rule("d", "deny", { tools: ["rename_thread"] })] }), registry);
    approvedEffect(effects);

    expect(await set.runApproved(approved())).toEqual({
      content: "action rename_thread refused: A rule says bots never do this.",
      error: "refused",
    });
    expect(spy("rename_thread")).not.toHaveBeenCalled();
    expect(effects.get("effect-a")?.status).toBe("denied");
  });

  test("approved arguments that no longer fit the tool's schema: invalid_arguments, not governed, effect denied", async () => {
    const { set, effects, rows } = setup(defaultPolicy({ personalRules: [rule("k", "ask")] }));
    approvedEffect(effects);

    expect(await set.runApproved(approved({ arguments: '{"title":""}' }))).toEqual({ content: "invalid arguments", error: "invalid_arguments" });
    expect(rows).toEqual([]);
    expect(effects.get("effect-a")?.status).toBe("denied");
  });

  test("an earlier approved channel assignment resumes with the original request as its source", async () => {
    const recipient = "10000000-0000-4000-8000-000000000002";
    const args = JSON.stringify({ recipientBotId: recipient, text: "Review this", expectedResult: "Notes" });
    const fingerprint = argumentsFingerprint(args)!;
    const policy = defaultPolicy({ personalRules: [rule("ask", "ask", { tools: ["channel_assign"] })] });
    const { set, effects, spy } = setup(policy, spiedRegistry({ channel_assign: { status: "queued" } }));
    effects.set("effect-a", { toolCallId: "call-a", argsFingerprint: fingerprint, status: "approved", decidedAuditId: "ask-1" });
    expect(await set.runApproved(approved({
      tool: "channel_assign", arguments: args, argsFingerprint: fingerprint, approvedTarget: { threadId: scope.threadId, recipientBotId: recipient },
    }))).toEqual({ content: '{"status":"queued"}' });
    expect(spy("channel_assign")).toHaveBeenCalledExactlyOnceWith({
      recipientAgentId: recipient, task: "Review this", expectedResult: "Notes", sourceMessageIds: [],
    }, expect.anything(), expect.anything());
  });
});

describe("toolOutcome", () => {
  test("a result is its JSON text", () => {
    expect(toolOutcome({ title: "Mới" })).toEqual({ content: '{"title":"Mới"}' });
    expect(toolOutcome(undefined)).toEqual({ content: "" });
  });

  test("a result over 64 KiB is cut at a code point boundary and marked truncated", () => {
    // "ệ" is 3 bytes and "🚀" 4 in UTF-8: the cut never splits one.
    const long = "ệ🚀".repeat(10_000);
    const outcome = toolOutcome(long);
    expect(outcome.error).toBe("truncated");
    expect(Buffer.byteLength(outcome.content, "utf8")).toBeLessThanOrEqual(64 * 1024);
    expect(Buffer.byteLength(outcome.content, "utf8")).toBeGreaterThan(64 * 1024 - 4);
    expect(JSON.stringify(long).startsWith(outcome.content)).toBe(true);
    expect(outcome.content).not.toContain("\uFFFD");
  });

  test("exactly 64 KiB is kept whole", () => {
    const fits = "a".repeat(64 * 1024 - 2);
    expect(toolOutcome(fits)).toEqual({ content: JSON.stringify(fits) });
  });
});

describe("permittedToolNames", () => {
  const names = (policy: Policy) => [...permittedToolNames(policy, "person")].sort();

  test("lists allowed and ask tools; skill writes follow the rules like other tools", () => {
    expect(names(defaultPolicy({ personalRules: [rule("a", "allow", { tools: ["get_current_time"] })] }))).toEqual(["get_current_time"]);
    expect(names(defaultPolicy({ personalRules: [rule("k", "ask", { tools: ["rename_thread"] })] }))).toEqual(["rename_thread"]);
    expect(names(defaultPolicy())).toEqual([]);
    expect(names(defaultPolicy({ personalRules: [rule("a", "allow", { tools: ["create_skill"] })] }))).toEqual(["create_skill"]);
    expect(names(defaultPolicy({ personalRules: [rule("a", "allow"), rule("d", "deny")] }))).toEqual([]);
  });

  test("a denied tool is left out while the others stay", () => {
    const policy = defaultPolicy({ personalRules: [rule("a", "allow"), rule("d", "deny", { tools: ["rename_thread"] })] });
    expect(names(policy)).toEqual(["ask_ui", "ask_user", "channel_add_member", "channel_assign", "channel_cancel", "channel_create_routine", "channel_delete_routine", "channel_forget_memory", "channel_history", "channel_list_routines", "channel_remember", "channel_remove_member", "channel_reply", "channel_result", "channel_set_instructions", "channel_transfer", "channel_update_routine", "create_channel", "create_skill", "forget_memory", "get_current_time", "history_read", "history_search", "interrupt_agent", "list_agents", "list_channels", "list_skills", "my_computer_activate_window", "my_computer_apply_patch", "my_computer_click", "my_computer_command_output", "my_computer_command_stop", "my_computer_delete", "my_computer_drag", "my_computer_edit_file", "my_computer_find_files", "my_computer_key", "my_computer_list_files", "my_computer_move", "my_computer_move_pointer", "my_computer_read_file", "my_computer_run_command", "my_computer_screenshot", "my_computer_scroll", "my_computer_search", "my_computer_set_value", "my_computer_type", "my_computer_ui_tree", "my_computer_windows", "my_computer_write_file", "read_skill", "read_skill_file", "read_tool_result", "remember", "search_memories", "send_message", "send_to_channel", "task_continue", "task_create", "task_update", "update_channel", "update_skill"]);
  });
});

describe("governedTools offered", () => {
  test("only the offered tools are in the set", () => {
    const { set } = setup(defaultPolicy({ personalRules: [rule("a", "allow")] }), spiedRegistry(), new Set(["get_current_time"]));
    expect(set.tools.map((entry) => entry.name)).toEqual(["get_current_time"]);
  });

  test("with no offered set, tools still respect the run context", () => {
    const { set } = setup(defaultPolicy({ personalRules: [rule("a", "allow")] }));
    expect(set.tools.map((entry) => entry.name).sort()).toEqual(toolRegistry.filter(({ name }) =>
      !inputTools.includes(name) && !MESSAGING_MEMORY_TOOLS.includes(name) && name !== REPORT_ROUTINE_OUTCOME_TOOL &&
      !USER_COMPUTER_TOOLS.includes(name)).map((entry) => entry.name).sort());
  });
});

test.each([false, true])("binding memory tools require a messaging origin (CLI=%s)", (cli) => {
  const policy = defaultPolicy({ personalRules: [rule("a", "allow")] });
  for (const messagingTurn of [false, true]) {
    const context = runTools({ connectors: [], policy, initiator: "person", hasLease: true, cli, messagingTurn });
    const { set } = setup(policy, { ...spiedRegistry(), registry: [...context.registry] }, context.offered, cli, messagingTurn);
    const offered = set.tools.map(({ name }) => name);
    // Deferred CLI tools remain in the scoped catalog rather than the direct tool set.
    expect(context.registry.some(({ name }) => name === "messaging_remember")).toBe(messagingTurn);
    expect(context.registry.some(({ name }) => name === "messaging_forget_memory")).toBe(messagingTurn);
    expect(offered.includes("messaging_remember")).toBe(messagingTurn && !cli);
    expect(offered.includes("remember")).toBe(!messagingTurn);
    // An outside sender must not read the bot's private chats.
    expect(context.registry.some(({ name }) => name === "history_search" || name === "history_read")).toBe(!messagingTurn);
  }
});

test.each([false, true])("semantic recall is discoverable only for configured private turns (CLI=%s)", (cli) => {
  const embed = vi.fn(async () => [1, 0]);
  const base = createToolRegistry({
    semanticMemory: { db: {} as Db, embedder: { host: "embedding.example", modelId: "test", dimension: 2, embed } },
  });
  const policy = defaultPolicy({ personalRules: [rule("allow", "allow")] });
  const prepare = ({ configured, channelTask, messagingTurn }: { configured: boolean; channelTask?: boolean; messagingTurn?: boolean }) =>
    runTools({ base: configured ? base : undefined, connectors: [], policy, initiator: "person", hasLease: true, cli, channelTask, messagingTurn });
  const args = { id: RECALL_MEMORY_TOOL, arguments: { query: "coffee", limit: 3 } };
  const privateTurn = prepare({ configured: true });
  const recall = privateTurn.registry.find(({ name }) => name === RECALL_MEMORY_TOOL);
  expect(recall).toMatchObject({ intent: "fetch", exposure: "deferred" });
  expect(privateTurn.offered.has(RECALL_MEMORY_TOOL)).toBe(false);
  expect(privateTurn.registry.find(({ name }) => name === "tool_call")?.resolveCall?.(args)).toBe(recall);
  expect(recall!.inputSchema.safeParse({ query: "coffee", limit: 11 }).success).toBe(false);

  for (const context of [
    prepare({ configured: false }), prepare({ configured: true, channelTask: true }), prepare({ configured: true, messagingTurn: true }),
  ]) {
    expect(context.registry.some(({ name }) => name === RECALL_MEMORY_TOOL)).toBe(false);
    expect(context.offered.has(RECALL_MEMORY_TOOL)).toBe(false);
    const call = context.registry.find(({ name }) => name === "tool_call");
    if (call) expect(() => call.resolveCall?.(args)).toThrow("unknown or not authorized");
  }
  expect(embed).not.toHaveBeenCalled();
});

test.each([false, true])("input tools are direct read tools only in CLI runs (group task=%s)", async (channelTask) => {
  const policy = defaultPolicy({ personalRules: [rule("a", "allow")] });
  const prepare = (cli: boolean) => runTools({ connectors: [], policy, initiator: "person", hasLease: true, channelTask, cli });
  const api = prepare(false);
  const { registry, offered } = prepare(true);
  const { tool, effects, rows } = setup(policy, { ...spiedRegistry(), registry: [...registry] }, offered, true);
  for (const name of inputTools) {
    expect(api.offered.has(name)).toBe(false);
    expect(api.registry.some((entry) => entry.name === name)).toBe(false);
    expect(offered.has(name)).toBe(true);
    const result = await tool(name).execute(SAMPLE_INPUT[name], { toolCallId: `call-${name}` });
    const prompt = name === ASK_USER_TOOL ? { question: [{ id: "q1", question: "Which colour?" }] }
      : { confirmBlock: { type: "confirm", title: "Publish?", actions: [{ id: "publish", label: "Publish" }] } };
    expect(result).toMatchObject({ toolCallId: `call-${name}`, prompt });
    expect(rows).toContainEqual(expect.objectContaining({ action: name, intent: "read", decision: "allow", target: {} }));
  }
  expect(effects.size).toBe(0);
});

test("private answers are masked in chat and passed to the waiting tool", () => {
  const question = "What is your one-time code?";
  const pending = new QuestionPending("call", { question: [{ id: "code", isSecret: true, question }] });
  const result = { status: "answered" as const, answers: [{ questionId: "code", answer: "123456", question }] };
  const recorded = cliQuestionToolResult(ASK_USER_TOOL, pending, result);
  expect(JSON.parse(recorded.content).answers[0].answer).toBe("••••••");
  expect(JSON.parse(recorded.providerText!)).toEqual(result);
});

test("a CLI run cannot reach a tool its CLI already has, not even through the catalog", () => {
  const named = (name: string): RegisteredTool => ({ ...toolRegistry[0]!, name, exposure: "deferred" });
  const base = ["run_command", "read_file", "get_current_time"].map(named);
  const names = (cli: boolean) => runTools({
    base, connectors: [], policy: defaultPolicy({ personalRules: [rule("a", "allow")] }), initiator: "person", mode: "always_allow", cli,
  }).registry.map((tool) => tool.name);
  // The CLI runs commands and reads files itself. No CLI has a clock tool.
  expect(names(true).filter((name) => ["run_command", "read_file"].includes(name))).toEqual([]);
  expect(names(true)).toContain("get_current_time");
  // An API bot has no CLI and keeps them.
  expect(names(false)).toEqual(expect.arrayContaining(["run_command", "read_file", "get_current_time"]));
});

describe("runTools channel tools", () => {
  test.each([false, true])("CLI channel tools are direct only in groups (group task=%s)", (channelTask) => {
    const { offered, registry } = runTools({
      connectors: [], policy: defaultPolicy({ personalRules: [rule("a", "allow")] }),
      initiator: "person", hasLease: true, channelTask, cli: true,
    });
    expect([...offered].filter((name) => name.startsWith("channel_")).sort())
      .toEqual(channelTask ? [...CHANNEL_TOOLS].sort() : []);
    expect(registry.map(({ name }) => name)).toContain(channelTask ? "channel_history" : "send_to_channel");
  });

  test.each([false, true])("remember and search are offered directly with their guidance (group task=%s)", (channelTask) => {
    const policy = defaultPolicy({ personalRules: [rule("a", "allow")] });
    const memory = ["forget_memory", "remember", "search_memories"];
    for (const cli of [false, true]) {
      const tools = runTools({ connectors: [], policy, initiator: "person", hasLease: true, channelTask, cli });
      expect([...tools.offered].filter((name) => memory.includes(name)).sort()).toEqual(["remember", "search_memories"]);
      expect(tools.instructions).toContain("Search them with search_memories before asking the person");
    }
  });

  test("the CLI catalog also exposes schemas for direct group tools", async () => {
    const policy = defaultPolicy({ personalRules: [rule("a", "allow")] });
    const { offered, registry } = runTools({ connectors: [], policy, initiator: "person", hasLease: true, channelTask: true, cli: true });
    const { tool } = setup(policy, { ...spiedRegistry(), registry: [...registry] }, offered);
    const describeTool = (id: string) => tool("tool_describe").execute({ id }, { toolCallId: `describe-${id}` });
    expect(await describeTool("channel_assign")).toMatchObject({ inputSchema: {
      properties: {
        recipientAgentId: {}, task: {}, expectedResult: {}, sourceMessageIds: { minItems: 1, maxItems: 20 }, dependencies: {},
        resources: { type: "array", items: { type: "string" }, maxItems: 64, description: expect.stringContaining("Use browser") },
      },
      required: ["recipientAgentId", "task", "expectedResult", "sourceMessageIds"],
    } });
    expect(await describeTool("channel_history")).toMatchObject({ inputSchema: {
      properties: { beforeSequence: {}, before: {}, messageId: {}, offset: {}, limit: { maximum: 100 } },
    } });
    expect([...offered]).toContain("channel_assign");
    expect([...offered]).toContain("channel_history");
  });

  test("private history tools are deferred reads and group work uses channel history", () => {
    const policy = defaultPolicy({ personalRules: [rule("allow", "allow")] });
    for (const cli of [false, true]) {
      const own = runTools({ connectors: [], policy, initiator: "person", hasLease: true, cli });
      const group = runTools({ connectors: [], policy, initiator: "person", hasLease: true, channelTask: true, cli });
      for (const name of ["history_search", "history_read"]) {
        expect(own.registry.find((entry) => entry.name === name)).toMatchObject({ exposure: "deferred", intent: "read" });
        expect(own.offered).not.toContain(name);
        expect(group.registry.find((entry) => entry.name === name)).toBeUndefined();
      }
      expect(own.offered).toContain("tool_call");
      expect(group.registry.map(({ name }) => name)).toContain("channel_history");
    }
  });

  test("group work offers no task, thread rename, or group management tools on any runtime", () => {
    // A group request already runs in the background and posts its answer, so a task it starts has
    // nowhere to report; the execution thread is hidden, and groups are managed from a bot's own chat.
    const policy = defaultPolicy({ personalRules: [rule("allow", "allow")] });
    const hidden = ["task_create", "task_update", "task_continue", "rename_thread", "create_channel", "update_channel",
      "list_channels", "send_to_channel", "list_agents", "send_message", "interrupt_agent"];
    for (const runtime of [{ cli: false }, { cli: true }, { remote: true }]) {
      const names = runTools({ connectors: [], policy, initiator: "person", hasLease: true, channelTask: true, ...runtime })
        .registry.map(({ name }) => name);
      expect(names.filter((name) => hidden.includes(name))).toEqual([]);
      expect(names).toContain("channel_reply");
    }
    const own = runTools({ connectors: [], policy, initiator: "person", hasLease: true, channelTask: false, cli: true }).registry.map(({ name }) => name);
    expect(own).toEqual(expect.arrayContaining(["task_create", "rename_thread", "create_channel", "list_agents"]));
  });

  test("new channel assignments require between one and twenty UUID source messages", () => {
    const schema = toolRegistry.find(({ name }) => name === "channel_assign")!.inputSchema;
    const args = schema.parse(SAMPLE_INPUT.channel_assign);
    for (const sourceMessageIds of [undefined, [], ["not-a-uuid"], Array(21).fill(scope.threadId)]) {
      expect(schema.safeParse({ ...args, sourceMessageIds }).success).toBe(false);
    }
    expect(schema.safeParse({ ...args, sourceMessageIds: Array(20).fill(scope.threadId) }).success).toBe(true);
  });

  const offeredNames = (channelTask: boolean, hasLease = true) => [...runTools({ connectors: [], policy: defaultPolicy({ personalRules: [rule("a", "allow")] }), initiator: "person", mode: "always_allow", hasLease, channelTask }).registry.map((tool) => tool.name)];
  test("a run that answers a group task gets the group tools and not the handoff; any other run the reverse", () => {
    expect(offeredNames(true)).toEqual(expect.arrayContaining(["channel_history", "channel_assign"]));
    expect(offeredNames(true)).not.toEqual(expect.arrayContaining(["send_to_channel"]));
    // A group task works with the other members only through the group: no private messaging.
    expect(offeredNames(true).filter((name) => name === "send_message" || name === "list_agents")).toEqual([]);
    expect(offeredNames(false)).toEqual(expect.arrayContaining(["send_message", "list_agents"]));
    expect(offeredNames(false)).toEqual(expect.arrayContaining(["list_channels", "send_to_channel"]));
    expect(offeredNames(false).filter((name) => name.startsWith("channel_"))).toEqual([]);
    // Without a durable lease, none of them.
    expect(offeredNames(true, false).filter((name) => /channel/.test(name))).toEqual([]);
  });
});

test("a catalog call names the field that is wrong", async () => {
  const policy = defaultPolicy({ personalRules: [rule("a", "allow")] });
  const execute = vi.fn(async () => "ran");
  const entry: RegisteredTool = { name: "probe", description: "probe", inputSchema: z.object({ name: z.string(), when: z.object({ hour: z.number() }) }),
    intent: "read", recordsEffect: false, exposure: "deferred", describe: () => ({}), execute };
  const { registry, offered } = runTools({ base: [entry], connectors: [], policy, initiator: "person" });
  const { tool } = setup(policy, { registry: [...registry], spy: () => execute }, offered);
  await expect(tool("tool_call").execute({ id: "probe", arguments: { when: {} } }, { toolCallId: "missing" }))
    .rejects.toMatchObject({ code: "invalid_arguments", message: "invalid arguments: name: Required; when.hour: Required" });
  expect(execute).not.toHaveBeenCalled();
});

// The run gateway turns error frames into thrown errors before tools see them.
type RunFrame = Exclude<UserComputerFrame, { type: "error" }>;

test("only an eligible person run offers desktop tools", () => {
  const userComputer = { id: crypto.randomUUID(), gateway: {
    connected: async () => true,
    async * request(): AsyncGenerator<RunFrame> {},
  } };
  const desktopTools = (state: ReturnType<typeof setup>) => state.set.tools.map(({ name }) => name).filter((name) => USER_COMPUTER_TOOLS.includes(name)).sort();
  const policy = defaultPolicy();
  expect(desktopTools(setup(policy))).toEqual([]);
  expect(desktopTools(setup(policy, undefined, undefined, false, false, "person", false, { userComputer })))
    .toEqual(USER_COMPUTER_TOOLS.filter((name) => !["my_computer_send_file", "my_computer_receive_file"].includes(name)).sort());
  expect(desktopTools(setup(policy, undefined, undefined, false, false, "person", false, { userComputer, taskThread: true }))).toEqual([]);
  expect(desktopTools(setup(policy, undefined, undefined, false, false, "routine", false, { userComputer }))).toEqual([]);
  expect(desktopTools(setup(policy, undefined, undefined, false, false, "person", true, { userComputer }))).toEqual([]);
});

test("desktop command refusal has a clear result, is audited and cannot run again for the same call", async () => {
  const request = vi.fn(async function* (): AsyncGenerator<RunFrame> {
    yield { type: "command.waiting", seq: 0 };
    yield { type: "denied" };
  });
  const userComputer = { id: crypto.randomUUID(), gateway: { connected: async () => true, request } };
  const options = { userComputer, mode: "always_allow" as const };
  const input = { command: "printf sample" };
  const desktop = setup(defaultPolicy({ preferences: { ...defaultPolicy().preferences, askBeforeChanges: true } }),
    undefined, undefined, false, false, "person", false, options);
  const command = desktop.tool(USER_COMPUTER_COMMAND_TOOL);
  await expect(command.execute(input, { toolCallId: "local" })).rejects.toMatchObject({
    code: "refused", message: "The command was denied or the approval expired on your computer.",
  });
  await expect(command.execute(input, { toolCallId: "local" })).rejects.toMatchObject({ code: "refused" });
  expect(request).toHaveBeenCalledOnce();
  expect(desktop.pending).toEqual([]);
  expect(desktop.rows).toContainEqual(expect.objectContaining({ action: USER_COMPUTER_COMMAND_TOOL, intent: "execute", decision: "allow" }));

  const blocked = setup(defaultPolicy({ personalRules: [rule("no-desktop", "deny", { intents: ["execute"] })] }),
    undefined, undefined, false, false, "person", false, options);
  await expect(blocked.tool(USER_COMPUTER_COMMAND_TOOL).execute(input, { toolCallId: "blocked" })).rejects.toMatchObject({ code: "refused" });
  expect(request).toHaveBeenCalledOnce();
  expect(blocked.rows).toContainEqual(expect.objectContaining({ action: USER_COMPUTER_COMMAND_TOOL, intent: "execute", decision: "deny", ruleId: "no-desktop" }));
});

test("desktop mutations ask before changes and desktop reads and stopping do not prompt", async () => {
  const processId = "10000000-0000-4000-8000-000000000001";
  const request = vi.fn(async function* (_id: string, operation: UserComputerWorkerRequest): AsyncGenerator<RunFrame> {
    if (operation.type === "files.search") {
      yield { type: "files.search", count: 1, nextCursor: null, entries: [{ path: "~/note.txt", line: 1, text: "sample-result-only" }] };
    } else if (operation.type === "files.find") {
      yield { type: "files.find", count: 0, nextCursor: null, entries: [] };
    } else if (operation.type === "command.output") {
      yield { type: "command.output", processId, running: true, exitCode: null, entries: [], nextSince: 0, truncated: false };
    } else if (operation.type === "command.stop") {
      yield { type: "command.stop", processId, stopped: true };
    } else {
      throw new Error("Unexpected operation before approval");
    }
  });
  const userComputer = { id: crypto.randomUUID(), gateway: { connected: async () => true, request } };
  const desktop = setup(defaultPolicy({ preferences: { ...defaultPolicy().preferences, askBeforeChanges: true } }),
    undefined, undefined, false, false, "person", false, { userComputer, mode: "always_allow" });
  for (const name of ["my_computer_edit_file", "my_computer_apply_patch", "my_computer_delete", "my_computer_move"]) {
    expect(await desktop.tool(name).execute(SAMPLE_INPUT[name], { toolCallId: name })).toBeInstanceOf(ApprovalPending);
  }
  expect(request).not.toHaveBeenCalled();
  for (const name of ["my_computer_search", "my_computer_find_files", "my_computer_command_output", "my_computer_command_stop"]) {
    await desktop.tool(name).execute(SAMPLE_INPUT[name], { toolCallId: name });
    expect(desktop.rows).toContainEqual(expect.objectContaining({
      action: name, intent: name === "my_computer_command_stop" ? "write" : "read", decision: "allow",
    }));
  }
  expect(request).toHaveBeenCalledTimes(4);
  expect(desktop.pending).toHaveLength(4);
  expect(JSON.stringify(desktop.rows)).not.toContain("sample-result-only");
  expect(desktop.rows.find((row) => row.action === "my_computer_edit_file")?.target).toMatchObject({ path: "~/note.txt" });
});

test("screen reads return a PNG to the model and screen input uses local approval through governance", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPwSJjwHwAEZAI4x/b4VQAAAABJRU5ErkJggg==";
  const decision = vi.fn(async function* (_id: string, operation: UserComputerWorkerRequest): AsyncGenerator<RunFrame> {
    if (operation.type === "screen.capture") {
      yield { type: "screen.image.chunk", seq: 0, chunk: png };
      yield { type: "screen.image", width: 1, height: 1, screenWidth: 1, screenHeight: 1, bytes: 70 };
    } else if (operation.type === "screen.input") {
      yield { type: "screen.session", state: "waiting" };
      yield { type: "screen.session", state: "active" };
      yield { type: "screen.input" };
    }
  });
  const userComputer = { id: crypto.randomUUID(), gateway: { connected: async () => true, request: decision } };
  const base = defaultPolicy();
  const desktop = setup(defaultPolicy({ preferences: { ...base.preferences, askBeforeChanges: true } }),
    undefined, undefined, false, false, "person", false, { userComputer, mode: "always_allow" });
  const screenshot = await desktop.tool("my_computer_screenshot").execute({}, { toolCallId: "capture" });
  expect(cliToolResult("my_computer_screenshot", screenshot)).toMatchObject({
    image: { mimeType: "image/png", data: png },
    providerText: expect.stringContaining("1 × 1"),
  });
  const text = "sample private typing";
  const typing = desktop.tool("my_computer_type");
  await expect(typing.execute({ text }, { toolCallId: "type" })).resolves.toMatchObject({
    screenState: "active", screenAction: "type", characterCount: String(text.length),
  });
  await expect(typing.execute({ text }, { toolCallId: "type" })).rejects.toMatchObject({ code: "refused" });
  expect(desktop.pending).toEqual([]);
  expect(decision).toHaveBeenCalledTimes(2);
  expect(desktop.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ action: "my_computer_screenshot", intent: "read", decision: "allow" }),
    expect.objectContaining({
      action: "my_computer_type", intent: "execute", decision: "allow",
      target: expect.objectContaining({ screenAction: "type", characterCount: String(text.length) }),
    }),
  ]));
  expect(JSON.stringify(desktop.rows)).not.toContain(text);
  expect(JSON.stringify(desktop.rows)).not.toContain(png);
});

test("governs listing and activating windows and deduplicates the activation effect", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const windows = [{ id, title: "Sample Calendar", app: "org.kde.kalendar", monitor: "DP-1", active: false, minimized: true }];
  const request = vi.fn(async function* (_id: string, operation: UserComputerWorkerRequest): AsyncGenerator<RunFrame> {
    yield { type: "screen.session", state: "waiting" };
    yield { type: "screen.session", state: "active" };
    if (operation.type === "windows.list") yield { type: operation.type, windows };
    if (operation.type === "windows.activate") yield { type: operation.type, id: operation.id };
  });
  const userComputer = { id: crypto.randomUUID(), gateway: { connected: async () => true, request } };
  const base = defaultPolicy();
  const policy = defaultPolicy({ preferences: { ...base.preferences, askBeforeChanges: true } });
  const desktop = setup(policy, undefined, undefined, false, false, "person", false, { userComputer, mode: "always_allow" });
  await expect(desktop.tool("my_computer_windows").execute({}, { toolCallId: "list" })).resolves.toMatchObject({ windows });
  const activate = desktop.tool("my_computer_activate_window");
  await expect(activate.execute({ id: "unknown" }, { toolCallId: "invalid" })).rejects.toMatchObject({ code: "invalid_arguments" });
  await expect(activate.execute({ id }, { toolCallId: "activate" })).resolves.toMatchObject({ id, screenState: "active" });
  await expect(activate.execute({ id }, { toolCallId: "activate" })).rejects.toMatchObject({ code: "refused" });
  expect(request.mock.calls.map(([, operation]) => operation)).toEqual([{ type: "windows.list" }, { type: "windows.activate", id }]);
  expect(desktop.pending).toEqual([]);
  expect(desktop.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ action: "my_computer_windows", intent: "read", decision: "allow" }),
    expect.objectContaining({ action: "my_computer_activate_window", intent: "execute", decision: "allow" }),
  ]));
  expect(JSON.stringify(desktop.rows)).not.toContain(windows[0]!.title);
});

test("reports an ended window control session when the person takes over", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const userComputer = { id: crypto.randomUUID(), gateway: {
    connected: async () => true,
    async *request(): AsyncGenerator<RunFrame> {
      yield { type: "screen.session", state: "ended", reason: "user_took_over" };
    },
  } };
  const desktop = setup(defaultPolicy(), undefined, undefined, false, false, "person", false, { userComputer, mode: "always_allow" });
  await expect(desktop.tool("my_computer_activate_window").execute({ id }, { toolCallId: "taken-over" })).resolves.toEqual({
    error: "The person took over the screen.", screenState: "ended", screenReason: "user_took_over",
  });
});

test("governs tree reads and routes both element actions through screen approval", async () => {
  const target = { snapshot: "b".repeat(32), element: "a".repeat(32) };
  const node = { element: target.element, name: "Sample control", role: "entry", depth: 0, states: [], actions: [], bounds: null };
  const text = "sample private replacement";
  const request = vi.fn(async function* (_id: string, operation: UserComputerWorkerRequest): AsyncGenerator<RunFrame> {
    if (operation.type === "screen.ui_tree") {
      yield { type: operation.type, snapshot: target.snapshot, nodes: [node], nextCursor: null, truncated: false };
    } else if (operation.type === "screen.input") {
      yield { type: "screen.session", state: "waiting" };
      yield { type: "screen.session", state: "active" };
      if (operation.action.kind === "set_value" && operation.action.text === "") {
        throw new UserComputerError("password_entry");
      }
      yield { type: "screen.input" };
    }
  });
  const userComputer = { id: crypto.randomUUID(), gateway: { connected: async () => true, request } };
  const base = defaultPolicy();
  const desktop = setup(defaultPolicy({ preferences: { ...base.preferences, askBeforeChanges: true } }),
    undefined, undefined, false, false, "person", false, { userComputer, mode: "always_allow" });
  await expect(desktop.tool("my_computer_ui_tree").execute({ detail: "full" }, { toolCallId: "read" })).resolves.toMatchObject({ nodes: [node] });
  await expect(desktop.tool("my_computer_ui_tree").execute({}, { toolCallId: "read-compact" })).resolves.toEqual({
    snapshot: target.snapshot, nextCursor: null, truncated: false, nodes: [{ element: target.element, depth: 0, role: "entry", name: "Sample control" }],
  });
  await expect(desktop.tool("my_computer_click").execute(target, { toolCallId: "click" })).resolves.toMatchObject({
    screenAction: "click_element", screenState: "active",
  });
  const set = desktop.tool("my_computer_set_value");
  await expect(set.execute({ ...target, text }, { toolCallId: "set" })).resolves.toMatchObject({
    screenAction: "set_value", characterCount: String(text.length), screenState: "active",
  });
  await expect(set.execute({ ...target, text }, { toolCallId: "set" })).rejects.toMatchObject({ code: "refused" });
  await expect(set.execute({ ...target, text: "" }, { toolCallId: "password" })).resolves.toEqual({
    error: "The person needs to type this password themselves.", screenState: "ended", screenReason: "password_entry",
  });
  expect(desktop.pending).toEqual([]);
  expect(request.mock.calls.map(([, operation]) => operation)).toEqual([
    { type: "screen.ui_tree" },
    { type: "screen.ui_tree" },
    { type: "screen.input", action: { kind: "click_element", ...target } },
    { type: "screen.input", action: { kind: "set_value", ...target, text } },
    { type: "screen.input", action: { kind: "set_value", ...target, text: "" } },
  ]);
  expect(desktop.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ action: "my_computer_ui_tree", intent: "read", decision: "allow" }),
    expect.objectContaining({ action: "my_computer_click", intent: "execute", decision: "allow" }),
    expect.objectContaining({ action: "my_computer_set_value", intent: "execute", decision: "allow" }),
  ]));
  expect(JSON.stringify(desktop.rows)).not.toContain(text);
  expect(JSON.stringify(desktop.rows)).not.toContain(node.name);
});

test("a screen action can return the app controls or a screenshot it caused in the same call", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPwSJjwHwAEZAI4x/b4VQAAAABJRU5ErkJggg==";
  const target = { snapshot: "b".repeat(32), element: "a".repeat(32) };
  const node = { element: target.element, name: "Sample saved", role: "label", depth: 0, states: ["showing"], actions: [], bounds: null };
  let treeOff = false;
  const request = vi.fn(async function* (_id: string, operation: UserComputerWorkerRequest): AsyncGenerator<RunFrame> {
    if (operation.type === "screen.ui_tree") {
      if (treeOff) throw new UserComputerError("ui_tree_off");
      yield { type: operation.type, snapshot: target.snapshot, nodes: [node], nextCursor: null, truncated: false };
    } else if (operation.type === "screen.capture") {
      yield { type: "screen.image.chunk", seq: 0, chunk: png };
      yield { type: "screen.image", width: 1, height: 1, screenWidth: 1, screenHeight: 1, bytes: 70 };
    } else if (operation.type === "screen.input" || operation.type === "windows.activate") {
      yield { type: "screen.session", state: "active" };
      yield operation.type === "screen.input" ? { type: "screen.input" } : { type: "windows.activate", id: operation.id };
    }
  });
  const userComputer = { id: crypto.randomUUID(), gateway: { connected: async () => true, request } };
  const desktop = setup(defaultPolicy(), undefined, undefined, false, false, "person", false, { userComputer, mode: "always_allow" });

  await expect(desktop.tool("my_computer_click").execute({ ...target, observe: "tree" }, { toolCallId: "click" })).resolves.toMatchObject({
    screenAction: "click_element", screenState: "active",
    tree: { snapshot: target.snapshot, nodes: [{ element: target.element, depth: 0, role: "label", name: "Sample saved", states: ["showing"] }] },
  });
  const typed = await desktop.tool("my_computer_type").execute({ text: "sample", observe: "screenshot" }, { toolCallId: "type" });
  expect(typed).toMatchObject({ screenAction: "type", screenState: "active", width: 1, height: 1, image: png });
  expect(cliToolResult("my_computer_type", typed)).toMatchObject({
    image: { mimeType: "image/png", data: png }, providerText: expect.stringContaining("1 × 1"),
  });
  expect(cliToolResult("my_computer_type", typed).content).not.toContain(png);
  const id = crypto.randomUUID();
  await expect(desktop.tool("my_computer_activate_window").execute({ id, observe: "screenshot" }, { toolCallId: "activate" }))
    .resolves.toMatchObject({ id, screenAction: "activate_window", image: png });

  // The click already happened, so a tree the person keeps off does not turn it into a failure to retry.
  treeOff = true;
  const pressed = await desktop.tool("my_computer_key").execute({ keys: ["enter"], observe: "tree" }, { toolCallId: "key" });
  expect(pressed).toMatchObject({ screenAction: "key", screenState: "active", observeError: expect.any(String) });
  expect(pressed).not.toHaveProperty("tree");

  expect(request.mock.calls.map(([, operation]) => operation)).toEqual([
    { type: "screen.input", action: { kind: "click_element", ...target } },
    { type: "screen.ui_tree" },
    { type: "screen.input", action: { kind: "type", text: "sample" } },
    { type: "screen.capture" },
    { type: "windows.activate", id },
    { type: "screen.capture" },
    { type: "screen.input", action: { kind: "key", keys: ["enter"] } },
    { type: "screen.ui_tree" },
  ]);
});

test("app-control tools respect explicit policy denial and screen input uses local approval", async () => {
  const request = vi.fn();
  const userComputer = { id: crypto.randomUUID(), gateway: { connected: async () => true, request } };
  const policy = defaultPolicy({ personalRules: [
    rule("deny-tree", "deny", { tools: ["my_computer_ui_tree"] }),
    rule("ask-value", "ask", { tools: ["my_computer_set_value"] }),
  ] });
  const desktop = setup(policy, undefined, undefined, false, false, "person", false, { userComputer, mode: "always_allow" });
  await expect(desktop.tool("my_computer_ui_tree").execute({}, { toolCallId: "read" })).rejects.toMatchObject({ code: "refused" });
  await expect(desktop.tool("my_computer_set_value").execute(SAMPLE_INPUT.my_computer_set_value, { toolCallId: "set" }))
    .rejects.toMatchObject({ code: "refused" });
  expect(desktop.pending).toEqual([]);
  expect(request).not.toHaveBeenCalled();
});

test("screenshot validates size and region before sending the capture request", async () => {
  const request = vi.fn();
  const userComputer = { id: crypto.randomUUID(), gateway: { connected: async () => true, request } };
  const desktop = setup(defaultPolicy(), undefined, undefined, false, false, "person", false, { userComputer, mode: "always_allow" });
  const screenshot = desktop.tool("my_computer_screenshot");
  const region = { x: 25, y: 50, width: 100, height: 120 };
  for (const args of [{}, { maxSize: 640 }, { maxSize: 1568, region }]) {
    expect(screenshot.inputSchema.parse(args)).toEqual(args);
  }
  const invalid = [
    { maxSize: 639 }, { maxSize: 1569 }, { maxSize: 640.5 }, { maxSize: "1280" }, { maxSize: null },
    { region: { ...region, x: -1 } }, { region: { ...region, y: 0.5 } }, { region: { ...region, width: 0 } },
    { region: { ...region, y: 1560 } }, { region: { ...region, extra: true } },
    { region: { x: 1, y: 1, width: 2 } }, { extra: true },
  ];
  for (const [i, args] of invalid.entries()) {
    await expect(screenshot.execute(args, { toolCallId: `invalid-capture-${i}` }))
      .rejects.toMatchObject({ code: "invalid_arguments" });
  }
  expect(request).not.toHaveBeenCalled();
});

test("region screenshot forwards its bounds and gives the model full-screenshot action coordinates", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAGCAYAAADkOT91AAAAEklEQVR4nGMQME35j4wZaCEAAMg/J8EvAm6+AAAAAElFTkSuQmCC";
  const region = { x: 100, y: 200, width: 2, height: 3 };
  const mapping = { bounds: region, fullWidth: 1280, fullHeight: 720 };
  const request = vi.fn(async function* (_id: string, operation: UserComputerWorkerRequest): AsyncGenerator<RunFrame> {
    if (operation.type !== "screen.capture") throw new Error("Expected a screenshot");
    yield { type: "screen.image.chunk", seq: 0, chunk: png };
    yield { type: "screen.image", width: 4, height: 6, screenWidth: 2560, screenHeight: 1440, bytes: 75, region: mapping };
  });
  const userComputer = { id: crypto.randomUUID(), gateway: { connected: async () => true, request } };
  const desktop = setup(defaultPolicy(), undefined, undefined, false, false, "person", false, { userComputer, mode: "always_allow" });
  const screenshot = desktop.tool("my_computer_screenshot");
  const result = await screenshot.execute({ maxSize: 640, region }, { toolCallId: "capture-region" });
  expect(request.mock.calls[0]?.slice(0, 2)).toEqual([
    userComputer.id, { type: "screen.capture", maxSize: 640, region },
  ]);
  expect(result).toMatchObject({ width: 4, height: 6, region: mapping });
  const outcome = cliToolResult("my_computer_screenshot", result);
  expect(outcome.image).toEqual({ mimeType: "image/png", data: png });
  expect(outcome.providerText).toContain("latest 1280 × 720 full screenshot");
  expect(outcome.providerText).toContain("x = 100 + floor(u * 2 / 4), y = 200 + floor(v * 3 / 6)");
  await expect(screenshot.execute({ region: { ...region, x: 101 } }, { toolCallId: "wrong-region" }))
    .rejects.toMatchObject({ code: "failed", message: "Your computer returned an invalid screenshot." });
});

describe("read_tool_result", () => {
  const allowAll = () => defaultPolicy({ personalRules: [rule("a", "allow")] });
  const idOf = (text: string) => /^\[OwnBot shortened this result\. Read it with read_tool_result, id "([\w-]+)"/.exec(text)?.[1];

  test("a remote agent reads every page of a result shortened in its chat copy, and nothing of another run", async () => {
    const big = { rows: "Tiếng Việt 📝 \"trích\" ".repeat(6000) };
    const { tool, set } = setup(allowAll(), spiedRegistry({ get_current_time: big }), undefined, false, false, "person", true);
    const outcome = set.toolResult("get_current_time", await tool("get_current_time").execute({}, { toolCallId: "big" }));
    expect(outcome.error).toBe("truncated");
    expect(Buffer.byteLength(outcome.content)).toBeLessThanOrEqual(TOOL_RESULT_MAX_BYTES);
    // Like Codex: the visible copy keeps the head and the tail, where errors usually are.
    const whole = safeCliJson(big);
    expect(outcome.content).toMatch(/\n\[Output truncated: \d+ bytes omitted\]\n/);
    expect(outcome.content.endsWith(whole.slice(-200))).toBe(true);
    expect(outcome.providerText!.endsWith(whole.slice(-200)) || outcome.providerText === whole).toBe(true);
    const id = idOf(outcome.content)!;
    let offset: number | undefined = 0;
    let joined = "";
    for (let page = 0; offset !== undefined; page++) {
      const read = set.toolResult("read_tool_result", await tool("read_tool_result").execute({ id, offset }, { toolCallId: `page-${page}` }));
      expect(read.error).toBeUndefined();
      const parsed = JSON.parse(read.content) as { text: string; nextOffset?: number };
      joined += parsed.text;
      offset = parsed.nextOffset;
    }
    expect(joined).toBe(safeCliJson(big));

    const other = setup(allowAll(), spiedRegistry(), undefined, false, false, "person", true);
    const elsewhere = other.set.toolResult("read_tool_result", await other.tool("read_tool_result").execute({ id }, { toolCallId: "other-run" }));
    expect(elsewhere).toMatchObject({ error: "failed", content: JSON.stringify({ error: "That tool result is unavailable in this run." }) });
  });

  test("a CLI keeps a result only past the relay limit and leads its provider copy with the notice", async () => {
    const providerMax = Math.floor((AGENT_RELAY_RESPONSE_MAX_BYTES - 2048) / 2);
    const medium = { text: "a".repeat(200_000) };
    const large = { text: `${"b".repeat(providerMax)}tail` };
    const { tool, set } = setup(allowAll(), spiedRegistry(), undefined, true);
    const whole = set.toolResult("get_current_time", medium);
    expect(whole.providerText).toBe(safeCliJson(medium));
    expect(whole.content.startsWith("[OwnBot")).toBe(false);

    const outcome = set.toolResult("get_current_time", large);
    expect(Buffer.byteLength(outcome.providerText!)).toBeLessThanOrEqual(providerMax);
    const id = idOf(outcome.providerText!)!;
    expect(idOf(outcome.content)).toBe(id);
    const first = JSON.parse(set.toolResult("read_tool_result", await tool("read_tool_result").execute({ id }, { toolCallId: "p0" })).content);
    expect(first).toMatchObject({ untrusted: true, offset: 0, text: expect.stringMatching(/^\{"text":"b+$/) });
    const second = JSON.parse(set.toolResult("read_tool_result",
      await tool("read_tool_result").execute({ id, offset: first.nextOffset }, { toolCallId: "p1" })).content);
    expect(second).toMatchObject({ offset: first.nextOffset, nextOffset: expect.any(Number) });
  });
});
