import {
  HttpAgent, runHttpRequest, transformHttpEventStream,
  type AgentSubscriber, type RunAgentInput, type RunAgentParameters,
} from "@ag-ui/client";
import { agentRunPath, threadReplayPath } from "@ownbot/client-core";
import { A2UI_ACTIVITY, A2UI_DISPLAY_ACTIVITY, A2UI_PREVIEW_ACTIVITY, type ThreadHistoryActiveRun, type ThreadRecord } from "@ownbot/contracts";
import type { HostRequest } from "../api/host";
import { ATTACHMENTS_ACTIVITY } from "../content/surface-events";
import { frameRunResponse, type ScheduleFrame } from "./run-stream";

export class ThreadAgent extends HttpAgent {
  replay: ThreadHistoryActiveRun | null = null;
  completed = false;
  private submittingRunId: string | undefined;

  constructor(
    private readonly thread: Pick<ThreadRecord, "id" | "botId">,
    private readonly request: HostRequest,
    private readonly createRunId: () => string,
    private readonly onAdmitted: (runId: string) => void,
    private readonly schedule?: ScheduleFrame,
  ) {
    super({ agentId: thread.id, threadId: thread.id, url: agentRunPath(thread.botId), fetch: request, debug: false });
    this.fetch = async (path, init) => {
      const signal = this.abortController.signal;
      const history = this.messages;
      const runId = this.submittingRunId;
      const response = await request(path, init);
      if (runId && response.ok && !signal.aborted) this.onAdmitted(runId);
      return this.frameResponse(response, signal, history);
    };
  }

  override runAgent(parameters?: RunAgentParameters, subscriber?: AgentSubscriber) {
    this.completed = false;
    const runId = this.createRunId();
    this.submittingRunId = runId;
    return super.runAgent({ ...parameters, runId }, subscriber);
  }

  override connectAgent(parameters?: RunAgentParameters, subscriber?: AgentSubscriber) {
    if (!this.replay) throw new Error("OwnBot did not report an active run.");
    this.abortController = new AbortController();
    this.completed = false;
    return super.connectAgent({ ...parameters, runId: this.replay.runId }, subscriber);
  }

  protected override connect(input: RunAgentInput) {
    const signal = this.abortController.signal;
    const run = this.replay;
    return transformHttpEventStream(runHttpRequest(async () => {
      if (!run) throw new Error("OwnBot did not report an active run.");
      // History omits the active run's output. Starting at its first seq rebuilds it once.
      const path = threadReplayPath(this.thread.id, run.startSeq, run.runId);
      const response = await this.request(path, { signal, headers: { Accept: "text/event-stream" } });
      if (response.ok && !signal.aborted) this.onAdmitted(run.runId);
      return this.frameResponse(response, signal, input.messages);
    }), false);
  }

  override detachActiveRun(): Promise<void> {
    this.abortController.abort();
    return super.detachActiveRun();
  }

  protected override requestInit(input: RunAgentInput): RequestInit {
    const messages = input.messages.filter((message) => message.role !== "activity" ||
      ![A2UI_ACTIVITY, A2UI_DISPLAY_ACTIVITY, A2UI_PREVIEW_ACTIVITY, ATTACHMENTS_ACTIVITY].includes(message.activityType));
    return super.requestInit({ ...input, messages });
  }

  private frameResponse(response: Response, signal: AbortSignal, history: RunAgentInput["messages"]) {
    return frameRunResponse(response, signal, history, this.schedule, () => { this.completed = true; });
  }
}
