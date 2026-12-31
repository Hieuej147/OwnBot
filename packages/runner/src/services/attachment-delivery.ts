import type { ContentPart } from "@ag-ui/core";
import { type ActionGateway, type ActionScope, type ArtifactStore, SandboxRequestError, SandboxUnavailableError } from "@ownbot/adapter-kit";
import { ARTIFACT_TRANSFER_TIMEOUT_MS, type Attachment, redactCliOutput } from "@ownbot/contracts";
import { type Db, getArtifact, RunLeaseLostError, RunStopRequestedError } from "@ownbot/db";
import { COMPUTER_WAIT_MS } from "@ownbot/contracts";
import { SandboxBusyError, type SandboxLifecycle } from "../sandbox/lifecycle.ts";
import { ActionRefusedError } from "../gateway/gateway.ts";

export interface AttachmentStorage {
  store?: ArtifactStore;
  sandbox?: SandboxLifecycle;
  maxBytes: number;
  memberMaxBytes?: number;
}

type AttachmentComputer = Pick<Parameters<SandboxLifecycle["run"]>[0],
  "profile" | "agentProvider" | "ownSignIn" | "hostAccount" | "modelGateway" | "skills" | "lane" | "runLease">;

const REMOTE_ATTACHMENT_MAX_BYTES = 4 * 1024 * 1024;

/** Reads only attachments selected for the admitted turn, with a shared outbound byte budget. */
export async function remoteAttachmentParts(
  messages: ReadonlyArray<{ id: string; attachments?: Attachment[] }>,
  { db, store, userId, signal }: { db: Db; store: ArtifactStore; userId: string; signal: AbortSignal },
) {
  let remaining = REMOTE_ATTACHMENT_MAX_BYTES;
  const result = new Map<string, { artifactId: string; part: ContentPart }[]>();
  for (const message of messages) {
    for (const { artifactId, sizeBytes, mediaType } of message.attachments ?? []) {
      signal.throwIfAborted();
      if (sizeBytes > remaining) continue;
      const artifact = await getArtifact(db, userId, artifactId);
      if (!artifact || artifact.mediaType !== mediaType || artifact.sizeBytes !== sizeBytes) continue;
      const blob = await store.get({ userId, storageKey: artifact.storageKey }).catch(() => null);
      if (!blob) continue;
      if (blob.sizeBytes !== sizeBytes) {
        await blob.stream.cancel().catch(() => {});
        continue;
      }
      const reader = blob.stream.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      const abort = () => { void reader.cancel().catch(() => {}); };
      signal.addEventListener("abort", abort, { once: true });
      try {
        while (bytes <= sizeBytes) {
          signal.throwIfAborted();
          const { value, done } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes <= sizeBytes) chunks.push(value);
        }
      } catch {
        signal.throwIfAborted();
        continue;
      } finally {
        signal.removeEventListener("abort", abort);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      signal.throwIfAborted();
      if (bytes !== sizeBytes) continue;
      let content = Buffer.concat(chunks);
      if (mediaType.startsWith("text/") || mediaType === "application/json") {
        content = Buffer.from(redactCliOutput(content.toString("utf8")));
      }
      if (content.byteLength > remaining) continue;
      remaining -= content.byteLength;
      const type = mediaType.startsWith("image/") ? "image" : mediaType.startsWith("audio/") ? "audio"
        : mediaType.startsWith("video/") ? "video" : "document";
      const part: ContentPart = { type, source: { type: "data", value: content.toString("base64"), mimeType: mediaType } };
      const parts = result.get(message.id);
      const delivered = { artifactId, part };
      if (parts) parts.push(delivered);
      else result.set(message.id, [delivered]);
    }
  }
  return result;
}

