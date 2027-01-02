import {
  HttpAgent, runHttpRequest, transformHttpEventStream,
  type AgentSubscriber, type RunAgentInput, type RunAgentParameters,
} from "@ag-ui/client";
import { agentRunPath, clearProviderRetry, clearRunCompletion, noteProviderRetryFrame, noteRunCompletionFrame, releaseRunCompletion, noteReasoningFrame, noteToolResult, omitChatAttachmentMetadata, threadReplayPath } from "@ownbot/client-core";
import { A2UI_ACTIVITY, A2UI_DISPLAY_ACTIVITY, A2UI_PREVIEW_ACTIVITY, ChatArtifactIdsSchema, type ThreadHistoryActiveRun, type ThreadRecord } from "@ownbot/contracts";
import type { HostRequest } from "../api/host";
import type { SseFrame } from "../api/sse";
import { ATTACHMENTS_ACTIVITY } from "../content/surface-events";
import { sendText } from "./pending-send";
import { frameRunResponse, type ScheduleFrame } from "./run-stream";
import type { RunTransport } from "./run-transport";

export class ThreadAgent extends HttpAgent {
  replay: ThreadHistoryActiveRun | null = null;
  /** The stored start of the replayed run, drawn before the host sends the rest. Used once. */
  replayFrames: readonly SseFrame[] | undefined;
  completed = false;
  /** The run id of the next send: a send resent after its request was cut off keeps its id. Used once. */
  resendRunId: string | undefined;
  /** Told when a text send got no answer from the host, and when a send got one. */
  sends: { cutOff(runId: string, text: string): void; answered(runId: string): void } | undefined;
  private submittingRunId: string | undefined;
  private submittingArtifactMessageId: string | undefined;

  constructor(
    private readonly thread: Pick<ThreadRecord, "id" | "botId">,
    private readonly request: HostRequest,
    private readonly createRunId: () => string,
    private readonly onAdmitted: (runId: string) => void,
    private readonly schedule?: ScheduleFrame,
    private readonly onSubmitArtifacts?: (messageId: string, artifactIds: string[]) => void,
    private readonly onAdmitArtifacts?: (messageId: string) => void,
    private readonly onMissingArtifacts?: (messageId: string) => void,
    private readonly transport?: RunTransport,
  ) {
    super({ agentId: thread.id, threadId: thread.id, url: agentRunPath(thread.botId), fetch: request, debug: false });
    this.fetch = async (path, init) => {
      const signal = this.abortController.signal;
      const history = this.messages;
      const runId = this.submittingRunId;
      const messageId = this.submittingArtifactMessageId;
      const scope = this.transport?.current();
      let response: Response;
      try {
        response = await request(path, init);
      } catch (error) {
        // The host may have taken the run. Sends with files are not resent; their drafts handle them.
        const text = runId && !messageId && !signal.aborted ? sendText(history) : undefined;
        if (runId && text) this.sends?.cutOff(runId, text);
        throw error;
      }
      if (runId) this.sends?.answered(runId);
      if (runId && response.ok && !signal.aborted) {
        if (messageId) this.onAdmitArtifacts?.(messageId);
        this.onAdmitted(runId);
      }
      if (messageId && response.status === 404 && !signal.aborted) this.onMissingArtifacts?.(messageId);
      return this.frameResponse(response, signal, history, runId, scope, 0);
    };
  }

  override runAgent(parameters?: RunAgentParameters, subscriber?: AgentSubscriber) {
    clearRunCompletion(this.thread.id);
    this.completed = false;
    this.submittingArtifactMessageId = undefined;
    const runId = this.resendRunId ?? this.createRunId();
    this.resendRunId = undefined;
    this.submittingRunId = runId;
    return super.runAgent({ ...parameters, runId }, subscriber);
  }

  override connectAgent(parameters?: RunAgentParameters, subscriber?: AgentSubscriber) {
    if (!this.replay) throw new Error("OwnBot did not report an active run.");
    this.abortController = new AbortController();
    clearRunCompletion(this.thread.id);
    this.completed = false;
    return super.connectAgent({ ...parameters, runId: this.replay.runId }, subscriber);
  }

  protected override connect(input: RunAgentInput) {
    const signal = this.abortController.signal;
    const run = this.replay;
    const stored = this.replayFrames;
    this.replayFrames = undefined;
    const scope = this.transport?.current();
    return transformHttpEventStream(runHttpRequest(async () => {
      if (!run) throw new Error("OwnBot did not report an active run.");
      const last = stored?.at(-1)?.seq;
      if (stored && last !== undefined && this.transport && scope) {
        // The stored frames draw the reply at once. The host sends only what came after them.
        this.onAdmitted(run.runId);
        const opened = new Response(null, { status: 200, headers: { "content-type": "text/event-stream" } });
        return this.frameResponse(opened, signal, input.messages, run.runId, scope, last, stored);
      }
      // History omits the active run's output. Starting at its first seq rebuilds it once.
      const path = threadReplayPath(this.thread.id, run.startSeq, run.runId);
      const response = await this.request(path, { signal, headers: { Accept: "text/event-stream" } });
      if (response.ok && !signal.aborted) this.onAdmitted(run.runId);
      return this.frameResponse(response, signal, input.messages, run.runId, scope, run.startSeq - 1);
    }), false);
  }

  override detachActiveRun(): Promise<void> {
    this.abortController.abort();
    return super.detachActiveRun();
  }

  protected override requestInit(input: RunAgentInput): RequestInit {
    const messages = input.messages.filter((message) => message.role !== "activity" ||
      ![A2UI_ACTIVITY, A2UI_DISPLAY_ACTIVITY, A2UI_PREVIEW_ACTIVITY, ATTACHMENTS_ACTIVITY].includes(message.activityType)).map(omitChatAttachmentMetadata);
    const config = input.forwardedProps as { runConfig?: { artifactIds?: unknown } } | undefined;
    const files = ChatArtifactIdsSchema.safeParse(config?.runConfig?.artifactIds);
    const latest = messages.filter((message) => message.role === "user").at(-1);
    if (latest && files.success && files.data.length) {
      this.submittingArtifactMessageId = latest.id;
      this.onSubmitArtifacts?.(latest.id, files.data);
    }
    return super.requestInit({ ...input, messages });
  }

  private frameResponse(response: Response, signal: AbortSignal, history: RunAgentInput["messages"],
    runId: string | undefined, scope: AbortSignal | undefined, cursor: number, stored?: readonly SseFrame[]) {
    const transport = this.transport;
    return frameRunResponse(response, signal, history, this.schedule, () => { this.completed = true; }, (event) => {
      if (!runId) return;
      if (event) {
        noteProviderRetryFrame(this.thread.id, runId, event);
        if (!signal.aborted && !scope?.aborted) noteRunCompletionFrame(this.thread.id, runId, event);
        noteReasoningFrame(this.thread.id, runId, event);
        noteToolResult(this.thread.id, event);
      } else {
        clearProviderRetry(this.thread.id, runId);
        releaseRunCompletion(this.thread.id, runId);
      }
    }, transport && scope && runId
      ? (reading, flush, completed) => after(stored, transport.frames(stored ? undefined : response, scope, runId, cursor, reading, flush, completed))
      : undefined);
  }
}

async function* after(stored: readonly SseFrame[] | undefined, rest: AsyncIterable<SseFrame>): AsyncGenerator<SseFrame> {
  if (stored) yield* stored;
  yield* rest;
}
