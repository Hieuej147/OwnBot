import { readFileSync } from "node:fs";

/**
 * Streams of external AG-UI agents, replayed by the emulator against a remote bot.
 *
 * PYDANTIC_AI replays recorded/pydantic-ai.json verbatim. CopilotKit's starter fixtures at 9129e4d
 * contain model replies. The remaining AG-UI event streams are hand-built from adapter source,
 * with frame comments pointing to the producers. AGR/ denotes the AG-UI source at 2aabfc8.
 * AG/ = AGR/integrations/antigravity/python/src/ag_ui_antigravity;
 * ST = AGR/integrations/aws-strands/python/src/ag_ui_strands/agent.py;
 * LG = AGR/integrations/langgraph/python/ag_ui_langgraph/agent.py.
 * The CopilotKit starters pin older
 * releases than that source (antigravity/agent/pyproject.toml: ag-ui-antigravity==0.1.0, the clone
 * AG-UI source has 0.2.1; strands-python/agent/pyproject.toml: ag_ui_strands==0.1.9, the AG-UI
 * source has 1.0.0). These fixtures follow the cited AG-UI revision.
 *
 * The Python adapters serialize with model_dump_json(by_alias=True) and leave unset optional
 * fields out (AGR/sdks/python/ag_ui/encoder/encoder.py:28-36): camelCase keys, no nulls.
 *
 * Agno, LlamaIndex and Microsoft Agent Framework have no fixture: the code that emits their events
 * lives in their own PyPI packages (agno, llama-index-protocols-ag-ui, agent-framework-ag-ui), and
 * neither AGR/integrations/<name>/python (examples only) nor the CopilotKit starters contain it, so
 * their sequences are not clear from code available here.
 */
export interface RemoteFixture {
  name: string;
  /** Where the stream comes from and its license. */
  source: string;
  /** The user message the run is posted with. */
  userMessage: { id: string; content: string };
  /** What the agent sends, as the emulator replays it (RUN_* get the request's ids). */
  frames: readonly object[];
  /** How OwnBot ends the run, and the text of its last assistant message when it completes. */
  expected: { status: "completed"; reply: string } | { status: "failed"; code: "remote" };
}

const frame = (type: string, fields: Record<string, unknown> = {}) => ({ type, ...fields });
const each = (pieces: readonly string[], make: (delta: string) => object) => pieces.map(make);

const ANTIGRAVITY_SOURCE =
  "hand-built from AGR/integrations/antigravity/python (ag_ui_antigravity 0.2.1, MIT: AGR/integrations/antigravity/python/LICENSE), " +
  "the adapter of CopilotKit examples/integrations/antigravity (MIT: antigravity/LICENSE)";

const WEATHER_ARGS = '{"location": "H\\u00e0 N\\u1ed9i"}';
const WEATHER_RESULT = '{"city": "H\\u00e0 N\\u1ed9i", "temperature": 68, "humidity": 55, "wind_speed": 10, "conditions": "Sunny"}';
const AG_REPLY = ["Hà Nội is ", "sunny, ", "68°F."];

/**
 * Google Antigravity: a thinking step, the starter's server tool get_weather
 * (CopilotKit examples/integrations/antigravity/agent/main.py:105-113), then the answer.
 * - RUN_STARTED carries protocolVersion "1.0" (`AG/agent.py:504-509`, PROTOCOL_VERSION :55).
 * - A THINKING step opens a reasoning span and its one message, sharing an id
 *   (`AG/event_translator.py:284-301`), closed when the step is DONE (:159-167, :263-265).
 * - A server tool is not translated from the step (suppressed, `AG/agent.py:684-686`): the UI
 *   bridge emits START (no parentMessageId), ARGS (the whole args as one JSON), END, then RESULT
 *   with no role (`AG/ui_bridge.py:561-577`, :599-609), drained after the step (agent.py:717-718).
 * - The answer: TEXT_MESSAGE_START, one CONTENT per content_delta of the re-emitted step, END
 *   when the step is DONE (`AG/event_translator.py:317-328`, :173-181, :263-265).
 * - RUN_FINISHED without outcome (`AG/agent.py:792-796`).
 */
