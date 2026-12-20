import { DEFAULT_FILE_FREE_SPACE_RESERVE_BYTES } from "../../../packages/contracts/src/artifacts.ts";
import { statfs } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { SANDBOX_LIST_MAX_ENTRIES, SANDBOX_PATH_MAX_BYTES, type FileEntry } from "../../../packages/contracts/src/sandbox.ts";
import { WORKSPACE_PREVIEW_MAX_BYTES } from "../../../packages/contracts/src/sandbox-owner.ts";

const MAX_RECORDS = 100_000;
const KEEP_REVISIONS = 5;
const ARCHIVE_VERSION = 2;
const REVISION = /^([0-9]{13})-([a-f0-9-]{36})\.([a-z0-9-]{1,128})\.archive$/;
const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const DOT = Buffer.from(".");
const DOT_DOT = Buffer.from("..");
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface BackupScope { ownerKey: string; botId: string }
export class WorkspaceBackupError extends Error {
  constructor(readonly code: "not_found" | "too_large" | "backup_failed" | "insufficient_space") { super(code); }
}

type Entry = { path?: string } & ({ type: "directory" } | { type: "file"; size: number });
type ArchiveDirectory = { children: Set<string>; path?: string };

function decodeBase64(encoded: unknown): Buffer {
  if (typeof encoded !== "string") throw new WorkspaceBackupError("backup_failed");
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64") !== encoded) throw new WorkspaceBackupError("backup_failed");
  return bytes;
}

function validName(name: Buffer): boolean {
  // A component must fit a Linux path argument. The target filesystem enforces NAME_MAX.
  return name.length > 0 && name.length <= 4095 && !name.includes(0) && !name.includes(0x2f) &&
    !name.equals(DOT) && !name.equals(DOT_DOT);
}

function viewPath(parent: string | undefined, name: Buffer): string | undefined {
  if (parent === undefined || parent.length > SANDBOX_PATH_MAX_BYTES) return;
  try {
    const component = utf8.decode(name);
    return parent ? parent + "/" + component : component;
  } catch {
    // A byte-only name has no equivalent in the client file API. It stays in the archive.
    return;
  }
}

async function* archiveLines(path: string) {
  const buffer = Buffer.alloc(90_000);
  let length = 0;
  for await (const chunk of createReadStream(path)) {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      if (length + end - offset > buffer.length) throw new WorkspaceBackupError("backup_failed");
      length += chunk.copy(buffer, length, offset, end);
      if (newline >= 0) {
        yield buffer.toString("utf8", 0, length);
        length = 0;
      }
      offset = end + 1;
    }
  }
  if (length) yield buffer.toString("utf8", 0, length);
}

