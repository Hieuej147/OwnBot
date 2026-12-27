import { closeSync, constants, createReadStream, fstatSync, ftruncateSync, lstatSync, mkdirSync, readSync, readdirSync, unlinkSync, writeSync, statfsSync } from "node:fs";
import {
  type ComputerError,
  type FileEntry,
  SANDBOX_LIST_MAX_DEPTH,
  SANDBOX_LIST_MAX_ENTRIES,
  relativePathProblem,
} from "../../../packages/contracts/src/sandbox.ts";
import { DEFAULT_FILE_FREE_SPACE_RESERVE_BYTES, fileByteSetting } from "../../../packages/contracts/src/artifacts.ts";

export function workspaceFreeBytes(path: string) {
  const { bavail, bsize } = statfsSync(path);
  return bavail * bsize;
}

export function workspaceReserveBytes() {
  return fileByteSetting(process.env.FILE_FREE_SPACE_RESERVE_BYTES, DEFAULT_FILE_FREE_SPACE_RESERVE_BYTES, "FILE_FREE_SPACE_RESERVE_BYTES");
}
import { O_PATH, type Guard } from "./guard.ts";

/** A refused or failed file request: one of the API's fixed errors, never the system's text. */
export class WorkspaceError extends Error {
  // A plain field: Node runs this file by type stripping, which has no parameter properties.
  readonly code: ComputerError;
  constructor(code: ComputerError) {
    super(code);
    this.code = code;
    this.name = "WorkspaceError";
  }
}

/** Largest listing response, in bytes of its JSON. */
const LIST_RESPONSE_MAX_BYTES = 64 * 1024;

const ERRNO_CODES: Readonly<Record<string, ComputerError>> = {
  ENOENT: "not_found",
  ENOTDIR: "not_a_directory",
  EISDIR: "not_a_file",
  // A symlink, a magic link, another mount, an escape, a FIFO without a peer: refused.
  ELOOP: "path_refused",
  EXDEV: "path_refused",
  EACCES: "path_refused",
  EPERM: "path_refused",
  ENXIO: "path_refused",
  ENAMETOOLONG: "path_refused",
  EINVAL: "path_refused",
  ENOSPC: "insufficient_space",
  EEXIST: "already_exists",
};

function fail(error: unknown): never {
  if (error instanceof WorkspaceError) throw error;
  const code = (error as { code?: unknown } | null)?.code;
  throw new WorkspaceError(typeof code === "string" ? (ERRNO_CODES[code] ?? "failed") : "failed");
}

/**
 * Confinement layers 1 and 2: the shared lexical rules, then a normal form
 * relative to the workspace ("." for itself) with `.` segments and a trailing slash dropped. The
 * kernel does layer 3 (Guard.openBeneath).
 */