const antigravity: RemoteFixture = {
  name: "antigravity",
  source: ANTIGRAVITY_SOURCE,
  userMessage: { id: "ag-user-1", content: "Thời tiết Hà Nội?" },
  expected: { status: "completed", reply: AG_REPLY.join("") },
  frames: [
    frame("RUN_STARTED", { threadId: "ag-thread", runId: "ag-run", protocolVersion: "1.0" }),
    frame("REASONING_START", { messageId: "ag-think-1" }),
    frame("REASONING_MESSAGE_START", { messageId: "ag-think-1", role: "reasoning" }),
    frame("REASONING_MESSAGE_CONTENT", { messageId: "ag-think-1", delta: "The user wants the weather; " }),
    frame("REASONING_MESSAGE_CONTENT", { messageId: "ag-think-1", delta: "call get_weather." }),
    frame("REASONING_MESSAGE_END", { messageId: "ag-think-1" }),
    frame("REASONING_END", { messageId: "ag-think-1" }),
    frame("TOOL_CALL_START", { toolCallId: "ag-call-1", toolCallName: "get_weather" }),
    frame("TOOL_CALL_ARGS", { toolCallId: "ag-call-1", delta: WEATHER_ARGS }),
    frame("TOOL_CALL_END", { toolCallId: "ag-call-1" }),
    frame("TOOL_CALL_RESULT", { messageId: "ag-result-1", toolCallId: "ag-call-1", content: WEATHER_RESULT }),
    frame("TEXT_MESSAGE_START", { messageId: "ag-ai-1", role: "assistant" }),
    ...each(AG_REPLY, (delta) => frame("TEXT_MESSAGE_CONTENT", { messageId: "ag-ai-1", delta })),
    frame("TEXT_MESSAGE_END", { messageId: "ag-ai-1" }),
    frame("RUN_FINISHED", { threadId: "ag-thread", runId: "ag-run" }),
  ],
};

/**
 * Google Antigravity asking to approve a tool (`AG/ui_bridge.py:759-797`): the interrupt has
 * reason "tool_approval", no toolCallId (the hook has no call id, :780-781), a response schema
 * with `message` instead of `reason`, and the arguments in metadata; the run ends with it
 * (`AG/agent.py:780-790`, pending_interrupts `AG/ui_bridge.py:403-408`). OwnBot accepts only the
 * AG-UI tool-call approval shape, so this fixture ends with unsupported_interrupt and RUN_ERROR.
 */
const antigravityApproval: RemoteFixture = {
  name: "antigravity-approval",
  source: ANTIGRAVITY_SOURCE,
  userMessage: { id: "ag-user-2", content: "Xoá thư mục tạm" },
  expected: { status: "failed", code: "remote" },
  frames: [
    frame("RUN_STARTED", { threadId: "ag-thread", runId: "ag-run-2", protocolVersion: "1.0" }),
    frame("RUN_FINISHED", {
      threadId: "ag-thread",
      runId: "ag-run-2",
      outcome: {
        type: "interrupt",
        interrupts: [
          {
            id: "ag-interrupt-1",
            reason: "tool_approval",
            message: "Allow the agent to run `run_command`?",
            responseSchema: {
              type: "object",
              properties: { approved: { type: "boolean" }, message: { type: "string" } },
              required: ["approved"],
            },
            metadata: { tool_name: "run_command", args: { command: "rm -rf /tmp/agws/scratch" } },
          },
        ],
      },
    }),
  ],
};

const ST_USER = { id: "st-user-1", content: "Thời tiết Hà Nội?" };
const ST_ARGS = '{"city": "Hà Nội"}';
const ST_RESULT = '{"temp": 31, "sky": "nắng"}';
const ST_REPLY = ["Hà Nội ", "31°C, ", "trời nắng."];
const stToolCall = { id: "st-call-1", type: "function", function: { name: "get_weather", arguments: ST_ARGS } };
const stUser = { id: ST_USER.id, role: "user", content: ST_USER.content };
const stIntro = { id: "st-ai-1", role: "assistant", content: "Để tôi xem." };
const stCall = { id: "st-ai-2", role: "assistant", content: "", toolCalls: [stToolCall] };
const stResult = { id: "st-result-1", role: "tool", content: ST_RESULT, toolCallId: "st-call-1" };

