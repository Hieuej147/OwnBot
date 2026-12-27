import { Hono } from "hono";
import { describe, expect, test, vi } from "vitest";
import { WORKSPACE_PREVIEW_MAX_BYTES, OWNER_UPLOAD_SIZE_HEADER, SCREEN_CAPABILITY_HEADER, ScreenSessionSchema, SCREEN_TTL_MS, TerminalSessionSchema, type ComputerPanelStatus } from "@ownbot/contracts";
import { ownerFilePathHash, verifyScreenToken } from "../../../../packages/contracts/src/screen-token.node.ts";
import { SandboxBusyError, computerOwnerKey } from "@ownbot/runner/sandbox/lifecycle.ts";
import { mapHttpError } from "../http/errors.ts";
import { apiRequestBodyLimit } from "../http/request-body-limit.ts";
import { createSandboxScreenService } from "../services/sandbox-screen.ts";
import { sandboxOwnerRoutes, sandboxScreenRoutes, sandboxTakeoverRoutes } from "./sandbox-screen.ts";

const botId = "11111111-1111-4111-8111-111111111111";
const userId = "22222222-2222-4222-8222-222222222222";
const other = "33333333-3333-4333-8333-333333333333";
const key = "screen-only-key".repeat(4);
const origin = "https://screen.example.test";
const now = 1_800_000_000_000;
const instance = "b".repeat(64);
const takeoverId = "44444444-4444-4444-8444-444444444444";

