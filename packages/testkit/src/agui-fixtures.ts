import type { BaseEvent } from "@ag-ui/core";

/**
 * Hand-built first-turn streams from five AG-UI integrations. INT/ refers to integrations/ in
 * AG-UI (https://github.com/ag-ui-protocol/ag-ui), and the frame comments identify their producers.
 * Fixed IDs let the tests replay each stream into any thread.
 *
 * `frames` is what the integration sends. Integrations that send *_CHUNK frames (crew-ai, mastra)
 * are expanded by one transformChunks instance per run, as in remote ingress. OwnBot stores
 * and replays the expanded frames.
 */
export interface AgUiFixture {
  name: string;
  /** The user message the run was posted with (RUN_STARTED.input of the stored row). */
  userMessage: { id: string; content: string };
  frames: BaseEvent[];
  /** The stream has *_CHUNK frames: expand them with transformChunks first. */
  chunked: boolean;
  /**
   * compactEvents(stored) equals compactEvents(sent). False when the stream has deltas
   * compactEvents does not merge (reasoning: OwnBot coalesces them, compactEvents keeps each).
   */
  compactable: boolean;
}

const frame = (type: string, fields: Record<string, unknown> = {}): BaseEvent => ({ type, ...fields }) as BaseEvent;

/** One delta frame per piece, as an integration streams one LLM chunk at a time. */
const each = (pieces: readonly string[], make: (delta: string) => BaseEvent): BaseEvent[] => pieces.map(make);

const ARGS = ['{"ci', 'ty":', ' "Hà ', 'Nội"}'];
const RESULT = '{"temp":31,"sky":"nắng 🌤"}';
const REPLY = ["Hôm ", "nay ", "Hà Nội ", "31°C, ", "trời ", "nắng ", "🌤"];
const JOINED_REPLY = REPLY.join("");

const toolCall = (id: string) => ({ id, type: "function", function: { name: "get_weather", arguments: ARGS.join("") } });

/**
 * LangGraph TS (INT/langgraph/typescript/src/agent.ts): a tool call then a text reply.
 * emitRawEvents defaults to true (:255), so STATE_SNAPSHOT and TOOL_CALL_RESULT carry rawEvent
 * and RAW frames are sent (:350-366). The final STATE_SNAPSHOT + MESSAGES_SNAPSHOT list the
 * checkpoint's messages (:1450-1460, langchainMessagesToAgui). Real TOOL_CALL_RESULT.messageId is
 * a randomUUID (:1882) while the snapshot carries the LangChain ToolMessage id. The fixture uses
 * one ID so the result and the snapshot refer to the same projected message.
 */
const langgraph: AgUiFixture = {
  name: "langgraph",
  userMessage: { id: "lg-user-1", content: "Thời tiết Hà Nội?" },
  chunked: false,
  compactable: true,
  frames: [
    frame("RUN_STARTED", { threadId: "lg-thread", runId: "lg-run" }),
    // :1342-1349 — node change, no message in progress.
    frame("STATE_SNAPSHOT", { snapshot: { city: null }, rawEvent: { event: "values", step: 1 } }),
    // :1352-1356 — the raw LangGraph stream event.
    frame("RAW", { event: { event: "on_chat_model_start", name: "model" } }),
    // :2031-2036 — a named tool call chunk opens the call under the chunk's message id.
    frame("TOOL_CALL_START", { toolCallId: "call-lg-1", toolCallName: "get_weather", parentMessageId: "lg-ai-1" }),
    // :2044-2048 — one TOOL_CALL_ARGS per args chunk.
    ...each(ARGS, (delta) => frame("TOOL_CALL_ARGS", { toolCallId: "call-lg-1", delta })),
    // :2054-2058 — finish closes the call.
    frame("TOOL_CALL_END", { toolCallId: "call-lg-1" }),
    // :1875-1885
    frame("TOOL_CALL_RESULT", {
      toolCallId: "call-lg-1",
      content: RESULT,
      messageId: "lg-tool-1",
      rawEvent: { event: "on_tool_end" },
      role: "tool",
    }),
    frame("STATE_SNAPSHOT", { snapshot: { city: "Hà Nội" }, rawEvent: { event: "values", step: 2 } }),
    // :2075-2083, :2088-2093 — text opens a message, one CONTENT per chunk.
    frame("TEXT_MESSAGE_START", { role: "assistant", messageId: "lg-ai-2" }),
    ...each(REPLY, (delta) => frame("TEXT_MESSAGE_CONTENT", { messageId: "lg-ai-2", delta })),
    // :2059-2063
    frame("TEXT_MESSAGE_END", { messageId: "lg-ai-2" }),
    // :1450-1460
    frame("STATE_SNAPSHOT", { snapshot: { city: "Hà Nội" } }),
    frame("MESSAGES_SNAPSHOT", {
      messages: [
        { id: "lg-user-1", role: "user", content: "Thời tiết Hà Nội?" },
        { id: "lg-ai-1", role: "assistant", content: "", toolCalls: [toolCall("call-lg-1")] },
        { id: "lg-tool-1", role: "tool", content: RESULT, toolCallId: "call-lg-1" },
        { id: "lg-ai-2", role: "assistant", content: JOINED_REPLY },
      ],
    }),
    frame("RUN_FINISHED", { threadId: "lg-thread", runId: "lg-run" }),
  ],
};