/**
 * AWS Strands (ag_ui_strands 1.0.0, MIT: AGR/integrations/aws-strands/python/LICENSE; the adapter of
 * CopilotKit examples/integrations/strands-python, MIT). Messages snapshots are on by default
 * (AGR/.../ag_ui_strands/config.py:265) and carry the whole conversation, the client's own messages
 * first: OwnBot must keep the user's message as it is. Hand-built:
 * - RUN_STARTED with protocolVersion (`ST:5278-5283`; "1.0", AGR/sdks/python/ag_ui/_generated/version.py:6);
 * - the seed MESSAGES_SNAPSHOT of the client's messages (`ST:5311-5333`);
 * - text: START (`ST:6362-6369`), CONTENT (:6374-6377); before a tool call the text is ended and
 *   committed to a snapshot, and the message id rotates (:7082-7113);
 * - the tool call under the new id: START (:7134-7144), ARGS (:7180-7187), END (:7300-7303), a
 *   snapshot with the call's assistant message (:7305-7330), the id rotates again (:7336);
 * - TOOL_CALL_RESULT without role (:6731-6743), a snapshot with the tool message (:6745-6766);
 * - the answer, END and the last snapshot (:7650-7676), STATE_SNAPSHOT (:7706-7709), RUN_FINISHED
 *   with a success outcome and the run's usage (:7774-7781; usage aggregated per provider and model,
 *   AGR/sdks/python/ag_ui/core/token_usage.py:179-207 — the counts are made up).
 */
const strands: RemoteFixture = {
  name: "strands",
  source: "hand-built from AGR/integrations/aws-strands/python (ag_ui_strands 1.0.0, MIT)",
  userMessage: ST_USER,
  expected: { status: "completed", reply: ST_REPLY.join("") },
  frames: [
    frame("RUN_STARTED", { threadId: "st-thread", runId: "st-run", protocolVersion: "1.0" }),
    frame("MESSAGES_SNAPSHOT", { messages: [stUser] }),
    frame("TEXT_MESSAGE_START", { messageId: "st-ai-1", role: "assistant" }),
    frame("TEXT_MESSAGE_CONTENT", { messageId: "st-ai-1", delta: "Để tôi xem." }),
    frame("TEXT_MESSAGE_END", { messageId: "st-ai-1" }),
    frame("MESSAGES_SNAPSHOT", { messages: [stUser, stIntro] }),
    frame("TOOL_CALL_START", { toolCallId: "st-call-1", toolCallName: "get_weather", parentMessageId: "st-ai-2" }),
    frame("TOOL_CALL_ARGS", { toolCallId: "st-call-1", delta: ST_ARGS }),
    frame("TOOL_CALL_END", { toolCallId: "st-call-1" }),
    frame("MESSAGES_SNAPSHOT", { messages: [stUser, stIntro, stCall] }),
    frame("TOOL_CALL_RESULT", { messageId: "st-result-1", toolCallId: "st-call-1", content: ST_RESULT }),
    frame("MESSAGES_SNAPSHOT", { messages: [stUser, stIntro, stCall, stResult] }),
    frame("TEXT_MESSAGE_START", { messageId: "st-ai-3", role: "assistant" }),
    ...each(ST_REPLY, (delta) => frame("TEXT_MESSAGE_CONTENT", { messageId: "st-ai-3", delta })),
    frame("TEXT_MESSAGE_END", { messageId: "st-ai-3" }),
    frame("MESSAGES_SNAPSHOT", {
      messages: [stUser, stIntro, stCall, stResult, { id: "st-ai-3", role: "assistant", content: ST_REPLY.join("") }],
    }),
    frame("STATE_SNAPSHOT", { snapshot: {} }),
    frame("RUN_FINISHED", {
      threadId: "st-thread",
      runId: "st-run",
      outcome: { type: "success" },
      usage: [{ provider: "openai", model: "gpt-4o-mini", inputTokens: 412, outputTokens: 57, totalTokens: 469 }],
    }),
  ],
};

