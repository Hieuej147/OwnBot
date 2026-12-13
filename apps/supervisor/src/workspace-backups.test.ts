import { execFile } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type Docker from "dockerode";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createDockerEngine } from "./docker-engine.ts";
import { createWorkspaceBackups } from "./workspace-backups.ts";

let root: string;
const scope = { ownerKey: "a".repeat(64), botId: "de305d54-75b4-431b-adb2-eb6b9e546014" };
const first = "95ab7318-0dd8-42aa-a07f-b8fa21aca5b0";
const second = "0f5a9852-349e-4982-9918-7e459d58a8d8";
const helper = fileURLToPath(new URL("../../agent-computer/src/workspace-archive.py", import.meta.url));
const python = promisify(execFile);
const exportWorkspace = (workspace: string) => python("/usr/bin/python3", ["-I", "-c",
  "import runpy, sys; helper = runpy.run_path(sys.argv[1]); helper['export_workspace'](sys.argv[2]); helper['emit']({'end': True})",
  helper, workspace]);
const restoreWorkspace = (archivePath: string, workspace: string) => python("/usr/bin/python3", ["-I", "-c",
  "from pathlib import Path; import runpy, sys; sys.stdin = open(sys.argv[2]); runpy.run_path(sys.argv[1])['restore_workspace'](Path(sys.argv[3]))",
  helper, archivePath, workspace]);
const archive = (body: string) => Buffer.from([
  JSON.stringify({ path: "project", type: "directory", mode: 493 }),
  JSON.stringify({ path: "project/note.txt", type: "file", mode: 420, size: Buffer.byteLength(body) }),
  JSON.stringify({ data: Buffer.from(body).toString("base64") }),
  JSON.stringify({ end: true }), "",
].join("\n"));

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "ownbot-backups-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

test("offline preview mounts only the private volume and assembles fragmented Docker stdout", async () => {
  const output = new PassThrough();
  const bytes = Buffer.from("offline file contents");
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(bytes.length, 4);
  const remove = vi.fn(async () => {});
  const createContainer = vi.fn(async (_options: Docker.ContainerCreateOptions) => ({
    attach: async () => output,
    async start() {
      output.write(header.subarray(0, 3));
      setImmediate(() => {
        output.write(Buffer.concat([header.subarray(3), bytes.subarray(0, 4)]));
        output.end(bytes.subarray(4));
      });
    },
    wait: async () => ({ StatusCode: 0 }),
    remove,
  }));
  const engine = createDockerEngine({
    getContainer: () => ({ inspect: async () => { throw Object.assign(new Error("missing"), { statusCode: 404 }); } }),
    createContainer,
  } as unknown as Docker);
  await expect(engine.readWorkspace!("computer-image", "bot-workspace", { action: "preview", path: "note.txt" },
    new AbortController().signal)).resolves.toEqual(bytes);
  expect(createContainer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    User: "1000:1000", Cmd: ["preview", "note.txt"], HostConfig: expect.objectContaining({
      NetworkMode: "none", ReadonlyRootfs: true, Mounts: [{ Type: "volume", Source: "bot-workspace", Target: "/workspace", ReadOnly: true }],
    }),
  }));
  expect(remove).toHaveBeenCalledOnce();
});

test("a replacement can import a selected revision while offline files show the latest complete one", async () => {
  const store = createWorkspaceBackups(root);
  await store.save(scope, first, [archive("old")]);
  await store.save(scope, second, [archive("new")]);
  expect((await store.revisions(scope)).map(({ id }) => id)).toEqual([second, first]);
  expect(await store.list(scope, "project")).toEqual({ entries: [{ path: "note.txt", type: "file", size: 3 }], truncated: false });
  expect(await store.preview(scope, "project/note.txt")).toEqual(Buffer.from("new"));
  const parts = [];
  for await (const bytes of await store.archive(scope, first)) parts.push(bytes);
  expect(Buffer.concat(parts)).toEqual(archive("old"));
  expect(await store.revisions({ ...scope, ownerKey: "b".repeat(64) })).toEqual([]);
});