async function* records(path: string, withPaths = false): AsyncGenerator<Entry | { data: string }> {
  const legacyPaths = new Map<string, Entry["type"]>();
  const directories: ArchiveDirectory[] = [{ children: new Set(), path: withPaths ? "" : undefined }];
  let version = 1;
  let remaining = 0;
  let ended = false;
  let first = true;
  let entries = 0;
  for await (const line of archiveLines(path)) {
    if (ended || line.length > 90_000) {
      throw new WorkspaceBackupError("backup_failed");
    }
    const record = JSON.parse(line) as Record<string, unknown>;
    if (!record || typeof record !== "object" || Array.isArray(record)) throw new WorkspaceBackupError("backup_failed");
    if (first) {
      first = false;
      if (record.version === ARCHIVE_VERSION && Object.keys(record).length === 1) {
        version = ARCHIVE_VERSION;
        continue;
      }
    }
    if ("data" in record) {
      if (typeof record.data !== "string") throw new WorkspaceBackupError("backup_failed");
      const size = decodeBase64(record.data).length;
      if (size < 1 || size > remaining) throw new WorkspaceBackupError("backup_failed");
      remaining -= size;
      yield { data: record.data };
      continue;
    }
    if (remaining !== 0) throw new WorkspaceBackupError("backup_failed");
    if (record.end === true && Object.keys(record).length === 1) {
      ended = true;
      continue;
    }
    if (++entries > MAX_RECORDS) throw new WorkspaceBackupError("backup_failed");
    const { type, mode, size } = record;
    if ((type !== "directory" && type !== "file") ||
        typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o777) throw new WorkspaceBackupError("backup_failed");

    let entryPath: string | undefined;
    if (version === ARCHIVE_VERSION) {
      const { depth, name } = record;
      if (typeof name !== "string" || typeof depth !== "number" || !Number.isInteger(depth) ||
          depth < 0 || depth >= directories.length) throw new WorkspaceBackupError("backup_failed");
      const decoded = decodeBase64(name);
      if (!validName(decoded)) throw new WorkspaceBackupError("backup_failed");
      directories.length = depth + 1;
      const parent = directories[depth]!;
      if (parent.children.has(name)) throw new WorkspaceBackupError("backup_failed");
      parent.children.add(name);
      entryPath = viewPath(parent.path, decoded);
      if (type === "directory") directories.push({ children: new Set(), path: entryPath });
    } else {
      if (typeof record.path !== "string") throw new WorkspaceBackupError("backup_failed");
      const parts = record.path.split("/");
      const parent = parts.slice(0, -1).join("/");
      if (parts.some((part) => part === "" || part === "." || part === ".." || part.includes("\0")) || legacyPaths.has(record.path) ||
          (parent && legacyPaths.get(parent) !== "directory")) throw new WorkspaceBackupError("backup_failed");
      legacyPaths.set(record.path, type);
      if (withPaths) entryPath = record.path;
    }
    if (type === "file") {
      if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw new WorkspaceBackupError("backup_failed");
      remaining = size;
      yield { path: entryPath, type, size };
    } else {
      yield { path: entryPath, type };
    }
  }
  if (!ended) throw new WorkspaceBackupError("backup_failed");
}