/**
 * A hand-built AG-UI 1.0 stream with protocolVersion on RUN_STARTED and fields outside the
 * 0.0.59 profile. The parser accepts extra fields and ingress rebuilds the stored events without them.
 */
const agui10: RemoteFixture = {
  name: "agui-1.0",
  source: "hand-built (AG-UI 1.0 shape: AGR/sdks/typescript/packages/core/src/generated/schemas.ts)",
  userMessage: { id: "v1-user-1", content: "Chào bạn" },
  expected: { status: "completed", reply: "Xin chào!" },
  frames: [
    frame("RUN_STARTED", { threadId: "v1-thread", runId: "v1-run", protocolVersion: "1.0", capabilities: { streaming: true } }),
    frame("TEXT_MESSAGE_START", { messageId: "v1-ai-1", role: "assistant", timestamp: 1_793_000_000_000, futureField: { level: 2 } }),
    frame("TEXT_MESSAGE_CONTENT", { messageId: "v1-ai-1", delta: "Xin ", metadata: { lang: "vi" } }),
    frame("TEXT_MESSAGE_CONTENT", { messageId: "v1-ai-1", delta: "chào!", rawEvent: { provider: "x" } }),
    frame("TEXT_MESSAGE_END", { messageId: "v1-ai-1" }),
    frame("RUN_FINISHED", {
      threadId: "v1-thread",
      runId: "v1-run",
      outcome: { type: "success" },
      usage: [{ provider: "anthropic", model: "claude-opus-5-5", inputTokens: 21, outputTokens: 4, futureCounter: 7 }],
      result: { note: "dropped" },
      futureField: "ignored",
    }),
  ],
};

const LG_SOURCE = "hand-built from AGR/integrations/langgraph/python (ag-ui-langgraph, MIT: AGR/integrations/langgraph/python/LICENSE)";
const taskCall = (toolCallId: string, parentMessageId: string, goal: string) => [
  frame("TOOL_CALL_START", { toolCallId, toolCallName: "task", parentMessageId }),
  frame("TOOL_CALL_ARGS", { toolCallId, delta: JSON.stringify({ subagent_type: "researcher", description: goal }) }),
  frame("TOOL_CALL_END", { toolCallId }),
];

/**
 * Shaped like streams recorded on 2026-10-25 from apps/agent-langgraph (ag-ui-langgraph 0.0.47,
 * langgraph 1.2.14, deepagents 0.7.23, emit_raw_events=False; LLM gemini-2.5-flash over its
 * OpenAI-compatible API), ids and text replaced, snapshots cut to their keys. `#n` is the index of
 * the event in the recorded stream named in the fixture's comment.
 */
const LG_RECORDED = "shaped like a recorded stream of apps/agent-langgraph (ag-ui-langgraph 0.0.47, MIT)";
const LG_SUB = "tools:lgs-sub-1";

/**
 * LangGraph + deepagents with subagent_visibility="attributed" (recording "subagent"): the
 * parent's `task` call is first announced only in a MESSAGES_SNAPSHOT, the subagent runs
 * (SUBAGENT_STARTED naming the call; its own tool call opening a message that has no text, then
 * its text), SUBAGENT_FINISHED carries its result, and only then is the `task` call streamed,
 * with its result under the call's id. Each streamed text holds only its first piece; the final
 * snapshot has the parent's whole answer, and lists the `task` result again under another id.
 */