/**
 * ADK middleware (INT/adk-middleware/python/src/ag_ui_adk/): a client-side (long-running) tool
 * call without a parent message, a state delta of "add" operations, then partial text.
 */
const adk: AgUiFixture = {
  name: "adk-middleware",
  userMessage: { id: "adk-user-1", content: "Thời tiết Hà Nội?" },
  chunked: false,
  compactable: true,
  frames: [
    // adk_agent.py:2945-2950
    frame("RUN_STARTED", { threadId: "adk-thread", runId: "adk-run" }),
    // event_translator.py:1005-1023 — parent_message_id None, args in one delta.
    frame("TOOL_CALL_START", { toolCallId: "adk-fc-1", toolCallName: "get_weather", parentMessageId: null }),
    frame("TOOL_CALL_ARGS", { toolCallId: "adk-fc-1", delta: ARGS.join("") }),
    frame("TOOL_CALL_END", { toolCallId: "adk-fc-1" }),
    // event_translator.py:1382-1387 — message_id is a fresh uuid.
    frame("TOOL_CALL_RESULT", { messageId: "adk-tool-1", toolCallId: "adk-fc-1", content: RESULT }),
    // event_translator.py:1410-1420 — one "add" per changed state key.
    frame("STATE_DELTA", { delta: [{ op: "add", path: "/city", value: "Hà Nội" }] }),
    frame("STATE_DELTA", {
      delta: [
        { op: "add", path: "/temp", value: 31 },
        { op: "add", path: "/sky", value: "nắng" },
      ],
    }),
    // event_translator.py:785-794, :805-816 — partial text streams under one uuid.
    frame("TEXT_MESSAGE_START", { messageId: "adk-ai-1", role: "assistant" }),
    ...each(REPLY, (delta) => frame("TEXT_MESSAGE_CONTENT", { messageId: "adk-ai-1", delta })),
    // event_translator.py:820
    frame("TEXT_MESSAGE_END", { messageId: "adk-ai-1" }),
    frame("STATE_DELTA", { delta: [{ op: "add", path: "/answered", value: true }] }),
    // adk_agent.py:3046-3050
    frame("RUN_FINISHED", { threadId: "adk-thread", runId: "adk-run" }),
  ],
};

/**
 * CrewAI (INT/crew-ai/python/ag_ui_crewai/): chunks only. Text is TEXT_MESSAGE_CHUNK with the
 * message id on every chunk (sdk.py:558-566); a tool call is TOOL_CALL_CHUNK, the first naming
 * id, name and parent, the next carrying args (sdk.py:659-668).
 */