function harness(canUseComputer?: Parameters<typeof createSandboxScreenService>[0]["canUseComputer"],
  recovery?: Pick<NonNullable<Parameters<typeof createSandboxScreenService>[2]>, "workspaceFiles" | "maintain">) {
  const claims: Array<ReturnType<typeof verifyScreenToken>> = [];
  let desktop: "off" | "on" | "unreachable" = "off";
  let frames = 0;
  const auditScreenshot = vi.fn(async () => {});
  const markUploadPending = vi.fn(async () => {});
  const auditUpload = vi.fn(async () => {});
  const commandEvents = vi.fn(async (): Promise<Array<{ id: string; threadId: string; runId: string; seq: number; createdAt: Date; type: string; payload: unknown }>> => []);
  const uploaded = new Map<string, ArrayBuffer>();
  const transport: typeof fetch = async (input, init) => {
    const claim = verifyScreenToken(key, new Headers(init?.headers).get("authorization")!.slice(7), now);
    claims.push(claim);
    if (claim?.purpose === "view-if-attached") {
      if (desktop === "unreachable") throw new Error("probe unreachable");
      return Response.json(desktop === "on" ? { instance } : { desktopAttached: false });
    }
    if (claim?.purpose === "takeover-list") return Response.json({ items: [
      { botId, generation: 8, takeoverId }, { botId: other, generation: 8, takeoverId },
    ] });
    if (claim?.purpose === "teach") return Response.json({ status: "ok" });
    const url = new URL(String(input));
    if (url.pathname.endsWith("/screenshot")) {
      return new Response(Uint8Array.of(255, 216, ++frames, 255, 217), { headers: { "content-type": "image/jpeg" } });
    }
    if (url.pathname.endsWith("/upload")) {
      const bytes = await new Response(init?.body).arrayBuffer();
      uploaded.set(url.searchParams.get("path")!, bytes);
      return Response.json({ bytes: bytes.byteLength });
    }
    if (claim?.purpose === "owner-file") {
      const path = new URL(String(input)).searchParams.get("path");
      if (path === "link") return new Response(null, { status: 403 });
      if (claim.operation === "list") return Response.json({ entries: [{ type: "file", path: "file" }], truncated: false });
      if (path === "oversized") return new Response(null, { status: 413 });
      if (path === "script.html") return new Response("<script>window.example = true</script>", {
        headers: { "content-length": "38", "content-type": "text/html" },
      });
      const bytes = path && uploaded.get(path);
      if (bytes) return new Response(bytes, { headers: { "content-length": String(bytes.byteLength) } });
      return new Response(Uint8Array.of(0, 255), {
        headers: { "content-length": String(path === "bad-upstream" ? WORKSPACE_PREVIEW_MAX_BYTES + 1 : 2) },
      });
    }
    return Response.json({ instance });
  };
  const audit = vi.fn(async () => {});
  const auditDownload = vi.fn(async () => {});
  const generation = vi.fn<() => Promise<number | null>>(async () => 8);
  const lifecycle = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}), heartbeat: vi.fn(async () => {}), ...recovery };
  const panelStatus = vi.fn(async (): Promise<ComputerPanelStatus> => ({ state: "running", generation: 8 }));
  const repliesNeedComputer = vi.fn(async () => true);
  const service = createSandboxScreenService({
    ownsBot: async (scope) => scope.userId === userId && scope.botId === botId,
    canUseComputer, repliesNeedComputer, auditScreenshot, markUploadPending, auditUpload, commandEvents,
    generation, panelStatus, audit, auditDownload, fetch: transport, now: () => now,
  }, { key, origin, deployment: "test", supervisorUrl: "http://127.0.0.1:4300" }, lifecycle);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("actorId", c.req.header("x-test-actor") ?? "");
    await next();
  });
  app.use("/api/*", apiRequestBodyLimit);
  app.route("/api/bots/:botId/sandbox/screen", sandboxScreenRoutes(service));
  app.route("/api/bots/:botId/sandbox", sandboxOwnerRoutes(service));
  app.route("/api/sandbox/takeovers", sandboxTakeoverRoutes(service));
  app.onError((error, c) => {
    const mapped = mapHttpError(error);
    if (mapped?.kind === "json") return c.json(mapped.body, mapped.status);
    throw error;
  });
  const get = (actor: string, path: string) => app.request(path, { headers: { "x-test-actor": actor } });
  const post = (actor: string, bot: string, action: string, body?: object) =>
    app.request(`/api/bots/${bot}/sandbox/screen/${action}`, {
      method: "POST", headers: { "x-test-actor": actor, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const owner = (actor: string, bot: string, path: string, init?: RequestInit) =>
    app.request(`/api/bots/${bot}/sandbox/${path}`, { ...init, headers: { ...init?.headers, "x-test-actor": actor } });
  const screenshot = (actor: string, capability: string) => owner(actor, botId, "screen/screenshot", {
    method: "POST", headers: { "x-ownbot-screen-capability": capability },
  });
  return { get, post, owner, screenshot, claims, generation, audit, auditDownload, auditScreenshot, markUploadPending, auditUpload, commandEvents, lifecycle, panelStatus, repliesNeedComputer, service,
    setDesktop(value: typeof desktop) { desktop = value; } };
}

test("legacy mobile status and view retain their exact response shapes", async () => {
  const { get, post, claims } = harness();
  const response = await get(userId, `/api/bots/${botId}/sandbox/screen/status`);
  expect(await response.json()).toEqual({ state: "running", generation: 8 });
  expect(claims).toEqual([]);
  const view = await post(userId, botId, "view");
  expect(view.status).toBe(200);
  const raw = await view.json();
  expect(raw).toEqual({ mode: "view", expiresAt: new Date(now + SCREEN_TTL_MS).toISOString(), url: expect.any(String) });
  expect(ScreenSessionSchema.parse(raw).mode).toBe("view");
  expect(claims.at(-1)).toMatchObject({ purpose: "session", action: "view" });
});

test("opt-in screen status and view use the supervisor's attached desktop and hide other bots", async () => {
  const { get, post, owner, claims, setDesktop } = harness();
  const status = `/api/bots/${botId}/sandbox/screen/status?desktop=1`;
  for (const denied of [await get(other, status), await post(other, botId, "view?ifAttached=1"), await post(userId, botId, "view?ifAttached=0"),
    await post(userId, "invalid", "view?ifAttached=1"), await post(userId, other, "view?ifAttached=1")]) {
    expect(denied.status).toBe(404);
    expect(await denied.json()).toEqual({ error: "not_found" });
  }
  expect(claims).toEqual([]);
  expect(await (await get(userId, status)).json()).toEqual({ state: "running", generation: 8, desktopAttached: false });
  const off = await post(userId, botId, "view?ifAttached=1");
  expect(off.status).toBe(200);
  expect(await off.json()).toBeNull();
  expect((await owner(userId, botId, "terminal", { method: "POST" })).status).toBe(200);
  expect((await owner(userId, botId, "files")).status).toBe(200);
  expect(claims.filter((claim) => claim?.purpose === "instance")).toHaveLength(2);
  expect(claims.some((claim) => claim?.purpose === "session")).toBe(false);
  setDesktop("unreachable");
  expect(await (await get(userId, status)).json()).toEqual({ state: "running", generation: 8, desktopAttached: false });
  setDesktop("on");
  expect(await (await get(userId, status)).json()).toEqual({ state: "running", generation: 8, desktopAttached: true });
  const on = await post(userId, botId, "view?ifAttached=1");
  expect(on.status).toBe(200);
  expect(ScreenSessionSchema.parse(await on.json()).mode).toBe("view");
  expect(claims.at(-1)).toMatchObject({ purpose: "view-if-attached", userId, botId, generation: 8 });
});

test("parity screenshot downloads a fresh private frame and audits only metadata", async () => {
  const { post, screenshot, auditScreenshot, claims } = harness();
  const session = ScreenSessionSchema.parse(await (await post(userId, botId, "view")).json());
  const capability = new URL(session.url).pathname.split("/")[2];
  for (const number of [1, 2]) {
    const response = await screenshot(userId, capability!);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toMatch(/^attachment;.*\.jpg/);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(Uint8Array.of(255, 216, number, 255, 217));
    expect(claims.at(-1)).toMatchObject({ purpose: "screenshot", userId, botId, generation: 8, instance });
  }
  expect(auditScreenshot.mock.calls).toEqual([[{ userId, botId }, 8], [{ userId, botId }, 8]]);
});

test("parity screenshot hides stale generations and foreign actors", async () => {
  const { post, screenshot, generation, claims, auditScreenshot } = harness(async (scope) => scope.botId === botId);
  const session = ScreenSessionSchema.parse(await (await post(userId, botId, "view")).json());
  const capability = new URL(session.url).pathname.split("/")[2];
  expect((await screenshot(other, capability!)).status).toBe(404);
  generation.mockResolvedValue(9);
  const response = await screenshot(userId, capability!);
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: "not_found" });
  expect(claims).toHaveLength(1);
  generation.mockResolvedValueOnce(8);
  expect((await screenshot(userId, capability!)).status).toBe(404);
  expect(claims).toHaveLength(2);
  expect(auditScreenshot).not.toHaveBeenCalled();
});

