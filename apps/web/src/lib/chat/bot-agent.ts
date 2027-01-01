import { EventType, FunctionMiddleware, HttpAgent } from "@ag-ui/client";
import { catchError, EMPTY, filter, from, map, mergeMap, switchMap, tap, finalize, throwError } from "rxjs";
import { apiFetch } from "../../api/client.js";
import { agentRunPath, clearProviderRetry, clearRunCompletion, noteProviderRetryFrame, noteRunCompletionFrame, releaseRunCompletion, createSnapshotNormalizer, omitChatAttachmentMetadata } from "@ownbot/client-core";
import { noteToolResult } from "./live-tool-errors.js";
import { clearLiveReasoning, createReasoningVisibilityNormalizer, noteReasoningFrame } from "@ownbot/client-core";
import { clearActiveRun, setActiveRun } from "./active-run.js";
import { clearLiveSteered, noteSteeredFrame } from "./live-steered.js";
import { listThreadMessages, type ThreadMessagesResponse } from "../../api/threads.js";
import { RunAdmissionUnknownError, RunNotAdmittedError } from "./run-admission.js";
import { A2UI_ACTIVITY, A2UI_DISPLAY_ACTIVITY, A2UI_PREVIEW_ACTIVITY, CONTEXT_COMPACTED_EVENT, readA2uiActivity, readRichUiPreview, type RichUiSurface } from "@ownbot/contracts";

const UUID_PATTERN = /^[0-9a-f-]{36}$/i;

interface BotAgentOptions {
  botId: string;
  /**
   * The server-side id of the thread this agent runs in. A new chat has none until its
   * first message creates the thread, so this is awaited before every run.
   */
  resolveThreadId: () => Promise<string>;
  onRunStart?: () => void;
  onRunFailure?: (runId: string) => void;
  /**
   * Called once a run ended, however it ended (completed, failed, cancelled, waiting for an
   * approval): the run's live reasoning flags are kept until it settles (reload history first).
   */
  onRunEnd?: (threadId: string, runId: string, terminal: boolean) => Promise<void>;
  onSteered?: (threadId: string) => void;
  onSurface?: (threadId: string, surface: RichUiSurface) => void;
}

/** An AG-UI agent for one bot; every run is addressed to the thread that resolveThreadId names. */
export function createBotAgent({ botId, resolveThreadId, onRunStart, onRunEnd, onRunFailure, onSteered, onSurface }: BotAgentOptions): HttpAgent {
  const agent = new HttpAgent({
    url: agentRunPath(botId),
    // Sends the same dev user header as every other request.
    fetch: apiFetch,
  });
  agent.use(
    new FunctionMiddleware((input, next) => {
      onRunStart?.();
      // The server answers 200 and streams only once it admitted the run (and stored its
      // messages). A failure before the first event is not proof that nothing was kept: the
      // response can be lost after the server committed. See notAdmittedOrUnknown.
      let admitted = false;
      let terminal = false;
      let sent: SentRun | undefined;
      return from(resolveThreadId()).pipe(
        switchMap((threadId) => {
          input.threadId = threadId;
          // @assistant-ui/react-ag-ui generates a base36 runId; the server requires a uuid.
          if (!UUID_PATTERN.test(input.runId)) input.runId = crypto.randomUUID();
          const runId = input.runId;
          input.messages = input.messages.filter((message) => message.role !== "activity" ||
            ![A2UI_DISPLAY_ACTIVITY, A2UI_ACTIVITY, A2UI_PREVIEW_ACTIVITY].includes(message.activityType)).map(omitChatAttachmentMetadata);
          const last = input.messages.at(-1);
          sent = { threadId, runId, userMessageId: last?.role === "user" ? last.id : undefined };
          clearRunCompletion(threadId);
          setActiveRun(threadId, runId);
          const normalize = createSnapshotNormalizer(input.messages);
          const visibleReasoning = createReasoningVisibilityNormalizer();
          const createdSurfaces = new Set<string>();
          return next.run(input).pipe(
            tap((event) => {
              admitted = true;
              noteProviderRetryFrame(threadId, runId, event);
              noteRunCompletionFrame(threadId, runId, event);
              terminal ||= event.type === EventType.RUN_FINISHED || event.type === EventType.RUN_ERROR;
              if (event.type === EventType.RUN_ERROR && event.code !== "cancelled") onRunFailure?.(runId);
            }),
            // The run already ended: a connection that drops before the response closes loses nothing. An abort
            // the page asked for, and any error before the terminal event, still end the run with that error.
            catchError((error: unknown) => terminal && !(error instanceof Error && error.name === "AbortError") ? EMPTY : throwError(() => error)),
            mergeMap((event) => from(normalize(event))),
            mergeMap((event) => from(visibleReasoning(event))),
            map((event) => normalizeRichUiActivity(event, runId, onSurface && ((surface) => {
              onSurface(threadId, surface);
              if (surface.revision === 1) createdSurfaces.add(surface.surfaceId);
              // The previous turn already holds this visual and reads the updated body from cache.
              return createdSurfaces.has(surface.surfaceId);
            }))),
            filter((event) => event !== null),
            tap((event) => {
              noteToolResult(threadId, event);
              noteReasoningFrame(threadId, runId, event);
              if (noteSteeredFrame(threadId, runId, event) || (event.type === EventType.CUSTOM && event.name === CONTEXT_COMPACTED_EVENT)) onSteered?.(threadId);
            }),
            finalize(() => {
              clearProviderRetry(threadId, runId);
              releaseRunCompletion(threadId, runId);
              clearActiveRun(threadId, runId);
              // The run's reasoning flags are kept while its live parts may still be read: every
              // ended run is reloaded from history (which carries them) before they are forgotten.
              const forget = () => {
                clearLiveReasoning(threadId, runId);
                clearLiveSteered(threadId, runId);
              };
              if (onRunEnd) void onRunEnd(threadId, runId, terminal).finally(forget);
              else forget();
            }),
          );
        }),
        catchError((error: unknown) => {
          const aborted = error instanceof Error && error.name === "AbortError";
          if (admitted || aborted) return throwError(() => error);
          return from(notAdmittedOrUnknown(error, sent)).pipe(switchMap((settled) => throwError(() => settled)));
        }),
      );
    }),
  );
  return agent;
}

