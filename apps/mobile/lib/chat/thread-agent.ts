import {
  HttpAgent, runHttpRequest, transformHttpEventStream,
  type AgentSubscriber, type RunAgentInput, type RunAgentParameters,
} from "@ag-ui/client";
import { agentRunPath, clearProviderRetry, clearRunCompletion, noteProviderRetryFrame, noteRunCompletionFrame, releaseRunCompletion, noteReasoningFrame, noteToolResult, omitChatAttachmentMetadata, threadReplayPath } from "@ownbot/client-core";
import { A2UI_ACTIVITY, A2UI_DISPLAY_ACTIVITY, A2UI_PREVIEW_ACTIVITY, ChatArtifactIdsSchema, type ThreadHistoryActiveRun, type ThreadRecord } from "@ownbot/contracts";
import type { HostRequest } from "../api/host";
import { ATTACHMENTS_ACTIVITY } from "../content/surface-events";
import { frameRunResponse, type ScheduleFrame } from "./run-stream";
import type { RunTransport } from "./run-transport";

export class ThreadAgent extends HttpAgent {
  replay: ThreadHistoryActiveRun | null = null;
  completed = false;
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
      const response = await request(path, init);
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
    const runId = this.createRunId();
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
    const scope = this.transport?.current();
    return transformHttpEventStream(runHttpRequest(async () => {
      if (!run) throw new Error("OwnBot did not report an active run.");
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
    runId: string | undefined, scope: AbortSignal | undefined, cursor: number) {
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
      ? (reading, flush, completed) => transport.frames(response, scope, runId, cursor, reading, flush, completed)
      : undefined);
  }
}
