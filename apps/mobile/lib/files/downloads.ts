import { type Attachment, ARTIFACT_INLINE_MAX_BYTES } from "@ownbot/contracts";
import { Directory, File } from "expo-file-system";
import type { HostRequest } from "../api/host";
import { HostResponseError } from "../api/json";
import { savedRoot } from "../saved/files";
import { filesToDelete } from "./budget";

const KEPT_BYTES = 100 * 1024 * 1024;
const folder = () => new Directory(savedRoot(), "files");
const pending = new Map<string, Promise<string>>();

function makeRoom(incoming: number) {
  const entries = folder().list().flatMap((entry) => entry instanceof Directory
    ? [{ entry, size: entry.size ?? 0, usedAt: entry.info().modificationTime ?? 0 }] : []);
  for (const { entry } of filesToDelete(entries, incoming, KEPT_BYTES)) entry.delete();
}

/** The file's address on the phone. It is downloaded once and kept until room is needed or the session ends. */
export function downloadAttachment(request: HostRequest, file: Attachment, session: AbortSignal): Promise<string> {
  const target = new File(folder(), file.artifactId, file.name);
  if (target.exists && target.size === file.sizeBytes) return Promise.resolve(target.uri);
  return store(request, `/api/artifacts/${encodeURIComponent(file.artifactId)}/content`, target, session);
}

/** A file from a bot's computer. It can change there, so it is read again each time. */
export function downloadWorkspaceFile(request: HostRequest, path: string, name: string, session: AbortSignal): Promise<string> {
  return store(request, path, new File(folder(), "workspace", name), session);
}

function store(request: HostRequest, path: string, target: File, session: AbortSignal): Promise<string> {
  const running = pending.get(path);
  if (running) return running;
  const download = (async () => {
    const response = await request(path, { signal: session });
    if (!response.ok) throw new HostResponseError(response.status);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > ARTIFACT_INLINE_MAX_BYTES) throw new Error("The file is larger than OwnBot allows.");
    session.throwIfAborted();
    folder().create({ idempotent: true, intermediates: true });
    makeRoom(bytes.byteLength);
    target.parentDirectory.create({ idempotent: true });
    if (target.exists) target.delete();
    target.create();
    await target.write(bytes);
    // Signing out removes the folder. A write that ends after it must not leave the file behind.
    if (session.aborted) { if (target.exists) target.delete(); session.throwIfAborted(); }
    return target.uri;
  })();
  pending.set(path, download);
  void download.catch(() => undefined).finally(() => pending.delete(path));
  return download;
}
