import { createHmac } from "node:crypto";
import { closeSync, constants, linkSync, lstatSync, truncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, Readable, Writable } from "node:stream";
import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { WORKSPACE_PREVIEW_MAX_BYTES } from "../../../packages/contracts/src/sandbox-owner.ts";
import { AGENT_NAMED_KEY, type ProcessFrame, SANDBOX_BODY_MAX_BYTES, SANDBOX_FRAME_MAX_BYTES, SANDBOX_OUTPUT_MAX_BYTES, type SandboxAuthority, authorityPayload } from "../../../packages/contracts/src/sandbox.ts";
import { readTeamKey } from "./agent-stdio.ts";
import { createAuthorityCheck } from "./authority.ts";
import { type Guard, hardenProcess, loadGuard } from "./guard.ts";
import { readyFields, createComputerServer } from "./server.ts";
import { COMMAND_ENV, runCommand } from "./shell.ts";
import { WorkspaceError, confinedPath, createWorkspace } from "./workspace.ts";

/**
 * The agent-computer's own checks, on the host. Layer 3 of path confinement needs the native guard:
 * OWNBOT_TEST_GUARD=<path to a built ownbot_guard.node> runs those tests against it (the Docker
 * tests always do). Commands here are fixed literals run by /bin/bash in a temp directory.
 */
const guardPath = process.env.OWNBOT_TEST_GUARD;
const BOT = "11111111-1111-4111-8111-111111111111";
const TOKEN = "c".repeat(64);

/**
 * A realpath-then-open guard: what a JS-only implementation does (OpenBot workspace.ts). It checks
 * a path, then opens it by name again — `between` runs in that gap (the test's barrier). Used only
 * to show the race test catches it.
 */
function unsafeGuard(root: string, between: () => void = () => {}): Guard {
  return {
    disableDump() {},
    isDumpable: () => 0,
    probe: () => true,
    openBeneath(_dirfd, path, flags, mode) {
      const resolved = realpathSync(join(root, path));
      if (!resolved.startsWith(realpathSync(root))) throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
      between();
      return openSync(join(root, path), flags | constants.O_NONBLOCK, mode);
    },
  };
}

let root: string;
let outside: string;