test("parity upload binds a bounded binary upload to the current actor and control lease", async () => {
  const { post, owner, claims, markUploadPending, auditUpload } = harness(async (scope) => scope.botId === botId);
  const control = ScreenSessionSchema.parse(await (await post(userId, botId, "control")).json());
  const view = ScreenSessionSchema.parse(await (await post(userId, botId, "view")).json());
  const data = Uint8Array.of(0, 255, 1);
  const upload = (actor: string, path: string, session = control, size = data.length) => owner(actor, botId,
    `files/upload?${new URLSearchParams({ path })}`, { method: "POST", body: data, headers: {
      "x-ownbot-upload-size": String(size), "x-ownbot-screen-capability": new URL(session.url).pathname.split("/")[2]!,
    } });
  for (const result of [await upload(other, "binary"), await upload(userId, "../outside"), await upload(userId, "binary", view)]) {
    expect(result.status).toBe(404);
    expect(await result.json()).toEqual({ error: "not_found" });
  }
  expect(markUploadPending).not.toHaveBeenCalled();
  expect((await upload(userId, "binary")).status).toBe(204);
  expect(claims.at(-1)).toMatchObject({ purpose: "owner-upload", userId, botId, generation: 8, instance, pathHash: ownerFilePathHash("binary") });
  expect(markUploadPending).toHaveBeenCalledExactlyOnceWith({ userId, botId }, 8);
  expect(markUploadPending.mock.invocationCallOrder[0]!).toBeLessThan(auditUpload.mock.invocationCallOrder[0]!);
  expect(auditUpload).toHaveBeenCalledExactlyOnceWith({ userId, botId }, 8, "binary");
  const download = await owner(userId, botId, "files/download?path=binary");
  expect(new Uint8Array(await download.arrayBuffer())).toEqual(data);
  expect((await upload(userId, "overrun", control, data.length - 1)).status).toBe(413);
  expect(auditUpload).toHaveBeenCalledTimes(1);
});

test.each(["fixed-length", "chunked"])("workspace upload streams %s bodies beyond the old size limit", async (framing) => {
  const { post, owner, auditUpload } = harness();
  const session = ScreenSessionSchema.parse(await (await post(userId, botId, "control")).json());
  const capability = new URL(session.url).pathname.split("/")[2]!;
  const upload = (path: string, length: number) => {
    let remaining = length;
    const init: RequestInit = {
      method: "POST", duplex: "half",
      headers: {
        [SCREEN_CAPABILITY_HEADER]: capability,
        [OWNER_UPLOAD_SIZE_HEADER]: String(length),
        ...(framing === "fixed-length" ? { "content-length": String(length) } : {}),
      },
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          const size = Math.min(remaining, 1024 * 1024);
          controller.enqueue(new Uint8Array(size));
          remaining -= size;
          if (!remaining) controller.close();
        },
      }),
    };
    return owner(userId, botId, `files/upload?${new URLSearchParams({ path })}`, init);
  };

  const validLength = 2 * 1024 * 1024 + 1;
  expect((await upload("valid", validLength)).status).toBe(204);
  const download = await owner(userId, botId, "files/download?path=valid");
  expect((await download.arrayBuffer()).byteLength).toBe(validLength);

  expect((await upload("large", WORKSPACE_PREVIEW_MAX_BYTES + 1)).status).toBe(204);
  expect(auditUpload).toHaveBeenLastCalledWith({ userId, botId }, 8, "large");
});

