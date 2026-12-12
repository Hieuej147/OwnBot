import { execFile } from "node:child_process";
import { link, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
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
  const helper = fileURLToPath(new URL("../../agent-computer/src/workspace-archive.py", import.meta.url));
  const python = promisify(execFile);
  const { stdout } = await python("/usr/bin/python3", ["-I", "-c", "import runpy, sys; helper = runpy.run_path(sys.argv[1]); helper['export_workspace'](sys.argv[2]); helper['emit']({'end': True})", helper, workspace]);
  expect(stdout).not.toMatch(/provider-(symlink|hardlink)|auth\.json/);
  expect(stdout).not.toContain(Buffer.from("fixture-provider-login").toString("base64"));
  const store = createWorkspaceBackups(root);
  await store.save(scope, first, [Buffer.from(stdout)]);
  expect(await store.preview(scope, "note.txt")).toEqual(Buffer.from("public workspace bytes"));
  const archivePath = join(root, "fixture.archive");
  await writeFile(archivePath, stdout);
  const { stdout: contents } = await python("/usr/bin/python3", ["-I", "-c", "from pathlib import Path; import runpy,sys; sys.stdin = open(sys.argv[2]); runpy.run_path(sys.argv[1])['restore_workspace'](Path(sys.argv[3])); print((Path(sys.argv[3]) / 'note.txt').read_text())", helper, archivePath, restored]);
  expect(contents.trim()).toBe("public workspace bytes");
  expect(await readdir(restored)).toEqual(["note.txt"]);
});