const langgraphSubagent: RemoteFixture = {
  name: "langgraph-subagent",
  source: LG_RECORDED,
  userMessage: { id: "lgs-user-1", content: "Tìm giá vé Hà Nội – Huế" },
  expected: { status: "completed", reply: "Vé rẻ nhất 1,2 triệu." },
  frames: [
    frame("RUN_STARTED", { threadId: "lgs-thread", runId: "lgs-run" }), // #0
    frame("STEP_STARTED", { stepName: "model" }), // #3
    frame("STEP_FINISHED", { stepName: "model" }), // #4
    frame("STEP_STARTED", { stepName: "tools" }), // #5
    frame("STATE_SNAPSHOT", { snapshot: { files: {} } }), // #6
    frame("MESSAGES_SNAPSHOT", {
      // #7
      messages: [
        { id: "lgs-user-1", role: "user", content: "Tìm giá vé Hà Nội – Huế" },
        { id: "lgs-ai-1", role: "assistant", content: "", toolCalls: [{ id: "lgs-task-1", type: "function", function: { name: "task", arguments: '{"subagent_type": "researcher", "description": "giá vé"}' } }] },
      ],
    }),
    frame("SUBAGENT_STARTED", { subagentRunId: LG_SUB, name: "researcher", description: "giá vé", parentToolCallId: "lgs-task-1" }), // #8
    frame("STEP_STARTED", { subagentRunId: LG_SUB, stepName: "tools" }), // #13
    frame("TOOL_CALL_START", { subagentRunId: LG_SUB, toolCallId: "lgs-sub-call-1", toolCallName: "search", parentMessageId: "lgs-sub-ai-1" }), // #14
    frame("TOOL_CALL_ARGS", { subagentRunId: LG_SUB, toolCallId: "lgs-sub-call-1", delta: '{"q": "vé HAN-HUI"}' }), // #15
    frame("TOOL_CALL_END", { subagentRunId: LG_SUB, toolCallId: "lgs-sub-call-1" }), // #16
    frame("TOOL_CALL_RESULT", { subagentRunId: LG_SUB, messageId: "lgs-sub-call-1", toolCallId: "lgs-sub-call-1", content: "[1200000, 1500000]", role: "tool" }), // #17
    frame("STEP_FINISHED", { subagentRunId: LG_SUB, stepName: "tools" }), // #18
    frame("TEXT_MESSAGE_START", { subagentRunId: LG_SUB, messageId: "lgs-sub-ai-2", role: "assistant" }), // #20
    frame("TEXT_MESSAGE_CONTENT", { subagentRunId: LG_SUB, messageId: "lgs-sub-ai-2", delta: "Rẻ nhất" }), // #21
    frame("TEXT_MESSAGE_END", { subagentRunId: LG_SUB, messageId: "lgs-sub-ai-2" }), // #22
    frame("SUBAGENT_FINISHED", { subagentRunId: LG_SUB, result: "Rẻ nhất 1.200.000đ" }), // #24
    ...taskCall("lgs-task-1", "lgs-ai-1", "giá vé"), // #25-27
    frame("TOOL_CALL_RESULT", { messageId: "lgs-task-1", toolCallId: "lgs-task-1", content: "Rẻ nhất 1.200.000đ", role: "tool" }), // #28
    frame("STEP_FINISHED", { stepName: "tools" }), // #29
    frame("TEXT_MESSAGE_START", { messageId: "lgs-ai-2", role: "assistant" }), // #31
    frame("TEXT_MESSAGE_CONTENT", { messageId: "lgs-ai-2", delta: "Vé rẻ nhất " }), // #32
    frame("TEXT_MESSAGE_END", { messageId: "lgs-ai-2" }), // #33
    frame("STATE_SNAPSHOT", { snapshot: { files: {} } }), // #35
    frame("MESSAGES_SNAPSHOT", {
      // #36: the subagent's messages come last, with subagentRunId.
      messages: [
        { id: "lgs-user-1", role: "user", content: "Tìm giá vé Hà Nội – Huế" },
        { id: "lgs-ai-1", role: "assistant", content: "", toolCalls: [{ id: "lgs-task-1", type: "function", function: { name: "task", arguments: '{"subagent_type": "researcher", "description": "giá vé"}' } }] },
        { id: "lgs-task-result-snap", role: "tool", content: "Rẻ nhất 1.200.000đ", toolCallId: "lgs-task-1" },
        { id: "lgs-ai-2", role: "assistant", content: "Vé rẻ nhất 1,2 triệu." },
        { subagentRunId: LG_SUB, id: "lgs-sub-ai-1", role: "assistant", toolCalls: [{ id: "lgs-sub-call-1", type: "function", function: { name: "search", arguments: '{"q": "vé HAN-HUI"}' } }] },
        { subagentRunId: LG_SUB, id: "lgs-sub-call-1", role: "tool", content: "[1200000, 1500000]", toolCallId: "lgs-sub-call-1" },
        { subagentRunId: LG_SUB, id: "lgs-sub-ai-2", role: "assistant", content: "Rẻ nhất" },
      ],
    }),
    frame("RUN_FINISHED", { threadId: "lgs-thread", runId: "lgs-run" }), // #37
  ],
};