export function createWorkspaceBackups(root: string, options: {
  reserveBytes?: number;
  write?: (file: Awaited<ReturnType<typeof open>>, bytes: Uint8Array) => Promise<void>;
} = {}) {
  function directory(scope: BackupScope) {
    if (!/^[a-f0-9]{64}$/.test(scope.ownerKey) || !ID.test(scope.botId)) throw new WorkspaceBackupError("not_found");
    return join(root, scope.ownerKey, scope.botId);
  }
  async function versions(scope: BackupScope) {
    const names = await readdir(directory(scope)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    return names.sort().reverse().flatMap((name) => {
      const parsed = REVISION.exec(name);
      return parsed ? [{ name, timestamp: Number(parsed[1]), id: parsed[2]!, volume: parsed[3]! }] : [];
    });
  }
  async function locate(scope: BackupScope, id?: string, volume?: string) {
    const match = (await versions(scope)).find((version) => (id === undefined || id === version.id) && (volume === undefined || volume === version.volume));
    if (!match) throw new WorkspaceBackupError("not_found");
    return join(directory(scope), match.name);
  }
  const syncDirectory = async (dir: string) => {
    const fd = await open(dir, "r");
    try { await fd.sync(); } finally { await fd.close(); }
  };
  async function readMarker(scope: BackupScope, name: string) {
    return readFile(join(directory(scope), name), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
  }
  async function writeMarker(scope: BackupScope, name: string, value: string) {
    const dir = directory(scope);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temporary = join(dir, `.${name}.partial`);
    const file = await open(temporary, "w", 0o600);
    try {
      try { await file.writeFile(value); await file.sync(); } finally { await file.close(); }
      await rename(temporary, join(dir, name));
      await syncDirectory(dir);
    } finally { await rm(temporary, { force: true }); }
  }
  // The supervisor serializes requests for a bot, including collection and pointer publication.
  return {
    async revisions(scope: BackupScope) {
      return (await versions(scope)).slice(0, KEEP_REVISIONS)
        .map(({ timestamp, id }) => ({ id, savedAt: new Date(timestamp).toISOString() }));
    },
    async save(scope: BackupScope, id: string, source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, volume = "base") {
      if (!ID.test(id) || !/^[a-z0-9-]{1,128}$/.test(volume)) throw new WorkspaceBackupError("not_found");
      const dir = directory(scope);
      const previous = await versions(scope);
      if (previous.some((version) => version.id === id)) return;
      const timestamp = Math.max(Date.now(), (previous[0]?.timestamp ?? 0) + 1);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const reserve = options.reserveBytes ?? DEFAULT_FILE_FREE_SPACE_RESERVE_BYTES;
      const activeWrites = async (bytes: number) => {
        const free = await statfs(dir);
        if (free.bsize * free.bavail < reserve + bytes) throw new WorkspaceBackupError("insufficient_space");
      };
      await activeWrites(0);
      const temporary = join(dir, `.${id}.${volume}.partial`);
      const file = await open(temporary, "wx", 0o600);
      try {
        try {
          for await (const bytes of source) {
            for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
              const chunk = bytes.subarray(offset, offset + 64 * 1024);
              await activeWrites(chunk.length);
              if (options.write) await options.write(file, chunk);
              else await file.writeFile(chunk);
            }
          }
          await file.sync();
        } finally { await file.close(); }
        for await (const _record of records(temporary)) { /* Validate the entire transfer before publication. */ }
        await rename(temporary, join(dir, `${timestamp}-${id}.${volume}.archive`));
        await syncDirectory(dir);
      } finally {
        await rm(temporary, { force: true });
      }
      await Promise.all(previous.slice(KEEP_REVISIONS - 1).map(({ name }) => rm(join(dir, name), { force: true }).catch(() => {})));
    },
    async archive(scope: BackupScope, id: string) {
      const path = await locate(scope, id);
      return (async function* () { yield* createReadStream(path); })();
    },
    async list(scope: BackupScope, path: string, volume = "base") {
      const archive = await locate(scope, undefined, volume);
      const entries: FileEntry[] = [];
      const prefix = path === "." ? "" : `${path}/`;
      let exists = path === ".";
      let bytes = 2;
      for await (const record of records(archive, true)) {
        if (!("path" in record) || record.path === undefined) continue;
        if (record.type === "directory" && record.path === path) exists = true;
        if (!record.path.startsWith(prefix) || record.path.slice(prefix.length).includes("/")) continue;
        const entry = { path: record.path.slice(prefix.length), type: record.type, ...("size" in record ? { size: record.size } : {}) };
        bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
        if (entries.length >= SANDBOX_LIST_MAX_ENTRIES || bytes > 64 * 1024) return { entries, truncated: true };
        entries.push(entry);
      }
      if (!exists) throw new WorkspaceBackupError("not_found");
      return { entries, truncated: false };
    },
    async preview(scope: BackupScope, path: string, volume = "base") {
      const archive = await locate(scope, undefined, volume);
      let content: Buffer | undefined;
      let offset = 0;
      for await (const record of records(archive, true)) {
        if ("data" in record && content) offset += Buffer.from(record.data, "base64").copy(content, offset);
        if ("path" in record && record.path === path && record.type === "file") {
          if (record.size > WORKSPACE_PREVIEW_MAX_BYTES) throw new WorkspaceBackupError("too_large");
          content = Buffer.alloc(record.size);
        }
        if (content && offset === content.length) return content;
      }
      throw new WorkspaceBackupError("not_found");
    },
    async selection(scope: BackupScope): Promise<string | undefined> {
      const id = await readMarker(scope, "workspace");
      if (id !== undefined && !ID.test(id)) throw new WorkspaceBackupError("backup_failed");
      return id;
    },
    select: (scope: BackupScope, id: string) => writeMarker(scope, "workspace", id),
    async maintenanceFence(scope: BackupScope) {
      const value = await readMarker(scope, "fence");
      if (value === undefined) return { generation: 0, fence: 0 };
      const fields = /^(\d+)\.(\d+)$/.exec(value);
      if (!fields) throw new WorkspaceBackupError("backup_failed");
      const generation = Number(fields[1]);
      const fence = Number(fields[2]);
      if (!Number.isSafeInteger(generation) || !Number.isSafeInteger(fence)) throw new WorkspaceBackupError("backup_failed");
      return { generation, fence };
    },
    fenceMaintenance: (scope: BackupScope, generation: number, fence: number) => writeMarker(scope, "fence", `${generation}.${fence}`),
  };
}