test("Team CLI credentials reject symlink and non-key content instead of falling back to legacy state", () => {
  const credential = join(root, "projected-key");
  const legacy = join(outside, "legacy-state");
  writeFileSync(legacy, "OPENAI_API_KEY=fixture-legacy");
  symlinkSync(legacy, credential);
  expect(() => readTeamKey(AGENT_NAMED_KEY, credential)).toThrow();
  rmSync(credential);
  writeFileSync(credential, "HOME=/workspace");
  expect(() => readTeamKey(AGENT_NAMED_KEY, credential)).toThrow("Invalid Team provider key");
  writeFileSync(credential, "OPENAI_API_KEY=fixture-key");
  expect(readTeamKey(AGENT_NAMED_KEY, credential)).toEqual({ OPENAI_API_KEY: "fixture-key" });
});
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ownbot-ws-"));
  outside = mkdtempSync(join(tmpdir(), "ownbot-outside-"));
  writeFileSync(join(outside, "secret.txt"), "OUTSIDE");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("image runtime", () => {
  test("every source the image runs is plain type-strippable TypeScript (node runs it without a build)", () => {
    const dir = join(import.meta.dirname, ".");
    const files = [...readdirSync(dir).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts")).map((name) => join(dir, name)), join(dir, "../../../packages/contracts/src/sandbox.ts")];
    for (const file of files) expect(() => stripTypeScriptTypes(readFileSync(file, "utf8")), file).not.toThrow();
  });
});

describe("path layers 1 and 2", () => {
  test("absolute, parent, backslash, drive, UNC, NUL, empty segments and long paths are refused before any open", () => {
    for (const path of ["/etc/passwd", "../x", "a/../../x", "a\\b", "C:\\x", "\\\\server\\share", "a\u0000b", "a//b", "", "x".repeat(1025)]) {
      expect(() => confinedPath(path), path).toThrow(WorkspaceError);
    }
    expect(confinedPath(".")).toBe(".");
    expect(confinedPath("./src/./a.ts")).toBe("src/a.ts");
    expect(confinedPath("src/")).toBe("src");
    // Not a prefix check: a sibling named like the workspace is just a relative name.
    expect(confinedPath("workspace-other/a")).toBe("workspace-other/a");
  });
});

describe("owner workspace files", () => {
  function uploadGuard() {
    if (guardPath) return loadGuard(guardPath);
    const guard = unsafeGuard(root);
    guard.openBeneath = (parent, path, flags, mode) => {
      const segments = path.split("/");
      const name = segments.pop()!;
      let directory = parent;
      try {
        for (const segment of segments) {
          const next = openSync(`/proc/self/fd/${directory}/${segment}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          if (directory !== parent) closeSync(directory);
          directory = next;
        }
        return openSync(`/proc/self/fd/${directory}/${name}`, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, mode);
      } finally {
        if (directory !== parent) closeSync(directory);
      }
    };
    return guard;
  }

  test("parity raw uploads round trip binary bytes and clean up partial destinations on abort", async () => {
    const rootFd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
    const workspace = createWorkspace(uploadGuard(), rootFd);
    const bytes = Buffer.from([0, 255, 1]);
    const chunks = () => (async function* () { yield bytes; })();
    try {
      await expect(workspace.writeRaw("binary", chunks(), bytes.length, new AbortController().signal)).resolves.toEqual({ bytes: 3 });
      expect(Buffer.concat(await workspace.download("binary").stream!.toArray())).toEqual(bytes);
      symlinkSync(join(outside, "secret.txt"), join(root, "link"));
      symlinkSync(outside, join(root, "linked-parent"));
      await expect(workspace.writeRaw("link", chunks(), bytes.length, new AbortController().signal)).rejects.toMatchObject({ code: "path_refused" });
      await expect(workspace.writeRaw("linked-parent/new", chunks(), bytes.length, new AbortController().signal)).rejects.toMatchObject({
        code: expect.stringMatching(/^(path_refused|not_a_directory)$/),
      });
      await expect(workspace.writeRaw("../outside", chunks(), bytes.length, new AbortController().signal)).rejects.toMatchObject({ code: "path_refused" });
      await expect(workspace.writeRaw("binary", chunks(), bytes.length, new AbortController().signal)).rejects.toMatchObject({ code: "already_exists" });
      for (const size of [bytes.length, bytes.length + 1]) {
        const abort = new AbortController();
        const partial = (async function* () {
          yield bytes;
          abort.abort();
        })();
        await expect(workspace.writeRaw("partial", partial, size, abort.signal)).rejects.toMatchObject({ code: "authority_refused" });
      }
      await expect(workspace.writeRaw("expired", chunks(), bytes.length, new AbortController().signal, {
        expiresAt: Date.now() - 1,
      })).rejects.toMatchObject({ code: "authority_refused" });
      expect(readdirSync(root).sort()).toEqual(["binary", "link", "linked-parent"]);
      expect(readdirSync(outside)).toEqual(["secret.txt"]);
    } finally {
      closeSync(rootFd);
    }
  });

  test("parity upload HTTP waits for chunked EOF and rejects short, oversized, and expired writes", async () => {
    const rootFd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
    const server = createComputerServer({
      token: TOKEN, workspace: createWorkspace(uploadGuard(), rootFd), checkAuthority: () => false,
      health: () => ({ ready: true, guard: true, offline: true, proxy: true, workspace: true }),
    });
    const bytes = Buffer.from([0, 255, 1]);
    async function upload(path: string, size: number, body: Buffer, expiresAt = Date.now() + 30_000) {
      const response: Buffer[] = [];
      const socket = new Duplex({
        read() {},
        write(chunk: Buffer, _encoding, callback) { response.push(chunk); callback(); },
      });
      const done = once(socket, "finish", { signal: AbortSignal.timeout(5_000) });
      try {
        server.emit("connection", socket);
        socket.push(Buffer.from([
          "POST /v1/owner-files/upload HTTP/1.1", "Host: computer", "Connection: close", "Transfer-Encoding: chunked",
          `Authorization: Bearer ${TOKEN}`, `x-ownbot-path: ${Buffer.from(path).toString("base64url")}`,
          `x-ownbot-upload-size: ${size}`, `x-ownbot-expires-at: ${expiresAt}`, "", "",
        ].join("\r\n")));
        if (body.length) socket.push(Buffer.concat([Buffer.from(`${body.length.toString(16)}\r\n`), body, Buffer.from("\r\n")]));
        socket.push("0\r\n\r\n");
        await done;
        return Number(Buffer.concat(response).toString().split(" ")[1]);
      } finally {
        socket.destroy();
      }
    }
    try {
      expect(await upload("bytes + %.bin", bytes.length, bytes)).toBe(200);
      expect(readFileSync(join(root, "bytes + %.bin"))).toEqual(bytes);
      expect(await upload("empty", 0, Buffer.alloc(0))).toBe(200);
      expect(readFileSync(join(root, "empty"))).toHaveLength(0);
      expect(await upload("short", bytes.length + 1, bytes)).toBe(500);
      expect(await upload("overrun", bytes.length - 1, bytes)).toBe(413);
      expect(await upload("expired", bytes.length, bytes, Date.now() - 1)).toBe(403);
      expect(readdirSync(root).sort()).toEqual(["bytes + %.bin", "empty"]);
    } finally {
      server.close();
      closeSync(rootFd);
    }
  });

  test("lists one directory and streams only the opened file's original byte count", async () => {
    const rootFd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      const workspace = createWorkspace(unsafeGuard(root), rootFd);
      mkdirSync(join(root, "nested"));
      const path = join(root, "nested", "bytes");
      const original = Buffer.from([0, 255, 1]);
      writeFileSync(path, original);
      expect(workspace.list(".", false)).toEqual({ entries: [{ path: "nested", type: "directory" }], truncated: false });
      expect(workspace.list("nested", false).entries).toEqual([{ path: "bytes", type: "file", size: 3 }]);
      const { size, stream } = workspace.download("nested/bytes");
      writeFileSync(path, Buffer.concat([original, Buffer.from([2])]));
      expect(size).toBe(3);
      expect(Buffer.concat(await stream!.toArray())).toEqual(original);
    } finally {
      closeSync(rootFd);
    }
  });

  test("refuses absolute paths, traversal, escaping symlinks, directories and bounds explicit preview reads", () => {
    const rootFd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      const workspace = createWorkspace(unsafeGuard(root), rootFd);
      symlinkSync(outside, join(root, "escape"));
      writeFileSync(join(root, "large"), "");
      truncateSync(join(root, "large"), WORKSPACE_PREVIEW_MAX_BYTES + 1);
      writeFileSync(join(root, "empty"), "");
      for (const path of ["/etc/passwd", "../secret.txt", "escape/secret.txt"]) {
        expect(() => workspace.download(path), path).toThrow(expect.objectContaining({ code: "path_refused" }));
      }
      expect(() => workspace.list("escape", false)).toThrow(expect.objectContaining({ code: "path_refused" }));
      expect(() => workspace.download(".")).toThrow(expect.objectContaining({ code: "not_a_file" }));
      expect(() => workspace.download("large", WORKSPACE_PREVIEW_MAX_BYTES)).toThrow(expect.objectContaining({ code: "too_large" }));
      const large = workspace.download("large");
      expect(large.size).toBe(WORKSPACE_PREVIEW_MAX_BYTES + 1);
      large.stream?.destroy();
      expect(workspace.download("empty")).toEqual({ size: 0, stream: null });
    } finally {
      closeSync(rootFd);
    }
  });

  test("keeps file listing and downloads rooted in the actor's private workspace on Team", async () => {
    const shared = join(outside, "shared");
    mkdirSync(shared);
    writeFileSync(join(shared, "team.txt"), "Team file");
    writeFileSync(join(root, "mine.txt"), "My file");
    symlinkSync(shared, join(root, "shared-link"));
    symlinkSync(outside, join(root, "other-actor"));
    const rootFd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      const workspace = createWorkspace(unsafeGuard(root), rootFd);
      expect(workspace.list(".", false).entries.map(({ path }) => path)).toEqual(["mine.txt", "other-actor", "shared-link"]);
      const { stream } = workspace.download("mine.txt");
      expect(Buffer.concat(await stream!.toArray()).toString()).toBe("My file");
      for (const path of ["/team/shared", "../shared", "shared-link", "other-actor"]) {
        expect(() => workspace.list(path, false), path).toThrow(expect.objectContaining({ code: "path_refused" }));
      }
      for (const path of ["/team/shared/team.txt", "../shared/team.txt", "shared-link/team.txt", "other-actor/secret.txt"]) {
        expect(() => workspace.download(path), path).toThrow(expect.objectContaining({ code: "path_refused" }));
      }
    } finally {
      closeSync(rootFd);
    }
  });
});

describe.skipIf(!guardPath)("native workspace path confinement", () => {
  let guard: Guard;
  let rootFd: number;
  beforeEach(() => {
    guard = loadGuard(guardPath);
    rootFd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
  });
  afterEach(() => closeSync(rootFd));

  test("native path verification accepts regular files and create paths under safe parents", () => {
    const workspace = createWorkspace(guard, rootFd);
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "plain.txt"), "fixture");
    linkSync(join(outside, "secret.txt"), join(root, "hardlink"));
    symlinkSync(join(outside, "missing"), join(root, "dangling"));
    symlinkSync(outside, join(root, "outside"));
    symlinkSync("/proc/self/fd", join(root, "proc"));

    expect(() => workspace.verifyNativePath("src/plain.txt", false)).not.toThrow();
    expect(() => workspace.verifyNativePath("src/new-dir/new.txt", true)).not.toThrow();
    expect(() => workspace.verifyNativePath("src/new.txt", false)).toThrow(expect.objectContaining({ code: "not_found" }));
    for (const path of ["hardlink", "dangling", "outside/new.txt", "proc/0"]) {
      expect(() => workspace.verifyNativePath(path, true), path).toThrow(expect.objectContaining({ code: "path_refused" }));
    }
  });

  test("symlinks (final, ancestor, dangling, inside), FIFOs and escapes are refused; regular files work", () => {
    const workspace = createWorkspace(guard, rootFd);
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a.txt"), "Xin chào 🚀");
    symlinkSync(join(outside, "secret.txt"), join(root, "final"));
    symlinkSync(outside, join(root, "ancestor"));
    symlinkSync(join(root, "src", "a.txt"), join(root, "inside"));
    symlinkSync(join(root, "missing"), join(root, "dangling"));
    expect(workspace.read("src/a.txt", 1024)).toEqual({ content: "Xin chào 🚀", truncated: false });
    for (const path of ["final", "ancestor/secret.txt", "inside", "dangling"]) {
      expect(() => workspace.read(path, 1024), path).toThrow(expect.objectContaining({ code: "path_refused" }));
      expect(() => workspace.write(path, "pwned", false), path).toThrow(expect.objectContaining({ code: "path_refused" }));
    }
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("OUTSIDE");
    expect(lstatSync(join(root, "dangling")).isSymbolicLink()).toBe(true);
    expect(() => workspace.read("src", 10)).toThrow(expect.objectContaining({ code: "not_a_file" }));
    expect(() => workspace.read("nope.txt", 10)).toThrow(expect.objectContaining({ code: "not_found" }));
  });

  test("a FIFO or a binary file is refused without blocking; a cut read never splits a character", () => {
    const workspace = createWorkspace(guard, rootFd);
    writeFileSync(join(root, "bin"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]));
    expect(() => workspace.read("bin", 100)).toThrow(expect.objectContaining({ code: "binary_unsupported" }));
    writeFileSync(join(root, "vi.txt"), "ồồồ");
    expect(workspace.read("vi.txt", 4)).toEqual({ content: "ồ", truncated: true });
  });

  test("write truncates or appends a regular file only; listing never follows a symlink and is bounded", () => {
    const workspace = createWorkspace(guard, rootFd);
    expect(workspace.write("notes.md", "one", false)).toEqual({ bytes: 3 });
    workspace.write("notes.md", "+two", true);
    expect(readFileSync(join(root, "notes.md"), "utf8")).toBe("one+two");
    workspace.write("notes.md", "new", false);
    expect(readFileSync(join(root, "notes.md"), "utf8")).toBe("new");
    symlinkSync(outside, join(root, "out"));
    mkdirSync(join(root, "d"));
    writeFileSync(join(root, "d", "f.txt"), "x");
    const { entries } = workspace.list(".");
    expect(entries).toEqual([
      { path: "d", type: "directory" },
      { path: "d/f.txt", type: "file", size: 1 },
      { path: "notes.md", type: "file", size: 3 },
      { path: "out", type: "other" },
    ]);
    // A symlinked directory is never followed: openat2 refuses it (ENOTDIR with O_DIRECTORY|O_NOFOLLOW, else ELOOP).
    expect(() => workspace.list("out")).toThrow(expect.objectContaining({ code: expect.stringMatching(/^(path_refused|not_a_directory)$/) }));
  });

  test("raw endpoints round-trip binary files, refuse escapes and do not overwrite", async () => {
    const workspace = createWorkspace(guard, rootFd);
    const checkAuthority = createAuthorityCheck({ token: TOKEN, botId: BOT, generation: 1 });
    const server = createComputerServer({ token: TOKEN, workspace, checkAuthority,
      health: () => ({ ready: true, guard: true, offline: true, proxy: true, workspace: true }) });
    async function request(kind: "read" | "write", path: string, bytes: Buffer, maxBytes = 1024) {
      const now = Date.now();
      const authority: SandboxAuthority = { userId: crypto.randomUUID(), botId: BOT, runId: crypto.randomUUID(),
        generation: 1, fence: 1, operationId: crypto.randomUUID(), issuedAt: now, expiresAt: now + 30_000 };
      const signature = createHmac("sha256", TOKEN).update(authorityPayload(authority)).digest("hex");
      const body = kind === "read" ? Buffer.from(JSON.stringify({ authority, signature, path, maxBytes })) : bytes;
      const incoming = Object.assign(Readable.from(body.length ? [body] : []), {
        method: "POST", url: `/files/${kind}-raw`, complete: true,
        headers: { authorization: `Bearer ${TOKEN}`, "content-length": String(body.length),
          ...(kind === "write" ? { "x-ownbot-authority": Buffer.from(JSON.stringify(authority)).toString("base64url"),
            "x-ownbot-signature": signature, "x-ownbot-path": encodeURIComponent(path) } : {}) },
      });
      let status = 0;
      let headers: Record<string, string | number> = {};
      const chunks: Buffer[] = [];
      const response = Object.assign(new Writable({
        write(chunk: Buffer, _encoding, done) { chunks.push(chunk); done(); },
      }), {
        headersSent: false,
        writeHead(code: number, fields: typeof headers) { status = code; headers = fields; this.headersSent = true; },
      });
      await Promise.all([once(response, "finish"), server.listeners("request")[0]!(incoming, response)]);
      return { status, headers, body: Buffer.concat(chunks) };
    }

    const bytes = Buffer.from([0, 255, 128, 10]);
    const path = "attachments/aabbccdd/biñary";
    expect((await request("write", path, bytes)).status).toBe(200);
    expect(await request("read", path, Buffer.alloc(0))).toMatchObject({ status: 200, headers: {
      "content-type": "application/octet-stream", "content-length": bytes.length,
    }, body: bytes });
    const over = await request("read", path, Buffer.alloc(0), 3);
    expect(over).toMatchObject({ status: 413, headers: { "content-type": "application/json" } });
    expect(JSON.parse(over.body.toString())).toEqual({ error: "too_large" });
    const repeat = await request("write", path, Buffer.from([7]));
    expect(JSON.parse(repeat.body.toString())).toEqual({ error: "already_exists" });
    expect(readFileSync(join(root, path))).toEqual(bytes);
    symlinkSync(join(outside, "secret.txt"), join(root, "linked"));
    symlinkSync(outside, join(root, "linked-directory"));
    for (const refused of ["../secret.txt", "/absolute", "linked", "linked-directory/secret.txt"]) {
      expect((await request("read", refused, Buffer.alloc(0))).status).toBe(403);
      expect((await request("write", refused, bytes)).status).toBe(403);
    }
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("OUTSIDE");
  });

  test("race: a directory swapped for a symlink between check and open escapes the realpath-then-open baseline, never the guard", () => {
    mkdirSync(join(root, "dir"));
    writeFileSync(join(root, "dir", "secret.txt"), "INSIDE");
    const swap = () => {
      renameSync(join(root, "dir"), join(root, "dir-old"));
      symlinkSync(outside, join(root, "dir"));
    };
    // Baseline (red): the check passed on the real directory, the open followed the new symlink.
    const baseline = createWorkspace(unsafeGuard(root, swap), rootFd);
    expect(baseline.read("dir/secret.txt", 100).content).toBe("OUTSIDE");
    // The guard (green): resolution and open are one step; the swapped path is refused.
    const guarded = createWorkspace(guard, rootFd);
    expect(() => guarded.read("dir/secret.txt", 100)).toThrow(expect.objectContaining({ code: "path_refused" }));
    expect(() => guarded.write("dir/secret.txt", "pwned", false)).toThrow(expect.objectContaining({ code: "path_refused" }));
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("OUTSIDE");
  });

  test("hardenProcess disables process dumps on the host", () => {
    // Runs in this test worker: it stays undumpable, which only matters for /proc of this worker.
    hardenProcess(guard);
    expect(guard.isDumpable()).toBe(0);
  });
});

describe("operation authority and replay checks", () => {
  const sign = (authority: SandboxAuthority, token = TOKEN) => createHmac("sha256", token).update(authorityPayload(authority)).digest("hex");
  const at = 1_800_000_000_000;
  const authority = (fields: Partial<SandboxAuthority> = {}): SandboxAuthority => ({
    userId: "22222222-2222-4222-8222-222222222222", botId: BOT, runId: "33333333-3333-4333-8333-333333333333",
    generation: 2, fence: 5, operationId: crypto.randomUUID(), issuedAt: at, expiresAt: at + 60_000, ...fields,
  });

  test("a bad signature, another bot or generation, expired, too long, a lower fence or a replay are refused", () => {
    const check = createAuthorityCheck({ token: TOKEN, botId: BOT, generation: 2, now: () => at + 1 });
    const good = authority();
    expect(check(good, sign(good, "d".repeat(64)))).toBe(false);
    for (const bad of [authority({ botId: "44444444-4444-4444-8444-444444444444" }), authority({ generation: 1 }), authority({ expiresAt: at }), authority({ expiresAt: at + 11 * 60_000 })]) {
      expect(check(bad, sign(bad))).toBe(false);
    }
    expect(check(good, sign(good))).toBe(true);
    expect(check(good, sign(good))).toBe(false);
    const older = authority({ fence: 4 });
    expect(check(older, sign(older))).toBe(false);
    const newer = authority({ fence: 6 });
    expect(check(newer, sign(newer))).toBe(true);
  });
});

describe("command environment and limits", () => {
  async function run(command: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}) {
    const frames: ProcessFrame[] = [];
    const cwd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await runCommand({ command, cwd: `/proc/self/fd/${cwd}`, timeoutMs: options.timeoutMs ?? 10_000, signal: options.signal ?? new AbortController().signal, onFrame: (frame) => frames.push(frame) });
    } finally {
      closeSync(cwd);
    }
    return { frames, stdout: frames.flatMap((frame) => (frame.type === "stdout" ? [frame.data] : [])).join(""), exit: frames.at(-1) };
  }

  test("the command sees only the allowlisted environment, never the API's", async () => {
    process.env.COMPUTER_TOKEN = TOKEN;
    process.env.NODE_OPTIONS = "--require /tmp/evil.js";
    try {
      const { stdout, exit } = await run("env -0");
      const names = stdout.split("\u0000").filter(Boolean).map((line) => line.split("=")[0]);
      expect(names.filter((name) => !["PWD", "SHLVL", "_", "OLDPWD"].includes(name!)).sort()).toEqual(Object.keys(COMMAND_ENV).sort());
      expect(stdout).not.toContain(TOKEN);
      expect(exit).toMatchObject({ type: "exit", code: 0, timedOut: false, truncated: false });
    } finally {
      delete process.env.COMPUTER_TOKEN;
      delete process.env.NODE_OPTIONS;
    }
  });

  test("output is cut at 64 KiB in frames of at most 8 KiB; the pipe is drained and the exit says truncated", async () => {
    const { frames, exit } = await run("head -c 300000 /dev/zero | tr '\\0' 'a'; echo done >&2");
    const output = frames.filter((frame) => frame.type !== "exit") as Array<{ data: string }>;
    expect(output.every((frame) => Buffer.byteLength(frame.data) <= SANDBOX_FRAME_MAX_BYTES)).toBe(true);
    expect(output.reduce((sum, frame) => sum + Buffer.byteLength(frame.data), 0)).toBe(SANDBOX_OUTPUT_MAX_BYTES);
    expect(exit).toMatchObject({ type: "exit", code: 0, truncated: true });
  });

  test("a child in another process group of the command's session is killed when the command ends", async () => {
    // set -m gives the background job its own process group, as CLI helpers do (Codex's code-mode host).
    const { stdout, exit } = await run("set -m; sleep 30 & echo $!");
    expect(exit).toMatchObject({ type: "exit", code: 0 });
    const pid = Number(stdout.trim());
    expect(pid).toBeGreaterThan(1);
    const alive = (() => { try { process.kill(pid, 0); return true; } catch { return false; } })();
    expect(alive).toBe(false);
  });

  test("a timeout kills the process group, background children included", async () => {
    const { exit } = await run("sleep 30 & sleep 30; echo never", { timeoutMs: 300 });
    expect(exit).toMatchObject({ type: "exit", timedOut: true });
  });

  test("an abort (the caller left) stops the command", async () => {
    const controller = new AbortController();
    const running = run("echo started; sleep 30", { signal: controller.signal });
    controller.abort();
    const { exit } = await running;
    expect(exit).toMatchObject({ type: "exit", timedOut: false });
    expect((exit as { code: number | null }).code).not.toBe(0);
  });

  test("bash reads no startup file: BASH_ENV in the API's environment has no effect", async () => {
    writeFileSync(join(root, "rc.sh"), "echo SOURCED");
    process.env.BASH_ENV = join(root, "rc.sh");
    try {
      expect((await run("echo ok")).stdout).toBe("ok\n");
    } finally {
      delete process.env.BASH_ENV;
    }
  });
});

describe("computer HTTP", () => {
  const workspace = { verifyNativePath: () => {}, list: () => ({ entries: [], truncated: false }), download: () => ({ stream: null, size: 0 }), read: () => ({ content: "x", truncated: false }), write: () => ({ bytes: 1 }), writeRaw: async () => ({ bytes: 1 }), openDirectory: () => openSync(root, constants.O_RDONLY | constants.O_DIRECTORY) };
  async function start(checkAuthority = () => true) {
    const server = createComputerServer({ token: TOKEN, workspace, checkAuthority, health: () => ({ ready: true, guard: true, offline: true, proxy: true, workspace: true }), strays: () => [] });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}`, close: () => server.close() };
  }
  const signed = { authority: { userId: "22222222-2222-4222-8222-222222222222", botId: BOT, runId: "33333333-3333-4333-8333-333333333333", generation: 1, fence: 0, operationId: "55555555-5555-4555-8555-555555555555", issuedAt: 1, expiresAt: Date.now() + 60_000 }, signature: "a".repeat(64) };

  test("a managed desktop serves screen routes only after the supervisor asks it to attach", async () => {
    let screen: Record<"view" | "control", string> | undefined;
    const attach = vi.fn(async () => {
      screen = { view: "view-path", control: "control-path" };
      return true;
    });
    const server = createComputerServer({ token: TOKEN, workspace, checkAuthority: () => true, strays: () => [],
      health: () => ({ ready: true, guard: true, offline: true, proxy: true, workspace: true, ...(screen ? { desktop: true } : {}) }),
      desktop: { screen: () => screen, attach } });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const authorization = `Bearer ${TOKEN}`;
    try {
      expect((await (await fetch(`${url}/health`)).json()).desktop).toBeUndefined();
      const before = await fetch(`${url}/v1/screenshot`, { method: "POST", headers: { authorization } });
      await before.body?.cancel();
      expect(before.status).toBe(404);
      const anonymous = await fetch(`${url}/v1/desktop/attach`, { method: "POST" });
      await anonymous.body?.cancel();
      expect(anonymous.status).toBe(401);
      expect(attach).not.toHaveBeenCalled();
      expect(await (await fetch(`${url}/v1/desktop/attach`, { method: "POST", headers: { authorization } })).json()).toEqual({ desktop: true });
      expect(attach).toHaveBeenCalledOnce();
      expect((await (await fetch(`${url}/health`)).json()).desktop).toBe(true);
    } finally {
      server.close();
    }
  });

  test("a desktop that does not attach is reported unavailable", async () => {
    const server = createComputerServer({ token: TOKEN, workspace, checkAuthority: () => true, strays: () => [],
      health: () => ({ ready: true, guard: true, offline: true, proxy: true, workspace: true }),
      desktop: { screen: () => undefined, attach: async () => false } });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const response = await fetch(`${url}/v1/desktop/attach`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } });
      expect({ status: response.status, body: await response.json() }).toEqual({ status: 503, body: { error: "unavailable" } });
    } finally {
      server.close();
    }
  });

  test("health is open; everything else needs the token; a refused authority is 403; bodies are bounded", async () => {
    const api = await start(() => false);
    try {
      expect(await (await fetch(`${api.url}/health`)).json()).toEqual({ ready: true, guard: true, offline: true, proxy: true, workspace: true });
      expect((await fetch(`${api.url}/files/list`, { method: "POST", body: JSON.stringify({ ...signed, path: "." }) })).status).toBe(401);
      const post = (path: string, body: unknown) => fetch(`${api.url}${path}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
      expect(await (await post("/files/list", { ...signed, path: "." })).json()).toEqual({ error: "authority_refused" });
      expect((await post("/files/list", { ...signed, path: "../x" })).status).toBe(400);
      expect((await post("/files/write", { ...signed, path: "a", content: "x".repeat(SANDBOX_BODY_MAX_BYTES), append: false })).status).toBe(413);
      expect((await post("/shell", {})).status).toBe(404);
    } finally {
      api.close();
    }
  });

  test("/exec streams NDJSON frames and one exit with clean", async () => {
    const api = await start();
    try {
      const response = await fetch(`${api.url}/exec`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ ...signed, command: "printf 'a\\nb'", timeoutMs: 5000 }) });
      const lines = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
      // How the output is cut into frames depends on pipe reads: only the text and the one exit are fixed.
      expect(lines.slice(0, -1).every((line) => line.type === "stdout")).toBe(true);
      expect(lines.slice(0, -1).map((line) => line.data).join("")).toBe("a\nb");
      expect(lines.at(-1)).toEqual({ type: "exit", code: 0, timedOut: false, truncated: false, clean: true });
    } finally {
      api.close();
    }
  });
});

test.each([false, true])("Bash accepts a 200 KiB script (managed %s)", async (managed) => {
  const frames: ProcessFrame[] = [];
  await runCommand({
    command: "#".padEnd(200 * 1024, "a") + "\nprintf '%s' done", ...(managed ? { managed: true as const } : {}), cwd: root,
    timeoutMs: 5_000, signal: new AbortController().signal, strays: () => [],
    onFrame: (frame) => frames.push(frame),
  });
  expect(frames).toMatchObject([{ type: "stdout", data: "done" }, { type: "exit", code: 0 }]);
});

test("computer readiness includes only offline status and rounded process uptime in ms", () => {
  expect(readyFields(true, 1.2346)).toStrictEqual({ offline: true, bootMs: 1235 });
  expect(readyFields(false, 0)).toStrictEqual({ offline: false, bootMs: 0 });
});