const LGH_SCHEMA = { type: "object", properties: { approved: { type: "boolean" }, reason: { type: "string" } }, required: ["approved"] };
const LGH_CALL = { id: "lgh-call-1", type: "function", function: { name: "delete_note", arguments: '{"title": "đi chợ"}' } };

/**
 * LangGraph + deepagents, a tool that asks first (recordings "asked" and "answered"; the sample
 * agent's delete_note raises interrupt() with reason tool_call, its call id and an approval
 * schema; emit_interrupt_outcome=True). Two runs on one thread:
 * - asking: the call is never streamed, only listed in a MESSAGES_SNAPSHOT; the legacy CUSTOM
 *   on_interrupt (the sample agent now turns it off), then RUN_FINISHED with the interrupt;
 * - answered (RunAgentInput.resume[]): the same call is streamed again (no parentMessageId), then
 *   its result under the call's id, the answer, and a snapshot listing the result again under
 *   another id.
 */
export const LANGGRAPH_HITL = {
  name: "langgraph-hitl",
  source: LG_RECORDED,
  userMessage: { id: "lgh-user-1", content: "Xoá ghi chú “đi chợ”" },
  toolCallId: "lgh-call-1",
  asking: [
    frame("RUN_STARTED", { threadId: "lgh-thread", runId: "lgh-run-1" }), // asked #0
    frame("STEP_STARTED", { stepName: "model" }), // asked #3
    frame("STEP_FINISHED", { stepName: "model" }), // asked #4
    frame("STEP_STARTED", { stepName: "tools" }), // asked #5
    frame("STATE_SNAPSHOT", { snapshot: { files: {} } }), // asked #6
    frame("MESSAGES_SNAPSHOT", {
      // asked #7
      messages: [
        { id: "lgh-user-1", role: "user", content: "Xoá ghi chú “đi chợ”" },
        { id: "lgh-ai-1", role: "assistant", content: "", toolCalls: [LGH_CALL] },
      ],
    }),
    frame("STEP_FINISHED", { stepName: "tools" }), // asked #8
    frame("CUSTOM", { name: "on_interrupt", value: JSON.stringify({ reason: "tool_call", toolCallId: "lgh-call-1" }) }), // asked #9
    frame("RUN_FINISHED", {
      // asked #10
      threadId: "lgh-thread",
      runId: "lgh-run-1",
      outcome: {
        type: "interrupt",
        interrupts: [
          {
            id: "lgh-agent-interrupt-1",
            reason: "tool_call",
            message: "Delete the note 'đi chợ'?",
            toolCallId: "lgh-call-1",
            responseSchema: LGH_SCHEMA,
            metadata: { langgraph: { ns: null, resumable: null, when: null } },
          },
        ],
      },
      usage: [{ provider: "openai", model: "gemini-2.5-flash", inputTokens: 2491, outputTokens: 16, totalTokens: 2568 }],
    }),
  ],
  answered: [
    frame("RUN_STARTED", { threadId: "lgh-thread", runId: "lgh-run-2" }), // answered #0
    frame("STEP_STARTED", { stepName: "tools" }), // answered #1
    frame("TOOL_CALL_START", { toolCallId: "lgh-call-1", toolCallName: "delete_note" }), // answered #2
    frame("TOOL_CALL_ARGS", { toolCallId: "lgh-call-1", delta: '{"title": "đi chợ"}' }), // answered #3
    frame("TOOL_CALL_END", { toolCallId: "lgh-call-1" }), // answered #4
    frame("TOOL_CALL_RESULT", { messageId: "lgh-call-1", toolCallId: "lgh-call-1", content: "Deleted the note 'đi chợ'.", role: "tool" }), // answered #5
    frame("STATE_SNAPSHOT", { snapshot: { tools: [] } }), // answered #6
    frame("STEP_FINISHED", { stepName: "tools" }), // answered #7
    frame("TEXT_MESSAGE_START", { messageId: "lgh-ai-2", role: "assistant" }), // answered #9
    frame("TEXT_MESSAGE_CONTENT", { messageId: "lgh-ai-2", delta: "Đã" }), // answered #10
    frame("TEXT_MESSAGE_END", { messageId: "lgh-ai-2" }), // answered #11
    frame("MESSAGES_SNAPSHOT", {
      // answered #14
      messages: [
        { id: "lgh-user-1", role: "user", content: "Xoá ghi chú “đi chợ”" },
        { id: "lgh-ai-1", role: "assistant", content: "", toolCalls: [LGH_CALL] },
        { id: "lgh-result-snap", role: "tool", content: "Deleted the note 'đi chợ'.", toolCallId: "lgh-call-1" },
        { id: "lgh-ai-2", role: "assistant", content: "Đã xoá ghi chú “đi chợ”." },
      ],
    }),
    frame("RUN_FINISHED", { threadId: "lgh-thread", runId: "lgh-run-2" }), // answered #15
  ],
} as const;

