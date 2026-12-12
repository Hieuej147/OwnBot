import { createReadStream } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { SANDBOX_LIST_MAX_ENTRIES, relativePathProblem, type FileEntry } from "../../../packages/contracts/src/sandbox.ts";
import { OWNER_FILE_MAX_BYTES } from "../../../packages/contracts/src/sandbox-owner.ts";

const MAX_ARCHIVE_BYTES = 512 * 1024 ** 2;
const MAX_RECORDS = 100_000;
const KEEP_REVISIONS = 5;
const REVISION = /^([0-9]{13})-([a-f0-9-]{36})\.([a-z0-9-]{1,128})\.archive$/;
const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export interface BackupScope { ownerKey: string; botId: string }
export class WorkspaceBackupError extends Error {
  constructor(readonly code: "not_found" | "too_large" | "backup_failed") { super(code); }
}

type Record = { end: true } | { data: string } |
  { path: string; mode: number; type: "directory" } |
  { path: string; mode: number; type: "file"; size: number };

async function* records(path: string) {
  const stream = createReadStream(path);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const paths = new Map<string, "file" | "directory">();
  let remaining = 0;
  let ended = false;
  let count = 0;
  try {
    for await (const line of lines) {
      if (ended || line.length > 90_000 || ++count > MAX_RECORDS) throw new WorkspaceBackupError("backup_failed");
      const record = JSON.parse(line) as Record;
      if ("data" in record) {
        const size = Buffer.from(record.data, "base64").length;
        if (size < 1 || size > remaining) throw new WorkspaceBackupError("backup_failed");
        remaining -= size;
      } else {
        if (remaining !== 0) throw new WorkspaceBackupError("backup_failed");
        if ("end" in record) {
          if (record.end !== true) throw new WorkspaceBackupError("backup_failed");
          ended = true;
        } else {
          const parts = record.path.split("/");
          const parent = parts.slice(0, -1).join("/");
          if (relativePathProblem(record.path) || parts.some((part) => part === "." || part === "") || paths.has(record.path) ||
              (parent && paths.get(parent) !== "directory") || !Number.isInteger(record.mode) || record.mode < 0 || record.mode > 0o777 ||
              (record.type !== "directory" && record.type !== "file")) throw new WorkspaceBackupError("backup_failed");
          paths.set(record.path, record.type);
          if (record.type === "file") {
            if (!Number.isSafeInteger(record.size) || record.size < 0) throw new WorkspaceBackupError("backup_failed");
            remaining = record.size;
          }
        }
      }
      yield record;
    }
    if (!ended) throw new WorkspaceBackupError("backup_failed");
  } finally {
    lines.close();
    stream.destroy();
  }
}

export function createWorkspaceBackups(root: string, options: {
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
      const temporary = join(dir, ".archive.partial");
      const file = await open(temporary, "w", 0o600);
      try {
        let size = 0;
        try {
          for await (const bytes of source) {
            size += bytes.byteLength;
            if (size > MAX_ARCHIVE_BYTES) throw new WorkspaceBackupError("too_large");
            if (options.write) await options.write(file, bytes);
            else await file.writeFile(bytes);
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
      for await (const record of records(archive)) {
        if (!("path" in record)) continue;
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
      for await (const record of records(archive)) {
        if ("data" in record && content) offset += Buffer.from(record.data, "base64").copy(content, offset);
        if ("path" in record && record.path === path && record.type === "file") {
          if (record.size > OWNER_FILE_MAX_BYTES) throw new WorkspaceBackupError("too_large");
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