test("parity activity folds command events in sequence and hides other actors", async () => {
  const { owner, commandEvents } = harness();
  const createdAt = new Date(now);
  const row = (threadId: string, seq: number, type: string, payload: object) => ({
    id: threadId, threadId, seq, type, payload: { activityType: "sandbox.command", ...payload }, createdAt, runId: botId,
  });
  const snapshot = (threadId: string, toolCallId: string) => row(threadId, 1, "ACTIVITY_SNAPSHOT", {
    messageId: "command", content: { toolCallId, status: "running", chunks: [] },
  });
  commandEvents.mockResolvedValue([
    row(botId, 3, "ACTIVITY_DELTA", { messageId: "command", patch: [{ op: "replace", path: "/status", value: "completed" }] }),
    row(botId, 2, "ACTIVITY_DELTA", { messageId: "command", patch: [
      { op: "add", path: "/chunks/-", value: { stream: "stdout", text: "Authorization: Bearer " } },
      { op: "add", path: "/chunks/-", value: { stream: "stdout", text: "\u001b[31msensitive-credential\u001b[0m" } },
    ] }),
    snapshot(botId, "first"), snapshot(userId, "second"),
  ]);
  const denied = await owner(other, botId, "activity");
  expect(await denied.json()).toEqual({ error: "not_found" });
  expect((await owner(userId, other, "activity")).status).toBe(404);
  expect(commandEvents).not.toHaveBeenCalled();
  const response = await owner(userId, botId, "activity");
  expect(response.status).toBe(200);
  const payload = await response.text();
  expect(payload).not.toContain("sensitive-credential");
  expect(payload).not.toContain("toolCallId");
  expect(payload).toContain("[redacted]");
  expect(JSON.parse(payload).items).toMatchObject([{ id: userId, status: "running" }, { id: botId, status: "completed" }]);
  expect(commandEvents).toHaveBeenCalledExactlyOnceWith({ userId, botId });
});

test("activity shows CLI commands and prefers the host activity for the same call", async () => {
  const { owner, commandEvents } = harness();
  const rows = [
    ["TOOL_CALL_START", { toolCallId: "host", toolCallName: "run_command" }],
    ["TOOL_CALL_ARGS", { toolCallId: "host", delta: '{"command":"pwd"}' }],
    ["ACTIVITY_SNAPSHOT", { activityType: "sandbox.command", messageId: "host-activity",
      content: { toolCallId: "host", status: "running", chunks: [] } }],
    ["ACTIVITY_DELTA", { activityType: "sandbox.command", messageId: "host-activity",
      patch: [{ op: "replace", path: "/status", value: "completed" }] }],
    ["TOOL_CALL_RESULT", { toolCallId: "host", content: "/workspace" }],
    ["TOOL_CALL_START", { toolCallId: "cli", toolCallName: "run_command" }],
    ["TOOL_CALL_ARGS", { toolCallId: "cli", delta: '{"command":"uptime", ' }],
    ["TOOL_CALL_ARGS", { toolCallId: "cli", delta: '"description":"Check uptime"}' }],
    ["TOOL_CALL_END", { toolCallId: "cli" }],
    ["TOOL_CALL_RESULT", { toolCallId: "cli", content: "uptime\nBearer sample-secret-value", metadata: { ownbot: { error: "failed" } } }],
    ["TOOL_CALL_START", { toolCallId: "observed", toolCallName: "ownbot_provider_activity" }],
    ["TOOL_CALL_ARGS", { toolCallId: "observed", delta: '{"tool":"Bash","input":{"command":"ls"}}' }],
    ["TOOL_CALL_END", { toolCallId: "observed" }],
    ["TOOL_CALL_RESULT", { toolCallId: "observed", content: "notes.txt" }],
  ] as const;
  commandEvents.mockResolvedValue(rows.map(([type, payload], index) => ({
    id: crypto.randomUUID(), threadId: userId, runId: botId, seq: index + 1, type, payload, createdAt: new Date(now + index),
  })).reverse());
  const response = await owner(userId, botId, "activity");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ items: [
    { command: "ls", output: "notes.txt", status: "completed" },
    { command: "uptime", output: "uptime\nBearer [redacted]", status: "failed" },
    { command: "pwd", status: "completed" },
  ] });
});

