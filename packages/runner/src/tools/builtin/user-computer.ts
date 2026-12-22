import { createHash } from "node:crypto";
import { basename } from "node:path";
import { ArtifactSpaceError, SandboxRequestError, SandboxUnavailableError, type ActionPermit, type ArtifactStore } from "@ownbot/adapter-kit";
import { z } from "zod";
import {
  ARTIFACT_MAX_BYTES, ARTIFACT_TRANSFER_TIMEOUT_MS, AttachmentSchema, relativePathProblem, TOOL_RESULT_MAX_BYTES, USER_COMPUTER_CHUNK_BYTES,
  redactCliOutput, USER_COMPUTER_COMMAND_TIMEOUT_SECONDS, USER_COMPUTER_COMMAND_TOOL, UserComputerCommandArgsSchema, UserComputerDestinationSchema, UserComputerListFilesSchema, UserComputerPathSchema,
  UserComputerReadFileSchema, UserComputerWriteFileSchema, type UserComputerDownloadFrame,
  type UserComputerFrame, type UserComputerWorkerRequest,
} from "@ownbot/contracts";
import { ArtifactError, getArtifact, getArtifactByOperation } from "@ownbot/db";
import type { AttachmentStorage } from "../../services/attachment-delivery.ts";
import { createArtifactVersion } from "../../services/artifacts.ts";
import { UserComputerError } from "../../services/user-computer-gateway.ts";
import { defineTool } from "../define-tool.ts";
import type { CommandActivity, CommandEnd } from "../activity.ts";
import { ToolCallError, ToolRefusedError, type ToolCallContext, type ToolContext } from "../types.ts";

const surfaces = ["chat", "group"] as const;
const pageBytes = 24 * 1024;
const artifactOperation = (effectId: string) => `user-computer-upload:${effectId}`;
const attachment = (row: { id: string; name: string; sizeBytes: number; mediaType: string }) =>
  AttachmentSchema.parse({ artifactId: row.id, name: row.name, mediaType: row.mediaType, sizeBytes: row.sizeBytes });

function target(input: { path: string; mode?: string }, context: ToolContext) {
  return { path: input.path, computerId: context.userComputer?.id, fileMode: input.mode };
}

function clearError(error: unknown): never {
  if (error instanceof UserComputerError) {
    if (error.code === "denied") throw new ToolRefusedError(error.message);
    throw new ToolCallError("failed", error.message);
  }
  if (error instanceof SandboxRequestError || error instanceof SandboxUnavailableError) {
    throw new ToolCallError("failed", "The bot’s computer could not supply that file.");
  }
  if (error instanceof ArtifactError || error instanceof ArtifactSpaceError) {
    throw new ToolCallError("failed", error instanceof ArtifactSpaceError || error.code === "insufficient_space"
      ? "OwnBot could not store the file without using its free-disk reserve."
      : "OwnBot could not store the file as an artifact.");
  }
  throw error;
}

function access(call: ToolCallContext, permit: ActionPermit) {
  if (!call.userComputer || call.initiator !== "person") throw new ToolRefusedError("This run has no grant to use your computer.");
  call.signal.throwIfAborted();
  call.redeem(permit);
}

function frames(
  call: ToolCallContext, request: UserComputerWorkerRequest, input?: AsyncIterable<UserComputerDownloadFrame>,
) {
  const { id, gateway } = call.userComputer!;
  return gateway.request(id, request, call.signal, input);
}

async function result<T extends UserComputerFrame["type"]>(
  call: ToolCallContext, request: UserComputerWorkerRequest, type: T,
  input?: AsyncIterable<UserComputerDownloadFrame>,
): Promise<Extract<UserComputerFrame, { type: T }>> {
  const stream = frames(call, request, input);
  try {
    for await (const frame of stream) {
      if (frame.type !== type) break;
      return frame as Extract<UserComputerFrame, { type: T }>;
    }
  } catch (error) {
    clearError(error);
  }
  throw new ToolCallError("failed", "The response from your computer was lost. Check the file before trying again.");
}

