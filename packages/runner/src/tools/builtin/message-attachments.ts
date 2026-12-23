import { basename } from "node:path";
import { type ActionPermit, SandboxRequestError, SandboxUnavailableError } from "@ownbot/adapter-kit";
import { ARTIFACT_TRANSFER_TIMEOUT_MS, ATTACH_FILES_TOOL, ATTACHMENTS_MAX_COUNT, AttachFilesArgsSchema, type Attachment, redactCliOutput, relativePathProblem } from "@ownbot/contracts";
import { ArtifactError, currentChannelTask, getAccessibleBot, getArtifactByOperation, getHostOwnerId, listReplyAttachments, replyAttachmentOperationKey, RunLeaseLostError, RunStopRequestedError } from "@ownbot/db";
import { commitArtifactVersions, discardStagedArtifacts, stageArtifactVersion, type StagedArtifact } from "../../services/artifacts.ts";
import { type AttachmentStorage } from "../../services/attachment-delivery.ts";
import { SandboxBusyError } from "../../sandbox/lifecycle.ts";
import { defineTool } from "../define-tool.ts";
import { type ToolCallContext, ToolRefusedError } from "../types.ts";

function refuses(path: string, reason: string): ToolRefusedError {
  return new ToolRefusedError(`Attachment ${JSON.stringify(redactCliOutput(path).slice(0, 1024))}: ${reason}.`);
}

export async function collectAttachments(
  paths: string[] | undefined, channelId: string | null, permit: ActionPermit, context: ToolCallContext, storage?: AttachmentStorage, reply = false,
): Promise<Attachment[] | undefined> {
  if (!paths?.length) return;
  for (const path of paths) {
    const problem = relativePathProblem(path);
    if (problem) throw refuses(path, `path refused (${problem})`);
  }
  const { db, userId, botId, threadId, runId, toolCallId, signal } = context;
  const store = storage?.store;
  const sandbox = storage?.sandbox;
  const effect = context.effect;
  const lease = effect?.lease;
  let path = paths[0]!;
  if (!store) throw refuses(path, "artifact storage is unavailable");
  const bot = await getAccessibleBot(db, { userId, botId });
  if (!bot || bot.runtimeKind === "agui_remote" || !sandbox) throw refuses(path, "this bot has no computer");
  if (!effect || !lease) throw refuses(path, "this send has no active run lease");
  const maxBytes = storage.memberMaxBytes === undefined || (await getHostOwnerId(db)) === userId
    ? storage.maxBytes : Math.min(storage.maxBytes, storage.memberMaxBytes);
  const staged: StagedArtifact[] = [];
  try {
    if (reply && (await listReplyAttachments(db, lease)).length + paths.length > ATTACHMENTS_MAX_COUNT) {
      throw new ArtifactError("too_many_files");
    }
    for (const [index, sourcePath] of paths.entries()) {
      path = sourcePath;
      const operationKey = reply ? replyAttachmentOperationKey(effect.id, index) : `attach:${threadId}:${runId}:${toolCallId}:${index}`;
      const prior = await getArtifactByOperation(db, userId, operationKey);
      if (prior) {
        staged.push({ row: prior });
        continue;
      }
      await sandbox.run({ userId, botId, threadId, runId, signal, ttlMs: ARTIFACT_TRANSFER_TIMEOUT_MS, reuseAgent: true, renewFileTransfer: true, runLease: lease }, permit, async (session) => {
        const { stream, sizeBytes } = await session.provider.readFileBytes(session.computer, path, { maxBytes }, permit, session.context);
        try {
          const { input } = await stageArtifactVersion(store, {
            userId, botId, channelId, operationKey, name: basename(path),
            source: { threadId, runId, toolCallId }, lease, ...(reply ? { sniffImage: true } : {}), signal: session.context.signal,
            bytes: stream, expectedBytes: sizeBytes,
          }, maxBytes);
          // The session signal ends with this callback. The commit below belongs to the run.
          staged.push({ input: { ...input, signal } });
        } finally {
          if (!stream.locked) await stream.cancel().catch(() => {});
        }
      });
    }
  } catch (error) {
    await discardStagedArtifacts(store, staged);
    throw attachmentError(error);
  }
  try {
    const rows = await commitArtifactVersions(db, store, userId, staged);
    return rows.map(({ id, name, mediaType, sizeBytes }) => ({ artifactId: id, name, mediaType, sizeBytes }));
  } catch (error) {
    throw attachmentError(error);
  }

  function attachmentError(error: unknown) {
    if (error instanceof RunLeaseLostError || error instanceof RunStopRequestedError || signal.aborted) return error;
    const reason = error instanceof ArtifactError || error instanceof SandboxRequestError ? error.code
      : error instanceof SandboxBusyError ? "this bot's computer is busy"
      : error instanceof SandboxUnavailableError ? "this bot's computer is unavailable"
      : "the file could not be stored";
    return refuses(path, reason.replaceAll("_", " "));
  }
}

export function createAttachFiles(storage: AttachmentStorage) {
  return defineTool({
    surfaces: ["chat", "task", "routine", "group"],
    area: "files",
    name: ATTACH_FILES_TOOL,
    description: "Attach files from this bot’s /workspace to the current chat reply. Pass workspace-relative paths or absolute paths inside /workspace. Up to ten files per reply. Images appear inline and other files are downloadable.",
    guidance: ["Use attach_files to share files you created for the user. For a screenshot of the visible desktop or browser, use computer_save_screenshot and attach the path it returns."],
    inputSchema: AttachFilesArgsSchema,
    intent: "write",
    describe: (_, { threadId }) => ({ threadId }),
    async recoverCommitted(context, effect) {
      const files = await listReplyAttachments(context.db, context, effect.id);
      if (files.length) return { attached: files.map(({ name }) => name) };
    },
    async execute({ paths }, permit, context) {
      if ((await currentChannelTask(context.db, context))?.resultMessageId) {
        throw new ToolRefusedError("The group result was already published. Add attachments before calling channel_result.");
      }
      context.redeem(permit);
      const files = await collectAttachments(paths, null, permit, context, storage, true);
      return { attached: files!.map(({ name }) => name) };
    },
  });
}