test("an interrupted save leaves the preceding revision intact and removes partial files", async () => {
  const store = createWorkspaceBackups(root);
  await store.save(scope, first, [archive("old")]);
  async function* interrupted() {
    yield archive("partial").subarray(0, 24);
    throw new Error("interrupted");
  }
  await expect(store.save(scope, second, interrupted())).rejects.toThrow("interrupted");
  await expect(store.save(scope, second, [archive("incomplete").subarray(0, -15)])).rejects.toThrow();
  expect(await store.preview(scope, "project/note.txt")).toEqual(Buffer.from("old"));
  expect((await readdir(join(root, scope.ownerKey, scope.botId))).every((name) => !name.startsWith("."))).toBe(true);
});

test("ENOSPC on an archive write preserves the previous revision and removes the partial write", async () => {
  await createWorkspaceBackups(root).save(scope, first, [archive("old")]);
  const store = createWorkspaceBackups(root, {
    write: async () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); },
  });
  await expect(store.save(scope, second, [archive("new")])).rejects.toMatchObject({ code: "ENOSPC" });
  expect((await store.revisions(scope)).map(({ id }) => id)).toEqual([first]);
  expect(await store.preview(scope, "project/note.txt")).toEqual(Buffer.from("old"));
  expect((await readdir(join(root, scope.ownerKey, scope.botId))).every((name) => !name.startsWith("."))).toBe(true);
});

test("the archive helper skips links to CLI login files and round-trips workspace bytes", async () => {
  const workspace = join(root, "workspace-fixture");
  const provider = join(root, "provider-fixture");
  const restored = join(root, "restored");
  await Promise.all([mkdir(workspace), mkdir(provider), mkdir(restored)]);
  const token = join(provider, "auth.json");
  await writeFile(token, "fixture-provider-login");
  await symlink(provider, join(workspace, "provider-symlink"));
  await link(token, join(workspace, "provider-hardlink"));
  await writeFile(join(workspace, "note.txt"), "public workspace bytes");
  const { stdout } = await exportWorkspace(workspace);
  expect(stdout).not.toContain(Buffer.from("fixture-provider-login").toString("base64"));
  const store = createWorkspaceBackups(root);
  await store.save(scope, first, [Buffer.from(stdout)]);
  expect(await store.preview(scope, "note.txt")).toEqual(Buffer.from("public workspace bytes"));
  const archivePath = join(root, "fixture.archive");
  await writeFile(archivePath, stdout);
  await restoreWorkspace(archivePath, restored);
  expect(await readFile(join(restored, "note.txt"), "utf8")).toBe("public workspace bytes");
  expect(await readdir(restored)).toEqual(["note.txt"]);
});

