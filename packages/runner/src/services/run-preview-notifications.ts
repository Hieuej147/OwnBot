import { A2UI_MAX_BYTES, A2UI_MAX_SURFACES, A2UI_PREVIEW_ACTIVITY, HTML_RENDER_ARGUMENT_MAX_BYTES, readRichUiPreview, type RichUiPreview } from "@ownbot/contracts";
import { notifyRunPreview, type DatabaseHandle, type Db } from "@ownbot/db";
import { z } from "zod";
import { richUiPreviewFrame } from "../executor/rich-ui-preview.ts";

const updates = "ownbot_ui_previews";
const requests = "ownbot_ui_preview_requests";
// Postgres limits a notification to fewer than 8,000 bytes. Base64 keeps packet boundaries ASCII.
const CHUNK_SIZE = 7_000;
const MAX_A2UI_PREVIEW_BYTES = A2UI_MAX_BYTES + 4_096;
const MAX_BYTES = HTML_RENDER_ARGUMENT_MAX_BYTES;
const MAX_CHUNKS = Math.ceil(Math.ceil(MAX_BYTES / 3) * 4 / CHUNK_SIZE);
const scopeSchema = z.object({ userId: z.string().uuid(), threadId: z.string().uuid(), runId: z.string().uuid() }).strict();
type Scope = z.infer<typeof scopeSchema>;
type Listen = DatabaseHandle["listen"];
const byteLimit = (snapshot: RichUiPreview) => snapshot.status === "building" && snapshot.page ? MAX_BYTES : MAX_A2UI_PREVIEW_BYTES;
const packetSchema = z.tuple([
  scopeSchema, z.string().uuid(), z.number().int().positive(),
  z.number().int().min(0).max(MAX_CHUNKS - 1), z.number().int().min(1).max(MAX_CHUNKS),
  z.string().min(1).max(CHUNK_SIZE).regex(/^[A-Za-z0-9+/]+={0,2}$/),
]);

function decode(payload: string): unknown {
  if (payload.length > 7_900) return;
  try { return JSON.parse(payload); } catch { return; }
}

/** A worker sends the same snapshot version for pushes and for replies to a fresh attach. */
export function createRunPreviewPublisher(db: Db) {
  let version = 0;
  const versions = new WeakMap<RichUiPreview, number>();
  const queues = new Map<string, Map<string, RichUiPreview>>();

  function publish(scope: Scope, snapshot: RichUiPreview): void {
    if (snapshot.runId !== scope.runId) return;
    const key = `${scope.userId}:${scope.threadId}:${scope.runId}`;
    if (!versions.has(snapshot)) versions.set(snapshot, ++version);
    const existing = queues.get(key);
    if (existing) { existing.set(snapshot.surfaceId, snapshot); return; }
    const pending = new Map([[snapshot.surfaceId, snapshot]]);
    queues.set(key, pending);
    void drain();

    async function drain() {
      while (pending.size > 0) {
        const [id, next] = pending.entries().next().value!;
        pending.delete(id);
        const body = Buffer.from(JSON.stringify(next));
        if (body.length > byteLimit(next)) continue;
        const encoded = body.toString("base64");
        const total = Math.ceil(encoded.length / CHUNK_SIZE);
        const packets = Array.from({ length: total }, (_, index) =>
          JSON.stringify([scope, id, versions.get(next), index, total, encoded.slice(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE)]));
        // Preview loss is recoverable by a new snapshot or a reconnect. The durable path is independent.
        await notifyRunPreview(db, updates, packets).catch(() => {});
      }
      queues.delete(key);
    }
  }

  function receiveRequests(listen: Listen, latest: (scope: Scope) => readonly RichUiPreview[]) {
    return listen(requests, (payload) => {
      const scope = scopeSchema.safeParse(decode(payload));
      if (!scope.success) return;
      for (const frame of latest(scope.data)) publish(scope.data, frame);
    });
  }
  return { publish, receiveRequests };
}

/** Runs in the API process. Wake the stream only when a complete, newer snapshot arrives. */
export async function listenForRunPreviews(db: Db, listen: Listen, scope: Scope,
  receive: (frame: ReturnType<typeof richUiPreviewFrame>) => void) {
  if (!scopeSchema.safeParse(scope).success) return;
  const versions = new Map<string, number>();
  const partial = new Map<string, { version: number; chunks: string[]; total: number }>();
  const visible = new Set<string>();
  let ready = false;
  const request = () => { void notifyRunPreview(db, requests, [JSON.stringify(scope)]).catch(() => {}); };
  const subscription = await listen(updates, (payload) => {
    const packet = packetSchema.safeParse(decode(payload));
    if (!packet.success) return;
    const [incoming, id, version, index, total, chunk] = packet.data;
    if (incoming.userId !== scope.userId || incoming.threadId !== scope.threadId || incoming.runId !== scope.runId ||
      version <= (versions.get(id) ?? 0)) return;
    if (index === 0) {
      if (!versions.has(id) && !partial.has(id) && partial.size + versions.size >= A2UI_MAX_SURFACES) return;
      partial.set(id, { version, chunks: [], total });
    }
    const item = partial.get(id);
    if (!item || item.version !== version || item.total !== total || item.chunks.length !== index) return;
    item.chunks.push(chunk);
    if (item.chunks.length !== total) return;
    partial.delete(id);
    const bytes = Buffer.from(item.chunks.join(""), "base64");
    if (bytes.length > MAX_BYTES) return;
    let content: unknown;
    try { content = JSON.parse(bytes.toString("utf8")); } catch { return; }
    const preview = readRichUiPreview({ type: "ACTIVITY_SNAPSHOT", activityType: A2UI_PREVIEW_ACTIVITY, messageId: id, replace: true, content });
    if (!preview || preview.runId !== scope.runId || bytes.length > byteLimit(preview)) return;
    versions.set(id, version);
    if (preview.status === "removed") visible.delete(id);
    else visible.add(id);
    receive(richUiPreviewFrame(preview));
  }, () => {
    // A notification connection can lose a tombstone. Clear the current view and ask the worker.
    for (const surfaceId of visible) receive(richUiPreviewFrame({ surfaceId, runId: scope.runId, status: "removed" }));
    visible.clear();
    versions.clear();
    partial.clear();
    ready = true;
    request();
  });
  if (!ready) request();
  return subscription;
}