test("asleep workspace files use the scoped backup and maintenance hides other actors", async () => {
  const workspaceFiles = vi.fn<NonNullable<NonNullable<Parameters<typeof createSandboxScreenService>[2]>["workspaceFiles"]>>(async (_scope, operation) => ({
    generation: 7, response: operation.action === "list"
      ? Response.json({ entries: [{ path: "note.txt", type: "file", size: 3 }], truncated: false })
      : operation.action === "revisions" ? Response.json([{ id: takeoverId, savedAt: "2026-12-10T00:00:00.000Z" }])
        : new Response("old", { headers: { "content-length": "3" } }),
  }));
  const maintain = vi.fn(async () => {});
  const { owner, generation, claims } = harness(undefined, { workspaceFiles, maintain });
  generation.mockResolvedValue(null);
  const restore = { method: "POST", body: JSON.stringify({ action: "recover", revision: takeoverId }) };
  for (const path of ["files", "files/download?preview=1&path=note.txt", "workspace-revisions", "maintenance"]) {
    const response = await owner(other, botId, path, path === "maintenance" ? restore : undefined);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  }
  expect(workspaceFiles).not.toHaveBeenCalled();
  expect(maintain).not.toHaveBeenCalled();
  expect(await (await owner(userId, botId, "files")).json()).toMatchObject({ entries: [{ path: "note.txt" }] });
  expect(await (await owner(userId, botId, "files/download?preview=1&path=note.txt")).text()).toBe("old");
  expect((await owner(userId, botId, "files/download?path=note.txt")).status).toBe(503);
  expect(await (await owner(userId, botId, "workspace-revisions")).json()).toMatchObject([{ id: takeoverId }]);
  expect((await owner(userId, botId, "maintenance", restore)).status).toBe(200);
  expect(maintain).toHaveBeenCalledExactlyOnceWith({ userId, botId }, { action: "recover", revision: takeoverId });
  expect(claims).toEqual([]);
});

test("only the owner's control capability can be exchanged for a scoped teaching command", async () => {
  const { post, service, claims } = harness(async (scope) => scope.botId === botId && (scope.userId === userId || scope.userId === other));
  const capability = async (actor: string, mode: "view" | "control") => {
    const session = ScreenSessionSchema.parse(await (await post(actor, botId, mode)).json());
    return new URL(session.url).pathname.split("/")[2]!;
  };
  await expect(service.teachingLease({ userId, botId }, await capability(userId, "view"))).rejects.toMatchObject({ code: "not_found" });
  const control = await capability(userId, "control");
  await expect(service.teachingLease({ userId: other, botId }, control)).rejects.toMatchObject({ code: "not_found" });
  const memberControl = await capability(other, "control");
  await expect(service.teachingLease({ userId, botId }, memberControl)).rejects.toMatchObject({ code: "not_found" });
  await expect(service.teachingLease({ userId: other, botId }, memberControl)).rejects.toMatchObject({ code: "not_found" });
  const lease = await service.teachingLease({ userId, botId }, control);
  const command = { id: takeoverId, action: "start" } as const;
  await expect(service.captureTeaching({ userId, botId }, lease, command)).resolves.toEqual({ status: "ok" });
  expect(claims.at(-1)).toMatchObject({
    purpose: "teach", capture: command, botId, userId, instance, generation: 8,
    ownerKey: computerOwnerKey("test", userId, botId), sessionId: lease.leaseId,
  });
});

test("a Team grant authorizes only the member's own screen and files, and revocation denies renewal", async () => {
  let granted = true;
  const { post, owner, claims, lifecycle } = harness(async (scope) => scope.botId === botId && scope.userId === other && granted);
  const control = await post(other, botId, "control");
  expect(control.status).toBe(200);
  const url = new URL(ScreenSessionSchema.parse(await control.json()).url);
  const capability = url.pathname.split("/")[2]!;
  expect(verifyScreenToken(key, capability, now)).toMatchObject({
    userId: other, botId, generation: 8, instance, ownerKey: computerOwnerKey("test", other, botId),
  });
  expect((await owner(other, botId, "files")).status).toBe(200);
  expect(claims.at(-1)).toMatchObject({ userId: other, purpose: "owner-file", instance });
  expect((await owner(other, botId, "terminal", { method: "POST" })).status).toBe(404);
  expect((await post(other, other, "view")).status).toBe(404);
  granted = false;
  expect((await post(other, botId, "renew", { capability })).status).toBe(404);
  expect((await post(other, botId, "start")).status).toBe(404);
  expect(lifecycle.start).not.toHaveBeenCalled();
});