const crewAi: AgUiFixture = {
  name: "crew-ai",
  userMessage: { id: "crew-user-1", content: "Thời tiết Hà Nội?" },
  chunked: true,
  compactable: true,
  frames: [
    // _frames.py:656
    frame("RUN_STARTED", { threadId: "crew-thread", runId: "crew-run" }),
    // sdk.py:323-329
    frame("STATE_SNAPSHOT", { snapshot: { city: "Hà Nội" } }),
    ...each(["Để ", "tôi ", "xem…"], (delta) =>
      frame("TEXT_MESSAGE_CHUNK", { messageId: "crew-ai-1", role: "assistant", delta }),
    ),
    frame("TOOL_CALL_CHUNK", {
      toolCallId: "crew-call-1",
      toolCallName: "get_weather",
      parentMessageId: "crew-ai-1",
      delta: ARGS[0],
    }),
    ...each(ARGS.slice(1), (delta) =>
      frame("TOOL_CALL_CHUNK", { toolCallId: "crew-call-1", toolCallName: "get_weather", parentMessageId: "crew-ai-1", delta }),
    ),
    // _frames.py:812
    frame("TOOL_CALL_RESULT", { messageId: "crew-tool-1", toolCallId: "crew-call-1", content: RESULT, role: "tool" }),
    // sdk.py:965-975
    ...each(REPLY, (delta) => frame("TEXT_MESSAGE_CHUNK", { messageId: "crew-ai-2", role: "assistant", delta })),
    // _frames.py:742
    frame("RUN_FINISHED", { threadId: "crew-thread", runId: "crew-run" }),
  ],
};

/**
 * Mastra (INT/mastra/typescript/src/mastra.ts): reasoning, text chunks with the message id on
 * every chunk, a tool call into that message, the reply in a continuation message, an activity
 * and state frames.
 */
const mastra: AgUiFixture = {
  name: "mastra",
  userMessage: { id: "mastra-user-1", content: "Thời tiết Hà Nội?" },
  chunked: true,
  compactable: false,
  frames: [
    // :955-959
    frame("RUN_STARTED", { threadId: "mastra-thread", runId: "mastra-run" }),
    // :1826-1834 (openReasoning), :1846-1850, :1809-1816 (closeReasoning)
    frame("REASONING_START", { messageId: "mastra-r-1" }),
    frame("REASONING_MESSAGE_START", { messageId: "mastra-r-1", role: "reasoning" }),
    ...each(["Cần ", "gọi ", "công cụ ", "thời tiết"], (delta) =>
      frame("REASONING_MESSAGE_CONTENT", { messageId: "mastra-r-1", delta }),
    ),
    frame("REASONING_MESSAGE_END", { messageId: "mastra-r-1" }),
    frame("REASONING_END", { messageId: "mastra-r-1" }),
    // :1866-1874
    ...each(["Để ", "tôi ", "xem…"], (delta) =>
      frame("TEXT_MESSAGE_CHUNK", { role: "assistant", messageId: "mastra-ai-1", delta }),
    ),
    // :1888-1911 — the call goes into the current message.
    frame("TOOL_CALL_START", { parentMessageId: "mastra-ai-1", toolCallId: "mastra-call-1", toolCallName: "get_weather" }),
    ...each(ARGS, (delta) => frame("TOOL_CALL_ARGS", { toolCallId: "mastra-call-1", delta })),
    frame("TOOL_CALL_END", { toolCallId: "mastra-call-1" }),
    // :1916-1923
    frame("TOOL_CALL_RESULT", { toolCallId: "mastra-call-1", content: RESULT, messageId: "mastra-tool-1", role: "tool" }),
    // :1966-1982
    frame("ACTIVITY_SNAPSHOT", { messageId: "mastra-act-1", activityType: "plan", content: { steps: ["tra cứu"] } }),
    frame("ACTIVITY_DELTA", {
      messageId: "mastra-act-1",
      activityType: "plan",
      patch: [{ op: "add", path: "/steps/-", value: "trả lời" }],
    }),
    // :1984-1996
    frame("STATE_SNAPSHOT", { snapshot: { city: "Hà Nội" } }),
    frame("STATE_DELTA", { delta: [{ op: "replace", path: "/city", value: "Hà Nội 🇻🇳" }] }),
    // :1866-1874 — text after a tool call streams under a continuation id.
    ...each(REPLY, (delta) => frame("TEXT_MESSAGE_CHUNK", { role: "assistant", messageId: "mastra-ai-2", delta })),
    // :985
    frame("RUN_FINISHED", { threadId: "mastra-thread", runId: "mastra-run" }),
  ],
};