/**
 * Two subagents from one message's `task` calls interleave text token by token. The LangGraph
 * adapter keeps the lanes separate by subagentRunId (LG:1469-1551). This stream is hand-built.
 */
const parallelSubagents: RemoteFixture = {
  name: "parallel-subagents",
  source: LG_SOURCE,
  userMessage: { id: "par-user-1", content: "So sánh hai hãng" },
  expected: { status: "completed", reply: "Hãng A rẻ hơn." },
  frames: [
    frame("RUN_STARTED", { threadId: "par-thread", runId: "par-run" }),
    ...taskCall("par-task-a", "par-ai-1", "hãng A"),
    ...taskCall("par-task-b", "par-ai-1", "hãng B"),
    frame("SUBAGENT_STARTED", { subagentRunId: "par-sub-a", name: "researcher", parentToolCallId: "par-task-a" }),
    frame("SUBAGENT_STARTED", { subagentRunId: "par-sub-b", name: "researcher", parentToolCallId: "par-task-b" }),
    frame("TEXT_MESSAGE_START", { messageId: "par-sub-a-ai", role: "assistant", subagentRunId: "par-sub-a" }),
    frame("TEXT_MESSAGE_START", { messageId: "par-sub-b-ai", role: "assistant", subagentRunId: "par-sub-b" }),
    ...["A1 ", "A2 ", "A3"].flatMap((delta, index) => [
      frame("TEXT_MESSAGE_CONTENT", { messageId: "par-sub-a-ai", delta, subagentRunId: "par-sub-a" }),
      frame("TEXT_MESSAGE_CONTENT", { messageId: "par-sub-b-ai", delta: ["B1 ", "B2 ", "B3"][index]!, subagentRunId: "par-sub-b" }),
    ]),
    frame("TEXT_MESSAGE_END", { messageId: "par-sub-a-ai", subagentRunId: "par-sub-a" }),
    frame("TEXT_MESSAGE_END", { messageId: "par-sub-b-ai", subagentRunId: "par-sub-b" }),
    frame("SUBAGENT_FINISHED", { subagentRunId: "par-sub-a" }),
    frame("SUBAGENT_ERROR", { subagentRunId: "par-sub-b", message: "rate limited" }),
    frame("TOOL_CALL_RESULT", { messageId: "par-result-a", toolCallId: "par-task-a", content: "A: 1.200.000đ" }),
    frame("TOOL_CALL_RESULT", { messageId: "par-result-b", toolCallId: "par-task-b", content: "B: lỗi" }),
    frame("TEXT_MESSAGE_START", { messageId: "par-ai-2", role: "assistant" }),
    frame("TEXT_MESSAGE_CONTENT", { messageId: "par-ai-2", delta: "Hãng A rẻ hơn." }),
    frame("TEXT_MESSAGE_END", { messageId: "par-ai-2" }),
    frame("RUN_FINISHED", { threadId: "par-thread", runId: "par-run" }),
  ],
};

