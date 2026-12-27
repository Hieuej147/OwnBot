import { constants, openSync, watch } from "node:fs";
import { createHmac, randomUUID } from "node:crypto";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { Writable } from "node:stream";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createShellJobs, runCommand } from "./shell.ts";
import { createComputerServer } from "./server.ts";
import { createAuthorityCheck } from "./authority.ts";
import { authorityPayload } from "../../../packages/contracts/src/sandbox.ts";

const id = "7.95ab7318-0dd8-42aa-a07f-b8fa21aca5b0";

test("completion and bounded output remain available after dispatch releases the caller", async () => {
  let finish!: () => void;
  const jobs = createShellJobs((request) => new Promise<void>((resolve) => {
    finish = () => {
      request.onFrame({ type: "stdout", data: "finished" });
      request.onFrame({ type: "exit", code: 0, timedOut: false, truncated: false, clean: true });
      resolve();
    };
  }));
  expect(jobs.start(id, { command: "printf finished", cwd: ".", timeoutMs: 5_000 })).toMatchObject({ jobId: id, status: "running" });
  expect(jobs.active).toBe(true);
  expect(jobs.status(id.replace("7.", "8."))).toBeUndefined();
  finish();
  await Promise.resolve();
  expect(jobs.status(id)).toMatchObject({ status: "completed", stdout: "finished" });
  expect(jobs.active).toBe(false);
});

test("cancel reaps a descendant that opened its own session and clears active work", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "ownbot-shell-job-"));
  const jobs = createShellJobs((options) => runCommand({ ...options, strays: () => [] }));
  let ready!: () => void;
  const observed = new Promise<void>((resolve) => { ready = resolve; });
  const watcher = watch(cwd, (_event, name) => { if (name === "ready") ready(); });
  try {
    const command = "setsid /bin/bash -c 'echo $$ > child; mv child ready; exec sleep 120' & wait";
    jobs.start(id, { command, cwd, timeoutMs: 15_000 });
    await observed;
    const pid = Number(await readFile(join(cwd, "ready"), "utf8"));
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect(await jobs.cancel(id)).toMatchObject({ status: "cancelled" });
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    expect(jobs.active).toBe(false);
  } finally {
    await jobs.cancel(id);
    watcher.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("background dispatch releases the request and signed job control is generation-scoped", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "ownbot-job-api-"));
  const token = "a".repeat(64);
  const uuid = id.slice(2);
  const server = createComputerServer({
    token, strays: () => [], checkAuthority: createAuthorityCheck({ token, generation: 7, botId: uuid }),
    health: () => ({ ready: true, guard: true, offline: true, proxy: true, workspace: true }),
    workspace: {
      verifyNativePath: () => {},
      openDirectory: () => openSync(cwd, constants.O_RDONLY | constants.O_DIRECTORY), list: () => ({ entries: [], truncated: false }),
      download: () => ({ stream: null, size: 0 }), read: () => ({ content: "", truncated: false }),
      write: () => ({ bytes: 0 }), writeRaw: async () => ({ bytes: 0 }),
    },
  });
  function dispatch(url: string, body?: object) {
    const request = new IncomingMessage(new Socket());
    request.method = body ? "POST" : "GET";
    request.url = url;
    request.headers.authorization = `Bearer ${token}`;
    if (body) {
      const issuedAt = Date.now();
      const authority = {
        userId: uuid, botId: uuid, runId: uuid, operationId: url === "/jobs/start" ? uuid : randomUUID(),
        fence: 4, generation: 7, issuedAt, expiresAt: issuedAt + 60_000,
      };
      const signature = createHmac("sha256", token).update(authorityPayload(authority)).digest("hex");
      request.push(Buffer.from(JSON.stringify({ ...body, signature, authority })));
    }
    request.push(null);
    return new Promise<{ status: number; body: unknown }>((resolve) => {
      let status = 0;
      let content = "";
      const response = Object.assign(new Writable({ write(chunk, _encoding, done) { content += String(chunk); done(); } }), {
        headersSent: false,
        setHeader() {},
        writeHead(code: number) { status = code; this.headersSent = true; },
      });
      response.once("finish", () => resolve({ status, body: JSON.parse(content) }));
      server.emit("request", request, response);
    });
  }
  try {
    expect(await dispatch("/jobs/start", { command: "sleep 30", timeoutMs: 5_000 })).toMatchObject({ status: 200, body: { jobId: id, status: "running" } });
    expect(await dispatch("/jobs/start", { command: "sleep 30", timeoutMs: 5_000 })).toMatchObject({ status: 200, body: { jobId: id, status: "running" } });
    expect(await dispatch("/jobs/activity")).toMatchObject({ status: 200, body: { active: true } });
    expect(await dispatch("/jobs/status", { jobId: `8.${uuid}` })).toMatchObject({ status: 404 });
    expect(await dispatch("/exec", { command: "true", timeoutMs: 5_000 })).toMatchObject({ status: 409 });
    expect(await dispatch("/jobs/cancel", { jobId: id })).toMatchObject({ status: 200, body: { status: "cancelled" } });
    expect(await dispatch("/jobs/status", { jobId: id })).toMatchObject({ status: 200, body: { jobId: id, status: "cancelled" } });
    expect(await dispatch("/jobs/activity")).toMatchObject({ status: 200, body: { active: false } });
  } finally {
    await dispatch("/jobs/cancel", { jobId: id });
    await rm(cwd, { recursive: true, force: true });
  }
});