function normalizeRichUiActivity<T>(event: T, runId: string, showSurface?: (surface: RichUiSurface) => boolean): T | null {
  const frame = event as Parameters<typeof readRichUiPreview>[0];
  if (frame.activityType === A2UI_PREVIEW_ACTIVITY) {
    const preview = readRichUiPreview(frame);
    if (preview?.runId !== runId) return null;
    const snapshot = { ...event, type: EventType.ACTIVITY_SNAPSHOT, activityType: A2UI_DISPLAY_ACTIVITY,
      replace: true, content: preview } as T & { patch?: unknown };
    delete snapshot.patch;
    return snapshot;
  }
  if (frame.type === EventType.ACTIVITY_SNAPSHOT && frame.activityType === A2UI_ACTIVITY) {
    const surface = readA2uiActivity(frame);
    if (!surface || (showSurface && !showSurface(surface))) return null;
    return { ...event, activityType: A2UI_DISPLAY_ACTIVITY };
  }
  return event;
}

/** The ids a run went out with: its thread, its run and the new user message it carried, if any. */
interface SentRun {
  threadId: string;
  runId: string;
  userMessageId: string | undefined;
}

/**
 * What a send that failed before its first event left on the server. A 4xx is the server's own
 * refusal, answered before admission. Anything else (a lost connection, a 5xx from the server or a
 * proxy) may come after the run and its messages were committed, so the user's own thread is read
 * back: the run is still active, wrote a message, or its user message (stored under the client's
 * id, without a run id) is there → the original error, nothing to restore; none of them → not
 * admitted; the read fails too → unknown, and nothing may be sent again on its own.
 */
async function notAdmittedOrUnknown(error: unknown, sent: SentRun | undefined): Promise<unknown> {
  const status = (error as { status?: unknown } | null)?.status;
  // No thread or run id yet: the request never left.
  if ((typeof status === "number" && status >= 400 && status < 500) || sent === undefined) return new RunNotAdmittedError(error);
  let history: ThreadMessagesResponse;
  try {
    history = await listThreadMessages(sent.threadId);
  } catch {
    return new RunAdmissionUnknownError(error);
  }
  const stored =
    history.activeRun?.runId === sent.runId ||
    history.messages.some((message) => message.runId === sent.runId || (sent.userMessageId !== undefined && message.id === sent.userMessageId));
  return stored ? error : new RunNotAdmittedError(error);
}