describe("bot screen routes", () => {
  test("masks malformed, missing and foreign bots before issuing capabilities or recording audit", async () => {
    const { post, claims, audit, generation, lifecycle } = harness();
    for (const action of ["view", "control", "release", "start", "wake", "stop", "heartbeat", "prewarm"]) {
      for (const [actor, bot] of [[other, botId], [userId, other], [userId, "invalid"]] as const) {
        const response = await post(actor, bot, action);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "not_found" });
      }
    }
    expect(generation).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    for (const action of Object.values(lifecycle)) expect(action).not.toHaveBeenCalled();
    expect(claims).toEqual([]);
  });

  test("prewarm starts a sleeping CLI bot's computer in the background and otherwise changes nothing", async () => {
    const { post, lifecycle, panelStatus, repliesNeedComputer } = harness();
    const scope = { userId, botId };
    const prewarm = async () => {
      const response = await post(userId, botId, "prewarm");
      expect(response.status).toBe(202);
      expect(await response.text()).toBe("");
    };

    await prewarm();
    expect(lifecycle.start).not.toHaveBeenCalled();

    panelStatus.mockResolvedValue({ state: "off" });
    await prewarm();
    expect(lifecycle.start).toHaveBeenLastCalledWith(scope, "start");

    panelStatus.mockResolvedValue({ state: "suspended" });
    await prewarm();
    expect(lifecycle.start).toHaveBeenLastCalledWith(scope, "wake");

    for (const state of ["starting", "suspending", "error", "firewall_required"] as const) {
      panelStatus.mockResolvedValue({ state });
      await prewarm();
    }
    expect(lifecycle.start).toHaveBeenCalledTimes(2);

    // An API-model or remote bot only uses its computer for tools; warming it would just hold memory.
    panelStatus.mockResolvedValue({ state: "off" });
    repliesNeedComputer.mockResolvedValue(false);
    await prewarm();
    expect(lifecycle.start).toHaveBeenCalledTimes(2);

    // A refused or failing start stays in the background: the caller still gets 202.
    repliesNeedComputer.mockResolvedValue(true);
    lifecycle.start.mockRejectedValueOnce(new SandboxBusyError());
    await prewarm();
    lifecycle.start.mockRejectedValueOnce(new Error("supervisor down"));
    await prewarm();
    expect(lifecycle.start).toHaveBeenCalledTimes(4);
  });

  test("dispatches only the owner scope to management actions and maps stop refusal to busy", async () => {
    const { post, lifecycle } = harness();
    const scope = { userId, botId };
    expect((await post(userId, botId, "wake", { userId: other, webAccess: true, provider: "fixture" })).status).toBe(200);
    expect(lifecycle.start).toHaveBeenCalledExactlyOnceWith(scope, "wake");
    expect((await post(userId, botId, "heartbeat")).status).toBe(200);
    expect(lifecycle.heartbeat).toHaveBeenCalledExactlyOnceWith(scope);
    expect(lifecycle.start).toHaveBeenCalledOnce();
    lifecycle.stop.mockRejectedValueOnce(new SandboxBusyError());
    const refused = await post(userId, botId, "stop");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "busy" });
    expect(lifecycle.stop).toHaveBeenCalledExactlyOnceWith(scope);
  });

  test("returns only the current owner capability URL and audits control and release", async () => {
    const { post, claims, audit } = harness();
    for (const action of ["view", "control", "release"] as const) {
      const response = await post(userId, botId, action);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const raw: unknown = await response.json();
      const session = ScreenSessionSchema.parse(raw);
      const url = new URL(session.url);
      const mode = action === "control" ? "control" : "view";
      expect(url.origin).toBe(origin);
      expect(url.searchParams.get("view_only")).toBe(mode === "view" ? "true" : null);
      const relay = verifyScreenToken(key, url.pathname.split("/")[2]!, now);
      const modeClaim = claims.at(-1);
      expect(modeClaim?.purpose).toBe("session");
      if (modeClaim?.purpose !== "session") throw new Error("Expected a screen session claim");
      expect(modeClaim).toMatchObject({ botId, userId, action, generation: 8 });
      expect(relay).toMatchObject({
        purpose: "relay", botId, userId, mode, generation: 8, instance,
        sessionId: modeClaim.sessionId, expiresAt: now + SCREEN_TTL_MS,
      });
      expect(JSON.stringify(raw)).not.toContain(key);
    }
    expect(audit.mock.calls).toEqual([[{ botId, userId }, 8, "control"], [{ botId, userId }, 8, "release"]]);
  });

  test("returns scoped status and pending takeovers without issuing screen capabilities", async () => {
    const { get, claims, generation, audit } = harness();
    for (const [actor, bot] of [[other, botId], [userId, other], [userId, "invalid"]] as const) {
      const masked = await get(actor, `/api/bots/${bot}/sandbox/screen/status`);
      expect(masked.status).toBe(404);
      expect(await masked.json()).toEqual({ error: "not_found" });
    }
    const status = await get(userId, `/api/bots/${botId}/sandbox/screen/status`);
    expect(await status.json()).toEqual({ state: "running", generation: 8 });
    const pending = (actor: string) => get(actor, "/api/sandbox/takeovers");
    expect(await (await pending(userId)).json()).toEqual({ items: [{ botId, takeoverId }] });
    expect(claims.at(-1)).toEqual({ purpose: "takeover-list", userId, expiresAt: now + 10_000 });
    expect(await (await pending(other)).json()).toEqual({ items: [] });
    generation.mockResolvedValueOnce(9);
    expect(await (await pending(userId)).json()).toEqual({ items: [] });
    expect(audit).not.toHaveBeenCalled();
  });

  test("renews only control capabilities for the current owner and generation without a new audit event", async () => {
    const { post, claims, generation, audit } = harness();
    const capability = async (action: string) => {
      const session = ScreenSessionSchema.parse(await (await post(userId, botId, action)).json());
      return new URL(session.url).pathname.split("/")[2]!;
    };
    const view = await capability("view");
    const control = await capability("control");
    expect((await post(other, botId, "renew", { capability: control })).status).toBe(404);
    expect((await post(userId, botId, "renew", { capability: view })).status).toBe(404);
    generation.mockResolvedValueOnce(9);
    expect((await post(userId, botId, "renew", { capability: control })).status).toBe(404);
    const renewed = await post(userId, botId, "renew", { capability: control });
    expect(renewed.status).toBe(200);
    expect(ScreenSessionSchema.parse(await renewed.json()).mode).toBe("control");
    expect(claims.at(-1)).toMatchObject({ purpose: "renew", botId, userId, generation: 8, instance });
    expect(audit.mock.calls).toEqual([[{ botId, userId }, 8, "control"]]);
  });

  test("masks invalid takeover answers and audits both owner decisions", async () => {
    const { post, claims, audit } = harness();
    expect((await post(userId, botId, "done", { takeoverId: "bad" })).status).toBe(404);
    expect((await post(other, botId, "skip", { takeoverId })).status).toBe(404);
    expect(claims).toHaveLength(0);
    for (const action of ["done", "skip"] as const) {
      const response = await post(userId, botId, action, { takeoverId });
      expect(response.status).toBe(200);
      expect(claims.at(-1)).toMatchObject({ purpose: "session", action, takeoverId });
      expect(audit).toHaveBeenLastCalledWith({ botId, userId }, 8, action);
    }
  });
});