export function confinedPath(path: string): string {
  if (relativePathProblem(path) !== null) throw new WorkspaceError("path_refused");
  const segments = path.split("/").filter((segment) => segment !== "" && segment !== ".");
  return segments.length === 0 ? "." : segments.join("/");
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** `bytes` as text when it is UTF-8 without NUL; when `cut`, a split code point at the end is dropped. */
function utf8Text(bytes: Buffer, cut: boolean): string {
  let end = bytes.length;
  if (cut) {
    // Back up over at most 3 continuation bytes and the lead byte of an incomplete sequence.
    let start = end - 1;
    while (start > 0 && end - start < 4 && (bytes[start]! & 0xc0) === 0x80) start -= 1;
    const lead = bytes[start];
    const width = lead === undefined ? 0 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (start + width > end) end = start;
  }
  const kept = bytes.subarray(0, end);
  if (kept.includes(0)) throw new WorkspaceError("binary_unsupported");
  try {
    return UTF8.decode(kept);
  } catch {
    throw new WorkspaceError("binary_unsupported");
  }
}

export interface Workspace {
  verifyNativePath(path: string, allowMissing: boolean): void;
  list(path: string, recursive?: boolean): { entries: FileEntry[]; truncated: boolean };
  read(path: string, maxBytes: number): { content: string; truncated: boolean };
  download(path: string, maxBytes?: number): { size: number; stream: ReturnType<typeof createReadStream> | null };
  write(path: string, content: string, append: boolean): { bytes: number };
  writeRaw(path: string, bytes: AsyncIterable<Uint8Array>, sizeBytes: number, signal: AbortSignal, options?: {
    createAttachmentFolders?: boolean;
    expiresAt?: number | (() => number);
  }): Promise<{ bytes: number }>;
  /** Opens a directory of the workspace for a command's cwd; the caller closes it. */
  openDirectory(path: string): number;
}

/**
 * The file API over the workspace directory open at `rootFd`: every open goes through the
 * guard's openat2 beneath that fd (no symlink at all, no magic link, no other mount, no escape),
 * then the opened fd is checked (fstat) before anything is read, truncated or written: no
 * pathname is opened twice. Listing never follows a symlink and is bounded in depth, entries and
 * size.
 */
export function createWorkspace(guard: Guard, rootFd: number, space: {
  reserveBytes?: number; freeBytes?: () => number;
} = {}): Workspace {
  const reserve = space.reserveBytes ?? workspaceReserveBytes();
  const free = space.freeBytes ?? (() => workspaceFreeBytes(`/proc/self/fd/${rootFd}`));
  let reserved = 0;
  const assertSpace = (bytes: number) => {
    if (free() < reserve + reserved + bytes) throw new WorkspaceError("insufficient_space");
  };
  const open = (dirfd: number, path: string, flags: number, mode = 0): number => {
    try {
      return guard.openBeneath(dirfd, path, flags, mode);
    } catch (error) {
      fail(error);
    }
  };
  const withFd = <T>(fd: number, use: (fd: number) => T): T => {
    try {
      return use(fd);
    } catch (error) {
      fail(error);
    } finally {
      closeSync(fd);
    }
  };

  return {
    verifyNativePath(path, allowMissing) {
      const target = confinedPath(path);
      let candidate = target;
      for (;;) {
        let fd: number;
        try {
          fd = open(rootFd, candidate, O_PATH);
        } catch (error) {
          // A create may name missing parents. Verify the nearest existing ancestor.
          if (!allowMissing || !(error instanceof WorkspaceError) || error.code !== "not_found" || candidate === ".") throw error;
          const slash = candidate.lastIndexOf("/");
          candidate = slash < 0 ? "." : candidate.slice(0, slash);
          continue;
        }
        return withFd(fd, (opened) => {
          const info = fstatSync(opened);
          // O_PATH can describe a final symlink without following it. Reject it and
          // multiply-linked files, whose other names cannot be confined by openat2.
          if (info.isDirectory() || (candidate === target && info.isFile() && info.nlink === 1)) return;
          throw new WorkspaceError("path_refused");
        });
      }
    },

    list(path, recursive = true) {
      const entries: FileEntry[] = [];
      let size = 2;
      let truncated = false;
      const walk = (dirFd: number, prefix: string, depth: number): void => {
        // Read through our own fd's magic link: the directory opened beneath the root, nothing else.
        const names = readdirSync(`/proc/self/fd/${dirFd}`, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
        for (const dirent of names) {
          if (!recursive && relativePathProblem(dirent.name) !== null) continue;
          if (entries.length >= SANDBOX_LIST_MAX_ENTRIES) {
            truncated = true;
            return;
          }
          const relative = prefix === "." ? dirent.name : `${prefix}/${dirent.name}`;
          const type = dirent.isFile() ? "file" : dirent.isDirectory() ? "directory" : "other";
          const entry: FileEntry = { path: relative, type };
          if (type === "file") {
            const info = lstatSync(`/proc/self/fd/${dirFd}/${dirent.name}`, { throwIfNoEntry: recursive });
            if (!info) continue;
            entry.size = info.size;
          }
          size += Buffer.byteLength(JSON.stringify(entry)) + 1;
          if (size > LIST_RESPONSE_MAX_BYTES) {
            truncated = true;
            return;
          }
          entries.push(entry);
          if (type !== "directory" || !recursive) continue;
          if (depth + 1 > SANDBOX_LIST_MAX_DEPTH) {
            truncated = true;
            continue;
          }
          let child: number;
          try {
            child = guard.openBeneath(dirFd, dirent.name, constants.O_RDONLY | constants.O_DIRECTORY, 0);
          } catch {
            // Swapped for a symlink or gone since it was read: not followed.
            continue;
          }
          try {
            walk(child, relative, depth + 1);
          } finally {
            closeSync(child);
          }
          if (truncated && entries.length >= SANDBOX_LIST_MAX_ENTRIES) return;
        }
      };
      const target = confinedPath(path);
      withFd(open(rootFd, target, constants.O_RDONLY | constants.O_DIRECTORY), (fd) => walk(fd, ".", 0));
      return { entries, truncated };
    },

    download(path, maxBytes = Number.MAX_SAFE_INTEGER) {
      const fd = open(rootFd, confinedPath(path), constants.O_RDONLY);
      try {
        const info = fstatSync(fd);
        if (!info.isFile()) throw new WorkspaceError("not_a_file");
        if (info.size > maxBytes) throw new WorkspaceError("too_large");
        if (info.size > 0) return { size: info.size, stream: createReadStream("", { fd, start: 0, end: info.size - 1 }) };
      } catch (error) {
        closeSync(fd);
        fail(error);
      }
      closeSync(fd);
      return { size: 0, stream: null };
    },

    read(path, maxBytes) {
      return withFd(open(rootFd, confinedPath(path), constants.O_RDONLY), (fd) => {
        if (!fstatSync(fd).isFile()) throw new WorkspaceError("not_a_file");
        const buffer = Buffer.alloc(maxBytes + 1);
        let length = 0;
        while (length < buffer.length) {
          const read = readSync(fd, buffer, length, buffer.length - length, null);
          if (read === 0) break;
          length += read;
        }
        const truncated = length > maxBytes;
        return { content: utf8Text(buffer.subarray(0, Math.min(length, maxBytes)), truncated), truncated };
      });
    },

    write(path, content, append) {
      const target = confinedPath(path);
      if (target === ".") throw new WorkspaceError("not_a_file");
      const bytes = Buffer.from(content, "utf8");
      assertSpace(bytes.length);
      const flags = constants.O_WRONLY | constants.O_CREAT | (append ? constants.O_APPEND : 0);
      return withFd(open(rootFd, target, flags, 0o644), (fd) => {
        // Checked on the opened fd before anything changes: a FIFO, device or directory is refused.
        if (!fstatSync(fd).isFile()) throw new WorkspaceError("not_a_file");
        if (!append) ftruncateSync(fd, 0);
        let written = 0;
        while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
        return { bytes: written };
      });
    },

    async writeRaw(path, chunks, sizeBytes, signal, { createAttachmentFolders = true, expiresAt } = {}) {
      const target = confinedPath(path);
      if (target === ".") throw new WorkspaceError("not_a_file");
      const assertActive = () => {
        const expiry = typeof expiresAt === "function" ? expiresAt() : expiresAt;
        if (signal.aborted || (expiry !== undefined && expiry <= Date.now())) throw new WorkspaceError("authority_refused");
      };
      assertActive();
      // Only the server's attachment layout gets automatic parent directories.
      const attachmentFolder = /^attachments\/([0-9a-f]{8})\/[^/]+$/.exec(target)?.[1];
      if (attachmentFolder && createAttachmentFolders) {
        const ensure = (parent: number, name: string) => {
          try { mkdirSync(`/proc/self/fd/${parent}/${name}`, { mode: 0o700 }); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") fail(error); }
        };
        ensure(rootFd, "attachments");
        withFd(open(rootFd, "attachments", constants.O_RDONLY | constants.O_DIRECTORY), (parent) => ensure(parent, attachmentFolder));
      }
      // The guard adds O_NOFOLLOW and O_NONBLOCK to every open.
      const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
      const split = target.lastIndexOf("/");
      const name = target.slice(split + 1);
      // Keep symlinks in the parent path as intermediate components so the guard reports ELOOP.
      const parent = split < 0 ? rootFd : open(rootFd, `${target.slice(0, split)}/.`, constants.O_RDONLY | constants.O_DIRECTORY);
      let remaining = 0;
      try {
        if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) throw new WorkspaceError("invalid_request");
        assertSpace(sizeBytes);
        remaining = sizeBytes;
        reserved += remaining;
        let fd: number;
        try {
          fd = open(parent, name, flags, 0o600);
        } catch (error) {
          if (error instanceof WorkspaceError && error.code === "already_exists") {
            withFd(open(parent, name, constants.O_RDONLY), (existing) => {
              if (!fstatSync(existing).isFile()) throw new WorkspaceError("not_a_file");
            });
          }
          throw error;
        }
        try {
          const opened = fstatSync(fd);
          if (!opened.isFile()) throw new WorkspaceError("not_a_file");
          let written = 0;
          for await (const chunk of chunks) {
            assertActive();
            if (written + chunk.length > sizeBytes) throw new WorkspaceError("too_large");
            let offset = 0;
            while (offset < chunk.length) {
              assertSpace(0);
              const count = writeSync(fd, chunk, offset, Math.min(64 * 1024, chunk.length - offset));
              remaining -= count;
              reserved -= count;
              if (!count) throw new WorkspaceError("failed");
              offset += count;
            }
            written += chunk.length;
          }
          assertActive();
          if (written !== sizeBytes) throw new WorkspaceError("failed");
          return { bytes: written };
        } catch (error) {
          // Use the pinned parent and leave a replacement entry alone.
          const entry = `/proc/self/fd/${parent}/${name}`;
          const current = lstatSync(entry, { throwIfNoEntry: false });
          const opened = fstatSync(fd);
          if (current?.dev === opened.dev && current.ino === opened.ino) unlinkSync(entry);
          fail(error);
        } finally {
          closeSync(fd);
        }
      } catch (error) {
        fail(error);
      } finally {
        reserved -= remaining;
        if (parent !== rootFd) closeSync(parent);
      }
    },

    openDirectory(path) {
      return open(rootFd, confinedPath(path), constants.O_RDONLY | constants.O_DIRECTORY);
    },
  };
}