test("preserves Linux filename bytes and restores paths longer than PATH_MAX", async () => {
  const workspace = join(root, "workspace-fixture");
  const restored = join(root, "restored");
  const archivePath = join(root, "fixture.archive");
  await Promise.all([mkdir(workspace), mkdir(restored)]);
  const names = [Buffer.from("C:\\note\r\n\t\u0001"), Buffer.from([0x80, 0x81]), Buffer.from("\uFFFD\uFFFD"),
    Buffer.from("界".repeat(85))];
  const file = (dir: string, name: Buffer) => Buffer.concat([Buffer.from(dir + "/"), name]);
  for (const [index, name] of names.entries()) await writeFile(file(workspace, name), String(index));

  // Use directory-relative operations to create and read a path beyond Linux's single-call limit.
  const deepFile = (directory: string, mode: "write" | "read") => python("/usr/bin/python3", ["-I", "-c", [
    "import os, sys",
    "fd = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY)",
    "segment = 'd' * 255",
    "for _ in range(17):",
    "    if sys.argv[2] == 'write': os.mkdir(segment, dir_fd=fd)",
    "    child = os.open(segment, os.O_RDONLY | os.O_DIRECTORY, dir_fd=fd)",
    "    os.close(fd)",
    "    fd = child",
    "if sys.argv[2] == 'write':",
    "    os.close(os.open('deep', os.O_CREAT | os.O_WRONLY, 0o600, dir_fd=fd))",
    "else:",
    "    assert os.stat('deep', dir_fd=fd).st_size == 0",
    "os.close(fd)",
  ].join("\n"), directory, mode]);

  try {
    await deepFile(workspace, "write");
    const { stdout } = await exportWorkspace(workspace);
    const store = createWorkspaceBackups(root);
    await store.save(scope, first, [Buffer.from(stdout)]);
    expect(await store.preview(scope, "\uFFFD\uFFFD")).toEqual(Buffer.from("2"));
    expect((await store.list(scope, ".")).entries.filter(({ path }) => path === "\uFFFD\uFFFD")).toHaveLength(1);
    const saved = [];
    for await (const bytes of await store.archive(scope, first)) saved.push(bytes);
    await writeFile(archivePath, Buffer.concat(saved));
    await restoreWorkspace(archivePath, restored);
    for (const [index, name] of names.entries()) expect(await readFile(file(restored, name), "utf8")).toBe(String(index));
    await deepFile(restored, "read");
  } finally {
    await python("/usr/bin/python3", ["-I", "-c",
      "import shutil, sys; [shutil.rmtree(path) for path in sys.argv[1:]]", workspace, restored]);
  }
});

test("restores an unversioned archive from an earlier release", async () => {
  const archivePath = join(root, "legacy.archive");
  const legacy = archive("earlier release").toString("utf8").replace('{"end":true}', [
    JSON.stringify({ path: "project/\udcff", type: "file", mode: 384, size: 1 }),
    JSON.stringify({ data: "eA==" }),
    JSON.stringify({ end: true }),
  ].join("\n"));
  await writeFile(archivePath, legacy);
  await restoreWorkspace(archivePath, root);
  expect(await readFile(join(root, "project", "note.txt"), "utf8")).toBe("earlier release");
  const bytePath = Buffer.concat([Buffer.from(join(root, "project") + "/"), Buffer.from([0xff])]);
  expect(await readFile(bytePath, "utf8")).toBe("x");
});

test.each([
  ["absolute", "/absolute"],
  ["parent", ".."],
  ["empty", ""],
  ["empty segment", "nested//file"],
  ["embedded NUL", "nul\0name"],
  ["overlong", "n".repeat(4096)],
])("rejects an unsafe decoded archive name (%s)", async (_label, name) => {
  const archivePath = join(root, "unsafe.archive");
  const bytes = Buffer.from([
    JSON.stringify({ version: 2 }),
    JSON.stringify({ name: Buffer.from(name).toString("base64"), depth: 0, type: "file", mode: 384, size: 0 }),
    JSON.stringify({ end: true }), "",
  ].join("\n"));
  await expect(createWorkspaceBackups(root).save(scope, first, [bytes])).rejects.toMatchObject({ code: "backup_failed" });
  await writeFile(archivePath, bytes);
  await expect(restoreWorkspace(archivePath, root)).rejects.toMatchObject({ code: 1 });
});

test("the restorer refuses to write through an existing directory symlink", async () => {
  const archivePath = join(root, "legacy.archive");
  const outside = join(root, "outside");
  await mkdir(outside);
  await symlink(outside, join(root, "link"));
  await writeFile(archivePath, [
    JSON.stringify({ path: "link/note.txt", type: "file", mode: 384, size: 0 }),
    JSON.stringify({ end: true }), "",
  ].join("\n"));
  await expect(restoreWorkspace(archivePath, root)).rejects.toMatchObject({ code: 1 });
  expect(await readdir(outside)).toEqual([]);
});