describe("owner computer routes", () => {
  test("hides malformed, missing and foreign bots for terminal and files", async () => {
    const { owner, claims, generation, auditDownload } = harness();
    for (const [actor, bot] of [[other, botId], [userId, other], [userId, "invalid"]] as const) {
      for (const path of ["terminal", "files", "files/download?path=file", "files/download?path=file&preview=1"]) {
        const response = await owner(actor, bot, path, { method: path === "terminal" ? "POST" : "GET" });
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "not_found" });
      }
    }
    expect(generation).not.toHaveBeenCalled();
    expect(auditDownload).not.toHaveBeenCalled();
    expect(claims).toEqual([]);
  });

  test("binds a short-lived terminal capability to its purpose, owner, bot, generation and boot", async () => {
    const { owner } = harness();
    const response = await owner(userId, botId, "terminal", { method: "POST" });
    const url = new URL(TerminalSessionSchema.parse(await response.json()).url);
    expect(url.origin).toBe("wss://screen.example.test");
    const token = url.pathname.split("/")[2]!;
    const claim = verifyScreenToken(key, token, now);
    expect(claim).toMatchObject({
      purpose: "terminal", userId, botId, generation: 8, instance, expiresAt: now + SCREEN_TTL_MS,
      ownerKey: computerOwnerKey("test", userId, botId),
    });
    const mac = token.split(".")[1];
    for (const change of [{ purpose: "session", action: "control" }, { userId: other }, { botId: other }, { generation: 9 }, { instance: "f".repeat(64) }]) {
      const data = Buffer.from(JSON.stringify({ ...claim, ...change })).toString("base64url");
      expect(verifyScreenToken(key, `${data}.${mac}`, now)).toBeNull();
    }
    expect(verifyScreenToken(key, token, now + SCREEN_TTL_MS)).toBeNull();
  });

  test("scopes list and binary download to a path and audits only the admitted download", async () => {
    const { owner, claims, auditDownload } = harness();
    expect(await (await owner(userId, botId, "files?path=folder")).json()).toEqual({
      entries: [{ type: "file", path: "file" }], truncated: false,
    });
    expect(claims.at(-1)).toMatchObject({ purpose: "owner-file", operation: "list", pathHash: ownerFilePathHash("folder") });
    const path = "folder/file + %.bin";
    const download = await owner(userId, botId, `files/download?${new URLSearchParams({ path })}`);
    expect(download.headers.get("content-type")).toBe("application/octet-stream");
    expect(download.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''file%20%2B%20%25.bin");
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(Uint8Array.of(0, 255));
    expect(claims.at(-1)).toMatchObject({ purpose: "owner-file", operation: "download", userId, botId, generation: 8, pathHash: ownerFilePathHash(path) });
    expect(auditDownload).toHaveBeenCalledExactlyOnceWith({ botId, userId }, 8, path);
  });

  test("masks invalid and escaped file paths and caps previews", async () => {
    const { owner, claims, auditDownload } = harness();
    for (const path of ["../secret", "/etc/passwd", "folder/../secret"]) {
      expect((await owner(userId, botId, `files/download?${new URLSearchParams({ path })}`)).status).toBe(404);
    }
    expect(claims).toEqual([]);
    expect((await owner(userId, botId, "files/download?path=link")).status).toBe(404);
    for (const path of ["oversized", "bad-upstream"]) {
      const response = await owner(userId, botId, `files/download?path=${path}&preview=1`);
      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ error: "too_large" });
    }
    expect(auditDownload).not.toHaveBeenCalled();
  });

  test("previews workspace HTML as source under the same owner capability and audit", async () => {
    const { owner, claims, auditDownload } = harness();
    const path = "script.html";
    const response = await owner(userId, botId, `files/download?${new URLSearchParams({ path, preview: "1" })}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await response.text()).toBe("<script>window.example = true</script>");
    expect(claims.at(-1)).toMatchObject({ purpose: "owner-file", operation: "download", userId, botId, pathHash: ownerFilePathHash(path) });
    expect(auditDownload).toHaveBeenCalledExactlyOnceWith({ botId, userId }, 8, path);
  });
});

test("Kubernetes owner uploads and Teach use the live control lease", async () => {
  const actor = { userId, botId };
  const desktopEndpoint = { instance, origin: "http://10.42.0.13:4100", authorization: "Bearer fixture-computer-key" };
  const ownerKey = computerOwnerKey("test", userId, botId);
  const auditUpload = vi.fn(async () => {});
  const screenTarget = vi.fn(async () => desktopEndpoint);
  const screenControl = vi.fn(async () => ({ instance }));
  const request = vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname;
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(desktopEndpoint.authorization);
    expect(headers.get("x-ownbot-screen-session")).toMatch(/^[a-f0-9-]{36}$/);
    if (path === "/v1/owner-files/upload") {
      expect(Buffer.from(headers.get("x-ownbot-path")!, "base64url").toString()).toBe("upload.txt");
      expect(await new Response(init?.body).text()).toBe("test");
      return Response.json({ bytes: 4 });
    }
    if (path === "/teach/protected-input") {
      expect(String(init?.body)).not.toContain("fixture-value");
    } else expect(path).toBe("/teach");
    return Response.json({ status: "ok" });
  });
  const generation = vi.fn(async () => 8);
  const service = createSandboxScreenService({
    ownsBot: async ({ userId: id }) => id === userId, generation,
    panelStatus: async () => ({ state: "running", generation: 8 }),
    audit: async () => {}, auditDownload: async () => {}, auditScreenshot: async () => {},
    markUploadPending: async () => {}, auditUpload, commandEvents: async () => [], fetch: request, now: () => now,
  }, { key, origin, deployment: "test", kubernetes: { screenTarget, screenControl } });
  const session = await service.session(actor, "control");
  const capability = new URL(session.url).pathname.split("/")[2]!;
  expect(screenControl).toHaveBeenCalledWith(expect.objectContaining({ ownerKey, instance, generation: 8 }), "acquire", expect.any(AbortSignal));
  const lease = await service.teachingLease(actor, capability);
  const id = crypto.randomUUID();
  await expect(service.captureTeaching(actor, lease, { action: "start", id })).resolves.toEqual({ status: "ok" });
  await expect(service.protectedTeachInput(actor, lease, id, "fixture-value")).resolves.toEqual({ status: "ok" });
  const upload = () => new Request("https://screen.example.test", { method: "POST", headers: { [OWNER_UPLOAD_SIZE_HEADER]: "4" }, body: "test" });
  await service.uploadFile(actor, capability, "upload.txt", upload());
  expect(auditUpload).toHaveBeenCalledWith(actor, 8, "upload.txt");

  generation.mockResolvedValue(9);
  await expect(service.uploadFile(actor, capability, "upload.txt", upload())).rejects.toMatchObject({ code: "not_found" });
  await expect(service.captureTeaching(actor, lease, { action: "discard", id })).resolves.toEqual({ status: "not_found" });
  expect(request).toHaveBeenCalledTimes(3);
});
