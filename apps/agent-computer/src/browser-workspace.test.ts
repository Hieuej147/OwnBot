import { createHmac } from "node:crypto";
import { once } from "node:events";
import { closeSync, constants, openSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { expect, test } from "vitest";
import type { DesktopEnvelope } from "../../../packages/contracts/src/sandbox-desktop.ts";
import { createBrowserWorkspaceServer } from "./browser-workspace.ts";
import { loadGuard } from "./guard.ts";
import { createWorkspace } from "./workspace.ts";

const guardPath = process.env.OWNBOT_TEST_GUARD;
const key = "test-browser-workspace-key";
const fixture = test.extend<{ root: string; other: string; workspace: ReturnType<typeof createWorkspace> }>({
  root: async ({}, use) => {
    const root = await mkdtemp(join(tmpdir(), "ownbot-browser-workspace-"));
    try { await use(root); } finally { await rm(root, { recursive: true, force: true }); }
  },
  other: async ({}, use) => {
    const other = await mkdtemp(join(tmpdir(), "ownbot-browser-staging-"));
    try { await use(other); } finally { await rm(other, { recursive: true, force: true }); }
  },
  workspace: async ({ root }, use) => {
    const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
    try { await use(createWorkspace(loadGuard(guardPath), fd)); } finally { closeSync(fd); }
  },
});

function envelope(operation: DesktopEnvelope["operation"]): DesktopEnvelope {
  return {
    operation, signature: crypto.randomUUID().replaceAll("-", "").repeat(2),
    authority: { expiresAt: Date.now() + 10_000 } as DesktopEnvelope["authority"],
  };
}

function transport(workspace: ReturnType<typeof createWorkspace>, scope: DesktopEnvelope, signal: AbortSignal) {
  const server = createBrowserWorkspaceServer(workspace, key, scope, signal);
  const credential = createHmac("sha256", key).update("transfer:").update(scope.signature).digest("hex");
  return async (request: string, body = Buffer.alloc(0), finish = true, bearer = credential) => {
    const reply: Buffer[] = [];
    const socket = new Duplex({ read() {}, write(chunk: Buffer, _encoding, done) { reply.push(chunk); done(); } });
    server.emit("connection", socket);
    const ended = once(socket, "finish", { signal: AbortSignal.timeout(4_000) });
    socket.push(Buffer.concat([Buffer.from(`${request}\r\nHost: workspace\r\nAuthorization: Bearer ${bearer}\r\nConnection: close\r\n\r\n`), body]));
    if (!finish) return { socket, ended };
    try {
      await ended;
      const response = Buffer.concat(reply);
      const separator = response.indexOf("\r\n\r\n");
      return { status: Number(response.toString().split(" ")[1]), bytes: response.subarray(separator + 4) };
    } finally { socket.destroy(); }
  };
}

fixture.skipIf(!guardPath)("copies regular workspace files and rejects outside links and traversal at the transfer boundary", async ({ root, other, workspace }) => {
  const source = join(other, "outside.txt");
  await writeFile(source, "outside sentinel");
  await symlink(source, join(root, "outside-link.txt"));
  await symlink(other, join(root, "outside-directory"));
  await writeFile(join(root, "fixture.txt"), "fixture bytes");
  const scope = envelope({ command: "act", actions: [{ kind: "upload", ref: "e1", paths: [
    "/workspace/fixture.txt", "outside-link.txt", "outside-directory/outside.txt", "../outside.txt",
  ] }] });
  const signal = AbortSignal.timeout(5_000);
  const request = transport(workspace, scope, signal);
  expect(await request("GET /0/0 HTTP/1.1", undefined, true, "wrong")).toMatchObject({ status: 401 });
  expect(await request("GET /0/0 HTTP/1.1")).toMatchObject({ status: 200, bytes: Buffer.from("fixture bytes") });
  for (const index of [1, 2, 3]) expect(await request(`GET /0/${index} HTTP/1.1`)).toMatchObject({ status: 409 });
  expect(await request("GET /0/0 HTTP/1.1")).toMatchObject({ status: 404 });
  expect(await readdir(other)).toEqual(["outside.txt"]);
});

fixture.skipIf(!guardPath)("publishes complete PDF bytes and cleans an interrupted desktop-to-workspace write", async ({ root, workspace }) => {
  const scope = envelope({ command: "navigate", url: "https://example.test/report.pdf" });
  const bytes = Buffer.from("%PDF-1.4\nfixture\0\xff", "latin1");
  const signal = AbortSignal.timeout(5_000);
  let received!: () => void;
  let finished!: () => void;
  const receiving = new Promise<void>((resolve) => { received = resolve; });
  const finishing = new Promise<void>((resolve) => { finished = resolve; });
  const intercepted = {
    ...workspace,
    async writeRaw(...[path, chunks, size, transfer, options]: Parameters<typeof workspace.writeRaw>) {
      if (!path.endsWith("-interrupted.pdf")) return workspace.writeRaw(path, chunks, size, transfer, options);
      try {
        return await workspace.writeRaw(path, (async function* () {
          for await (const chunk of chunks) {
            yield chunk;
            received();
          }
        })(), size, transfer, options);
      } finally {
        finished();
      }
    },
  };
  const request = transport(intercepted, scope, signal);
  const response = await request(`PUT /fixture.pdf HTTP/1.1\r\nContent-Length: ${bytes.length}`, bytes);
  expect(response).toMatchObject({ status: 200 });
  if (!response.bytes) throw new Error("Missing response bytes");
  const path = response.bytes.toString().match(/browser-[a-f0-9-]+-fixture\.pdf/)?.[0];
  expect(path).toBeDefined();
  expect(await readFile(join(root, path!))).toEqual(bytes);
  const interrupted = await request(`PUT /interrupted.pdf HTTP/1.1\r\nContent-Length: ${bytes.length + 1}`, bytes, false);
  if (!interrupted.socket || !interrupted.ended) throw new Error("Missing socket");
  void interrupted.ended.catch(() => undefined);
  await receiving;
  interrupted.socket.destroy();
  await finishing;
  expect(await readdir(root)).toEqual([path]);
});

fixture.skipIf(!guardPath)("a viewer operation only reads authorized regular files within the member limit", async ({ root, other, workspace }) => {
  const source = join(root, "report.docx");
  await writeFile(source, "original");
  await writeFile(join(root, "large.xlsx"), "too many bytes");
  await writeFile(join(other, "outside.docx"), "outside");
  await symlink(join(other, "outside.docx"), join(root, "linked.docx"));
  const scope = { ...envelope({ command: "actions", actions: [
    { kind: "open_app", app: "writer", path: "/workspace/report.docx" },
    { kind: "open_app", app: "writer", path: "linked.docx" },
    { kind: "open_app", app: "calc", path: "large.xlsx" },
  ] }), fileMaxBytes: 8 };
  const request = transport(workspace, scope, AbortSignal.timeout(5_000));
  expect(await request("GET /0/0 HTTP/1.1")).toMatchObject({ status: 200, bytes: Buffer.from("original") });
  expect(await request("GET /0/0 HTTP/1.1")).toMatchObject({ status: 404 });
  expect(await request("GET /1/0 HTTP/1.1")).toMatchObject({ status: 409 });
  expect(await request("GET /2/0 HTTP/1.1")).toMatchObject({ status: 409 });
  await writeFile(source, "newer");
  expect(await request("PUT /report.docx HTTP/1.1\r\nContent-Length: 5", Buffer.from("older"))).toMatchObject({ status: 404 });
  expect(await readFile(source, "utf8")).toBe("newer");
});