async function* upload(
  call: ToolCallContext, path: string, progress?: CommandActivity,
) {
  const hash = createHash("sha256");
  let seq = 0;
  let bytes = 0;
  let lastReported = 0;
  for await (const frame of frames(call, { type: "files.upload", path })) {
    if (frame.type === "done" && frame.bytes === bytes && frame.sha256 === hash.digest("hex")) return;
    if (frame.type !== "data" || frame.seq !== seq++) break;
    const chunk = Buffer.from(frame.chunk, "base64");
    hash.update(chunk);
    bytes += chunk.length;
    yield chunk;
    if (progress && bytes - lastReported >= 4 * 1024 * 1024) {
      lastReported = bytes;
      await progress.output("stdout", `${bytes}\n`);
    }
  }
  throw new UserComputerError("checksum_mismatch");
}

async function* download(
  stream: ReadableStream<Uint8Array>, signal: AbortSignal, progress?: CommandActivity,
): AsyncGenerator<UserComputerDownloadFrame> {
  const reader = stream.getReader();
  const stop = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", stop, { once: true });
  let seq = 0;
  let sent = 0;
  let reported = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      for (let offset = 0; offset < value.length; offset += USER_COMPUTER_CHUNK_BYTES) {
        const chunk = value.subarray(offset, offset + USER_COMPUTER_CHUNK_BYTES);
        yield { type: "data", seq: seq++, chunk: Buffer.from(chunk).toString("base64") };
        sent += chunk.length;
        if (progress && sent - reported >= 4 * 1024 * 1024) {
          reported = sent;
          await progress.output("stdout", `${sent}\n`);
        }
      }
    }
    yield { type: "end" };
  } finally {
    signal.removeEventListener("abort", stop);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

const fromArtifact = UserComputerDestinationSchema.extend({ artifactId: AttachmentSchema.shape.artifactId });
const fromWorkspace = UserComputerDestinationSchema.extend({ botPath: UserComputerPathSchema.shape.path });

async function stageWorkspaceFile(
  sandbox: NonNullable<AttachmentStorage["sandbox"]>, store: ArtifactStore, botPath: string,
  permit: ActionPermit, call: ToolCallContext,
) {
  if (relativePathProblem(botPath)) throw new ToolRefusedError("Choose a file inside the bot’s workspace.");
  const { userId, botId, threadId, runId, signal, effect } = call;
  if (!effect?.lease) throw new ToolRefusedError("This transfer requires an active run.");
  return sandbox.run({
    userId, botId, threadId, runId, signal, runLease: effect.lease, reuseAgent: true,
    ttlMs: ARTIFACT_TRANSFER_TIMEOUT_MS, renewFileTransfer: true,
  }, permit, async (session) => {
    const source = await session.provider.readFileBytes(session.computer, botPath, { maxBytes: ARTIFACT_MAX_BYTES }, permit, session.context);
    try {
      return await store.put({
        userId, bytes: source.stream, maxBytes: ARTIFACT_MAX_BYTES, expectedBytes: source.sizeBytes, signal: session.context.signal,
      });
    } finally {
      if (!source.stream.locked) await source.stream.cancel().catch(() => undefined);
    }
  });
}

export function createUserComputerTools(storage?: AttachmentStorage) {
  const store = storage?.store;
  const sandbox = storage?.sandbox;
  return [
    defineTool({
      name: USER_COMPUTER_COMMAND_TOOL, surfaces, intent: "execute", recordsEffect: true,
      description: `Run a shell command on the person's real computer as their desktop account. Unlike run_command, this runs outside the bot's workspace. The working directory defaults to their home and the timeout defaults to ${USER_COMPUTER_COMMAND_TIMEOUT_SECONDS} seconds. Supply only public environment values. Returns stdout, stderr, exit code, duration and whether output was truncated.`,
      inputSchema: UserComputerCommandArgsSchema,
      describe: ({ command, cwd }, context) => ({
        computerId: context.userComputer?.id, command: redactCliOutput(command), cwd: redactCliOutput(cwd ?? "~"),
      }),
      commandLine: ({ command }) => command,
      async execute(args, permit, call) {
        access(call, permit);
        let progress: CommandActivity | undefined;
        let end: CommandEnd = { status: "failed", exitCode: null };
        let stdout = "";
        let stderr = "";
        let truncated = false;
        let remaining = TOOL_RESULT_MAX_BYTES - 1024;
        try {
          for await (const frame of frames(call, { type: "command.run", ...args })) {
            switch (frame.type) {
              case "working":
                progress?.heartbeat?.();
                break;
              case "command.waiting":
                progress = await call.reportCommand?.({ secrets: [], waiting: true });
                break;
              case "command.started":
                if (progress) await progress.started?.();
                else progress = await call.reportCommand?.({ secrets: [] });
                break;
              case "stdout":
              case "stderr": {
                const text = redactCliOutput(frame.chunk);
                await progress?.output(frame.type, text);
                const size = Buffer.byteLength(JSON.stringify(text)) - 2;
                if (!truncated && size <= remaining) {
                  remaining -= size;
                  if (frame.type === "stdout") stdout += text;
                  else stderr += text;
                } else truncated = true;
                break;
              }
              case "exit":
                end = { status: frame.code === 0 && !frame.timedOut ? "completed" : "failed", exitCode: frame.code };
                return { exitCode: frame.code, signal: frame.signal, durationMs: frame.durationMs,
                  timedOut: frame.timedOut ?? false, stdout, stderr, truncated: truncated || frame.truncated };
              case "denied":
                throw new ToolRefusedError("The command was denied or the approval expired on your computer.");
              case "cancelled":
                end = { status: "cancelled", exitCode: null };
                throw new ToolCallError("failed", "The command was stopped on your computer.");
            }
          }
          call.signal.throwIfAborted();
          throw new ToolCallError("failed", "The response from your computer was lost. Check your computer before trying again.");
        } catch (error) {
          if (call.signal.aborted) end = { status: "cancelled", exitCode: null };
          clearError(error);
        } finally {
          await progress?.finish(end).catch(() => undefined);
        }
      },
    }),
    defineTool({
      name: "my_computer_list_files", surfaces, intent: "read",
      description: "List entries on the user's real computer. Directory depth defaults to 1 and can be up to 3.",
      inputSchema: UserComputerListFilesSchema, describe: target,
      async execute(args, permit, call) {
        access(call, permit);
        const reply = await result(call, { type: "files.list", ...args }, "files.list");
        let size = Buffer.byteLength(JSON.stringify(args.path)) + 200;
        const entries = [];
        for (const entry of reply.entries) {
          size += Buffer.byteLength(JSON.stringify(entry)) + 1;
          if (size > TOOL_RESULT_MAX_BYTES - 4096) break;
          entries.push(entry);
        }
        return { path: args.path, entries, count: reply.count, truncated: reply.truncated || entries.length < reply.entries.length };
      },
    }),
    defineTool({
      name: "my_computer_read_file", surfaces, intent: "read",
      description: "Read a page from a file on the user's real computer as UTF-8 text or base64. Use nextOffset for the next page. Use my_computer_send_file to copy the whole file into OwnBot.",
      inputSchema: UserComputerReadFileSchema, describe: target,
      async execute(args, permit, call) {
        access(call, permit);
        const budget = Math.floor((TOOL_RESULT_MAX_BYTES - Buffer.byteLength(JSON.stringify(args.path)) - 512) / 2);
        const { data, bytes, eof } = await result(call, {
          type: "files.read", ...args, length: Math.min(args.length ?? pageBytes, pageBytes, budget),
        }, "files.read");
        return { path: args.path, data, bytes, eof, nextOffset: eof ? null : (args.offset ?? 0) + bytes };
      },
    }),
    defineTool({
      name: "my_computer_write_file", surfaces, intent: "write",
      description: "Write a small text or base64 payload to a file on the user's real computer. Choose create, overwrite, or append. For larger data, copy an OwnBot artifact with my_computer_receive_file.",
      inputSchema: UserComputerWriteFileSchema, describe: target,
      async execute(args, permit, call) {
        access(call, permit);
        const { bytes } = await result(call, { type: "files.write", ...args }, "files.write");
        return { path: args.path, bytes };
      },
    }),
    ...(store ? [
      defineTool({
        name: "my_computer_send_file", surfaces, intent: "read", recordsEffect: true,
        description: "Stream a whole file from the user's real computer into an OwnBot artifact. Returns the artifact ID, name, and size.",
        inputSchema: UserComputerPathSchema, describe: target,
        async recoverCommitted(call, effect) {
          const row = await getArtifactByOperation(call.db, call.userId, artifactOperation(effect.id));
          if (row) return attachment(row);
        },
        async execute({ path }, permit, call) {
          access(call, permit);
          const { db, userId, botId, threadId, runId, toolCallId, effect, signal } = call;
          if (!effect?.lease) throw new ToolRefusedError("This transfer requires an active run.");
          const progress = await call.reportCommand?.({ secrets: [] });
          let status: "completed" | "failed" | "cancelled" = "failed";
          try {
            const row = await createArtifactVersion(db, store, {
              userId, botId, channelId: null, operationKey: artifactOperation(effect.id),
              name: basename(path).replace(/[\p{Cc}\\]/gu, "").trim() || "desktop-file", opaque: true, source: { threadId, runId, toolCallId },
              lease: effect.lease, signal, bytes: upload(call, path, progress),
            });
            status = "completed";
            return attachment(row);
          } catch (error) {
            if (signal.aborted) status = "cancelled";
            clearError(error);
          } finally {
            await progress?.finish({ status, exitCode: null }).catch(() => undefined);
          }
        },
      }),
      defineTool({
        name: "my_computer_receive_file", surfaces, intent: "write",
        description: sandbox
          ? "Copy an OwnBot artifact or a file from the bot’s workspace to the user's real computer. Pass artifactId or a workspace-relative botPath, and choose create, overwrite, or append."
          : "Copy an OwnBot artifact to a file on the user's real computer. Choose create, overwrite, or append.",
        inputSchema: sandbox ? z.union([fromArtifact, fromWorkspace]) : fromArtifact,
        describe(args, context) {
          return { ...target(args, context), ...("artifactId" in args ? { artifactId: args.artifactId } : { sourcePath: args.botPath }) };
        },
        async execute(args, permit, call) {
          access(call, permit);
          const { userId, signal } = call;
          const progress = await call.reportCommand?.({ secrets: [] });
          let temporary: Awaited<ReturnType<ArtifactStore["put"]>> | undefined;
          let stream: ReadableStream<Uint8Array> | undefined;
          let status: "completed" | "failed" | "cancelled" = "failed";
          try {
            const source = "artifactId" in args
              ? await getArtifact(call.db, userId, args.artifactId)
              : sandbox && (temporary = await stageWorkspaceFile(sandbox, store, args.botPath, permit, call));
            if (!source) throw new ToolRefusedError("OwnBot could not find that source file.");
            const file = await store.get({ userId, storageKey: source.storageKey });
            stream = file?.stream;
            if (!file || file.sizeBytes !== source.sizeBytes) throw new ToolCallError("failed", "The source file data is unavailable.");
            const { path, mode, createParents } = args;
            const { bytes, sha256 } = await result(call, {
              type: "files.download", path, mode, createParents, bytes: source.sizeBytes, sha256: source.sha256,
            }, "done", download(file.stream, signal, progress));
            if (bytes !== source.sizeBytes || sha256 !== source.sha256) throw new ToolCallError("failed", "The file checksum did not match.");
            status = "completed";
            return { path, bytes };
          } catch (error) {
            if (signal.aborted) status = "cancelled";
            clearError(error);
          } finally {
            if (stream && !stream.locked) await stream.cancel().catch(() => undefined);
            if (temporary) await store.remove({ userId, storageKey: temporary.storageKey }).catch(() => undefined);
            await progress?.finish({ status, exitCode: null }).catch(() => undefined);
          }
        },
      }),
    ] : []),
  ];
}