/** One run of a recording: the RunAgentInput posted, the frames the agent answered with, and what it asked its LLM. */
export interface RecordedRun {
  name: string;
  request: { threadId: string; runId: string; messages: Array<Record<string, unknown>>; resume?: unknown[] } & Record<string, unknown>;
  status: number;
  frames: ReadonlyArray<Record<string, unknown> & { type: string }>;
  llmRequests: ReadonlyArray<{ messages: Array<{ role: string; content?: unknown }> } & Record<string, unknown>>;
}

/**
 * The sample agent of apps/agent-pydantic-ai (Pydantic AI's own AG-UI adapter), recorded verbatim by
 * record-pydantic-ai.ts with its LLM on the model emulator; kept as a protocol regression after removing the sample app.
 * Runs: "plain"; "ask" then "approve" (resume approved: the call's result arrives with no
 * TOOL_CALL_START); "ask-rejected" then "reject" (the reason becomes the result, followed by a
 * REASONING_ENCRYPTED_VALUE); "client-system" (a system message in the input, which the agent strips).
 * A call with no text before it opens and closes an empty assistant message as its parent; the
 * interrupt id is "int-" + the call id and its schema offers an optional editedArgs.
 */
export const PYDANTIC_AI = JSON.parse(readFileSync(new URL("./recorded/pydantic-ai.json", import.meta.url), "utf8")) as {
  source: string;
  recordedAt: string;
  runs: readonly RecordedRun[];
};

/** The hardened OwnBot wrapper around ag-ui-antigravity, recorded from localharness itself. */
export const ANTIGRAVITY_RECORDED = JSON.parse(readFileSync(new URL("./recorded/antigravity.json", import.meta.url), "utf8")) as {
  source: string;
  recordedAt: string;
  runs: readonly RecordedRun[];
};

export const recordedAntigravityRun = (name: string): RecordedRun => {
  const run = ANTIGRAVITY_RECORDED.runs.find((entry) => entry.name === name);
  if (!run) throw new Error(`no recorded Antigravity run ${name}`);
  return run;
};

export const recordedRun = (name: string): RecordedRun => {
  const run = PYDANTIC_AI.runs.find((entry) => entry.name === name);
  if (!run) throw new Error(`no recorded run ${name}`);
  return run;
};

const pydanticAiPlain: RemoteFixture = (() => {
  const run = recordedRun("plain");
  const user = run.request.messages[0] as { id: string; content: string };
  const reply = run.frames.filter((entry) => entry.type === "TEXT_MESSAGE_CONTENT").map((entry) => entry.delta as string).join("");
  return {
    name: "pydantic-ai",
    source: PYDANTIC_AI.source,
    userMessage: { id: user.id, content: user.content },
    expected: { status: "completed", reply },
    frames: run.frames,
  };
})();

const antigravityWrapperPlain: RemoteFixture = (() => {
  const run = recordedAntigravityRun("plain");
  const user = run.request.messages[0] as { id: string; content: string };
  const reply = run.frames.filter((entry) => entry.type === "TEXT_MESSAGE_CONTENT").map((entry) => entry.delta as string).join("");
  return {
    name: "antigravity-wrapper",
    source: ANTIGRAVITY_RECORDED.source,
    userMessage: { id: user.id, content: user.content },
    expected: { status: "completed", reply },
    frames: run.frames,
  };
})();

export const REMOTE_FIXTURES: readonly RemoteFixture[] = [
  antigravity,
  antigravityApproval,
  strands,
  agui10,
  langgraphSubagent,
  parallelSubagents,
  pydanticAiPlain,
  antigravityWrapperPlain,
];