/**
 * Claude Agent SDK TS (INT/claude-agent-sdk/typescript/src/adapter.ts): thinking, text, a tool
 * call into the text's message, its result, a reply, then MESSAGES_SNAPSHOT = the client's input
 * messages + the run's messages (:970-984). START/CONTENT/TOOL_CALL_START/RESULT carry the
 * adapter's own threadId/runId (:500-517).
 */
const claudeAgentSdk: AgUiFixture = {
  name: "claude-agent-sdk",
  userMessage: { id: "claude-user-1", content: "Thời tiết Hà Nội?" },
  chunked: false,
  compactable: false,
  frames: [
    // :188-193
    frame("RUN_STARTED", { threadId: "claude-thread", runId: "claude-run" }),
    // :553-561, :519-527, :584-591
    frame("REASONING_START", { messageId: "claude-r-1" }),
    frame("REASONING_MESSAGE_START", { messageId: "claude-r-1", role: "reasoning" }),
    ...each(["Người dùng ", "hỏi ", "thời tiết"], (delta) =>
      frame("REASONING_MESSAGE_CONTENT", { messageId: "claude-r-1", delta }),
    ),
    frame("REASONING_MESSAGE_END", { messageId: "claude-r-1" }),
    frame("REASONING_END", { messageId: "claude-r-1" }),
    // :498-517
    frame("TEXT_MESSAGE_START", { threadId: "claude-thread", runId: "claude-run", messageId: "claude-ai-1", role: "assistant" }),
    ...each(["Để ", "tôi ", "xem…"], (delta) =>
      frame("TEXT_MESSAGE_CONTENT", { threadId: "claude-thread", runId: "claude-run", messageId: "claude-ai-1", delta }),
    ),
    // :571-578 — parentMessageId is the current (text) message.
    frame("TOOL_CALL_START", {
      threadId: "claude-thread",
      runId: "claude-run",
      toolCallId: "toolu_01",
      toolCallName: "get_weather",
      parentMessageId: "claude-ai-1",
    }),
    // :537-541
    ...each(ARGS, (delta) => frame("TOOL_CALL_ARGS", { toolCallId: "toolu_01", delta })),
    // :714-718, :730-733
    frame("TOOL_CALL_END", { toolCallId: "toolu_01" }),
    frame("TEXT_MESSAGE_END", { messageId: "claude-ai-1" }),
    // :820-828
    frame("TOOL_CALL_RESULT", {
      threadId: "claude-thread",
      runId: "claude-run",
      messageId: "claude-tool-1",
      toolCallId: "toolu_01",
      content: RESULT,
      role: "tool",
    }),
    frame("TEXT_MESSAGE_START", { threadId: "claude-thread", runId: "claude-run", messageId: "claude-ai-2", role: "assistant" }),
    ...each(REPLY, (delta) =>
      frame("TEXT_MESSAGE_CONTENT", { threadId: "claude-thread", runId: "claude-run", messageId: "claude-ai-2", delta }),
    ),
    // :951-954
    frame("TEXT_MESSAGE_END", { messageId: "claude-ai-2" }),
    // :970-984
    frame("MESSAGES_SNAPSHOT", {
      messages: [
        { id: "claude-user-1", role: "user", content: "Thời tiết Hà Nội?" },
        { id: "claude-ai-1", role: "assistant", content: "Để tôi xem…", toolCalls: [toolCall("toolu_01")] },
        { id: "claude-tool-1", role: "tool", content: RESULT, toolCallId: "toolu_01" },
        { id: "claude-ai-2", role: "assistant", content: JOINED_REPLY },
      ],
    }),
    // :243-247
    frame("RUN_FINISHED", { threadId: "claude-thread", runId: "claude-run" }),
  ],
};

export const AG_UI_FIXTURES: readonly AgUiFixture[] = [langgraph, adk, crewAi, mastra, claudeAgentSdk];