export async function copyAttachmentToComputer(
  storage: AttachmentStorage, scope: ActionScope & { threadId: string; runId: string },
  artifact: { id: string; name: string; sizeBytes: number; storageKey: string },
  permit: import("@ownbot/adapter-kit").ActionPermit, signal: AbortSignal, computerOptions?: AttachmentComputer,
): Promise<string> {
  const { sandbox, store } = storage;
  if (!sandbox || !store) throw new SandboxUnavailableError();
  const path = `attachments/${artifact.id.slice(0, 8)}/${artifact.name}`;
  await sandbox.run({ ...scope, ...computerOptions, signal, ttlMs: ARTIFACT_TRANSFER_TIMEOUT_MS, renewFileTransfer: true, waitMs: COMPUTER_WAIT_MS },
  permit, async ({ computer, provider, context, markWorkspacePending }) => {
    await markWorkspacePending();
    const blob = await store.get({ userId: scope.userId, storageKey: artifact.storageKey });
    try {
      if (!blob || blob.sizeBytes !== artifact.sizeBytes) throw new SandboxRequestError("not_found");
      await provider.writeFileBytes(computer, { path, bytes: blob.stream, sizeBytes: artifact.sizeBytes }, permit, context);
    } catch (error) {
      if (!(error instanceof SandboxRequestError) || error.code !== "already_exists") throw error;
    } finally {
      if (blob && !blob.stream.locked) await blob.stream.cancel().catch(() => {});
    }
  });
  return path;
}

export async function describeIncomingAttachments(
  attachments: Attachment[],
  deps: { db: Db; storage?: AttachmentStorage; gateway: ActionGateway; scope: ActionScope & { threadId: string; runId: string }; signal: AbortSignal; computer?: AttachmentComputer }
    | { shareFiles: boolean; sentParts: ReadonlySet<string> },
): Promise<string> {
  // The artifact ID lets the bot show the file in a visual (Image, Video, Model3D); ui_show checks the person owns it.
  const describe = ({ artifactId, name, mediaType, sizeBytes }: Attachment, status: string) =>
    `- ${JSON.stringify(name)} (${mediaType}, ${sizeBytes} bytes, artifactId ${artifactId}), ${status}`;
  if ("shareFiles" in deps) {
    const unavailable = deps.shareFiles
      ? "could not be delivered: the file is unavailable or exceeds the agent’s transfer limit"
      : "could not be delivered: the agent is not allowed to receive attachments";
    const lines = attachments.map((attachment) => describe(attachment,
      deps.sentParts.has(attachment.artifactId) ? "included with this message" : unavailable));
    return `Attachments:\n${lines.join("\n")}`;
  }
  const { scope, storage, gateway, signal } = deps;
  const copy = async ({ artifactId, name, sizeBytes }: Attachment): Promise<string> => {
    const { sandbox, store } = storage ?? {};
    if (!store) return "could not be copied: artifact storage is unavailable";
    if (!sandbox) return "could not be delivered: this bot has no computer";
    const path = `attachments/${artifactId.slice(0, 8)}/${name}`;
    try {
      const artifact = await getArtifact(deps.db, scope.userId, artifactId);
      if (!artifact) return "could not be copied: file is unavailable";
      const result = await gateway.govern(scope, {
        tool: "receive_attachments", intent: "write", toolCallId: null, target: {}, policyPath: path, args: undefined,
        execute: async (_args, permit) => {
          gateway.redeem(permit);
          if (artifact.sizeBytes !== sizeBytes || artifact.name !== name) throw new SandboxRequestError("not_found");
          await copyAttachmentToComputer(storage!, scope, artifact, permit, signal, deps.computer);
        },
      });
      return result.status === "completed" ? `copied to ${JSON.stringify(path)}` : "could not be copied: delivery requires approval";
    } catch (error) {
      if (error instanceof RunLeaseLostError || error instanceof RunStopRequestedError) throw error;
      signal.throwIfAborted();
      const reason = error instanceof SandboxRequestError ? error.code.replaceAll("_", " ")
        : error instanceof SandboxBusyError ? "this bot's computer is busy"
        : error instanceof SandboxUnavailableError ? "this bot's computer is unavailable"
        : error instanceof ActionRefusedError ? "delivery was refused by policy" : "file is unavailable";
      return `could not be copied: ${reason}`;
    }
  };
  const lines: string[] = [];
  for (const attachment of attachments) {
    lines.push(describe(attachment, await copy(attachment)));
  }
  return `Attachments:\n${lines.join("\n")}`;
}
